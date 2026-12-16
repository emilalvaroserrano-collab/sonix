/**
 * The Skydive feedback loop: Observe → Understand → Plan → Execute → Verify → (Adapt) → repeat.
 *
 * Every action passes the safety gate; risky ones wait for a human. A batch stops at its
 * first failure and the remaining calls are reported as not executed. The run ends when
 * the model reports completion, the user stops it, a budget is exhausted, or errors persist.
 */
import { classify } from './safety.js';
import { fingerprint } from './frames.js';

export const NOT_EXECUTED = 'Not executed: an earlier computer action in this turn failed.';
export const STALE = 'Not executed: the screen changed since your last screenshot. Take a screenshot and try again.';
export const UNCHANGED = 'Screen unchanged since your last screenshot.';
export const APPROVAL_TIMEOUT_MS = 60_000;
/** Stale batches in a row before the next batch runs unchecked (a video or animation never holds still). */
export const MAX_STALE_IN_A_ROW = 3;

class Stopped extends Error {}

/** A call that acts at a screen position or element the model chose from its last screenshot. */
const isPositional = (call) =>
  Array.isArray(call.input?.coordinate) || Array.isArray(call.input?.start_coordinate) || call.input?.element_id !== undefined;

/**
 * Wait for a human decision, bounded by a timeout (deny) and the abort signal (stop).
 * @returns {Promise<{approved: boolean, reason?: string}>}
 */
function awaitApproval(requestApproval, call, reason, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(() => resolve({ approved: false, reason: 'approval timed out' })), timeoutMs);
    const onAbort = () => finish(() => reject(new Stopped()));
    function finish(fn) {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      fn();
    }
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(() => requestApproval(call, reason))
      .then(
        (approved) => finish(() => resolve({ approved: approved === true, reason: approved === true ? undefined : 'not approved by the user' })),
        (err) => finish(() => resolve({ approved: false, reason: `approval failed: ${err.message}` })),
      );
  });
}

/**
 * @param {{
 *   instruction: string,
 *   provider: import('./types.js').Provider,
 *   executor: import('./types.js').Executor,
 *   emit: (event: object) => void,
 *   signal: AbortSignal,
 *   requestApproval: (call: import('./types.js').ToolCall, reason: string) => Promise<boolean>,
 *   maxSteps?: number,
 *   maxConsecutiveErrors?: number,
 *   approvalTimeoutMs?: number,
 *   prepareCall?: (call: import('./types.js').ToolCall) => Promise<import('./types.js').ToolCall | {result: import('./types.js').ToolResult}>,
 *   annotateShot?: (png: Buffer, opts: {forModel: boolean}) => Promise<{note: string, elements: object[]} | null>,
 *   settle?: (opts: {signal: AbortSignal}) => Promise<unknown>,
 *   isStale?: (opts: {signal: AbortSignal}) => Promise<boolean>|boolean,
 *   takeSteer?: () => string[],
 *   escalateOnError?: boolean,
 *   permissions?: Record<string, 'allow'|'ask'|'block'>,
 * }} opts
 *
 * Real-time options (all off when absent):
 * - `settle` is awaited after each batch, before the verify screenshot.
 * - `isStale({signal, seen})` is asked once before a batch that holds a coordinate or element
 *   action; `seen` is the PNG of the last full screenshot the model was sent. When it says the
 *   screen changed since then, no call of the batch runs (each gets STALE). After
 *   MAX_STALE_IN_A_ROW stale batches in a row, the next batch runs without the check.
 * - `takeSteer` returns queued human notes; they are joined into the next `provider.step` note.
 * - `escalateOnError` (default true) raises the provider's effort after a failed step.
 * Duplicate elimination is always on: a screenshot result equal to the last image the model
 * was sent (the first observation or any image result) is replaced by the UNCHANGED text.
 * @returns {Promise<{status: 'done'|'stopped'|'budget'|'failed', steps: number}>}
 */
export async function runAgent({
  instruction,
  provider,
  executor,
  emit: rawEmit,
  signal,
  requestApproval,
  maxSteps = 50,
  maxConsecutiveErrors = 3,
  approvalTimeoutMs = APPROVAL_TIMEOUT_MS,
  prepareCall = async (call) => call,
  annotateShot = async () => null,
  settle,
  isStale,
  takeSteer,
  escalateOnError = true,
  permissions,
}) {
  const emit = (e) => rawEmit({ ...e, t: Date.now() });
  const checkStop = () => { if (signal.aborted) throw new Stopped(); };
  /** Settle with `promise`, or reject with Stopped as soon as the run is aborted. */
  const untilStopped = (promise) => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Stopped()); return; }
    const onAbort = () => reject(new Stopped());
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (err) => { signal.removeEventListener('abort', onAbort); reject(signal.aborted ? new Stopped() : err); },
    );
  });
  /** Await an optional helper; its failure is reported and does not end the run. */
  const bestEffort = async (fn, what, fallback) => {
    try {
      return await untilStopped(fn());
    } catch (err) {
      if (err instanceof Stopped) throw err;
      emit({ type: 'recover', error: `${what} failed: ${err.message}` });
      return fallback;
    }
  };
  let steps = 0;
  let lastSentFingerprint = null; // fingerprint of the last PNG the model was sent
  let lastSeenScreen = null; // the last full screenshot the model was sent (not a zoom)
  let staleInARow = 0;

  /** Run one call through gate, approval and executor. */
  async function execute(call) {
    const prepared = await prepareCall(call);
    if (prepared && 'result' in prepared) return prepared.result;
    const verdict = classify(prepared, executor.screen, permissions);
    if (verdict.risk === 'deny') {
      return { id: call.id, isError: true, text: `Denied by the Skydive safety gate: ${verdict.reason}.` };
    }
    if (verdict.risk === 'approve') {
      emit({ type: 'approval_request', id: call.id, call: prepared, reason: verdict.reason });
      const { approved, reason } = await awaitApproval(requestApproval, prepared, verdict.reason, signal, approvalTimeoutMs);
      emit({ type: 'approval_result', id: call.id, approved });
      if (!approved) return { id: call.id, isError: true, text: `Action ${reason} (${verdict.reason}). Do not retry it.` };
      checkStop();
    }
    const out = await untilStopped(executor.perform(prepared, { signal }));
    const result = { id: call.id, ...out };
    if (out.png && prepared.name === 'screenshot') lastSeenScreen = out.png;
    if (out.png) {
      const fp = fingerprint(out.png);
      if (prepared.name === 'screenshot' && fp === lastSentFingerprint) return { id: call.id, text: UNCHANGED };
      lastSentFingerprint = fp;
    }
    if (out.png && prepared.name === 'screenshot') {
      const ann = await annotateShot(out.png, { forModel: true });
      if (ann?.note) result.extraText = ann.note;
    }
    return result;
  }

  try {
    emit({ type: 'run_start', instruction });
    checkStop();
    const first = await untilStopped(executor.screenshot());
    lastSentFingerprint = fingerprint(first.png);
    lastSeenScreen = first.png;
    const firstAnn = await annotateShot(first.png, { forModel: true });
    emit({ type: 'observe', png: first.png, ...(firstAnn ? { elements: firstAnn.elements } : {}) });
    let step = await untilStopped(provider.start(instruction, firstAnn ? { ...first, note: firstAnn.note } : first, { signal }));
    let consecutiveErrors = 0;

    for (;;) {
      checkStop();
      if (step.text) emit({ type: 'plan', text: step.text });
      if (step.done) {
        emit({ type: 'done' });
        return { status: 'done', steps };
      }
      if (steps >= maxSteps) {
        emit({ type: 'budget', maxSteps });
        return { status: 'budget', steps };
      }
      steps++;

      const results = [];
      let failed = false;
      let stale = false;
      if (isStale && step.calls.some(isPositional)) {
        if (staleInARow >= MAX_STALE_IN_A_ROW) {
          emit({ type: 'recover', error: `The screen kept changing through ${staleInARow} checks in a row (a video or animation?); running this batch without the stale check.` });
          staleInARow = 0;
        } else {
          stale = await bestEffort(() => isStale({ signal, seen: lastSeenScreen }), 'stale check', false) === true;
          staleInARow = stale ? staleInARow + 1 : 0;
          if (stale) emit({ type: 'stale' });
        }
      }
      for (const call of step.calls) {
        if (stale) {
          results.push({ id: call.id, isError: true, text: STALE });
          emit({ type: 'result', id: call.id, isError: true, text: STALE });
          continue;
        }
        if (failed) {
          results.push({ id: call.id, isError: true, text: NOT_EXECUTED });
          emit({ type: 'result', id: call.id, isError: true, text: NOT_EXECUTED });
          continue;
        }
        checkStop();
        emit({ type: 'action', call });
        let result;
        try {
          result = await execute(call);
        } catch (err) {
          if (err instanceof Stopped) throw err;
          emit({ type: 'recover', call, error: err.message });
          result = { id: call.id, isError: true, text: `Error: ${err.message}` };
        }
        if (result.isError) failed = true;
        results.push(result);
        emit({ type: 'result', id: call.id, isError: Boolean(result.isError), text: result.text ?? (result.png ? '[image]' : 'OK') });
      }

      // A stale batch is nobody's error: it leaves the failure count as it was.
      if (!stale) consecutiveErrors = failed ? consecutiveErrors + 1 : 0;
      if (consecutiveErrors >= maxConsecutiveErrors) {
        emit({ type: 'error', message: `${consecutiveErrors} consecutive steps failed; giving up` });
        return { status: 'failed', steps };
      }
      if (failed && escalateOnError) {
        const effort = provider.escalate?.();
        if (effort) emit({ type: 'escalate', effort });
      }

      checkStop();
      if (settle) await bestEffort(() => settle({ signal }), 'settle');
      checkStop();
      const after = await untilStopped(executor.screenshot());
      const afterAnn = await annotateShot(after.png, { forModel: false });
      emit({ type: 'verify', png: after.png, ...(afterAnn ? { elements: afterAnn.elements } : {}) });
      const notes = takeSteer?.() ?? [];
      const note = notes.length ? notes.join('\n\n') : undefined;
      if (note) emit({ type: 'steer', text: note });
      step = await untilStopped(provider.step(results, note ? { signal, note } : { signal }));
    }
  } catch (err) {
    if (err instanceof Stopped) {
      emit({ type: 'stopped' });
      return { status: 'stopped', steps };
    }
    emit({ type: 'error', message: err.message });
    return { status: 'failed', steps };
  }
}
