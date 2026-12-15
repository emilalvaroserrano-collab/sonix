/**
 * Real-time options for the desktop loop: settle after each batch, and refuse a coordinate
 * batch when the screen changed since the model last saw it.
 *
 * The returned `executor` wraps the desktop executor so that every screenshot the model is sent
 * (the first observation and `screenshot` actions) is taken with `frame()`, which also yields the
 * thumbnail that `isStale` compares a fresh frame against.
 */
import { changedFraction } from './frames.js';
import { createScreenWatcher } from './watcher.js';

/** Share of thumbnail pixels that must change before a batch counts as stale (a caret is ~0.1%). */
export const STALE_FRACTION = 0.01;

/**
 * @param {{executor: import('./types.js').Executor & {frame?: () => Promise<{png: Buffer, thumb: Uint8Array}>},
 *          minMs?: number, maxMs?: number, settleTimeoutMs?: number}} opts
 * @returns {null | {executor: import('./types.js').Executor, settle: Function, isStale: Function, close: () => void}}
 */
export function createDesktopRealtime({ executor, minMs = 50, maxMs = 1000, settleTimeoutMs = 1500 }) {
  if (typeof executor.frame !== 'function') return null;
  let seen = null; // thumbnail of the last screenshot the model was sent
  const watcher = createScreenWatcher({ capture: () => executor.frame(), minMs, maxMs });

  const look = async () => {
    const f = await executor.frame();
    seen = f.thumb;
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
    async isStale() {
      if (!seen) return false;
      const now = await executor.frame();
      return changedFraction(seen, now.thumb) > STALE_FRACTION;
    },
    close: () => watcher.stop(),
  };
}
