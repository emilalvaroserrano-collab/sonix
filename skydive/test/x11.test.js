import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createX11Executor } from '../src/executors/x11.js';
import { startInjector } from '../src/executors/xinject.js';

function have(bin) {
  try { execFileSync('which', [bin], { stdio: 'ignore' }); return true; } catch { return false; }
}
// xdotool is only a test oracle (pointer location); input goes through skydive's XTEST injector.
const missing = ['Xvfb', 'xdotool', 'import', 'convert', 'display', 'python3'].filter((b) => !have(b));
const skip = missing.length ? `missing ${missing.join(', ')}` : false;

async function startXvfb(display, geometry, extra = []) {
  const proc = spawn('Xvfb', [display, '-screen', '0', geometry, '-nolisten', 'tcp', ...extra], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try {
      execFileSync('xdotool', ['getdisplaygeometry'], { env: { ...process.env, DISPLAY: display }, stdio: 'ignore' });
      return proc;
    } catch { await sleep(100); }
  }
  proc.kill();
  throw new Error(`Xvfb ${display} did not start`);
}

function mouse(display) {
  const out = execFileSync('xdotool', ['getmouselocation', '--shell'], { env: { ...process.env, DISPLAY: display } }).toString();
  const x = Number(/X=(\d+)/.exec(out)[1]);
  const y = Number(/Y=(\d+)/.exec(out)[1]);
  return { x, y };
}

function pngSize(buf) {
  assert.equal(buf.subarray(1, 4).toString(), 'PNG');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

describe('X11 executor on a 1280x800 Xvfb', { skip }, () => {
  const display = ':98';
  let xvfb;
  let ex;
  before(async () => {
    xvfb = await startXvfb(display, '1280x800x24');
    ex = await createX11Executor({ display });
  });
  after(() => { ex?.close(); xvfb?.kill(); });

  test('reports the screen size', () => {
    assert.deepEqual(ex.screen, { width: 1280, height: 800 });
  });

  test('left_click moves the pointer to the coordinate', async () => {
    const r = await ex.perform({ id: '1', name: 'left_click', input: { coordinate: [400, 300] } });
    assert.equal(r.text, 'OK');
    assert.deepEqual(mouse(display), { x: 400, y: 300 });
  });

  test('cursor_position reports the pointer after mouse_move', async () => {
    await ex.perform({ id: '2', name: 'mouse_move', input: { coordinate: [123, 456] } });
    const r = await ex.perform({ id: '3', name: 'cursor_position', input: {} });
    assert.equal(r.text, 'X=123, Y=456');
  });

  test('screenshot returns a PNG the size of the screen', async () => {
    const shot = await ex.screenshot();
    assert.deepEqual(pngSize(shot.png), { width: 1280, height: 800 });
    assert.equal(shot.width, 1280);
  });

  test('screenshot member returns png', async () => {
    const r = await ex.perform({ id: '4', name: 'screenshot', input: {} });
    assert.deepEqual(pngSize(r.png), { width: 1280, height: 800 });
  });

  test('zoom returns a PNG of the region', async () => {
    const r = await ex.perform({ id: '5', name: 'zoom', input: { region: [0, 0, 200, 100] } });
    assert.deepEqual(pngSize(r.png), { width: 200, height: 100 });
  });

  test('key and type succeed', async () => {
    assert.equal((await ex.perform({ id: '6', name: 'key', input: { text: 'ctrl+s' } })).text, 'OK');
    assert.equal((await ex.perform({ id: '7', name: 'type', input: { text: 'hi' } })).text, 'OK');
  });

  test('left_click_drag ends at the target', async () => {
    await ex.perform({ id: '8', name: 'left_click_drag', input: { start_coordinate: [10, 10], coordinate: [600, 500] } });
    assert.deepEqual(mouse(display), { x: 600, y: 500 });
  });

  test('scroll with coordinate moves there first', async () => {
    await ex.perform({ id: '9', name: 'scroll', input: { coordinate: [50, 60], scroll_direction: 'down', scroll_amount: 2 } });
    assert.deepEqual(mouse(display), { x: 50, y: 60 });
  });

  test('typed text and keys reach a real application', { skip: have('xterm') ? false : 'xterm missing' }, async () => {
    const out = path.join(mkdtempSync(path.join(tmpdir(), 'skydive-')), 'typed.txt');
    const term = spawn('xterm', ['-geometry', '80x10+0+0', '-u8', '-e', 'sh', '-c', `cat > '${out}'`], {
      env: { ...process.env, DISPLAY: display, LC_ALL: 'C.UTF-8' }, stdio: 'ignore',
    });
    try {
      await sleep(1500);
      await ex.perform({ id: 't0', name: 'left_click', input: { coordinate: [100, 50] } });
      await ex.perform({ id: 't1', name: 'type', input: { text: 'Hello World! a_b-c café' } });
      await ex.perform({ id: 't2', name: 'key', input: { text: 'Return' } });
      await ex.perform({ id: 't3', name: 'type', input: { text: 'x' } });
      await ex.perform({ id: 't4', name: 'key', input: { text: 'BackSpace' } });
      await ex.perform({ id: 't5', name: 'type', input: { text: 'second' } });
      await ex.perform({ id: 't6', name: 'key', input: { text: 'Return', repeat: 1 } });
      await sleep(500);
      assert.equal(readFileSync(out, 'utf8'), 'Hello World! a_b-c café\nsecond\n');
    } finally {
      term.kill();
    }
  });

  test('wait is cut short by the abort signal', async () => {
    const c = new AbortController();
    setTimeout(() => c.abort(), 100);
    const t0 = Date.now();
    await assert.rejects(ex.perform({ id: 'w', name: 'wait', input: { duration: 30 } }, { signal: c.signal }), /stopped/);
    assert.ok(Date.now() - t0 < 1000);
  });

  test('a long type stops between chunks when aborted', { skip: have('xterm') ? false : 'xterm missing' }, async () => {
    const out = path.join(mkdtempSync(path.join(tmpdir(), 'skydive-')), 'abort.txt');
    const term = spawn('xterm', ['-geometry', '80x10+0+0', '-u8', '-e', 'sh', '-c', `cat > '${out}'`], {
      env: { ...process.env, DISPLAY: display, LC_ALL: 'C.UTF-8' }, stdio: 'ignore',
    });
    try {
      await sleep(1500);
      await ex.perform({ id: 'a0', name: 'left_click', input: { coordinate: [100, 50] } });
      const c = new AbortController();
      setTimeout(() => c.abort(), 300);
      await assert.rejects(ex.perform({ id: 'a1', name: 'type', input: { text: 'a'.repeat(600) } }, { signal: c.signal }), /stopped/);
      await ex.perform({ id: 'a2', name: 'key', input: { text: 'Return' } });
      await sleep(500);
      const typed = readFileSync(out, 'utf8').trim().length;
      assert.ok(typed > 0 && typed < 200, `typed ${typed} of 600`);
    } finally {
      term.kill();
    }
  });

  test('unknown member rejects', async () => {
    await assert.rejects(ex.perform({ id: '10', name: 'self_destruct', input: {} }), /unsupported/);
  });
});

describe('X11 executor on a 3840x2160 Xvfb (downscaled)', { skip }, () => {
  const display = ':97';
  let xvfb;
  let ex;
  before(async () => {
    xvfb = await startXvfb(display, '3840x2160x24');
    ex = await createX11Executor({ display });
  });
  after(() => { ex?.close(); xvfb?.kill(); });

  test('screen is reported in model space within limits', () => {
    assert.ok(Math.max(ex.screen.width, ex.screen.height) <= 2576);
    assert.ok(ex.screen.width < 3840);
  });

  test('screenshot is downscaled to the model-space size', async () => {
    const shot = await ex.screenshot();
    assert.deepEqual(pngSize(shot.png), ex.screen);
  });

  test('a click at the model-space midpoint lands at the real midpoint', async () => {
    const mx = Math.round(ex.screen.width / 2);
    const my = Math.round(ex.screen.height / 2);
    await ex.perform({ id: '1', name: 'left_click', input: { coordinate: [mx, my] } });
    const m = mouse(display);
    assert.ok(Math.abs(m.x - 1920) <= 2, `x=${m.x}`);
    assert.ok(Math.abs(m.y - 1080) <= 2, `y=${m.y}`);
  });

  test('cursor_position is reported in model space', async () => {
    await ex.perform({ id: '2', name: 'mouse_move', input: { coordinate: [100, 100] } });
    const r = await ex.perform({ id: '3', name: 'cursor_position', input: {} });
    const [, x, y] = /X=(\d+), Y=(\d+)/.exec(r.text).map(Number);
    assert.ok(Math.abs(x - 100) <= 1 && Math.abs(y - 100) <= 1, r.text);
  });
});

/** Decode any PNG to packed 8-bit RGB with ImageMagick (an independent decoder). */
function decodeRgb(png) {
  return execFileSync('convert', ['png:-', '-depth', '8', 'rgb:-'], { input: png, maxBuffer: 256 * 1024 * 1024 });
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** Paint a static, non-uniform picture (gradient plus text) on the root window. */
async function paintRoot(display, geometry, dir) {
  const bg = path.join(dir, 'bg.png');
  execFileSync('convert', ['-size', geometry, 'gradient:red-blue', '-fill', 'white', '-pointsize', '48',
    '-annotate', '+40+120', 'Sonix Skydive SHM', '-fill', 'yellow', '-draw', 'rectangle 300,300 340,333', bg]);
  // `display -window root` sets the root background and exits (with status 1 here); with stdout
  // on /dev/null it hangs, so its output is piped and discarded.
  spawnSync('display', ['-window', 'root', bg], { env: { ...process.env, DISPLAY: display }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
  await sleep(100);
}

describe('X11 shared-memory capture on a 1280x800 Xvfb', { skip }, () => {
  const display = ':94';
  let xvfb;
  let shm;
  let imp;
  before(async () => {
    xvfb = await startXvfb(display, '1280x800x24');
    await paintRoot(display, '1280x800', mkdtempSync(path.join(tmpdir(), 'skydive-')));
    shm = await createX11Executor({ display });
    imp = await createX11Executor({ display, shm: false });
  });
  after(() => { shm?.close(); imp?.close(); xvfb?.kill(); });

  test('the injector capture op writes BGRX through MIT-SHM', async () => {
    const inj = await startInjector({ display });
    try {
      const c = await inj.request('capture');
      assert.equal(c.shm, true);
      assert.deepEqual([c.w, c.h, c.stride], [1280, 800, 1280 * 4]);
      assert.match(c.path, /skydive-\d+\.raw$/);
      assert.equal(readFileSync(c.path).length, 1280 * 4 * 800);
    } finally {
      inj.close();
    }
  });

  test('the executor uses SHM by default and import when asked', () => {
    assert.equal(shm.captureMode, 'shm');
    assert.equal(imp.captureMode, 'import');
  });

  test('the SHM screenshot has the screen size and matches import pixel for pixel', async () => {
    const a = await shm.screenshot();
    const b = await imp.screenshot();
    assert.deepEqual(pngSize(a.png), { width: 1280, height: 800 });
    assert.deepEqual(pngSize(b.png), { width: 1280, height: 800 });
    assert.deepEqual([a.width, a.height], [b.width, b.height]);
    const pa = decodeRgb(a.png);
    const pb = decodeRgb(b.png);
    assert.equal(pa.length, 1280 * 800 * 3);
    assert.ok(new Set(pa).size > 10, 'the painted root is not uniform');
    assert.ok(pa.equals(pb), 'SHM and import frames differ');
  });

  test('an SHM zoom matches an import zoom pixel for pixel', async () => {
    const region = [280, 280, 520, 400];
    const a = (await shm.perform({ id: 'z1', name: 'zoom', input: { region } })).png;
    const b = (await imp.perform({ id: 'z2', name: 'zoom', input: { region } })).png;
    assert.deepEqual(pngSize(a), { width: 240, height: 120 });
    assert.ok(decodeRgb(a).equals(decodeRgb(b)));
  });

  test('frame() returns the screenshot PNG with a 64x40 thumbnail in both modes', async () => {
    for (const ex of [shm, imp]) {
      const f = await ex.frame();
      assert.deepEqual(pngSize(f.png), { width: 1280, height: 800 });
      assert.ok(f.thumb instanceof Uint8Array);
      assert.equal(f.thumb.length, 64 * 40);
    }
    const [fa, fb] = [await shm.frame(), await imp.frame()];
    assert.deepEqual([...fa.thumb], [...fb.thumb]);
  });

  test('concurrent SHM screenshots are not torn', async () => {
    const ref = decodeRgb((await imp.screenshot()).png);
    const shots = await Promise.all(Array.from({ length: 6 }, () => shm.screenshot()));
    for (const s of shots) assert.ok(decodeRgb(s.png).equals(ref));
  });

  test('capture timings: SHM vs import (informational)', async (t) => {
    const time = async (ex, n = 10) => {
      const ms = [];
      for (let i = 0; i < n; i++) {
        const t0 = process.hrtime.bigint();
        await ex.screenshot();
        ms.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
      return median(ms);
    };
    const s = await time(shm);
    const i = await time(imp);
    const line = `screenshot 1280x800 median of 10: shm ${s.toFixed(1)} ms, import ${i.toFixed(1)} ms`;
    t.diagnostic(line);
  });

  test('close removes the shared capture file', async () => {
    const ex = await createX11Executor({ display });
    const file = ex.capturePath;
    assert.ok(file && existsSync(file));
    ex.close();
    await sleep(200);
    assert.equal(existsSync(file), false);
  });
});

describe('X11 shared-memory capture on a 3840x2160 Xvfb (downscaled)', { skip }, () => {
  const display = ':95';
  let xvfb;
  let shm;
  let imp;
  before(async () => {
    xvfb = await startXvfb(display, '3840x2160x24');
    await paintRoot(display, '3840x2160', mkdtempSync(path.join(tmpdir(), 'skydive-')));
    shm = await createX11Executor({ display });
    imp = await createX11Executor({ display, shm: false });
  });
  after(() => { shm?.close(); imp?.close(); xvfb?.kill(); });

  test('SHM and import screenshots have the same model-space size', async () => {
    assert.equal(shm.captureMode, 'shm');
    const a = await shm.screenshot();
    const b = await imp.screenshot();
    assert.deepEqual(pngSize(a.png), shm.screen);
    assert.deepEqual(pngSize(b.png), pngSize(a.png));
  });

  test('capture timings at 4K: SHM vs import (informational)', async (t) => {
    const time = async (ex, n = 3) => {
      const ms = [];
      for (let i = 0; i < n; i++) {
        const t0 = process.hrtime.bigint();
        await ex.screenshot();
        ms.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
      return median(ms);
    };
    const s = await time(shm);
    const i = await time(imp);
    const line = `screenshot 3840x2160 -> ${shm.screen.width}x${shm.screen.height} median of 3: shm ${s.toFixed(1)} ms, import ${i.toFixed(1)} ms`;
    t.diagnostic(line);
  });
});

describe('X11 capture on an Xvfb without MIT-SHM (import fallback)', { skip }, () => {
  const display = ':93';
  let xvfb;
  let ex;
  before(async () => {
    xvfb = await startXvfb(display, '640x400x24', ['-extension', 'MIT-SHM']);
    await paintRoot(display, '640x400', mkdtempSync(path.join(tmpdir(), 'skydive-')));
    ex = await createX11Executor({ display });
  });
  after(() => { ex?.close(); xvfb?.kill(); });

  test('the capture op reports shm:false and the executor uses import', async () => {
    const inj = await startInjector({ display });
    try {
      assert.deepEqual(await inj.request('capture'), { shm: false });
    } finally {
      inj.close();
    }
    assert.equal(ex.captureMode, 'import');
    assert.equal(ex.capturePath, null);
  });

  test('screenshot, zoom and frame still work', async () => {
    assert.deepEqual(pngSize((await ex.screenshot()).png), { width: 640, height: 400 });
    assert.deepEqual(pngSize((await ex.perform({ id: 'z', name: 'zoom', input: { region: [10, 10, 110, 60] } })).png), { width: 100, height: 50 });
    const f = await ex.frame();
    assert.deepEqual(pngSize(f.png), { width: 640, height: 400 });
    assert.equal(f.thumb.length, 64 * 40);
  });
});
