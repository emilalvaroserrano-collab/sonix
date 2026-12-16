/**
 * Small, dependency-free pixel helpers for the shared-memory capture path:
 * BGRX → RGB conversion, box downscaling and a fast PNG encoder (zlib level 1, filter 0).
 */
import zlib from 'node:zlib';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const COLOR_TYPE = { 1: 0, 3: 2, 4: 6 }; // channels → PNG color type (gray, RGB, RGBA)

let crcTable;
/** CRC-32 as PNG chunks need it; uses zlib.crc32 where Node has it. */
function crc32(buf) {
  if (zlib.crc32) return zlib.crc32(buf);
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, body) {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, 'latin1');
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

/**
 * Encode 8-bit pixels as a PNG.
 * @param {{data: Uint8Array, width: number, height: number, channels: 1|3|4}} img
 * @returns {Buffer}
 */
export function encodePng({ data, width, height, channels }) {
  const colorType = COLOR_TYPE[channels];
  if (colorType === undefined) throw new Error(`unsupported channel count ${channels}`);
  const rowLen = width * channels;
  if (data.length !== rowLen * height) throw new Error(`pixel buffer size ${data.length} does not match ${width}x${height}x${channels}`);
  const src = Buffer.from(data.buffer, data.byteOffset, data.length);
  const raw = Buffer.alloc((rowLen + 1) * height); // each row: filter byte 0, then the pixels
  for (let y = 0; y < height; y++) src.copy(raw, y * (rowLen + 1) + 1, y * rowLen, (y + 1) * rowLen);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Convert BGRX rows (4 bytes per pixel, `stride` bytes per row) to packed RGB.
 * @returns {Buffer}
 */
export function bgrxToRgb(buf, w, h, stride) {
  const out = Buffer.allocUnsafe(w * h * 3);
  let o = 0;
  for (let y = 0; y < h; y++) {
    let i = y * stride;
    for (let x = 0; x < w; x++, i += 4) {
      out[o++] = buf[i + 2];
      out[o++] = buf[i + 1];
      out[o++] = buf[i];
    }
  }
  return out;
}

/** Map each source index to its target box: box t covers [floor(t*n/tn), floor((t+1)*n/tn)), at least one pixel. */
function boxes(n, tn) {
  const start = new Int32Array(tn);
  const count = new Int32Array(tn);
  for (let t = 0; t < tn; t++) {
    const a = Math.min(n - 1, Math.floor((t * n) / tn));
    const b = Math.max(a + 1, Math.floor(((t + 1) * n) / tn));
    start[t] = a;
    count[t] = b - a;
  }
  return { start, count };
}

/**
 * Downscale packed RGB by averaging the source box under each target pixel (rounded half up).
 * @returns {Buffer}
 */
export function downscaleBox(rgb, w, h, tw, th) {
  const xs = boxes(w, tw);
  const ys = boxes(h, th);
  const out = Buffer.allocUnsafe(tw * th * 3);
  const sums = new Uint32Array(tw * 3);
  for (let ty = 0; ty < th; ty++) {
    sums.fill(0);
    const y0 = ys.start[ty];
    const y1 = y0 + ys.count[ty];
    for (let y = y0; y < y1; y++) {
      const row = y * w * 3;
      for (let tx = 0; tx < tw; tx++) {
        let i = row + xs.start[tx] * 3;
        const end = i + xs.count[tx] * 3;
        let r = 0;
        let g = 0;
        let b = 0;
        for (; i < end; i += 3) {
          r += rgb[i];
          g += rgb[i + 1];
          b += rgb[i + 2];
        }
        sums[tx * 3] += r;
        sums[tx * 3 + 1] += g;
        sums[tx * 3 + 2] += b;
      }
    }
    let o = ty * tw * 3;
    for (let tx = 0; tx < tw; tx++) {
      const n = xs.count[tx] * ys.count[ty];
      const half = n >> 1;
      for (let c = 0; c < 3; c++) out[o++] = Math.floor((sums[tx * 3 + c] + half) / n);
    }
  }
  return out;
}
