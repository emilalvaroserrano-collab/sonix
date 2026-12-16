/**
 * Frame identity and change detection: exact fingerprints for duplicate elimination, and
 * small grayscale thumbnails for "did the screen change" checks (settle, stale actions).
 */
import { createHash } from 'node:crypto';
import { downscaleBox } from './executors/png.js';

export const THUMB_W = 64;
export const THUMB_H = 40;

/** @returns {string} sha1 hex of the PNG bytes */
export function fingerprint(png) {
  return createHash('sha1').update(png).digest('hex');
}

/**
 * A 64x40 grayscale thumbnail (BT.601 luma) of packed RGB pixels.
 * @returns {Uint8Array}
 */
export function thumb(rgb, w, h) {
  const small = downscaleBox(rgb, w, h, THUMB_W, THUMB_H);
  const out = new Uint8Array(THUMB_W * THUMB_H);
  for (let i = 0, j = 0; i < out.length; i++, j += 3) {
    out[i] = Math.round((small[j] * 299 + small[j + 1] * 587 + small[j + 2] * 114) / 1000);
  }
  return out;
}

/**
 * Fraction of thumbnail pixels whose values differ by more than `threshold`.
 * Thumbnails of different sizes count as fully changed.
 * @returns {number} 0..1
 */
export function changedFraction(a, b, threshold = 12) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 1;
  let changed = 0;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > threshold) changed++;
  return changed / a.length;
}
