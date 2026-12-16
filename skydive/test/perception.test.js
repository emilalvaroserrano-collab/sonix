import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPerceptionClient, formatScene, findElements, waitForText, createGrounding, GROUNDING_TOOLS,
} from '../src/perception.js';
import { runAgent } from '../src/loop.js';
import { createScriptedProvider } from '../src/providers/scripted.js';
import { createRecordingExecutor } from '../src/executors/recording.js';
import { createClaudeProvider } from '../src/providers/claude.js';

const screen = { width: 1280, height: 800 };
const el = (id, label, center, extra = {}) => ({
  id, kind: 'text', label, center, box: [center[0] - 20, center[1] - 10, center[0] + 20, center[1] + 10], conf: 0.9, ...extra,
});
const scene = (...elements) => ({ width: 1280, height: 800, elements });
const fakePerception = (...scenes) => {
  const calls = [];
  return { calls, analyze: async (png, key) => { calls.push(key); return scenes.length > 1 ? scenes.shift() : scenes[0]; } };
};

test('perception client returns null when the service is unreachable', async () => {
  const client = createPerceptionClient({ url: 'http://127.0.0.1:1', timeoutMs: 500 });
  assert.equal(await client.analyze(Buffer.from('x')), null);
});

test('formatScene lists ids, kinds, labels and centers, and truncates', () => {
  const s = scene(el(1, 'Save', [100, 50]), el(2, 'person', [300, 300], { kind: 'control' }));
  assert.equal(formatScene(s), '[1] text "Save" @ (100,50)\n[2] control "person" @ (300,300)');
  const many = scene(...Array.from({ length: 5 }, (_, i) => el(i + 1, `w${i}`, [i, i])));
  assert.match(formatScene(many, 2), /… 3 more elements/);
});

test('findElements ranks exact, word, prefix, then substring matches', () => {
  const s = scene(
    el(1, 'Save as…', [10, 10], { conf: 0.99 }),
    el(2, 'Save', [20, 20], { conf: 0.6 }),
    el(3, 'Open Save Cancel', [30, 30], { words: [{ text: 'Open', box: [0, 20, 10, 40] }, { text: 'Save', box: [12, 20, 24, 40] }, { text: 'Cancel', box: [26, 20, 40, 40] }] }),
    el(4, 'Autosave', [40, 40]),
  );
  const found = findElements(s, 'save');
  assert.deepEqual(found.map((e) => e.id), [2, 3, 1, 4]);
  assert.deepEqual(found[1].center, [18, 30]);
  assert.equal(found[1].label, 'Save');
  assert.deepEqual(findElements(s, 'nothing'), []);
  assert.deepEqual(findElements(null, 'save'), []);
});

test('waitForText resolves when the text appears on the third poll', async () => {
  const perception = fakePerception(scene(), scene(), scene(el(7, 'Upload complete', [5, 5])));
  const found = await waitForText({
    executor: createRecordingExecutor({ screen }), perception, text: 'upload complete', timeoutMs: 5000, intervalMs: 1,
    signal: new AbortController().signal,
  });
  assert.equal(found.id, 7);
  assert.equal(perception.calls.length, 3);
});

test('waitForText gives up after the timeout', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const pending = waitForText({
      executor: createRecordingExecutor({ screen }), perception: fakePerception(scene()), text: 'never', timeoutMs: 1000, intervalMs: 250,
      signal: new AbortController().signal,
    });
    for (let i = 0; i < 10; i++) { await new Promise((r) => setImmediate(r)); mock.timers.tick(250); }
    assert.equal(await pending, null);
  } finally {
    mock.timers.reset();
  }
});

test('grounding tools are strict custom tools', () => {
  assert.deepEqual(GROUNDING_TOOLS.map((t) => t.name), ['click_element', 'wait_for_text']);
  for (const t of GROUNDING_TOOLS) {
    assert.equal(t.strict, true);
    assert.equal(t.input_schema.additionalProperties, false);
  }
});

test('provider sends grounding tools next to the toolset and element text after screenshots', async () => {
  const requests = [];
  const responses = [
    { content: [{ type: 'tool_use', id: 'a', name: 'screenshot', toolset_name: 'computer', input: {} }], stop_reason: 'tool_use' },
    { content: [{ type: 'tool_use', id: 'b', name: 'click_element', input: { element_id: 1 } }], stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' },
  ];
  const create = async (p) => { requests.push(structuredClone(p)); return responses.shift(); };
  const p = createClaudeProvider({ client: { messages: { create }, beta: { messages: { create } } }, fallbacks: false, extraTools: GROUNDING_TOOLS });
  await p.start('go', { png: Buffer.from('x'), width: 1, height: 1, note: 'Detected elements:\n[1] text "Save" @ (1,1)' });
  assert.deepEqual(requests[0].tools.map((t) => t.type ?? t.name), ['computer_toolset_20260801', 'click_element', 'wait_for_text']);
  assert.equal(requests[0].messages[0].content[2].text, 'Detected elements:\n[1] text "Save" @ (1,1)');

  await p.step([{ id: 'a', png: Buffer.from('y'), extraText: 'Detected elements:\n[1] text "Save" @ (1,1)' }]);
  const shotResult = requests[1].messages.at(-1).content[0];
  assert.equal(shotResult.content[0].type, 'image');
  assert.equal(shotResult.content[1].text, 'Detected elements:\n[1] text "Save" @ (1,1)');

  await p.step([{ id: 'b', text: 'OK' }]);
  const custom = requests[2].messages.at(-1).content[0];
  assert.equal(custom.toolset_name, undefined);
  assert.equal(custom.tool_use_id, 'b');
});

function groundedRun({ steps, perception, executor = createRecordingExecutor({ screen }) }) {
  const provider = createScriptedProvider(steps);
  const events = [];
  const controller = new AbortController();
  const emit = (e) => events.push(e);
  const grounding = createGrounding({ perception, executor })({ emit, signal: controller.signal });
  const run = runAgent({
    instruction: 'x', provider, executor, emit, signal: controller.signal, requestApproval: async () => true, ...grounding,
  });
  return { run, provider, executor, events };
}

test('click_element clicks the center of the element the model last saw', async () => {
  const { run, executor, provider, events } = groundedRun({
    steps: [
      { calls: [{ id: 'c1', name: 'click_element', input: { element_id: 2 } }], text: '', done: false },
      { calls: [{ id: 'c2', name: 'click_element', input: { element_id: 1, button: 'double' } }], text: '', done: false },
      { calls: [], text: '', done: true },
    ],
    perception: fakePerception(scene(el(1, 'File', [40, 12]), el(2, 'Save', [400, 300]))),
  });
  assert.equal((await run).status, 'done');
  assert.deepEqual(executor.log.map((c) => [c.name, c.input.coordinate]), [['left_click', [400, 300]], ['double_click', [40, 12]]]);
  assert.deepEqual(provider.received[0], [{ id: 'c1', text: 'OK' }]);
  const observe = events.find((e) => e.type === 'observe');
  assert.equal(observe.elements.length, 2);
  assert.ok(events.some((e) => e.type === 'verify' && e.elements));
});

test('click_element goes through the safety gate', async () => {
  const { run, executor, provider } = groundedRun({
    steps: [{ calls: [{ id: 'c1', name: 'click_element', input: { element_id: 1 } }], text: '', done: false }, { calls: [], done: true, text: '' }],
    perception: fakePerception(scene(el(1, 'Off', [5000, 10]))),
  });
  await run;
  assert.equal(executor.log.length, 0);
  assert.match(provider.received[0][0].text, /safety gate/);
});

test('an unknown element id is an error result', async () => {
  const { run, executor, provider } = groundedRun({
    steps: [{ calls: [{ id: 'c1', name: 'click_element', input: { element_id: 9 } }], text: '', done: false }, { calls: [], done: true, text: '' }],
    perception: fakePerception(scene(el(1, 'Save', [10, 10]))),
  });
  await run;
  assert.equal(executor.log.length, 0);
  assert.equal(provider.received[0][0].isError, true);
  assert.match(provider.received[0][0].text, /unknown element id 9/i);
});

test('wait_for_text reports where the text appeared', async () => {
  const { run, provider } = groundedRun({
    steps: [{ calls: [{ id: 'w1', name: 'wait_for_text', input: { text: 'Done', timeout_s: 5 } }], text: '', done: false }, { calls: [], done: true, text: '' }],
    perception: fakePerception(scene(el(3, 'Done', [70, 80]))),
  });
  await run;
  assert.match(provider.received[0][0].text, /Found "Done" at \(70,80\) \[3\]/);
});

test('after wait_for_text, element ids mean what the model was last shown', async () => {
  const before = scene(el(1, 'File', [5, 5]), el(2, 'Save', [25, 5]));
  const after = scene(el(1, 'Loaded', [25, 5]), el(2, 'Delete', [60, 60]), el(3, 'Save', [25, 40]));
  const { run, executor, provider } = groundedRun({
    steps: [
      { calls: [{ id: 'w1', name: 'wait_for_text', input: { text: 'Loaded', timeout_s: 5 } }], text: '', done: false },
      { calls: [{ id: 'c1', name: 'click_element', input: { element_id: 2 } }], text: '', done: false },
      { calls: [], done: true, text: '' },
    ],
    perception: fakePerception(before, after),
  });
  await run;
  // The model is shown the new list with the result, so id 2 is "Delete" for both sides.
  assert.match(provider.received[0][0].text, /\[2\] text "Delete"/);
  assert.deepEqual(executor.log.at(-1).input.coordinate, [60, 60]);
});

test('wait_for_text rejects a timeout above 60 s', async () => {
  const { run, provider } = groundedRun({
    steps: [{ calls: [{ id: 'w1', name: 'wait_for_text', input: { text: 'Done', timeout_s: 600 } }], text: '', done: false }, { calls: [], done: true, text: '' }],
    perception: fakePerception(scene()),
  });
  await run;
  assert.equal(provider.received[0][0].isError, true);
});

test('when perception is down the agent still runs on screenshots alone', async () => {
  const { run, events, provider } = groundedRun({
    steps: [{ calls: [{ id: 's', name: 'screenshot', input: {} }], text: '', done: false }, { calls: [], done: true, text: '' }],
    perception: { analyze: async () => null },
  });
  assert.equal((await run).status, 'done');
  assert.equal(events.find((e) => e.type === 'observe').elements, undefined);
  assert.equal(provider.received[0][0].extraText, undefined);
});
