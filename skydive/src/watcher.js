/**
 * Screen watcher: polls a capture function with an adaptive interval, keeps only the newest
 * frame, and tells callers when the screen has settled.
 *
 * - The interval halves when a frame changed (down to minMs) and doubles when idle (up to maxMs).
 * - Captures never overlap; the next one is scheduled after the previous one finished.
 * - `onFrame` is never run concurrently. Frames that arrive while it is busy are dropped, except
 *   the newest, which it gets next (latest-frame prioritization).
 * - `settle` polls at the fastest rate and resolves when `stableFrames` consecutive frames are
 *   unchanged, or when `timeoutMs` passes (`settled: false`; a timeout is not an error).
 */
import { changedFraction } from './frames.js';

/**
 * @typedef {{png: Buffer, thumb: Uint8Array, changed: boolean, t: number}} Frame
 *
 * @param {{
 *   capture: () => Promise<{png: Buffer, thumb: Uint8Array}>,
 *   minMs?: number,
 *   maxMs?: number,
 *   onFrame?: (frame: Frame) => void|Promise<void>,
 * }} opts
 */
export function createScreenWatcher({ capture, minMs = 100, maxMs = 1000, onFrame }) {
  let interval = minMs;
  let started = false; // start() was called and stop() not yet
  let holds = 0; // settle() calls in progress (they poll even when not started)
  let timer = null;
  let inFlight = false;
  let kickAfterFlight = false;
  /** @type {Frame|null} */
  let last = null;
  const listeners = new Set();
  let busy = false;
  /** @type {Frame|null} */
  let pending = null;

  const active = () => started || holds > 0;

  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(tick, ms);
  }

  function halt() {
    if (active()) return;
    clearTimeout(timer);
    timer = null;
  }

  /** Capture as soon as possible (now, or right after the capture in flight). */
  function kick() {
    if (inFlight) kickAfterFlight = true;
    else schedule(0);
  }

  async function tick() {
    timer = null;
    if (!active() || inFlight) return;
    inFlight = true;
    let frame = null;
    try {
      const { png, thumb } = await capture();
      frame = { png, thumb, changed: !last || changedFraction(last.thumb, thumb) > 0, t: Date.now() };
    } catch {
      // A failed capture is skipped; polling continues.
    }
    inFlight = false;
    if (frame) {
      last = frame;
      interval = frame.changed ? Math.max(minMs, interval / 2) : Math.min(maxMs, interval * 2);
      for (const fn of [...listeners]) fn(frame);
      deliver(frame);
    }
    if (!active()) return;
    const now = kickAfterFlight;
    kickAfterFlight = false;
    schedule(now ? 0 : interval);
  }

  async function deliver(frame) {
    if (!onFrame) return;
    if (busy) {
      pending = frame;
      return;
    }
    busy = true;
    for (let f = frame; f; f = pending, pending = null) {
      try {
        await onFrame(f);
      } catch {
        // A failing consumer must not stop the watcher.
      }
    }
    busy = false;
  }

  function start() {
    if (started) return;
    started = true;
    if (!timer && !inFlight) schedule(0);
  }

  function stop() {
    started = false;
    halt();
  }

  /**
   * @param {{timeoutMs?: number, stableFrames?: number, signal?: AbortSignal}} [opts]
   * @returns {Promise<{settled: boolean, frame: Frame|null}>}
   */
  function settle({ timeoutMs = 1500, stableFrames = 2, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      let stable = 0;
      const onFrameSeen = (frame) => {
        stable = frame.changed ? 0 : stable + 1;
        if (stable >= stableFrames) finish(() => resolve({ settled: true, frame }));
      };
      const onAbort = () => finish(() => reject(abortError()));
      const timeout = setTimeout(() => finish(() => resolve({ settled: false, frame: last })), timeoutMs);
      function finish(fn) {
        clearTimeout(timeout);
        listeners.delete(onFrameSeen);
        signal?.removeEventListener('abort', onAbort);
        holds--;
        halt();
        fn();
      }
      holds++;
      listeners.add(onFrameSeen);
      signal?.addEventListener('abort', onAbort, { once: true });
      interval = minMs;
      kick();
    });
  }

  return {
    start,
    stop,
    settle,
    /** @returns {Frame|null} the newest frame */
    latest: () => last,
    currentInterval: () => interval,
  };
}

function abortError() {
  const err = new Error('settle aborted');
  err.name = 'AbortError';
  return err;
}
