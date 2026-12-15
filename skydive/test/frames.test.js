import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fingerprint, thumb, changedFraction, THUMB_W, THUMB_H } from '../src/frames.js';

const W = 320;
const H = 200;
function gradient() {
  const rgb = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      rgb[i] = (x * 255) / (W - 1);
      rgb[i + 1] = (y * 255) / (H - 1);
      rgb[i + 2] = 128;
    }
  }
  return rgb;
}

test('fingerprint is the sha1 hex of the bytes', () => {
  const b = Buffer.from('png bytes');
  assert.equal(fingerprint(b), createHash('sha1').update(b).digest('hex'));
  assert.notEqual(fingerprint(b), fingerprint(Buffer.from('png bytez')));
});

test('thumb is a 64x40 grayscale Uint8Array', () => {
  assert.equal(THUMB_W, 64);
  assert.equal(THUMB_H, 40);
  const t = thumb(gradient(), W, H);
  assert.ok(t instanceof Uint8Array);
  assert.equal(t.length, 64 * 40);
  // A uniform white frame is white everywhere; luma of (255,255,255) is 255.
  const white = thumb(Buffer.alloc(W * H * 3, 255), W, H);
  assert.ok(white.every((v) => v === 255));
  // Left-to-right red ramp: the thumbnail gets brighter to the right.
  assert.ok(t[63] > t[0]);
});

test('changedFraction is 0 for identical frames and over 0.5 for inverted frames', () => {
  const rgb = gradient();
  const a = thumb(rgb, W, H);
  assert.equal(changedFraction(a, thumb(Buffer.from(rgb), W, H)), 0);
  const inverted = Buffer.from(rgb.map((v) => 255 - v));
  assert.ok(changedFraction(a, thumb(inverted, W, H)) > 0.5);
});

test('changedFraction ignores differences up to the threshold', () => {
  const a = new Uint8Array(64 * 40).fill(100);
  const b = new Uint8Array(64 * 40).fill(112);
  assert.equal(changedFraction(a, b), 0);
  b[0] = 113;
  assert.equal(changedFraction(a, b), 1 / (64 * 40));
  assert.equal(changedFraction(a, b, 0), 1);
});

test('changedFraction of thumbnails of different sizes is 1', () => {
  assert.equal(changedFraction(new Uint8Array(4), new Uint8Array(8)), 1);
});
