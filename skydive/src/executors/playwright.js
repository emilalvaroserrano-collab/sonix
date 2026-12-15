/**
 * Playwright browser executor: the 17 computer actions on a Chromium viewport, plus `navigate`
 * and `go_back`. Model space is the viewport in CSS pixels (device scale factor 1), so model
 * coordinates are used as they are. Grounding comes from the DOM (browser-dom.js), not OCR.
 */
import { createRequire } from 'node:module';
import { formatScene } from '../perception.js';
import { createElementCache } from './browser-dom.js';
import {
  BROWSER_TOOLS, TYPE_CHUNK, WHEEL_STEP_PX, MOUSE_BUTTON, pause, throwIfStopped, checkNavigateUrl, modifierKeys,
} from './browser-common.js';
import { parseCombo } from './browser-keys.js';

const NAV_SETTLE_MS = 10_000; // longest wait for a page load started by an input action
const FRAME_WAIT_MS = 250; // cap on the two-frame wait (rAF is throttled in hidden windows)

/** Resolve the Playwright package (it is not a declared dependency), with install advice if missing. */
export function loadPlaywright(req = createRequire(import.meta.url)) {
  try {
    return req('playwright');
  } catch (err) {
    throw new Error(
      `Playwright is not installed (${err.code ?? err.message}). Install it with "npm install playwright" ` +
      'and "npx playwright install chromium", or point NODE_PATH at an existing installation.',
    );
  }
}

/**
 * @param {{headless?: boolean, width?: number, height?: number, startUrl?: string, executablePath?: string}} [opts]
 * @returns {Promise<import('../types.js').Executor & {evaluate(source: string): Promise<any>, close(): Promise<void>}>}
 */
export async function createPlaywrightExecutor({
  headless = true,
  width = 1280,
  height = 800,
  startUrl = 'about:blank',
  executablePath = process.env.SKYDIVE_CHROMIUM,
} = {}) {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({ headless, ...(executablePath ? { executablePath } : {}) });
  let page;
  try {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    page = await context.newPage();
    if (startUrl && startUrl !== 'about:blank') await page.goto(checkNavigateUrl(startUrl));
  } catch (err) {
    await browser.close();
    throw err;
  }

  const screen = { width, height };
  let cursor = [0, 0];
  /** Run a function source in the page; if a navigation destroys the context, retry on the new document. */
  const evaluate = async (source) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await page.evaluate(`(${source})()`);
      } catch (err) {
        if (attempt >= 3 || !/context was destroyed|navigat/i.test(err.message)) throw err;
        await page.waitForLoadState('domcontentloaded').catch(() => {});
      }
    }
  };
  const elements = createElementCache(evaluate);

  // A click or key can start a page load. Track main-frame navigations so an action returns only
  // once the new document is ready, and the next action or screenshot never races the load.
  let navigating = null;
  page.on('request', (req) => {
    if (navigating || !req.isNavigationRequest() || req.frame() !== page.mainFrame()) return;
    navigating = page.waitForEvent('domcontentloaded', { timeout: NAV_SETTLE_MS })
      .catch(() => {})
      .finally(() => { navigating = null; });
  });
  /** Let the page handle the input for two frames, then wait for a navigation it started. */
  const afterInput = async () => {
    await Promise.race([
      page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))).catch(() => {}),
      pause(FRAME_WAIT_MS),
    ]);
    if (navigating) await navigating;
  };

  const moveTo = async (coordinate) => {
    if (!coordinate) return;
    cursor = [coordinate[0], coordinate[1]];
    await page.mouse.move(cursor[0], cursor[1]);
  };

  const withModifiers = async (text, fn) => {
    const mods = modifierKeys(text);
    for (const k of mods) await page.keyboard.down(k);
    try {
      await fn();
    } finally {
      for (const k of [...mods].reverse()) await page.keyboard.up(k);
    }
  };

  const pressChord = async (chord) => {
    const last = chord[chord.length - 1];
    const held = chord.slice(0, -1);
    for (const k of held) await page.keyboard.down(k);
    try {
      await page.keyboard.press(last);
    } finally {
      for (const k of [...held].reverse()) await page.keyboard.up(k);
    }
  };

  const describePage = async () => `Now at ${page.url()} (title ${JSON.stringify(await page.title())}).`;

  async function screenshot() {
    return { png: await page.screenshot({ type: 'png' }), width, height };
  }

  async function perform(call, { signal } = {}) {
    const input = call.input ?? {};
    switch (call.name) {
      case 'screenshot':
        return { png: (await screenshot()).png };
      case 'zoom': {
        const [x0, y0, x1, y1] = input.region;
        return { png: await page.screenshot({ type: 'png', clip: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } }) };
      }
      case 'left_click':
      case 'middle_click':
      case 'right_click':
      case 'double_click':
      case 'triple_click': {
        await moveTo(input.coordinate);
        const button = MOUSE_BUTTON[call.name] ?? 'left';
        const clickCount = call.name === 'double_click' ? 2 : call.name === 'triple_click' ? 3 : 1;
        await withModifiers(input.text, () => page.mouse.click(cursor[0], cursor[1], { button, clickCount }));
        await afterInput();
        return { text: 'OK' };
      }
      case 'left_click_drag':
        await moveTo(input.start_coordinate);
        await withModifiers(input.text, async () => {
          await page.mouse.down();
          try {
            cursor = [input.coordinate[0], input.coordinate[1]];
            await page.mouse.move(cursor[0], cursor[1], { steps: 5 });
          } finally {
            await page.mouse.up();
          }
        });
        await afterInput();
        return { text: 'OK' };
      case 'mouse_move':
        await moveTo(input.coordinate);
        return { text: 'OK' };
      case 'left_mouse_down':
        await page.mouse.down();
        return { text: 'OK' };
      case 'left_mouse_up':
        await page.mouse.up();
        await afterInput();
        return { text: 'OK' };
      case 'cursor_position':
        return { text: `X=${Math.round(cursor[0])}, Y=${Math.round(cursor[1])}` };
      case 'scroll': {
        await moveTo(input.coordinate);
        const amount = (input.scroll_amount ?? 3) * WHEEL_STEP_PX;
        const [dx, dy] = { up: [0, -amount], down: [0, amount], left: [-amount, 0], right: [amount, 0] }[input.scroll_direction];
        if (amount > 0) {
          await withModifiers(input.text, () => page.mouse.wheel(dx, dy));
          await afterInput();
        }
        return { text: 'OK' };
      }
      case 'type': {
        const chars = Array.from(input.text);
        for (let i = 0; i < chars.length; i += TYPE_CHUNK) {
          throwIfStopped(signal);
          await page.keyboard.type(chars.slice(i, i + TYPE_CHUNK).join(''));
        }
        await afterInput();
        return { text: 'OK' };
      }
      case 'key': {
        const chords = parseCombo(input.text);
        for (let n = 0; n < (input.repeat ?? 1); n++) {
          for (const chord of chords) {
            throwIfStopped(signal);
            await pressChord(chord);
          }
        }
        await afterInput();
        return { text: 'OK' };
      }
      case 'hold_key': {
        const keys = parseCombo(input.text).flat();
        const down = [];
        try {
          for (const k of keys) { await page.keyboard.down(k); down.push(k); }
          await pause(input.duration * 1000, signal);
        } finally {
          for (const k of down.reverse()) await page.keyboard.up(k);
        }
        return { text: 'OK' };
      }
      case 'wait':
        await pause(Math.min(300, input.duration) * 1000, signal);
        return { text: 'OK' };
      case 'navigate':
        await page.goto(checkNavigateUrl(input.url));
        return { text: await describePage() };
      case 'go_back':
        if (!(await page.goBack())) return { text: `No earlier page. ${await describePage()}` };
        return { text: await describePage() };
      default:
        throw new Error(`unsupported action "${call.name}"`);
    }
  }

  async function annotate() {
    const scene = await elements();
    return { elements: scene.elements, note: `Detected elements:\n${formatScene(scene)}` };
  }

  return {
    screen,
    tools: BROWSER_TOOLS,
    screenshot,
    perform,
    annotate,
    evaluate,
    close: () => browser.close(),
  };
}
