import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { runAgent, NOT_EXECUTED, STALE, UNCHANGED } from '../src/loop.js';
import { createScriptedProvider } from '../src/providers/scripted.js';
import { createRecordingExecutor } from '../src/executors/recording.js';

const screen = { width: 1280, height: 800 };
const call = (id, name, input = {}) => ({ id, name, input });
const step = (calls, text = '', done = false) => ({ calls, text, done });

function harness({ steps, failOn, approve = async () => true, ...rest }) {
  const provider = createScriptedProvider(steps);
  const executor = createRecordingExecutor({ screen, failOn });
  const events = [];
  const controller = new AbortController();
  const run = runAgent({
    instruction: 'do it',
    provider,
    executor,
    emit: (e) => events.push(e),
    signal: controller.signal,
    requestApproval: approve,
    ...rest,
  });
  return { provider, executor, events, controller, run };
}

const types = (events) => events.map((e) => e.type);

test('runs observe → plan → action → verify per step and ends done', async () => {
  const { run, events, executor } = harness({
    steps: [step([call('a', 'left_click', { coordinate: [5, 5] })], 'Clicking'), step([], 'Finished', true)],
  });
  assert.deepEqual(await run, { status: 'done', steps: 1 });
  assert.deepEqual(types(events), ['run_start', 'observe', 'plan', 'action', 'result', 'verify', 'plan', 'done']);
  assert.deepEqual(executor.log.map((c) => c.id), ['a']);
  assert.ok(events.every((e) => typeof e.t === 'number'));
});

test('a failed call stops the batch; later calls are reported as not executed', async () => {
  const { run, provider } = harness({
    steps: [step([call('a', 'mouse_move', { coordinate: [1, 1] }), call('b', 'type', { text: 'x' }), call('c', 'key', { text: 'Return' })]), step([], '', true)],
    failOn: new Set(['type']),
  });
  await run;
  const [res] = provider.received;
  assert.deepEqual(res[0], { id: 'a', text: 'OK' });
  assert.equal(res[1].isError, true);
  assert.match(res[1].text, /simulated failure/);
  assert.deepEqual(res[2], { id: 'c', isError: true, text: NOT_EXECUTED });
});

test('approve-class action waits for approval and then runs', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { run, events, executor } = harness({
    steps: [step([call('a', 'type', { text: 'sudo ls' })]), step([], '', true)],
    approve: () => gate,
  });
  await new Promise((r) => setImmediate(r));
  assert.ok(types(events).includes('approval_request'));
  assert.equal(executor.log.length, 0);
  release(true);
  await run;
  assert.deepEqual(executor.log.map((c) => c.id), ['a']);
  assert.deepEqual(events.find((e) => e.type === 'approval_result'), { type: 'approval_result', id: 'a', approved: true, t: events.find((e) => e.type === 'approval_result').t });
});

test('denied approval yields an error result and nothing executes', async () => {
  const { run, executor, provider } = harness({
    steps: [step([call('a', 'type', { text: 'sudo rm -rf /' })]), step([], '', true)],
    approve: async () => false,
  });
  await run;
  assert.equal(executor.log.length, 0);
  assert.equal(provider.received[0][0].isError, true);
  assert.match(provider.received[0][0].text, /not approved/i);
});

test('an unanswered approval is denied after the timeout', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { run, executor, provider, events } = harness({
      steps: [step([call('a', 'type', { text: 'sudo ls' })]), step([], '', true)],
      approve: () => new Promise(() => {}),
    });
    for (let i = 0; i < 5 && !types(events).includes('approval_request'); i++) await new Promise((r) => setImmediate(r));
    mock.timers.tick(59_999);
    await new Promise((r) => setImmediate(r));
    assert.equal(provider.received.length, 0);
    mock.timers.tick(1);
    assert.deepEqual(await run, { status: 'done', steps: 1 });
    assert.equal(executor.log.length, 0);
    assert.match(provider.received[0][0].text, /timed out/i);
  } finally {
    mock.timers.reset();
  }
});

test('deny-class action never reaches the executor', async () => {
  const { run, executor, provider } = harness({
    steps: [step([call('a', 'left_click', { coordinate: [99999, 1] })]), step([], '', true)],
  });
  await run;
  assert.equal(executor.log.length, 0);
  assert.match(provider.received[0][0].text, /safety/i);
});

test('abort during a pending approval stops the run', async () => {
  const { run, controller, executor, events } = harness({
    steps: [step([call('a', 'type', { text: 'sudo ls' }), call('b', 'key', { text: 'Return' })]), step([], '', true)],
    approve: () => new Promise(() => {}),
  });
  await new Promise((r) => setImmediate(r));
  controller.abort();
  assert.equal((await run).status, 'stopped');
  assert.equal(executor.log.length, 0);
  assert.equal(events.at(-1).type, 'stopped');
});

test('abort between steps stops before the next action', async () => {
  const h = harness({
    steps: [step([call('a', 'mouse_move', { coordinate: [1, 1] })]), step([call('b', 'mouse_move', { coordinate: [2, 2] })])],
  });
  h.controller.abort();
  assert.equal((await h.run).status, 'stopped');
  assert.equal(h.executor.log.length, 0);
});

test('stop interrupts an in-flight action, and the executor receives the abort signal', async () => {
  let seen;
  const executor = {
    screen,
    async screenshot() { return { png: Buffer.from('p'), ...screen }; },
    perform(_call, opts) { seen = opts?.signal; return new Promise((r) => setTimeout(() => r({ text: 'OK' }), 1500)); },
  };
  const controller = new AbortController();
  const events = [];
  const run = runAgent({
    instruction: 'x', executor, signal: controller.signal, requestApproval: async () => true,
    provider: createScriptedProvider([step([call('a', 'wait', { duration: 1 })]), step([], '', true)]),
    emit: (e) => { events.push(e); if (e.type === 'action') setTimeout(() => controller.abort(), 50); },
  });
  const t0 = Date.now();
  const out = await run;
  assert.equal(out.status, 'stopped');
  assert.ok(Date.now() - t0 < 700, `stopped after ${Date.now() - t0} ms`);
  assert.ok(seen instanceof AbortSignal);
});

test('stop interrupts an in-flight model call, and the provider receives the abort signal', async () => {
  let seen;
  const provider = {
    async start() { return step([call('a', 'mouse_move', { coordinate: [1, 1] })]); },
    step(_results, opts) { seen = opts?.signal; return new Promise(() => {}); },
  };
  const controller = new AbortController();
  const run = runAgent({
    instruction: 'x', provider, executor: createRecordingExecutor({ screen }), signal: controller.signal,
    requestApproval: async () => true,
    emit: (e) => { if (e.type === 'verify') setTimeout(() => controller.abort(), 20); },
  });
  assert.equal((await run).status, 'stopped');
  assert.ok(seen instanceof AbortSignal);
});

test('maxSteps bounds an endless provider', async () => {
  const endless = Array.from({ length: 10 }, (_, i) => step([call(`s${i}`, 'mouse_move', { coordinate: [1, 1] })]));
  const { run, events } = harness({ steps: endless, maxSteps: 2 });
  assert.deepEqual(await run, { status: 'budget', steps: 2 });
  assert.equal(events.at(-1).type, 'budget');
});

test('consecutive failing steps end the run as failed', async () => {
  const failing = Array.from({ length: 10 }, (_, i) => step([call(`s${i}`, 'type', { text: 'x' })]));
  const { run, events } = harness({ steps: failing, failOn: new Set(['type']), maxConsecutiveErrors: 3 });
  assert.equal((await run).status, 'failed');
  assert.equal(types(events).filter((t) => t === 'recover').length, 3);
  assert.equal(events.at(-1).type, 'error');
});

test('a successful step resets the consecutive error count', async () => {
  const steps = [
    step([call('1', 'type', { text: 'x' })]),
    step([call('2', 'type', { text: 'x' })]),
    step([call('3', 'mouse_move', { coordinate: [1, 1] })]),
    step([call('4', 'type', { text: 'x' })]),
    step([call('5', 'type', { text: 'x' })]),
    step([], '', true),
  ];
  const { run } = harness({ steps, failOn: new Set(['type']), maxConsecutiveErrors: 3 });
  assert.equal((await run).status, 'done');
});

test('a provider error ends the run as failed with an error event', async () => {
  const provider = { start: async () => { throw new Error('API down'); }, step: async () => ({}) };
  const events = [];
  const result = await runAgent({
    instruction: 'x', provider, executor: createRecordingExecutor({ screen }),
    emit: (e) => events.push(e), signal: new AbortController().signal, requestApproval: async () => true,
  });
  assert.equal(result.status, 'failed');
  assert.match(events.at(-1).message, /API down/);
});

test('every executed or rejected call emits a result event without image data', async () => {
  const { run, events } = harness({
    steps: [step([call('a', 'screenshot'), call('b', 'left_click', { coordinate: [99999, 1] })]), step([], '', true)],
  });
  await run;
  const results = events.filter((e) => e.type === 'result');
  assert.deepEqual(results.map((r) => [r.id, Boolean(r.isError)]), [['a', false], ['b', true]]);
  assert.ok(results.every((r) => !('png' in r)));
  assert.match(results[1].text, /safety gate/);
});

// --- real-time engine options -------------------------------------------------------------

test('settle is awaited once per batch, after the actions and before the verify screenshot', async () => {
  const order = [];
  const settleCalls = [];
  const { run, events } = harness({
    steps: [step([call('a', 'mouse_move', { coordinate: [1, 1] }), call('b', 'key', { text: 'Return' })]), step([call('c', 'mouse_move', { coordinate: [2, 2] })]), step([], '', true)],
    settle: async (o) => { settleCalls.push(o); order.push(`settle@${events.length}`); },
  });
  assert.equal((await run).status, 'done');
  assert.equal(settleCalls.length, 2);
  assert.ok(settleCalls.every((o) => o.signal instanceof AbortSignal));
  const verifies = events.map((e, i) => (e.type === 'verify' ? i : -1)).filter((i) => i >= 0);
  const results = events.map((e, i) => (e.type === 'result' ? i : -1)).filter((i) => i >= 0);
  // settle ran after the batch's last result and before that batch's verify event.
  assert.deepEqual(order, [`settle@${results[1] + 1}`, `settle@${results[2] + 1}`]);
  assert.deepEqual(verifies, [results[1] + 1, results[2] + 1]);
});

test('a stale batch executes nothing and every call gets the stale error', async () => {
  const staleCalls = [];
  const { run, events, executor, provider } = harness({
    steps: [step([call('a', 'key', { text: 'Escape' }), call('b', 'left_click', { coordinate: [5, 5] }), call('c', 'type', { text: 'x' })]), step([], '', true)],
    isStale: async (o) => { staleCalls.push(o); return true; },
  });
  assert.equal((await run).status, 'done');
  assert.equal(executor.log.length, 0);
  assert.equal(staleCalls.length, 1);
  assert.ok(staleCalls[0].signal instanceof AbortSignal);
  assert.deepEqual(provider.received[0], ['a', 'b', 'c'].map((id) => ({ id, isError: true, text: STALE })));
  assert.ok(types(events).includes('stale'));
  assert.ok(!types(events).includes('action'));
  assert.equal(events.filter((e) => e.type === 'result').length, 3);
});

test('isStale is consulted only for batches with a coordinate action, and false lets the batch run', async () => {
  let asked = 0;
  const { run, executor } = harness({
    steps: [
      step([call('a', 'key', { text: 'Escape' })]),
      step([call('b', 'left_click_drag', { start_coordinate: [1, 1], coordinate: [9, 9] })]),
      step([], '', true),
    ],
    isStale: async () => { asked++; return false; },
  });
  assert.equal((await run).status, 'done');
  assert.equal(asked, 1);
  assert.deepEqual(executor.log.map((c) => c.id), ['a', 'b']);
});

test('steer notes are joined into the next provider.step note and emitted', async () => {
  const inner = createScriptedProvider([step([call('a', 'mouse_move', { coordinate: [1, 1] })]), step([call('b', 'mouse_move', { coordinate: [2, 2] })]), step([], '', true)]);
  const seen = [];
  const provider = { start: inner.start, step: (results, opts) => { seen.push(opts); return inner.step(results); } };
  const queue = [['use the menu', 'not the toolbar'], []];
  const events = [];
  const out = await runAgent({
    instruction: 'x', provider, executor: createRecordingExecutor({ screen }), emit: (e) => events.push(e),
    signal: new AbortController().signal, requestApproval: async () => true,
    takeSteer: () => queue.shift() ?? [],
  });
  assert.equal(out.status, 'done');
  assert.equal(seen[0].note, 'use the menu\n\nnot the toolbar');
  assert.ok(seen[0].signal instanceof AbortSignal);
  assert.equal(seen[1].note, undefined);
  assert.deepEqual(events.filter((e) => e.type === 'steer').map((e) => e.text), ['use the menu\n\nnot the toolbar']);
});

test('a failed step escalates reasoning effort; a successful one does not', async () => {
  const levels = ['high', null];
  let escalations = 0;
  const steps = [
    step([call('1', 'mouse_move', { coordinate: [1, 1] })]),
    step([call('2', 'type', { text: 'x' })]),
    step([call('3', 'type', { text: 'x' })]),
    step([], '', true),
  ];
  const inner = createScriptedProvider(steps);
  const provider = { start: inner.start, step: inner.step, escalate: () => { escalations++; return levels.shift() ?? null; } };
  const evs = [];
  const out = await runAgent({
    instruction: 'x', provider, executor: createRecordingExecutor({ screen, failOn: new Set(['type']) }), emit: (e) => evs.push(e),
    signal: new AbortController().signal, requestApproval: async () => true,
  });
  assert.equal(out.status, 'done');
  assert.equal(escalations, 2);
  assert.deepEqual(evs.filter((e) => e.type === 'escalate').map((e) => e.effort), ['high']);
});

test('escalateOnError: false never escalates', async () => {
  let escalations = 0;
  const inner = createScriptedProvider([step([call('1', 'type', { text: 'x' })]), step([], '', true)]);
  const provider = { start: inner.start, step: inner.step, escalate: () => { escalations++; return 'high'; } };
  await runAgent({
    instruction: 'x', provider, executor: createRecordingExecutor({ screen, failOn: new Set(['type']) }), emit: () => {},
    signal: new AbortController().signal, requestApproval: async () => true, escalateOnError: false,
  });
  assert.equal(escalations, 0);
});

test('a screenshot identical to the last image sent to the model becomes text', async () => {
  const A = Buffer.from('png-A');
  const Z = Buffer.from('png-zoom');
  // Queue order: first observation, then perform() results in call order, then the verify shot.
  const executor = createRecordingExecutor({ screen, shots: [A, A, Z, A, A] });
  const provider = createScriptedProvider([
    step([call('s1', 'screenshot'), call('z', 'zoom', { region: [0, 0, 10, 10] }), call('s2', 'screenshot')]),
    step([], '', true),
  ]);
  const events = [];
  await runAgent({
    instruction: 'x', provider, executor, emit: (e) => events.push(e),
    signal: new AbortController().signal, requestApproval: async () => true,
  });
  const [res] = provider.received;
  assert.deepEqual(res[0], { id: 's1', text: UNCHANGED });
  assert.ok(res[1].png.equals(Z));
  // The last image the model saw is the zoom, so an identical-to-first screenshot is sent again.
  assert.ok(res[2].png.equals(A));
  assert.equal(events.find((e) => e.type === 'result' && e.id === 's1').text, UNCHANGED);
});

test('stale and unchanged texts are the documented ones', () => {
  assert.equal(STALE, 'Not executed: the screen changed since your last screenshot. Take a screenshot and try again.');
  assert.equal(UNCHANGED, 'Screen unchanged since your last screenshot.');
});

test('a stale batch neither counts as a failed step nor resets the failure count', async () => {
  const steps = [
    step([call('1', 'type', { text: 'x' })]),
    step([call('2', 'type', { text: 'x' })]),
    step([call('3', 'left_click', { coordinate: [1, 1] })]),
    step([call('4', 'type', { text: 'x' })]),
    step([], '', true),
  ];
  const { run, provider } = harness({
    steps, failOn: new Set(['type']), maxConsecutiveErrors: 3,
    isStale: async () => true,
  });
  // Failures 1, 2, (stale 3), 4 → the third real failure ends the run.
  assert.equal((await run).status, 'failed');
  assert.equal(provider.received[2][0].text, STALE);
});

test('a failing settle or isStale does not end the run', async () => {
  const { run, executor } = harness({
    steps: [step([call('a', 'left_click', { coordinate: [5, 5] })]), step([], '', true)],
    settle: async () => { throw new Error('watcher broke'); },
    isStale: async () => { throw new Error('watcher broke'); },
  });
  assert.equal((await run).status, 'done');
  assert.deepEqual(executor.log.map((c) => c.id), ['a']);
});

test('isStale is told the last screenshot the model saw, never the verify shot', async () => {
  const A = Buffer.from('png-A');
  const V1 = Buffer.from('png-verify-1');
  const S = Buffer.from('png-S');
  const V2 = Buffer.from('png-verify-2');
  // Queue: first observation A, verify V1, screenshot action S, verify V2, then the last click.
  const executor = createRecordingExecutor({ screen, shots: [A, V1, S, V2] });
  const provider = createScriptedProvider([
    step([call('c1', 'left_click', { coordinate: [1, 1] })]),
    step([call('s', 'screenshot')]),
    step([call('c2', 'left_click', { coordinate: [2, 2] })]),
    step([], '', true),
  ]);
  const asked = [];
  await runAgent({
    instruction: 'x', provider, executor, emit: () => {},
    signal: new AbortController().signal, requestApproval: async () => true,
    isStale: async (o) => { asked.push(o.seen); return false; },
  });
  assert.equal(asked.length, 2);
  assert.ok(asked[0].equals(A));
  assert.ok(asked[1].equals(S));
});

test('a click by element id is stale-checked like a coordinate click', async () => {
  const { run, executor, provider } = harness({
    steps: [step([call('e', 'click_element', { element_id: 3 })]), step([], '', true)],
    isStale: async () => true,
  });
  await run;
  assert.equal(executor.log.length, 0);
  assert.deepEqual(provider.received[0], [{ id: 'e', isError: true, text: STALE }]);
});

test('after three stale batches in a row the next batch runs without the check', async () => {
  const click = (id) => step([call(id, 'left_click', { coordinate: [1, 1] })]);
  const { run, executor, provider, events } = harness({
    steps: [click('1'), click('2'), click('3'), click('4'), click('5'), step([], '', true)],
    isStale: async () => true,
  });
  assert.equal((await run).status, 'done');
  assert.deepEqual(provider.received.slice(0, 3).map((r) => r[0].text), [STALE, STALE, STALE]);
  // The fourth runs unchecked; the count starts again, so the fifth is checked (and stale).
  assert.deepEqual(executor.log.map((c) => c.id), ['4']);
  assert.equal(provider.received[4][0].text, STALE);
  const notice = events.find((e) => e.type === 'recover' && /kept changing/.test(e.error));
  assert.ok(notice, 'a recover event explains the skipped check');
});

test('permissions reach the gate: allow runs without asking, block never runs', async () => {
  for (const [value, ran] of [['allow', true], ['block', false]]) {
    let asked = 0;
    const { run, events, executor, provider } = harness({
      steps: [step([call('a', 'type', { text: 'sudo ls' })]), step([], '', true)],
      approve: async () => { asked++; return true; },
      permissions: { risky_command: value },
    });
    await run;
    assert.equal(asked, 0, value);
    assert.ok(!types(events).includes('approval_request'), value);
    assert.equal(executor.log.length, ran ? 1 : 0, value);
    if (!ran) assert.match(provider.received[0][0].text, /blocked by your settings/);
  }
});
