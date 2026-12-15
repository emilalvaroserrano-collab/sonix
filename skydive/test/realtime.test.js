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
    async frame() { exec.frames++; return { png: PNG, thumb: pixels.slice() }; },
    async screenshot() { return { png: PNG, ...screen }; },
    async perform(call) { exec.performed.push(call.name); return call.name === 'screenshot' ? { png: PNG } : { text: 'OK' }; },
  };
  return exec;
}

test('isStale is false until the screen changes after the model last looked', async () => {
  const desktop = fakeDesktop();
  const rt = createDesktopRealtime({ executor: desktop });
  await rt.executor.screenshot(); // the model's first observation
  assert.equal(await rt.isStale({}), false);
  desktop.paint(0.5);
  assert.equal(await rt.isStale({}), true);
  await rt.executor.perform({ id: 's', name: 'screenshot', input: {} }); // the model looks again
  assert.equal(await rt.isStale({}), false);
  rt.close();
});

test('a change smaller than the stale fraction (a blinking caret) is not stale', async () => {
  const desktop = fakeDesktop();
  const rt = createDesktopRealtime({ executor: desktop });
  await rt.executor.screenshot();
  desktop.paint(STALE_FRACTION / 4);
  assert.equal(await rt.isStale({}), false);
  rt.close();
});

test('non-screenshot actions pass through and do not reset what the model saw', async () => {
  const desktop = fakeDesktop();
  const rt = createDesktopRealtime({ executor: desktop });
  await rt.executor.screenshot();
  desktop.paint(0.5);
  await rt.executor.perform({ id: 'c', name: 'left_click', input: { coordinate: [1, 1] } });
  assert.deepEqual(desktop.performed, ['left_click']);
  assert.equal(await rt.isStale({}), true);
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
