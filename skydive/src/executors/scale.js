/**
 * Screenshot limits for the computer toolset models (Opus 4.7 and later):
 * at most 2,576 px on the long edge and 4,784 visual tokens, where tokens
 * are ceil(w/28) * ceil(h/28). The API does not downscale, so we must.
 */
export const MAX_LONG_EDGE = 2576;
export const MAX_VISUAL_TOKENS = 4784;

const tokens = (w, h) => Math.ceil(w / 28) * Math.ceil(h / 28);

/**
 * Largest scale factor <= 1 such that round(width*s) x round(height*s) fits both limits.
 * @returns {number}
 */
export function scaleFor(width, height, maxEdge = MAX_LONG_EDGE, maxTokens = MAX_VISUAL_TOKENS) {
  let s = Math.min(1, maxEdge / Math.max(width, height), Math.sqrt((maxTokens * 28 * 28) / (width * height)));
  // Token rounding (ceil per axis) can overshoot the continuous estimate; step down until it fits.
  while (s < 1 || tokens(width, height) > maxTokens) {
    const w = Math.round(width * s);
    const h = Math.round(height * s);
    if (Math.max(w, h) <= maxEdge && tokens(w, h) <= maxTokens) break;
    s *= 0.99;
  }
  return s;
}
