import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { encodePng, bgrxToRgb, downscaleBox } from '../src/executors/png.js';

/** Minimal decoder for the PNGs encodePng writes (8-bit, filter 0); checks every CRC. */
function decode(png) {
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  let off = 8;
  let ihdr;
  const idat = [];
  let sawEnd = false;
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.subarray(off + 4, off + 8).toString('latin1');
    const body = png.subarray(off + 8, off + 8 + len);
    assert.equal(png.readUInt32BE(off + 8 + len), zlib.crc32(png.subarray(off + 4, off + 8 + len)), `${type} CRC`);
    if (type === 'IHDR') ihdr = body;
    if (type === 'IDAT') idat.push(body);
    if (type === 'IEND') sawEnd = true;
    off += 12 + len;
  }
  assert.ok(sawEnd, 'IEND present');
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  assert.equal(ihdr[8], 8, 'bit depth');
  const channels = { 0: 1, 2: 3, 6: 4 }[ihdr[9]];
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const rowLen = width * channels;
  assert.equal(raw.length, (rowLen + 1) * height);
  const data = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    assert.equal(raw[y * (rowLen + 1)], 0, 'filter type 0');
    raw.copy(data, y * rowLen, y * (rowLen + 1) + 1, (y + 1) * (rowLen + 1));
  }
  return { width, height, channels, data };
}

test('encodePng round-trips RGB pixels', () => {
  const width = 5;
  const height = 3;
  const data = Buffer.alloc(width * height * 3);
  for (let i = 0; i < data.length; i++) data[i] = (i * 37) & 0xff;
  const out = decode(encodePng({ data, width, height, channels: 3 }));
  assert.deepEqual({ ...out, data: undefined }, { width, height, channels: 3, data: undefined });
  assert.ok(out.data.equals(data));
});

test('encodePng supports gray and RGBA', () => {
  const gray = Buffer.from([0, 64, 128, 255]);
  assert.ok(decode(encodePng({ data: gray, width: 2, height: 2, channels: 1 })).data.equals(gray));
  const rgba = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const out = decode(encodePng({ data: rgba, width: 2, height: 1, channels: 4 }));
  assert.equal(out.channels, 4);
  assert.ok(out.data.equals(rgba));
});

test('encodePng rejects a buffer of the wrong size', () => {
  assert.throws(() => encodePng({ data: Buffer.alloc(5), width: 2, height: 2, channels: 3 }), /size/);
});

test('bgrxToRgb reorders channels and skips row padding', () => {
  // 2x2 BGRX with a stride of 12 bytes (4 bytes of padding per row).
  const bgrx = Buffer.from([
    3, 2, 1, 0, 6, 5, 4, 0, 99, 99, 99, 99,
    9, 8, 7, 0, 12, 11, 10, 0, 99, 99, 99, 99,
  ]);
  assert.deepEqual([...bgrxToRgb(bgrx, 2, 2, 12)], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test('downscaleBox averages each box', () => {
  // 4x2 → 2x1: each target pixel averages a 2x2 box.
  const px = (r, g, b) => [r, g, b];
  const rgb = Uint8Array.from([
    ...px(0, 10, 100), ...px(4, 20, 100), ...px(10, 0, 0), ...px(20, 0, 0),
    ...px(8, 30, 100), ...px(12, 40, 100), ...px(30, 0, 255), ...px(40, 0, 255),
  ]);
  assert.deepEqual([...downscaleBox(rgb, 4, 2, 2, 1)], [6, 25, 100, 25, 0, 128]);
});

test('downscaleBox with uneven ratios covers every source pixel once', () => {
  // 5x1 → 2x1: boxes are columns [0,1] and [2,3,4].
  const rgb = Uint8Array.from([10, 0, 0, 20, 0, 0, 30, 0, 0, 40, 0, 0, 50, 0, 0]);
  assert.deepEqual([...downscaleBox(rgb, 5, 1, 2, 1)], [15, 0, 0, 40, 0, 0]);
});

test('downscaleBox to the same size is the identity', () => {
  const rgb = Uint8Array.from({ length: 3 * 4 * 3 }, (_, i) => i * 7);
  assert.deepEqual([...downscaleBox(rgb, 4, 3, 4, 3)], [...rgb]);
});
