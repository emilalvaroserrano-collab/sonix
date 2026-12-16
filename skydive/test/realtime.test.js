import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDesktopRealtime, STALE_FRACTION } from '../src/realtime.js';
import { THUMB_W, THUMB_H } from '../src/frames.js';

const screen = { width: 1280, height: 800 };
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

/** A desktop executor whose screen is a mutable thumbnail; `frames` counts captures. */
function fakeDesktop() {
  const pixels = new Uint8Array(THUMB_W * THUMB_H);
  const exec = {
    screen,
    frames: 0,
    performed: [],
    paint(fraction) { const n = Math.round(pixels.length * fraction); for (let i = 0; i < n; i++) pixels[i] = (pixels[i] + 100) % 256; },
    async frame() { exec.frames++; return { png: Buffer.from(pixels), thumb: pixels.slice() }; },
    async screenshot() { return { png: PNG, ...screen }; },
    async perform(call) { exec.performed.push(call.name); return call.name === 'screenshot' ? { png: PNG } : { text: 'OK' }; },
  };
  return exec;
}

test('isStale is false until the screen changes after the model last looked', async () => {
  const desktop = fakeDesktop();
  const rt = createDesktopRealtime({ executor: desktop });
  let seen = (await rt.executor.screenshot()).png; // the model's first observation
  assert.equal(await rt.isStale({ seen }), false);
  desktop.paint(0.5);
  assert.equal(await rt.isStale({ seen }), true);
  seen = (await rt.executor.perform({ id: 's', name: 'screenshot', input: {} })).png; // the model looks again
  assert.equal(await rt.isStale({ seen }), false);
  rt.close();
});

test('a change smaller than the stale fraction (a blinking caret) is not stale', async () => {
  const desktop = fakeDesktop();
  const rt = createDesktopRealtime({ executor: desktop });
  const seen = (await rt.executor.screenshot()).png;
  desktop.paint(STALE_FRACTION / 4);
  assert.equal(await rt.isStale({ seen }), false);
  rt.close();
});

test('non-screenshot actions pass through and do not reset what the model saw', async () => {
  const desktop = fakeDesktop();
  const rt = createDesktopRealtime({ executor: desktop });
  const seen = (await rt.executor.screenshot()).png;
  desktop.paint(0.5);
  await rt.executor.perform({ id: 'c', name: 'left_click', input: { coordinate: [1, 1] } });
  assert.deepEqual(desktop.performed, ['left_click']);
  assert.equal(await rt.isStale({ seen }), true);
  rt.close();
});

test('settle resolves once the screen holds still', async () => {
  const desktop = fakeDesktop();
  const rt = createDesktopRealtime({ executor: desktop, minMs: 5, maxMs: 20 });
  const out = await rt.settle({ signal: new AbortController().signal });
  assert.equal(out.settled, true);
  assert.ok(desktop.frames >= 2);
  rt.close();
});

test('an executor without frame() gets no real-time options', () => {
  const rt = createDesktopRealtime({ executor: { screen, screenshot: async () => ({}), perform: async () => ({}) } });
  assert.equal(rt, null);
});

test('isStale compares against the frame the caller says the model saw', async () => {
  const pixels = new Uint8Array(THUMB_W * THUMB_H);
  let n = 0;
  const desktop = {
    screen,
    async frame() { n++; return { png: Buffer.from(`frame-${n}-${pixels[0]}`), thumb: pixels.slice() }; },
    async screenshot() { return { png: PNG, ...screen }; },
    async perform() { return { text: 'OK' }; },
  };
  const rt = createDesktopRealtime({ executor: desktop });
  const seen = (await rt.executor.screenshot()).png; // what the model saw
  pixels.fill(200); // the model's click changed the screen
  await rt.executor.screenshot(); // a verify shot the model is not sent
  assert.equal(await rt.isStale({ seen }), true);
  const unknown = Buffer.from('never captured');
  assert.equal(await rt.isStale({ seen: unknown }), false);
  rt.close();
});

test('wired into the loop: a second click after a screen-changing click, with no screenshot between, is stale', async () => {
  const { runAgent, STALE } = await import('../src/loop.js');
  const { createScriptedProvider } = await import('../src/providers/scripted.js');
  const desktop = fakeDesktop();
  desktop.perform = async (call) => {
    desktop.performed.push(call.name);
    if (call.name === 'left_click') desktop.paint(0.5); // the click opens a new page
    return { text: 'OK' };
  };
  const rt = createDesktopRealtime({ executor: desktop, minMs: 1, maxMs: 2, settleTimeoutMs: 20 });
  const provider = createScriptedProvider([
    { calls: [{ id: 'c1', name: 'left_click', input: { coordinate: [5, 5] } }], text: '', done: false },
    { calls: [{ id: 'c2', name: 'left_click', input: { coordinate: [9, 9] } }], text: '', done: false },
    { calls: [], text: '', done: true },
  ]);
  const events = [];
  await runAgent({
    instruction: 'x', provider, executor: rt.executor, emit: (e) => events.push(e),
    signal: new AbortController().signal, requestApproval: async () => true,
    settle: rt.settle, isStale: rt.isStale,
  });
  rt.close();
  assert.deepEqual(desktop.performed, ['left_click']);
  assert.equal(provider.received[1][0].text, STALE);
  assert.equal(events.filter((e) => e.type === 'stale').length, 1);
});
