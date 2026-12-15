import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createScreenWatcher } from '../src/watcher.js';

const SIZE = 64 * 40;
const frame = (v) => new Uint8Array(SIZE).fill(v);

/** A fake capture that plays `values` (one thumbnail value per frame), then repeats the last one. */
function fakeCapture(values) {
  const queue = [...values];
  let last = queue[0];
  const capture = async () => {
    capture.count++;
    if (queue.length) last = queue.shift();
    return { png: Buffer.from(`frame-${capture.count}`), thumb: frame(last) };
  };
  capture.count = 0;
  return capture;
}

async function until(cond, ms = 2000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('condition not met in time');
    await sleep(2);
  }
}

test('settle resolves after the given number of unchanged frames', async () => {
  const capture = fakeCapture([0, 100, 200, 200, 200, 200, 200]);
  const w = createScreenWatcher({ capture, minMs: 5, maxMs: 20 });
  w.start();
  try {
    const out = await w.settle({ stableFrames: 2, timeoutMs: 2000 });
    assert.equal(out.settled, true);
    // Frames: 0 (first), 100, 200 changed; then 200, 200 unchanged → settled at the 5th capture.
    assert.equal(capture.count, 5);
    assert.equal(w.latest().thumb[0], 200);
  } finally {
    w.stop();
  }
});

test('settle times out on a screen that never stops changing, without throwing', async () => {
  let n = 0;
  const capture = async () => ({ png: Buffer.from([n]), thumb: frame((n++ % 2) * 200) });
  const w = createScreenWatcher({ capture, minMs: 5, maxMs: 20 });
  w.start();
  try {
    const t0 = Date.now();
    const out = await w.settle({ timeoutMs: 120 });
    const elapsed = Date.now() - t0;
    assert.equal(out.settled, false);
    assert.ok(elapsed >= 110 && elapsed < 1000, `elapsed ${elapsed} ms`);
    assert.ok(n > 3, `captured ${n} frames`);
  } finally {
    w.stop();
  }
});

test('settle on a stopped watcher polls only while settling', async () => {
  const capture = fakeCapture([7]);
  const w = createScreenWatcher({ capture, minMs: 5, maxMs: 20 });
  const out = await w.settle({ stableFrames: 2, timeoutMs: 2000 });
  assert.equal(out.settled, true);
  const after = capture.count;
  await sleep(60);
  assert.equal(capture.count, after, 'no captures after settle on a stopped watcher');
});

test('settle rejects when its signal aborts', async () => {
  let n = 0;
  const capture = async () => ({ png: Buffer.from([n]), thumb: frame((n++ % 2) * 200) });
  const w = createScreenWatcher({ capture, minMs: 5, maxMs: 20 });
  const c = new AbortController();
  setTimeout(() => c.abort(), 30);
  await assert.rejects(w.settle({ timeoutMs: 5000, signal: c.signal }), { name: 'AbortError' });
  w.stop();
});

test('only the newest frame is kept and handed to a busy onFrame', async () => {
  const capture = fakeCapture([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  let release;
  const gate = new Promise((r) => { release = r; });
  const seen = [];
  const w = createScreenWatcher({
    capture, minMs: 5, maxMs: 5,
    onFrame: async (f) => { seen.push(f.thumb[0]); if (seen.length === 1) await gate; },
  });
  w.start();
  try {
    await until(() => capture.count >= 5);
    w.stop();
    await sleep(20);
    const newest = w.latest().thumb[0];
    assert.equal(newest, capture.count);
    release();
    await until(() => seen.length >= 2);
    await sleep(20);
    // Frames 2..newest-1 arrived while onFrame was busy and were dropped.
    assert.deepEqual(seen, [1, newest]);
  } finally {
    w.stop();
  }
});

test('the interval doubles while idle and halves on change, within bounds', async () => {
  const capture = fakeCapture([0, 0, 0, 0, 0, 0, 90, 180, 90, 180, 90]);
  const intervals = [];
  const w = createScreenWatcher({ capture, minMs: 5, maxMs: 40, onFrame: () => { intervals.push(w.currentInterval()); } });
  assert.equal(w.currentInterval(), 5);
  w.start();
  try {
    await until(() => intervals.length >= 11);
  } finally {
    w.stop();
  }
  // first frame counts as a change; five idle frames double up to the cap; five changes halve down to the floor.
  assert.deepEqual(intervals.slice(0, 11), [5, 10, 20, 40, 40, 40, 20, 10, 5, 5, 5]);
});

test('stop ends polling and a failing capture does not stop the watcher', async () => {
  let n = 0;
  const capture = async () => {
    n++;
    if (n === 2) throw new Error('capture failed');
    return { png: Buffer.from([n]), thumb: frame(0) };
  };
  const w = createScreenWatcher({ capture, minMs: 5, maxMs: 5 });
  w.start();
  await until(() => n >= 4);
  w.stop();
  const stoppedAt = n;
  await sleep(40);
  assert.ok(n <= stoppedAt + 1, `captured ${n - stoppedAt} frames after stop`);
  assert.ok(w.latest());
});
