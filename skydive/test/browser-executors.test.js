import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { toBrowserKey, parseCombo } from '../src/executors/browser-keys.js';
import { ELEMENTS_SCRIPT, VERSION_SCRIPT, createElementCache } from '../src/executors/browser-dom.js';
import { createPlaywrightExecutor, loadPlaywright } from '../src/executors/playwright.js';
import { createSeleniumExecutor } from '../src/executors/selenium.js';
import { startTestSite } from './fixtures/test-site.js';

const run = promisify(execFile);
const FETCH_CHROMEDRIVER = fileURLToPath(new URL('../scripts/fetch-chromedriver.sh', import.meta.url));

function pngSize(buf) {
  assert.equal(buf.subarray(1, 4).toString(), 'PNG');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** Poll `fn` until it returns a truthy value or `ms` passes; returns the last value. Errors count as falsy. */
async function until(fn, ms = 2000) {
  const deadline = Date.now() + ms;
  let value;
  while (!(value = await fn().catch(() => false)) && Date.now() < deadline) await sleep(25);
  return value;
}

describe('browser key names', () => {
  test('maps xdotool names to browser key names', () => {
    const cases = {
      Return: 'Enter', ctrl: 'Control', control: 'Control', Control_L: 'Control',
      super: 'Meta', meta: 'Meta', cmd: 'Meta', alt: 'Alt', shift: 'Shift',
      esc: 'Escape', Escape: 'Escape', BackSpace: 'Backspace', Tab: 'Tab', Delete: 'Delete',
      Page_Up: 'PageUp', Page_Down: 'PageDown', Home: 'Home', End: 'End',
      Left: 'ArrowLeft', Right: 'ArrowRight', Up: 'ArrowUp', Down: 'ArrowDown',
      F1: 'F1', f12: 'F12', space: 'Space', a: 'a', A: 'A', 7: '7', '+': '+',
    };
    for (const [from, to] of Object.entries(cases)) assert.equal(toBrowserKey(from), to, from);
  });

  test('rejects unknown key names', () => {
    assert.throws(() => toBrowserKey('Hyper_Q'), /unsupported key/);
    assert.throws(() => toBrowserKey('F13'), /unsupported key/);
  });

  test('parseCombo splits chords on whitespace and keys on +', () => {
    assert.deepEqual(parseCombo('ctrl+a'), [['Control', 'a']]);
    assert.deepEqual(parseCombo('  ctrl+shift+Tab   Return '), [['Control', 'Shift', 'Tab'], ['Enter']]);
    assert.deepEqual(parseCombo('ctrl++'), [['Control', '+']]);
    assert.throws(() => parseCombo('   '), /no keys/);
  });
});

describe('element cache (fake page)', () => {
  test('the scripts are function sources', () => {
    for (const src of [ELEMENTS_SCRIPT, VERSION_SCRIPT]) {
      assert.equal(typeof new Function(`return (${src})`)(), 'function');
    }
  });

  test('re-reads elements only when the version changes', async () => {
    let version = 'a:0:0:0';
    let reads = 0;
    const evaluate = async (src) => {
      if (src === VERSION_SCRIPT) return version;
      assert.equal(src, ELEMENTS_SCRIPT);
      reads++;
      return { version, elements: [{ id: 1, kind: 'button', label: `v${reads}`, box: [0, 0, 1, 1], center: [0, 0] }] };
    };
    const scene = createElementCache(evaluate);
    assert.equal((await scene()).elements[0].label, 'v1');
    assert.equal((await scene()).elements[0].label, 'v1');
    assert.equal(reads, 1);
    version = 'a:1:0:0';
    assert.equal((await scene()).elements[0].label, 'v2');
    assert.equal(reads, 2);
  });

  test('re-reads when the page has no observer yet (new document)', async () => {
    let reads = 0;
    const evaluate = async (src) => {
      if (src === VERSION_SCRIPT) return null;
      reads++;
      return { version: 'x:0:0:0', elements: [] };
    };
    const scene = createElementCache(evaluate);
    await scene();
    await scene();
    assert.equal(reads, 2);
  });
});

test('a missing Playwright gives install instructions', () => {
  const missing = () => { throw Object.assign(new Error("Cannot find module 'playwright'"), { code: 'MODULE_NOT_FOUND' }); };
  assert.throws(() => loadPlaywright(missing), /Playwright is not installed.*npm install playwright.*playwright install chromium/s);
});

test('a missing chromedriver names the fetch script', async () => {
  await assert.rejects(createSeleniumExecutor({ chromedriverPath: '/nonexistent/chromedriver' }), /fetch-chromedriver\.sh/);
});

/**
 * The same behavior checks for every browser executor.
 * @param {string} name
 * @param {() => Promise<string|null>} prepare  Returns a skip reason, or null when the executor can run.
 * @param {() => Promise<object>} make
 */
function executorSuite(name, prepare, make) {
  describe(`${name} executor`, () => {
    let site;
    let ex;
    let skipReason = null;
    const page = (fn) => ex.evaluate(fn.toString());

    before(async () => {
      site = await startTestSite();
      skipReason = await prepare();
      if (!skipReason) ex = await make();
    });
    after(async () => {
      await ex?.close();
      await site?.close();
    });

    /** Define a test that skips with the reason when the executor is unavailable. */
    const it = (title, fn) => test(title, async (t) => {
      if (skipReason) { t.skip(skipReason); return; }
      await fn(t);
    });

    it('has a 1280x800 screen, browser tools, and a viewport screenshot', async () => {
      assert.deepEqual(ex.screen, { width: 1280, height: 800 });
      assert.deepEqual(ex.tools.map((t) => t.name).sort(), ['go_back', 'navigate']);
      const shot = await ex.screenshot();
      assert.deepEqual(pngSize(shot.png), { width: 1280, height: 800 });
      assert.equal(shot.width, 1280);
      assert.equal(shot.height, 800);
    });

    it('navigate loads the page', async () => {
      const r = await ex.perform({ id: '1', name: 'navigate', input: { url: `${site.url}/` } });
      assert.match(r.text, /Skydive test site/);
      assert.equal(await page(() => document.querySelector('h1').textContent), 'Skydive test site');
    });

    it('annotate lists the Search input and the Submit button inside the viewport', async () => {
      const ann = await ex.annotate(Buffer.alloc(0), { forModel: true });
      const search = ann.elements.find((e) => e.label === 'Search');
      const submit = ann.elements.find((e) => e.label === 'Submit');
      assert.ok(search, 'Search input listed');
      assert.ok(submit, 'Submit button listed');
      assert.equal(search.kind, 'input');
      assert.equal(submit.kind, 'button');
      for (const e of [search, submit]) {
        const [x0, y0, x1, y1] = e.box;
        assert.ok(x0 >= 0 && y0 >= 0 && x1 <= 1280 && y1 <= 800 && x0 < x1 && y0 < y1, `box ${e.box}`);
        assert.ok(e.center[0] > x0 && e.center[0] < x1 && e.center[1] > y0 && e.center[1] < y1);
      }
      assert.deepEqual(ann.elements.map((e) => e.id), ann.elements.map((_, i) => i + 1));
      assert.match(ann.note, /^Detected elements:\n/);
      assert.ok(ann.note.includes(`[${search.id}] input "Search" @ (${search.center[0]},${search.center[1]})`), ann.note);
    });

    it('click, type and click Submit writes the text into #out', async () => {
      const { elements } = await ex.annotate(Buffer.alloc(0), { forModel: true });
      const search = elements.find((e) => e.label === 'Search');
      const submit = elements.find((e) => e.label === 'Submit');
      assert.equal((await ex.perform({ id: '1', name: 'left_click', input: { coordinate: search.center } })).text, 'OK');
      assert.equal((await ex.perform({ id: '2', name: 'type', input: { text: 'hello' } })).text, 'OK');
      assert.equal((await ex.perform({ id: '3', name: 'left_click', input: { coordinate: submit.center } })).text, 'OK');
      assert.equal(await page(() => document.querySelector('#out').textContent), 'hello');
      const pos = await ex.perform({ id: '4', name: 'cursor_position', input: {} });
      assert.equal(pos.text, `X=${submit.center[0]}, Y=${submit.center[1]}`);
    });

    it('key ctrl+a then BackSpace clears the input', async () => {
      const { elements } = await ex.annotate(Buffer.alloc(0), { forModel: true });
      const search = elements.find((e) => e.label === 'Search');
      await ex.perform({ id: '1', name: 'left_click', input: { coordinate: search.center } });
      assert.equal(await page(() => document.querySelector('#q').value), 'hello');
      await ex.perform({ id: '2', name: 'key', input: { text: 'ctrl+a' } });
      await ex.perform({ id: '3', name: 'key', input: { text: 'BackSpace' } });
      assert.equal(await page(() => document.querySelector('#q').value), '');
    });

    it('long text is typed completely in chunks', async () => {
      const text = 'abcdefghij'.repeat(12);
      await ex.perform({ id: '1', name: 'type', input: { text } });
      assert.equal(await page(() => document.querySelector('#q').value), text);
      await ex.perform({ id: '2', name: 'key', input: { text: 'ctrl+a BackSpace' } });
      assert.equal(await page(() => document.querySelector('#q').value), '');
    });

    it('zoom returns an image of the region', async () => {
      const r = await ex.perform({ id: '1', name: 'zoom', input: { region: [100, 50, 420, 250] } });
      assert.deepEqual(pngSize(r.png), { width: 320, height: 200 });
    });

    it('zoom regions are viewport coordinates, also when the page is scrolled', async () => {
      const region = [0, 50, 100, 150];
      // A red square covering the region: first fixed at the top of the viewport, then placed
      // in the document so that it shows at the same viewport spot after scrolling down 900 px.
      await page(() => {
        const d = document.createElement('div');
        d.id = 'red';
        d.style.cssText = 'position:fixed;left:0;top:0;width:200px;height:200px;background:#f00;z-index:9';
        document.body.append(d);
        window.scrollTo(0, 0);
      });
      const atTop = await ex.perform({ id: '1', name: 'zoom', input: { region } });
      await page(() => {
        document.querySelector('#red').style.position = 'absolute';
        document.querySelector('#red').style.top = '900px';
        window.scrollTo(0, 900);
      });
      assert.equal(await page(() => window.scrollY), 900);
      const scrolled = await ex.perform({ id: '2', name: 'zoom', input: { region } });
      assert.ok(scrolled.png.equals(atTop.png), 'the scrolled zoom shows the red square too');
      await page(() => { document.querySelector('#red').remove(); window.scrollTo(0, 0); });
    });

    it('scroll moves scrollY', async () => {
      assert.equal(await page(() => window.scrollY), 0);
      const r = await ex.perform({ id: '1', name: 'scroll', input: { coordinate: [640, 400], scroll_direction: 'down', scroll_amount: 3 } });
      assert.equal(r.text, 'OK');
      assert.ok(await until(() => page(() => window.scrollY > 0)), 'scrollY moved');
      await ex.perform({ id: '2', name: 'scroll', input: { coordinate: [640, 400], scroll_direction: 'up', scroll_amount: 10 } });
      assert.ok(await until(() => page(() => window.scrollY === 0)), 'scrolled back');
    });

    it('the element cache does not re-run the script until the DOM changes', async () => {
      let reads = 0;
      const scene = createElementCache(async (src) => {
        if (src === ELEMENTS_SCRIPT) reads++;
        return ex.evaluate(src);
      });
      const first = await scene();
      await scene();
      assert.equal(reads, 1);
      await page(() => { document.querySelector('#out').textContent = 'changed'; });
      const second = await scene();
      assert.equal(reads, 2);
      assert.notEqual(second.version, first.version);
    });

    it('navigate rejects non-http URLs', async () => {
      await assert.rejects(ex.perform({ id: '1', name: 'navigate', input: { url: 'file:///etc/passwd' } }), /http/);
      await assert.rejects(ex.perform({ id: '2', name: 'navigate', input: { url: 'javascript:alert(1)' } }), /http/);
      await assert.rejects(ex.perform({ id: '3', name: 'navigate', input: { url: 'not a url' } }), /URL/);
      assert.equal(await page(() => location.pathname), '/');
    });

    it('a link click navigates and go_back returns', async () => {
      const { elements } = await ex.annotate(Buffer.alloc(0), { forModel: true });
      const link = elements.find((e) => e.label === 'Second page');
      assert.equal(link?.kind, 'a');
      await ex.perform({ id: '1', name: 'left_click', input: { coordinate: link.center } });
      assert.ok(await until(() => page(() => location.pathname === '/second')), 'on /second');
      const r = await ex.perform({ id: '2', name: 'go_back', input: {} });
      assert.match(r.text, /Skydive test site/);
      assert.equal(await page(() => location.pathname), '/');
      const ann = await ex.annotate(Buffer.alloc(0), { forModel: true });
      assert.ok(ann.elements.some((e) => e.label === 'Search'), 'element list refreshed after navigation');
    });

    it('annotate right after a click that navigates does not fail', async () => {
      for (let i = 0; i < 5; i++) {
        const { elements } = await ex.annotate(Buffer.alloc(0), { forModel: true });
        const link = elements.find((e) => e.label === 'Second page');
        await ex.perform({ id: '1', name: 'left_click', input: { coordinate: link.center } });
        await ex.annotate(Buffer.alloc(0), { forModel: true });
        await ex.perform({ id: '2', name: 'go_back', input: {} });
      }
    });

    it('an abort during wait 30 rejects within 1 s', async () => {
      const ac = new AbortController();
      const t0 = Date.now();
      setTimeout(() => ac.abort(), 100);
      await assert.rejects(ex.perform({ id: '1', name: 'wait', input: { duration: 30 } }, { signal: ac.signal }), /stopped/);
      assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
    });

    it('an abort during hold_key rejects and releases the key', async () => {
      const ac = new AbortController();
      const t0 = Date.now();
      setTimeout(() => ac.abort(), 100);
      await assert.rejects(ex.perform({ id: '1', name: 'hold_key', input: { text: 'shift', duration: 30 } }, { signal: ac.signal }), /stopped/);
      assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
      const { elements } = await ex.annotate(Buffer.alloc(0), { forModel: true });
      await ex.perform({ id: '2', name: 'left_click', input: { coordinate: elements.find((e) => e.label === 'Search').center } });
      await ex.perform({ id: '3', name: 'key', input: { text: 'ctrl+a BackSpace' } });
      await ex.perform({ id: '4', name: 'type', input: { text: 'ab' } });
      assert.equal(await page(() => document.querySelector('#q').value), 'ab', 'shift is no longer held');
    });

    it('an aborted signal stops typing before the next chunk', async () => {
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(ex.perform({ id: '1', name: 'type', input: { text: 'x'.repeat(200) } }, { signal: ac.signal }), /stopped/);
    });

    it('unknown actions are errors', async () => {
      await assert.rejects(ex.perform({ id: '1', name: 'rm_rf', input: {} }), /unsupported action/);
    });
  });
}

executorSuite('Playwright', async () => null, () => createPlaywrightExecutor());

let chromedriverPath;
executorSuite(
  'Selenium',
  async () => {
    try {
      const { stdout } = await run('bash', [FETCH_CHROMEDRIVER], { timeout: 120_000 });
      chromedriverPath = stdout.trim().split('\n').pop();
      return null;
    } catch (err) {
      return `chromedriver unavailable: ${(err.stderr || err.message).toString().trim().split('\n').pop()}`;
    }
  },
  () => createSeleniumExecutor({ chromedriverPath }),
);
