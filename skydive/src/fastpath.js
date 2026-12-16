/**
 * Instant commands: resolve simple instructions locally from the perception scene and act
 * without a model call ("click Save", "type 'x' into Search", "press enter").
 * Only unambiguous exact matches are acted on; everything else falls back to the agent.
 * Actions still pass the safety gate and approvals, because they run through runAgent.
 */
import { runAgent } from './loop.js';
import { findMatches, formatScene } from './perception.js';

const KEYS = {
  enter: 'Return', return: 'Return', tab: 'Tab', escape: 'Escape', esc: 'Escape', backspace: 'BackSpace',
  delete: 'Delete', del: 'Delete', up: 'Up', down: 'Down', left: 'Left', right: 'Right', space: 'space',
  'page up': 'Page_Up', pageup: 'Page_Up', 'page down': 'Page_Down', pagedown: 'Page_Down', home: 'Home', end: 'End',
};
/** Whole-instruction shortcuts: the verb alone is the command. */
const SHORTCUTS = {
  save: 'ctrl+s', copy: 'ctrl+c', paste: 'ctrl+v', undo: 'ctrl+z', redo: 'ctrl+shift+z',
  'select all': 'ctrl+a', find: 'ctrl+f', 'new tab': 'ctrl+t', 'close tab': 'ctrl+w',
};
const COMBO = /^(ctrl|control|alt|shift|super|cmd)(\+[a-z0-9]+)+$/i;
const UI_NOUNS = /\s+(button|link|tab|icon|field|box|menu|item|option|checkbox|text|label)$/;

function keyFor(name) {
  const k = name.toLowerCase();
  if (KEYS[k]) return KEYS[k];
  if (/^f([1-9]|1[0-2])$/.test(k)) return k.toUpperCase();
  if (COMBO.test(k)) return k;
  return null;
}

const cleanTarget = (t) => t.trim().replace(/^(on|the)\s+/i, '').replace(/^the\s+/i, '').toLowerCase();

/**
 * @returns {{verb: 'click'|'double_click'|'right_click'|'type'|'press', target?: string, text?: string, key?: string} | null}
 */
export function parseCommand(input) {
  const text = String(input ?? '').trim().replace(/\s+/g, ' ').replace(/[.!]+$/, '');
  if (!text) return null;
  const shortcut = SHORTCUTS[text.toLowerCase()];
  if (shortcut) return { verb: 'press', key: shortcut };
  let m;
  if ((m = /^type\s+(["'])(.+?)\1(?:\s+(?:into|in)\s+(.+))?$/i.exec(text))) {
    return m[3] ? { verb: 'type', text: m[2], target: cleanTarget(m[3]) } : { verb: 'type', text: m[2] };
  }
  if ((m = /^double[- ]?click\s+(.+)$/i.exec(text))) return { verb: 'double_click', target: cleanTarget(m[1]) };
  if ((m = /^right[- ]?click\s+(.+)$/i.exec(text))) return { verb: 'right_click', target: cleanTarget(m[1]) };
  if ((m = /^press\s+(.+)$/i.exec(text))) {
    const key = keyFor(m[1]);
    return key ? { verb: 'press', key } : { verb: 'click', target: cleanTarget(m[1]) };
  }
  if ((m = /^(?:click|tap)\s+(.+)$/i.exec(text))) return { verb: 'click', target: cleanTarget(m[1]) };
  return null;
}

function locate(target, scene) {
  if (!scene) return { fallback: 'perception unavailable' };
  const variants = [target];
  const stripped = target.replace(UI_NOUNS, '');
  if (stripped !== target && stripped) variants.push(stripped);
  for (const v of variants) {
    const exact = findMatches(scene, v).filter((h) => h.rank <= 1);
    if (!exact.length) continue;
    const best = exact.filter((h) => h.rank === exact[0].rank);
    if (best.length > 1) return { fallback: `ambiguous: ${best.length} elements match "${v}"` };
    return { el: best[0].el };
  }
  return { fallback: `no element exactly matches "${target}"` };
}

const CLICK = { click: 'left_click', double_click: 'double_click', right_click: 'right_click' };

/** @returns {{calls: import('./types.js').ToolCall[], summary: string} | {fallback: string}} */
export function resolveCommand(cmd, scene) {
  const calls = [];
  const add = (name, input) => calls.push({ id: `fast-${calls.length + 1}`, name, input });
  if (cmd.verb === 'press') {
    add('key', { text: cmd.key });
    return { calls, summary: `press ${cmd.key}` };
  }
  let where = '';
  if (cmd.target) {
    const found = locate(cmd.target, scene);
    if (!found.el) return { fallback: found.fallback };
    add(CLICK[cmd.verb] ?? 'left_click', { coordinate: [...found.el.center] });
    where = ` ${JSON.stringify(found.el.label)} at (${found.el.center[0]},${found.el.center[1]})`;
  }
  if (cmd.verb === 'type') {
    add('type', { text: cmd.text });
    return { calls, summary: `type ${JSON.stringify(cmd.text)}${where ? ` into${where}` : ''}` };
  }
  return { calls, summary: `${cmd.verb.replace('_', ' ')}${where}` };
}

/**
 * Try to handle `instruction` locally. Resolves quickly with {handled:false, reason} or with
 * {handled:true, done} where `done` is the running loop's promise.
 */
export async function runFastPath({ instruction, executor, perception, emit, signal, requestApproval, permissions, approvalTimeoutMs }) {
  const cmd = parseCommand(instruction);
  if (!cmd) return { handled: false, reason: 'not an instant command' };

  let shot = null;
  let scene = null;
  if (cmd.target) {
    shot = await executor.screenshot();
    scene = await perception.analyze(shot.png, 'agent');
  }
  const resolved = resolveCommand(cmd, scene);
  if (resolved.fallback) {
    emit({ type: 'fastpath', handled: false, reason: resolved.fallback, t: Date.now() });
    return { handled: false, reason: resolved.fallback };
  }

  // Predictive verification: text typed into a target must show up in the verify screenshot.
  let verifyScene = null;
  const typedVisible = () => {
    if (!(cmd.verb === 'type' && cmd.target) || !verifyScene) return true;
    const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
    const seen = norm(verifyScene.elements.map((e) => e.label).join(' '));
    return seen.includes(norm(cmd.text));
  };

  // One step of resolved calls; the run is done only if every call succeeded.
  const provider = {
    async start() {
      return { calls: resolved.calls, text: `Instant command: ${resolved.summary}.`, done: false };
    },
    async step(results) {
      const bad = results.find((r) => r.isError);
      if (bad) throw new Error(`Instant command did not complete: ${bad.text}`);
      if (!typedVisible()) throw new Error(`Instant command did not complete: typed text not visible (${JSON.stringify(cmd.text)})`);
      return { calls: [], text: 'Done locally, no model call needed.', done: true };
    },
  };
  const done = runAgent({
    instruction, provider, executor, signal, requestApproval,
    ...(permissions ? { permissions } : {}),
    ...(approvalTimeoutMs ? { approvalTimeoutMs } : {}),
    emit: (e) => emit(e.type === 'run_start' ? { ...e, mode: 'fast' } : e),
    maxSteps: 1,
    annotateShot: async (png, { forModel = false } = {}) => {
      const s = forModel && png === shot?.png ? scene : await perception.analyze(png, 'agent');
      if (!forModel) verifyScene = s;
      return s ? { elements: s.elements, note: formatScene(s) } : null;
    },
  });
  return { handled: true, done };
}
