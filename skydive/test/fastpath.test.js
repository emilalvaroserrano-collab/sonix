import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand, resolveCommand, runFastPath } from '../src/fastpath.js';
import { createRecordingExecutor } from '../src/executors/recording.js';
import { createService } from '../src/server.js';

const screen = { width: 1280, height: 800 };
const el = (id, label, center, extra = {}) => ({
  id, kind: 'text', label, center, box: [center[0] - 20, center[1] - 10, center[0] + 20, center[1] + 10], conf: 0.9, ...extra,
});
const scene = (...elements) => ({ width: 1280, height: 800, elements });

test('parseCommand understands the instant-command grammar', () => {
  const cases = [
    ['click Save', { verb: 'click', target: 'save' }],
    ['Click the Save button', { verb: 'click', target: 'save button' }],
    ['tap on Settings.', { verb: 'click', target: 'settings' }],
    ['press Save', { verb: 'click', target: 'save' }],
    ['double click report.pdf', { verb: 'double_click', target: 'report.pdf' }],
    ['double-click on Trash', { verb: 'double_click', target: 'trash' }],
    ['right click Desktop', { verb: 'right_click', target: 'desktop' }],
    ['type "hello world" into Search', { verb: 'type', text: 'hello world', target: 'search' }],
    ["type 'x' in the Name field", { verb: 'type', text: 'x', target: 'name field' }],
    ['type "just text"', { verb: 'type', text: 'just text' }],
    ['press enter', { verb: 'press', key: 'Return' }],
    ['press Esc', { verb: 'press', key: 'Escape' }],
    ['press page down', { verb: 'press', key: 'Page_Down' }],
    ['press F5', { verb: 'press', key: 'F5' }],
    ['press ctrl+s', { verb: 'press', key: 'ctrl+s' }],
  ];
  for (const [text, expected] of cases) assert.deepEqual(parseCommand(text), expected, text);
});

test('parseCommand returns null for anything else', () => {
  for (const text of ['open my email', 'find the cheapest flight to Paris', 'click', 'type hello', '']) {
    assert.equal(parseCommand(text), null, text);
  }
});

test('a unique match resolves to calls at the exact center', () => {
  const s = scene(el(1, 'File', [20, 10]), el(2, 'Save', [400, 300]));
  assert.deepEqual(resolveCommand({ verb: 'click', target: 'save button' }, s).calls, [
    { id: 'fast-1', name: 'left_click', input: { coordinate: [400, 300] } },
  ]);
  assert.deepEqual(resolveCommand({ verb: 'type', text: 'hi', target: 'file' }, s).calls, [
    { id: 'fast-1', name: 'left_click', input: { coordinate: [20, 10] } },
    { id: 'fast-2', name: 'type', input: { text: 'hi' } },
  ]);
  assert.deepEqual(resolveCommand({ verb: 'press', key: 'Return' }, null).calls, [
    { id: 'fast-1', name: 'key', input: { text: 'Return' } },
  ]);
});

test('a word inside a line resolves to the word center', () => {
  const s = scene(el(1, 'Open Save Cancel', [50, 20], { words: [{ text: 'Open', box: [0, 10, 30, 30] }, { text: 'Save', box: [40, 10, 70, 30] }, { text: 'Cancel', box: [80, 10, 120, 30] }] }));
  assert.deepEqual(resolveCommand({ verb: 'click', target: 'save' }, s).calls[0].input.coordinate, [55, 20]);
});

test('ambiguous, missing or fuzzy matches fall back to the agent', () => {
  const two = scene(el(1, 'OK', [10, 10]), el(2, 'OK', [500, 10]));
  assert.match(resolveCommand({ verb: 'click', target: 'ok' }, two).fallback, /ambiguous/);
  assert.match(resolveCommand({ verb: 'click', target: 'nope' }, two).fallback, /no element/);
  assert.match(resolveCommand({ verb: 'click', target: 'sav' }, scene(el(1, 'Save as…', [1, 1]))).fallback, /no element/);
  assert.match(resolveCommand({ verb: 'click', target: 'ok' }, null).fallback, /perception/);
});

function fastCtx({ instruction, perception, approve = async () => true }) {
  const executor = createRecordingExecutor({ screen });
  const events = [];
  return {
    executor, events,
    run: () => runFastPath({
      instruction, executor, perception, emit: (e) => events.push(e),
      signal: new AbortController().signal, requestApproval: approve,
    }),
  };
}

test('runFastPath executes a resolved command through the loop', async () => {
  const { run, executor, events } = fastCtx({ instruction: 'click Save', perception: { analyze: async () => scene(el(2, 'Save', [400, 300])) } });
  const out = await run();
  assert.equal(out.handled, true);
  assert.equal((await out.done).status, 'done');
  assert.deepEqual(executor.log.map((c) => [c.name, c.input.coordinate]), [['left_click', [400, 300]]]);
  assert.ok(events.some((e) => e.type === 'run_start' && e.mode === 'fast'));
});

test('runFastPath still asks for approval on risky typing', async () => {
  let asked = null;
  const { run, executor } = fastCtx({
    instruction: 'type "sudo rm -rf /" into Terminal',
    perception: { analyze: async () => scene(el(1, 'Terminal', [100, 100])) },
    approve: async (call, reason) => { asked = { call, reason }; return false; },
  });
  const out = await run();
  await out.done;
  assert.equal(asked.call.name, 'type');
  assert.deepEqual(executor.log.map((c) => c.name), ['left_click']);
});

test('a denied instant command ends as an error, not done', async () => {
  let asked = null;
  const { run, executor, events } = fastCtx({
    instruction: 'press control+alt+delete',
    perception: { analyze: async () => scene() },
    approve: async (call) => { asked = call; return false; },
  });
  const out = await run();
  assert.equal((await out.done).status, 'failed');
  assert.equal(asked?.name, 'key', 'the alias spelling still asks for approval');
  assert.equal(executor.log.length, 0);
  assert.ok(!events.some((e) => e.type === 'done'));
  assert.match(events.at(-1).message, /did not complete/);
});

test('a failed instant command ends as an error, not done', async () => {
  const executor = createRecordingExecutor({ screen, failOn: new Set(['left_click']) });
  const events = [];
  const out = await runFastPath({
    instruction: 'click Save', executor, emit: (e) => events.push(e), signal: new AbortController().signal,
    requestApproval: async () => true, perception: { analyze: async () => scene(el(2, 'Save', [400, 300])) },
  });
  assert.equal((await out.done).status, 'failed');
  assert.equal(events.at(-1).type, 'error');
});

test('runFastPath declines what it cannot resolve without acting', async () => {
  const { run, executor, events } = fastCtx({ instruction: 'click OK', perception: { analyze: async () => scene(el(1, 'OK', [1, 1]), el(2, 'OK', [9, 9])) } });
  const out = await run();
  assert.equal(out.handled, false);
  assert.match(out.reason, /ambiguous/);
  assert.equal(executor.log.length, 0);
  assert.ok(events.some((e) => e.type === 'fastpath' && e.handled === false));
  assert.equal((await fastCtx({ instruction: 'open my email', perception: { analyze: async () => scene() } }).run()).handled, false);
});

async function serviceWith(perceptionScene) {
  let providerCalls = 0;
  const executor = createRecordingExecutor({ screen });
  const svc = createService({
    makeProvider: () => { providerCalls++; return { start: async () => ({ calls: [], text: 'agent', done: true }), step: async () => ({}) }; },
    executor,
    tryFastPath: (ctx) => runFastPath({ ...ctx, executor, perception: { analyze: async () => perceptionScene } }),
  });
  const { port } = await svc.listen(0);
  return { svc, executor, base: `http://127.0.0.1:${port}`, providerCalls: () => providerCalls };
}

const postRun = (base, instruction) =>
  fetch(`${base}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ instruction }) }).then((r) => r.json());

test('server answers mode:fast and never calls the model for a resolved command', async () => {
  const h = await serviceWith(scene(el(1, 'Save', [10, 10])));
  try {
    assert.equal((await postRun(h.base, 'click Save')).mode, 'fast');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(h.providerCalls(), 0);
    assert.deepEqual(h.executor.log.map((c) => c.name), ['left_click']);
  } finally {
    await h.svc.close();
  }
});

test('server falls back to mode:agent for unresolved commands', async () => {
  const h = await serviceWith(scene(el(1, 'OK', [1, 1]), el(2, 'OK', [9, 9])));
  try {
    assert.equal((await postRun(h.base, 'click OK')).mode, 'agent');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(h.providerCalls(), 1);
  } finally {
    await h.svc.close();
  }
});

test('shortcut verbs map to their key chords', () => {
  const cases = {
    save: 'ctrl+s', copy: 'ctrl+c', paste: 'ctrl+v', undo: 'ctrl+z', redo: 'ctrl+shift+z',
    'select all': 'ctrl+a', 'Select All.': 'ctrl+a', find: 'ctrl+f', 'new tab': 'ctrl+t', 'close tab': 'ctrl+w',
  };
  for (const [input, key] of Object.entries(cases)) assert.deepEqual(parseCommand(input), { verb: 'press', key }, input);
  assert.equal(parseCommand('save the report as pdf'), null);
});

test('a shortcut runs without a screenshot or perception call', async () => {
  let analyzed = 0;
  const { run, executor } = fastCtx({ instruction: 'undo', perception: { analyze: async () => { analyzed++; return scene(); } } });
  const out = await run();
  assert.equal((await out.done).status, 'done');
  assert.deepEqual(executor.log.map((c) => [c.name, c.input.text]), [['key', 'ctrl+z']]);
  assert.equal(analyzed, 2); // observe and verify only: no targeted lookup
});

test('typed text that is visible afterwards verifies; text that is not ends as an error', async () => {
  let calls = 0;
  const before = scene(el(1, 'Search', [100, 100]));
  const okCtx = fastCtx({
    instruction: 'type "hello world" into Search',
    perception: { analyze: async () => (++calls === 1 ? before : scene(el(1, 'Search', [100, 100]), el(2, 'Hello', [200, 100]), el(3, 'world', [260, 100]))) },
  });
  assert.equal((await (await okCtx.run()).done).status, 'done');

  const badCtx = fastCtx({ instruction: 'type "hello world" into Search', perception: { analyze: async () => before } });
  const res = await (await badCtx.run()).done;
  assert.equal(res.status, 'failed');
  assert.ok(badCtx.events.some((e) => e.type === 'error' && /typed text not visible/.test(e.message)));
});

test('instant commands honour the run permissions and approval wait', async () => {
  let asked = 0;
  const executor = createRecordingExecutor({ screen });
  const out = await runFastPath({
    instruction: 'press control+alt+delete', executor, emit: () => {}, signal: new AbortController().signal,
    requestApproval: async () => { asked++; return true; }, perception: { analyze: async () => scene() },
    permissions: { system_keys: 'block' },
  });
  assert.equal((await out.done).status, 'failed');
  assert.equal(asked, 0, 'blocked, not asked');
  assert.equal(executor.log.length, 0);

  const slow = await runFastPath({
    instruction: 'press control+alt+delete', executor, emit: () => {}, signal: new AbortController().signal,
    requestApproval: () => new Promise(() => {}), perception: { analyze: async () => scene() },
    approvalTimeoutMs: 30,
  });
  const started = Date.now();
  assert.equal((await slow.done).status, 'failed');
  assert.ok(Date.now() - started < 2000, 'the run’s approval wait applies');
});
