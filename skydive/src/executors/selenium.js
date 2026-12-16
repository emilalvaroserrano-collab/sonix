/**
 * Selenium (WebDriver) browser executor with the same surface as the Playwright one: the 17
 * computer actions on a Chrome viewport plus `navigate` and `go_back`, DOM grounding, and
 * abortable waits. Pointer and keyboard go through the W3C Actions API.
 *
 * The chromedriver path is always passed explicitly (scripts/fetch-chromedriver.sh), so Selenium
 * Manager never tries to download anything.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { formatScene } from '../perception.js';
import { createElementCache } from './browser-dom.js';
import {
  BROWSER_TOOLS, TYPE_CHUNK, WHEEL_STEP_PX, MOUSE_BUTTON, pause, throwIfStopped, checkNavigateUrl, modifierKeys,
} from './browser-common.js';
import { parseCombo } from './browser-keys.js';

const DEFAULT_CHROMEDRIVER = fileURLToPath(new URL('../../.cache/chromedriver/chromedriver', import.meta.url));

/** Browser key names (browser-keys.js) that WebDriver writes as private-use code points. */
const KEY_NAME = {
  Enter: 'ENTER', Control: 'CONTROL', Meta: 'META', Alt: 'ALT', Shift: 'SHIFT', Escape: 'ESCAPE',
  Backspace: 'BACK_SPACE', Tab: 'TAB', Delete: 'DELETE', Insert: 'INSERT', Home: 'HOME', End: 'END',
  PageUp: 'PAGE_UP', PageDown: 'PAGE_DOWN', ArrowLeft: 'ARROW_LEFT', ArrowRight: 'ARROW_RIGHT',
  ArrowUp: 'ARROW_UP', ArrowDown: 'ARROW_DOWN', Space: 'SPACE',
};

/**
 * @param {{chromedriverPath?: string, chromeBinary?: string, headless?: boolean, width?: number, height?: number}} [opts]
 * @returns {Promise<import('../types.js').Executor & {evaluate(source: string): Promise<any>, close(): Promise<void>}>}
 */
export async function createSeleniumExecutor({
  chromedriverPath = process.env.SKYDIVE_CHROMEDRIVER ?? DEFAULT_CHROMEDRIVER,
  chromeBinary = process.env.SKYDIVE_CHROME,
  headless = true,
  width = 1280,
  height = 800,
} = {}) {
  if (!existsSync(chromedriverPath)) {
    throw new Error(
      `chromedriver not found at ${chromedriverPath}. Run skydive/scripts/fetch-chromedriver.sh ` +
      'or set SKYDIVE_CHROMEDRIVER to a driver that matches your Chrome version.',
    );
  }
  const { Builder, Key, Button, Origin } = await import('selenium-webdriver');
  const chrome = await import('selenium-webdriver/chrome.js');

  const options = new chrome.Options();
  if (chromeBinary) options.setChromeBinaryPath(chromeBinary);
  const args = [
    '--force-device-scale-factor=1', '--disable-dev-shm-usage', `--window-size=${width},${height}`,
    '--no-first-run', '--disable-background-networking', '--disable-component-update',
  ];
  if (headless) args.push('--headless=new');
  if (process.getuid?.() === 0) args.push('--no-sandbox'); // Chrome refuses to sandbox as root
  options.addArguments(...args);

  const driver = await new Builder()
    .forBrowser('chrome')
    .setChromeOptions(options)
    .setChromeService(new chrome.ServiceBuilder(chromedriverPath))
    .build();

  const evaluate = (source) => driver.executeScript(`return (${source})()`);
  try {
    await fitViewport(driver, evaluate, width, height);
  } catch (err) {
    await driver.quit().catch(() => {});
    throw err;
  }

  const screen = { width, height };
  const elements = createElementCache(evaluate);
  let cursor = [0, 0];
  const key = (name) => (KEY_NAME[name] ? Key[KEY_NAME[name]] : /^F\d+$/.test(name) ? Key[name] : name);
  const button = (name) => ({ left: Button.LEFT, middle: Button.MIDDLE, right: Button.RIGHT })[name];
  const actions = () => driver.actions();
  const nextFrame = () => driver.executeAsyncScript(
    'const done = arguments[arguments.length - 1]; requestAnimationFrame(() => requestAnimationFrame(() => done()));');

  /** Add a pointer move to `coordinate` (when given) to an action chain. */
  const moveTo = (chain, coordinate) => {
    if (!coordinate) return chain;
    cursor = [Math.round(coordinate[0]), Math.round(coordinate[1])];
    return chain.move({ x: cursor[0], y: cursor[1], duration: 0, origin: Origin.VIEWPORT });
  };

  /** Wrap the chain built by `body` in key down/up of the click modifiers in `text`. */
  const withModifiers = async (text, body) => {
    const mods = modifierKeys(text).map(key);
    let chain = actions();
    for (const k of mods) chain = chain.keyDown(k);
    chain = body(chain);
    for (const k of [...mods].reverse()) chain = chain.keyUp(k);
    await chain.perform();
  };

  const describePage = async () => `Now at ${await driver.getCurrentUrl()} (title ${JSON.stringify(await driver.getTitle())}).`;

  async function screenshot() {
    return { png: Buffer.from(await driver.takeScreenshot(), 'base64'), width, height };
  }

  async function perform(call, { signal } = {}) {
    const input = call.input ?? {};
    switch (call.name) {
      case 'screenshot':
        return { png: (await screenshot()).png };
      case 'zoom': {
        const [x0, y0, x1, y1] = input.region;
        // CDP clips are in document coordinates; the region is in viewport coordinates.
        const [sx, sy] = await evaluate('() => [window.scrollX, window.scrollY]');
        const { data } = await driver.sendAndGetDevToolsCommand('Page.captureScreenshot', {
          format: 'png',
          clip: { x: x0 + sx, y: y0 + sy, width: x1 - x0, height: y1 - y0, scale: 1 },
        });
        return { png: Buffer.from(data, 'base64') };
      }
      case 'left_click':
      case 'middle_click':
      case 'right_click':
      case 'double_click':
      case 'triple_click': {
        const b = button(MOUSE_BUTTON[call.name] ?? 'left');
        const count = call.name === 'double_click' ? 2 : call.name === 'triple_click' ? 3 : 1;
        await withModifiers(input.text, (chain) => {
          let c = moveTo(chain, input.coordinate);
          for (let i = 0; i < count; i++) c = c.press(b).release(b);
          return c;
        });
        return { text: 'OK' };
      }
      case 'left_click_drag':
        await withModifiers(input.text, (chain) => {
          const c = moveTo(chain, input.start_coordinate).press(Button.LEFT).pause(50);
          cursor = [Math.round(input.coordinate[0]), Math.round(input.coordinate[1])];
          return c.move({ x: cursor[0], y: cursor[1], duration: 100, origin: Origin.VIEWPORT }).release(Button.LEFT);
        });
        return { text: 'OK' };
      case 'mouse_move':
        await moveTo(actions(), input.coordinate).perform();
        return { text: 'OK' };
      case 'left_mouse_down':
        await actions().press(Button.LEFT).perform();
        return { text: 'OK' };
      case 'left_mouse_up':
        await actions().release(Button.LEFT).perform();
        return { text: 'OK' };
      case 'cursor_position':
        return { text: `X=${cursor[0]}, Y=${cursor[1]}` };
      case 'scroll': {
        const amount = (input.scroll_amount ?? 3) * WHEEL_STEP_PX;
        const [dx, dy] = { up: [0, -amount], down: [0, amount], left: [-amount, 0], right: [amount, 0] }[input.scroll_direction];
        const at = input.coordinate ? [Math.round(input.coordinate[0]), Math.round(input.coordinate[1])] : cursor;
        await withModifiers(input.text, (chain) => {
          const c = moveTo(chain, at);
          return amount > 0 ? c.scroll(at[0], at[1], dx, dy, Origin.VIEWPORT) : c;
        });
        if (amount > 0) await nextFrame();
        return { text: 'OK' };
      }
      case 'type': {
        const chars = Array.from(input.text).map((ch) => (ch === '\n' ? Key.ENTER : ch === '\t' ? Key.TAB : ch));
        for (let i = 0; i < chars.length; i += TYPE_CHUNK) {
          throwIfStopped(signal);
          await actions().sendKeys(...chars.slice(i, i + TYPE_CHUNK)).perform();
        }
        return { text: 'OK' };
      }
      case 'key': {
        const chords = parseCombo(input.text).map((chord) => chord.map(key));
        for (let n = 0; n < (input.repeat ?? 1); n++) {
          for (const chord of chords) {
            throwIfStopped(signal);
            let chain = actions();
            for (const k of chord) chain = chain.keyDown(k);
            for (const k of [...chord].reverse()) chain = chain.keyUp(k);
            await chain.perform();
          }
        }
        return { text: 'OK' };
      }
      case 'hold_key': {
        const keys = parseCombo(input.text).flat().map(key);
        let chain = actions();
        for (const k of keys) chain = chain.keyDown(k);
        try {
          await chain.perform();
          await pause(input.duration * 1000, signal);
        } finally {
          let up = actions();
          for (const k of [...keys].reverse()) up = up.keyUp(k);
          await up.perform();
        }
        return { text: 'OK' };
      }
      case 'wait':
        await pause(Math.min(300, input.duration) * 1000, signal);
        return { text: 'OK' };
      case 'navigate':
        await driver.get(checkNavigateUrl(input.url));
        return { text: await describePage() };
      case 'go_back':
        await driver.navigate().back();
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
    close: () => driver.quit(),
  };
}

/** Resize the window until the page viewport (innerWidth x innerHeight) is exactly width x height. */
async function fitViewport(driver, evaluate, width, height) {
  const win = driver.manage().window();
  await win.setRect({ width, height });
  for (let i = 0; i < 4; i++) {
    const [vw, vh] = await evaluate('() => [window.innerWidth, window.innerHeight]');
    if (vw === width && vh === height) return;
    const rect = await win.getRect();
    await win.setRect({ width: rect.width + (width - vw), height: rect.height + (height - vh) });
  }
  const [vw, vh] = await evaluate('() => [window.innerWidth, window.innerHeight]');
  if (vw !== width || vh !== height) throw new Error(`cannot size the browser viewport to ${width}x${height} (got ${vw}x${vh})`);
}
