/**
 * Grounding the agent on local perception (OCR + YOLO26 via the Python perception service).
 *
 * - Every screenshot the model sees is followed by a numbered list of detected elements.
 * - `click_element` lets the model click by id instead of estimating coordinates.
 * - `wait_for_text` waits for text locally, polling several times per second, with no model calls.
 * If the service is unreachable everything degrades to screenshots alone.
 */

const DEFAULT_URL = 'http://127.0.0.1:8788';
const FRAME_KEY = 'agent';
const MAX_WAIT_S = 60;

/**
 * @typedef {{id: number, kind: 'text'|'control', label: string, box: number[], center: number[], conf: number,
 *            words?: {text: string, box: number[]}[]}} Element
 * @typedef {{width: number, height: number, elements: Element[], changed?: number[][], ms?: number}} Scene
 */

/** @returns {{url: string, analyze(png: Buffer, key?: string): Promise<Scene|null>}} */
export function createPerceptionClient({ url = DEFAULT_URL, timeoutMs = 3000 } = {}) {
  return {
    url,
    async analyze(png, key = FRAME_KEY) {
      try {
        const res = await fetch(`${url}/analyze`, {
          method: 'POST',
          headers: { 'content-type': 'image/png', 'x-frame-key': key },
          body: png,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return null;
        const scene = await res.json();
        return Array.isArray(scene?.elements) ? scene : null;
      } catch {
        return null;
      }
    },
  };
}

/** One line per element: `[id] kind "label" @ (cx,cy)`. */
export function formatScene(scene, max = 150) {
  const els = scene?.elements ?? [];
  const lines = els.slice(0, max).map((e) => `[${e.id}] ${e.kind} ${JSON.stringify(e.label)} @ (${e.center[0]},${e.center[1]})`);
  if (els.length > max) lines.push(`… ${els.length - max} more elements`);
  return lines.join('\n');
}

const norm = (s) => String(s).toLowerCase().replace(/[\s ]+/g, ' ').trim();

/**
 * Elements matching `query`, best first: exact label, exact word inside a line, prefix, substring.
 * Word matches are returned as the word's own box and center, keeping the line's id.
 * @returns {Element[]}
 */
export function findElements(scene, query) {
  return findMatches(scene, query).map((h) => h.el);
}

/**
 * Like findElements, with each hit's rank: 0 exact label, 1 exact word, 2 prefix, 3 substring.
 * @returns {{rank: number, el: Element}[]}
 */
export function findMatches(scene, query) {
  const q = norm(query);
  if (!q || !scene?.elements) return [];
  const hits = [];
  for (const e of scene.elements) {
    const label = norm(e.label);
    if (label === q) { hits.push({ rank: 0, el: e }); continue; }
    const word = (e.words ?? []).find((w) => norm(w.text) === q);
    if (word) {
      const [x0, y0, x1, y1] = word.box;
      hits.push({ rank: 1, el: { ...e, label: word.text, box: word.box, center: [Math.round((x0 + x1) / 2), Math.round((y0 + y1) / 2)] } });
      continue;
    }
    if (label.startsWith(q)) hits.push({ rank: 2, el: e });
    else if (label.includes(q)) hits.push({ rank: 3, el: e });
  }
  return hits.sort((a, b) => a.rank - b.rank || b.el.conf - a.el.conf);
}

/**
 * Poll the screen until `text` is visible or the timeout passes.
 * @returns {Promise<Element|null>}
 */
export async function waitForText({ executor, perception, text, timeoutMs, intervalMs = 250, signal, onScene }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) return null;
    const shot = await executor.screenshot();
    const scene = await perception.analyze(shot.png, FRAME_KEY);
    onScene?.(scene, shot);
    const [found] = findElements(scene, text);
    if (found) return found;
    if (Date.now() + intervalMs > deadline) return null;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export const GROUNDING_TOOLS = [
  {
    name: 'click_element',
    description:
      'Click an on-screen element by the id shown in the "Detected elements" list that accompanies screenshots. ' +
      'More precise than estimating coordinates. Ids refer to the most recent list you received; take a new ' +
      'screenshot if the screen may have changed. Elements labelled as controls come from an object detector and ' +
      'may be imprecise; text elements come from OCR.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        element_id: { type: 'integer', description: 'Element id from the latest "Detected elements" list.' },
        button: { type: 'string', enum: ['left', 'right', 'double'], description: 'Click type (default left).' },
      },
      required: ['element_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'wait_for_text',
    description:
      'Wait without acting until the given text is visible on screen (checked locally several times per second), ' +
      `e.g. a loading message finishing. Returns where it appeared, or an error after timeout_s (at most ${MAX_WAIT_S}).`,
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to wait for (case-insensitive).' },
        timeout_s: { type: 'number', description: `Seconds to wait, at most ${MAX_WAIT_S}.` },
      },
      required: ['text', 'timeout_s'],
      additionalProperties: false,
    },
  },
];

const CLICK_BUTTON = { left: 'left_click', right: 'right_click', double: 'double_click' };

/**
 * Build per-run loop hooks. `modelScene` is the element list the model last saw, so ids in
 * click_element always refer to what the model was shown, never to a newer console-only scene.
 */
export function createGrounding({ perception, executor }) {
  return ({ signal }) => {
    let modelScene = null;

    async function annotateShot(png, { forModel = false } = {}) {
      const scene = await perception.analyze(png, FRAME_KEY);
      if (!scene) return null;
      if (forModel) modelScene = scene;
      return { elements: scene.elements, note: `Detected elements:\n${formatScene(scene)}` };
    }

    async function prepareCall(call) {
      const input = call.input ?? {};
      const error = (text) => ({ result: { id: call.id, isError: true, text } });

      if (call.name === 'click_element') {
        if (!Number.isInteger(input.element_id)) return error('element_id must be an integer.');
        const button = input.button ?? 'left';
        if (!CLICK_BUTTON[button]) return error(`button must be one of ${Object.keys(CLICK_BUTTON).join(', ')}.`);
        if (!modelScene) return error('No element list is available (perception offline); use coordinates instead.');
        const el = modelScene.elements.find((e) => e.id === input.element_id);
        if (!el) return error(`Unknown element id ${input.element_id}; take a screenshot to refresh the element list.`);
        return { id: call.id, name: CLICK_BUTTON[button], input: { coordinate: [...el.center] } };
      }

      if (call.name === 'wait_for_text') {
        const text = typeof input.text === 'string' ? input.text.trim() : '';
        if (!text || text.length > 200) return error('text must be 1-200 characters.');
        const t = input.timeout_s;
        if (typeof t !== 'number' || !(t > 0) || t > MAX_WAIT_S) return error(`timeout_s must be in (0, ${MAX_WAIT_S}].`);
        let latest = null;
        const found = await waitForText({
          executor, perception, text, timeoutMs: t * 1000, signal,
          onScene: (scene) => { if (scene) latest = scene; },
        });
        if (!found) return error(`Timed out after ${t}s waiting for ${JSON.stringify(text)}.`);
        // The model gets the scene the match came from, so its ids and click_element's agree.
        modelScene = latest;
        return { result: { id: call.id, text: `Found ${JSON.stringify(text)} at (${found.center[0]},${found.center[1]}) [${found.id}].\nDetected elements:\n${formatScene(latest)}` } };
      }

      return call;
    }

    return { prepareCall, annotateShot };
  };
}
