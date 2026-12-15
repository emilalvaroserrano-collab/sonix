import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scaleFor } from '../src/executors/scale.js';

const tokens = (w, h) => Math.ceil(w / 28) * Math.ceil(h / 28);

test('a 1280x800 screen needs no scaling', () => {
  assert.equal(scaleFor(1280, 800), 1);
});

test('a tiny screen needs no scaling', () => {
  assert.equal(scaleFor(100, 100), 1);
});

test('a 4K screen is scaled under both the long-edge and visual-token limits', () => {
  const s = scaleFor(3840, 2160);
  assert.ok(s < 1);
  const w = Math.round(3840 * s);
  const h = Math.round(2160 * s);
  assert.ok(Math.max(w, h) <= 2576, `long edge ${Math.max(w, h)}`);
  assert.ok(tokens(w, h) <= 4784, `tokens ${tokens(w, h)}`);
});

test('a very wide screen is bounded by the long edge', () => {
  const s = scaleFor(6000, 400);
  assert.ok(Math.round(6000 * s) <= 2576);
});

test('custom limits are honoured', () => {
  const s = scaleFor(2000, 1000, 1000, 100000);
  assert.equal(Math.round(2000 * s), 1000);
});
