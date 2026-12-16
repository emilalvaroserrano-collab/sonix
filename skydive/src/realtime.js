/**
 * Real-time options for the desktop loop: settle after each batch, and refuse a coordinate
 * batch when the screen changed since the model last saw it.
 *
 * The returned `executor` wraps the desktop executor so that every screenshot is taken with
 * `frame()`, which also yields a thumbnail. The loop tells `isStale` which PNG the model last saw;
 * that frame's thumbnail is compared against a fresh one. Verify shots the model is never sent are
 * captured the same way but are not what the comparison starts from.
 */
import { changedFraction, fingerprint } from './frames.js';
import { createScreenWatcher } from './watcher.js';

/** Share of thumbnail pixels that must change before a batch counts as stale (a caret is ~0.1%). */
export const STALE_FRACTION = 0.01;
/** Recent frames remembered by PNG fingerprint, so the loop can name the one the model saw. */
const KEEP_FRAMES = 8;

/**
 * @param {{executor: import('./types.js').Executor & {frame?: () => Promise<{png: Buffer, thumb: Uint8Array}>},
 *          minMs?: number, maxMs?: number, settleTimeoutMs?: number}} opts
 * @returns {null | {executor: import('./types.js').Executor, settle: Function, isStale: Function, close: () => void}}
 */
export function createDesktopRealtime({ executor, minMs = 50, maxMs = 1000, settleTimeoutMs = 1500 }) {
  if (typeof executor.frame !== 'function') return null;
  const thumbs = new Map(); // PNG fingerprint → thumbnail, oldest first
  const watcher = createScreenWatcher({ capture: () => executor.frame(), minMs, maxMs });

  const look = async () => {
    const f = await executor.frame();
    const fp = fingerprint(f.png);
    thumbs.delete(fp);
    thumbs.set(fp, f.thumb);
    if (thumbs.size > KEEP_FRAMES) thumbs.delete(thumbs.keys().next().value);
    return { png: f.png, width: executor.screen.width, height: executor.screen.height };
  };

  const wrapped = {
    ...executor,
    screen: executor.screen,
    screenshot: look,
    async perform(call, opts) {
      if (call.name === 'screenshot') return { png: (await look()).png };
      return executor.perform(call, opts);
    },
  };

  return {
    executor: wrapped,
    settle: ({ signal } = {}) => watcher.settle({ signal, timeoutMs: settleTimeoutMs }),
    /** @param {{seen?: Buffer}} opts  the PNG the model last saw; an unknown one is never stale */
    async isStale({ seen } = {}) {
      const before = seen && thumbs.get(fingerprint(seen));
      if (!before) return false;
      const now = await executor.frame();
      return changedFraction(before, now.thumb) > STALE_FRACTION;
    },
    close: () => watcher.stop(),
  };
}
