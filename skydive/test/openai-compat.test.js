import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createOpenAICompatProvider, ProviderHttpError } from '../src/providers/openai-compat.js';
import { COMPUTER_FUNCTION, toFunction, fromComputerArgs } from '../src/providers/computer-schema.js';
import { ProviderRefusalError } from '../src/providers/claude.js';
import { KNOWN_TOOLS, classify } from '../src/safety.js';
import { runAgent } from '../src/loop.js';
import { createRecordingExecutor } from '../src/executors/recording.js';
import { startFakeOpenAI, completion, toolCall, chunk } from './fixtures/fake-openai.js';

const PNG = Buffer.from('fakepng');
const shot = { png: PNG, width: 1280, height: 800, note: 'Detected elements:\n[1] button "OK"' };
const DATA_URL = `data:image/png;base64,${PNG.toString('base64')}`;
const NULLS = { coordinate: null, start_coordinate: null, region: null, text: null, scroll_direction: null, scroll_amount: null, duration: null, repeat: null };
const computer = (id, action, args = {}) => toolCall(id, 'computer', { ...NULLS, action, ...args });

let fake;
afterEach(async () => { await fake?.close(); fake = undefined; });

async function setup(opts = {}) {
  fake = await startFakeOpenAI();
  const provider = createOpenAICompatProvider({ baseURL: fake.url, apiKey: 'test-key', model: 'm1', stream: false, ...opts });
  return provider;
}

const imageParts = (messages) => messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === 'image_url');

test('computer function lists the 17 actions in order, every field required and nullable', () => {
  const fn = COMPUTER_FUNCTION.function;
  assert.equal(COMPUTER_FUNCTION.type, 'function');
  assert.equal(fn.name, 'computer');
  assert.equal(typeof fn.description, 'string');
  assert.deepEqual(fn.parameters.properties.action.enum, [...KNOWN_TOOLS]);
  assert.equal(fn.parameters.additionalProperties, false);
  assert.deepEqual(new Set(fn.parameters.required), new Set(Object.keys(fn.parameters.properties)));
  for (const k of Object.keys(NULLS)) {
    assert.ok([fn.parameters.properties[k].type].flat().includes('null'), `${k} is nullable`);
  }
  assert.equal(fn.strict, true);
});

test('toFunction wraps a ToolSpec; strict only when the schema allows it', () => {
  const spec = { name: 'navigate', description: 'Go to a URL', input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'], additionalProperties: false } };
  assert.deepEqual(toFunction(spec, { strict: true }), { type: 'function', function: { name: 'navigate', description: 'Go to a URL', parameters: spec.input_schema, strict: true } });
  assert.equal(toFunction(spec, { strict: false }).function.strict, undefined);
  const loose = { name: 'x', description: 'd', input_schema: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['a'] } };
  assert.equal(toFunction(loose, { strict: true }).function.strict, undefined);
});

test('fromComputerArgs drops null fields', () => {
  assert.deepEqual(fromComputerArgs({ ...NULLS, action: 'left_click', coordinate: [3, 4] }), { name: 'left_click', input: { coordinate: [3, 4] } });
});

test('start sends the computer function, the instruction, the image data URL, the note and the bearer key', async () => {
  const p = await setup({ strict: true });
  fake.reply({ json: completion({ content: 'Looking.', tool_calls: [computer('c1', 'screenshot')], finish_reason: 'tool_calls' }) });
  const step = await p.start('Open the menu', shot);

  const req = fake.requests[0];
  assert.equal(req.method, 'POST');
  assert.equal(req.path, '/v1/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer test-key');
  assert.equal(req.body.model, 'm1');
  assert.equal(req.body.stream, false);
  assert.equal(req.body.parallel_tool_calls, true);
  assert.equal(req.body.reasoning_effort, undefined);
  assert.equal(req.body.tools[0].function.name, 'computer');
  assert.equal(req.body.tools[0].function.strict, true);
  assert.equal(req.body.messages[0].role, 'system');
  const user = req.body.messages[1];
  assert.equal(user.role, 'user');
  assert.deepEqual(user.content[0], { type: 'text', text: 'Open the menu' });
  assert.deepEqual(user.content[1], { type: 'image_url', image_url: { url: DATA_URL } });
  assert.deepEqual(user.content[2], { type: 'text', text: shot.note });

  assert.equal(step.text, 'Looking.');
  assert.deepEqual(step.calls, [{ id: 'c1', name: 'screenshot', input: {} }]);
  assert.equal(step.done, false);
});

test('not strict: the computer function carries no strict flag; extra tools follow it', async () => {
  const tool = { name: 'navigate', description: 'Go', input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'], additionalProperties: false } };
  const p = await setup({ tools: [tool] });
  fake.reply({ json: completion({ content: 'done' }) });
  await p.start('x', shot);
  const { tools } = fake.requests[0].body;
  assert.equal(tools[0].function.strict, undefined);
  assert.equal(tools[1].function.name, 'navigate');
});

test('reasoning_effort is sent only when enabled', async () => {
  const p = await setup({ reasoningEffort: true, effort: 'low' });
  fake.reply({ json: completion({ content: 'done' }) });
  await p.start('x', shot);
  assert.equal(fake.requests[0].body.reasoning_effort, 'low');
});

test('tool calls map to ToolCalls; click and type drop null args; other functions keep their name', async () => {
  const p = await setup();
  fake.reply({ json: completion({
    tool_calls: [
      computer('a', 'left_click', { coordinate: [10, 20] }),
      computer('b', 'type', { text: 'hello' }),
      toolCall('c', 'navigate', { url: 'https://example.com' }),
    ],
    finish_reason: 'tool_calls',
  }) });
  const step = await p.start('x', shot);
  assert.deepEqual(step.calls, [
    { id: 'a', name: 'left_click', input: { coordinate: [10, 20] } },
    { id: 'b', name: 'type', input: { text: 'hello' } },
    { id: 'c', name: 'navigate', input: { url: 'https://example.com' } },
  ]);
  assert.equal(step.done, false);
});

test('step sends one tool message per result, then one user message with images, extraText and the note', async () => {
  const p = await setup();
  fake.reply(
    { json: completion({ tool_calls: [computer('a', 'left_click', { coordinate: [1, 2] }), computer('b', 'screenshot'), computer('c', 'type', { text: 'x' })], finish_reason: 'tool_calls' }) },
    { json: completion({ content: 'All done.' }) },
  );
  await p.start('go', shot);
  const step = await p.step(
    [{ id: 'a', text: 'OK' }, { id: 'b', png: PNG, extraText: 'Detected elements:\n[1] link' }, { id: 'c', isError: true, text: 'Denied by the gate.' }],
    { note: 'Use the second link.' },
  );

  const msgs = fake.requests[1].body.messages;
  const assistant = msgs[2];
  assert.equal(assistant.role, 'assistant');
  assert.deepEqual(assistant.tool_calls.map((c) => c.id), ['a', 'b', 'c']);
  assert.deepEqual(msgs.slice(3, 6), [
    { role: 'tool', tool_call_id: 'a', content: 'OK' },
    { role: 'tool', tool_call_id: 'b', content: '[screenshot attached below]' },
    { role: 'tool', tool_call_id: 'c', content: 'Error: Denied by the gate.' },
  ]);
  const user = msgs[6];
  assert.equal(msgs.length, 7);
  assert.equal(user.role, 'user');
  assert.deepEqual(user.content, [
    { type: 'image_url', image_url: { url: DATA_URL } },
    { type: 'text', text: 'Detected elements:\n[1] link' },
    { type: 'text', text: 'Use the second link.' },
  ]);
  assert.equal(step.done, true);
  assert.equal(step.text, 'All done.');
});

test('step without images or note sends only tool messages', async () => {
  const p = await setup();
  fake.reply(
    { json: completion({ tool_calls: [computer('a', 'left_click', { coordinate: [1, 2] })], finish_reason: 'tool_calls' }) },
    { json: completion({ content: 'ok' }) },
  );
  await p.start('go', shot);
  await p.step([{ id: 'a', text: 'OK' }]);
  const msgs = fake.requests[1].body.messages;
  assert.equal(msgs.at(-1).role, 'tool');
});

test('streaming: content deltas reach onDelta and tool-call fragments are reassembled', async () => {
  const deltas = [];
  const p = await setup({ stream: true, onDelta: (t) => deltas.push(t) });
  const args = JSON.stringify({ ...NULLS, action: 'left_click', coordinate: [5, 6] });
  fake.reply({ sse: [
    chunk({ role: 'assistant', content: '' }),
    chunk({ content: 'Click' }),
    chunk({ content: 'ing.' }),
    chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'computer', arguments: '' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(0, 20) } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(20) } }] }),
    chunk({ tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'computer', arguments: JSON.stringify({ ...NULLS, action: 'screenshot' }) } }] }),
    chunk({}, 'tool_calls'),
  ] });
  const step = await p.start('x', shot);
  assert.equal(fake.requests[0].body.stream, true);
  assert.deepEqual(deltas, ['Click', 'ing.']);
  assert.equal(step.text, 'Clicking.');
  assert.deepEqual(step.calls, [
    { id: 'call_1', name: 'left_click', input: { coordinate: [5, 6] } },
    { id: 'call_2', name: 'screenshot', input: {} },
  ]);
  assert.equal(step.done, false);
});

test('streaming: a plain stop finishes the run', async () => {
  const p = await setup({ stream: true });
  fake.reply({ sse: [chunk({ content: 'Done.' }), chunk({}, 'stop')] });
  const step = await p.start('x', shot);
  assert.deepEqual(step, { calls: [], text: 'Done.', done: true });
});

test('429 then 200 is retried with backoff', async () => {
  const p = await setup();
  fake.reply({ status: 429, json: { error: { message: 'slow down' } } }, { json: completion({ content: 'ok' }) });
  const t0 = Date.now();
  const step = await p.start('x', shot);
  const elapsed = Date.now() - t0;
  assert.equal(step.done, true);
  assert.equal(fake.requests.length, 2);
  assert.ok(elapsed >= 450 && elapsed < 950, `default backoff, waited ${elapsed} ms`);
});

test('Retry-After is honored', async () => {
  const p = await setup();
  fake.reply({ status: 429, headers: { 'retry-after': '1' }, json: {} }, { status: 503, json: {} }, { json: completion({ content: 'ok' }) });
  const t0 = Date.now();
  await p.start('x', shot);
  const elapsed = Date.now() - t0;
  assert.equal(fake.requests.length, 3);
  assert.ok(fake.requests[1].at - fake.requests[0].at >= 950, 'waited the Retry-After second');
  assert.ok(elapsed >= 950 + 900, `then the second backoff step, total ${elapsed} ms`);
});

test('retries give up after `retries` attempts', async () => {
  const p = await setup({ retries: 2 });
  fake.reply({ status: 500, json: {} }, { status: 502, json: { error: { message: 'bad gateway' } } });
  await assert.rejects(p.start('x', shot), (err) => err instanceof ProviderHttpError && err.status === 502);
  assert.equal(fake.requests.length, 2);
});

test('401 throws ProviderHttpError with no retry', async () => {
  const p = await setup();
  fake.reply({ status: 401, json: { error: { message: 'Incorrect API key provided' } } }, { json: completion({ content: 'never' }) });
  await assert.rejects(p.start('x', shot), (err) => {
    assert.ok(err instanceof ProviderHttpError);
    assert.equal(err.status, 401);
    assert.match(err.message, /Incorrect API key provided/);
    return true;
  });
  assert.equal(fake.requests.length, 1);
});

test('invalid JSON arguments become an invalid_arguments call, answered as an error', async () => {
  const p = await setup();
  fake.reply(
    { json: completion({ tool_calls: [toolCall('bad', 'computer', '{"action": "left_cl')], finish_reason: 'tool_calls' }) },
    { json: completion({ content: 'ok' }) },
  );
  const step = await p.start('x', shot);
  assert.equal(step.calls.length, 1);
  assert.equal(step.calls[0].id, 'bad');
  assert.equal(step.calls[0].name, 'invalid_arguments');
  assert.equal(classify(step.calls[0], { width: 1280, height: 800 }).risk, 'deny');

  await p.step([{ id: 'bad', isError: true, text: 'Denied by the Skydive safety gate: unknown tool "invalid_arguments".' }]);
  const tool = fake.requests[1].body.messages.find((m) => m.role === 'tool');
  assert.equal(tool.tool_call_id, 'bad');
  assert.match(tool.content, /^Error: invalid JSON arguments/);
  assert.equal(fake.requests[1].body.messages[2].tool_calls[0].function.arguments, '{"action": "left_cl', 'history replays the raw arguments');
});

test('a tool call the results leave out is still answered', async () => {
  const p = await setup();
  fake.reply(
    { json: completion({ tool_calls: [computer('a', 'screenshot'), computer('b', 'screenshot')], finish_reason: 'tool_calls' }) },
    { json: completion({ content: 'ok' }) },
  );
  await p.start('x', shot);
  await p.step([{ id: 'a', png: PNG }]);
  const tools = fake.requests[1].body.messages.filter((m) => m.role === 'tool');
  assert.deepEqual(tools.map((m) => m.tool_call_id), ['a', 'b']);
  assert.match(tools[1].content, /^Error:/);
});

test('history keeps the last 3 images once more than 5 accumulate', async () => {
  const p = await setup({ maxImages: 3 });
  const pngs = [0, 1, 2, 3, 4, 5, 6].map((i) => Buffer.from(`png-${i}`));
  const url = (b) => `data:image/png;base64,${b.toString('base64')}`;
  fake.reply({ json: completion({ tool_calls: [computer('s0', 'screenshot')], finish_reason: 'tool_calls' }) });
  await p.start('x', { ...shot, png: pngs[0] });
  for (let i = 1; i <= 6; i++) {
    fake.reply({ json: completion({ tool_calls: [computer(`s${i}`, 'screenshot')], finish_reason: 'tool_calls' }) });
    await p.step([{ id: `s${i - 1}`, png: pngs[i] }]);
  }
  const counts = fake.requests.map((r) => imageParts(r.body.messages).length);
  // 1..5 images are sent as-is; the 6th triggers compression down to 3; then 4.
  assert.deepEqual(counts, [1, 2, 3, 4, 5, 3, 4]);
  const last = fake.requests.at(-1).body.messages;
  assert.deepEqual(imageParts(last).map((p) => p.image_url.url), [3, 4, 5, 6].map((i) => url(pngs[i])));
  const placeholders = last.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((p) => p.type === 'text' && p.text === '[earlier screenshot removed to save context]');
  assert.equal(placeholders.length, 3);
  // The compressed prefix stays the same from one request to the next (cache-friendly).
  assert.deepEqual(fake.requests[6].body.messages.slice(0, fake.requests[5].body.messages.length), fake.requests[5].body.messages);
});

test('complete sends response_format without streaming and returns the parsed JSON', async () => {
  const p = await setup({ stream: true });
  const schema = { type: 'object', properties: { report: { type: 'string' } }, required: ['report'], additionalProperties: false };
  fake.reply({ json: completion({ content: '{"report":"all good"}' }) });
  const out = await p.complete({ system: 'Write a report.', prompt: 'Summaries: ...', schema });
  assert.deepEqual(out, { report: 'all good' });
  const body = fake.requests[0].body;
  assert.equal(body.stream, false);
  assert.deepEqual(body.response_format, { type: 'json_schema', json_schema: { name: 'result', schema, strict: true } });
  assert.deepEqual(body.messages, [{ role: 'system', content: 'Write a report.' }, { role: 'user', content: 'Summaries: ...' }]);
  assert.equal(body.tools, undefined);
});

test('refusal throws ProviderRefusalError', async () => {
  const p = await setup();
  fake.reply({ json: completion({ refusal: 'I cannot help with that.' }) });
  await assert.rejects(p.start('x', shot), (err) => err instanceof ProviderRefusalError && /cannot help/.test(err.message));
});

test('length with no tool calls throws', async () => {
  const p = await setup();
  fake.reply({ json: completion({ content: 'trunc', finish_reason: 'length' }) });
  await assert.rejects(p.start('x', shot), /length/);
});

test('abort cancels a pending request', async () => {
  const p = await setup();
  fake.reply({ hang: true });
  const c = new AbortController();
  const pending = p.start('x', shot, { signal: c.signal });
  while (fake.requests.length === 0) await new Promise((r) => setTimeout(r, 10));
  const t0 = Date.now();
  c.abort();
  await assert.rejects(pending, (err) => err.name === 'AbortError');
  assert.ok(Date.now() - t0 < 500);
});

test('abort cancels the retry backoff', async () => {
  const p = await setup();
  fake.reply({ status: 429, headers: { 'retry-after': '20' }, json: {} });
  const c = new AbortController();
  const pending = p.start('x', shot, { signal: c.signal });
  while (fake.requests.length === 0) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 50));
  const t0 = Date.now();
  c.abort();
  await assert.rejects(pending, (err) => err.name === 'AbortError');
  assert.ok(Date.now() - t0 < 500);
  assert.equal(fake.requests.length, 1);
});

test('escalate steps low, medium, high, then null; only reasoning providers escalate', async () => {
  const p = await setup({ reasoningEffort: true, effort: 'low' });
  assert.equal(p.escalate(), 'medium');
  assert.equal(p.escalate(), 'high');
  assert.equal(p.escalate(), null);
  fake.reply({ json: completion({ content: 'ok' }) });
  await p.start('x', shot);
  assert.equal(fake.requests[0].body.reasoning_effort, 'high');

  const plain = createOpenAICompatProvider({ baseURL: fake.url, apiKey: 'k', model: 'm' });
  assert.equal(plain.escalate(), null);
});

test('a network error is retried', async () => {
  fake = await startFakeOpenAI();
  let failures = 1;
  const fetchImpl = async (url, init) => {
    if (failures-- > 0) throw new TypeError('fetch failed');
    return fetch(url, init);
  };
  const p = createOpenAICompatProvider({ baseURL: fake.url, apiKey: 'k', model: 'm', stream: false, fetchImpl });
  fake.reply({ json: completion({ content: 'ok' }) });
  const step = await p.start('x', shot);
  assert.equal(step.done, true);
  assert.equal(fake.requests.length, 1);
});

test('in the loop, invalid JSON arguments come back to the model as an error and the run continues', async () => {
  const p = await setup();
  fake.reply(
    { json: completion({ tool_calls: [toolCall('bad', 'computer', '{not json')], finish_reason: 'tool_calls' }) },
    { json: completion({ tool_calls: [computer('ok', 'left_click', { coordinate: [10, 10] })], finish_reason: 'tool_calls' }) },
    { json: completion({ content: 'Done.' }) },
  );
  const executor = createRecordingExecutor({ screen: { width: 1280, height: 800 } });
  const events = [];
  const out = await runAgent({ instruction: 'x', provider: p, executor, emit: (e) => events.push(e), signal: new AbortController().signal, requestApproval: async () => false });
  assert.equal(out.status, 'done');
  assert.deepEqual(executor.log.map((c) => c.name), ['left_click']);
  const tool = fake.requests[1].body.messages.find((m) => m.role === 'tool');
  assert.match(tool.content, /^Error: invalid JSON arguments/);
});

test('extra tool-call fields (Gemini thought signatures) go back unchanged, streamed or not', async () => {
  const extra = { google: { thought_signature: 'sig-abc' } };
  for (const stream of [false, true]) {
    const p = await setup({ stream });
    const tc = { ...computer('c1', 'screenshot'), extra_content: extra };
    if (stream) {
      const { index: _i, ...rest } = { index: 0, ...tc };
      fake.reply({ sse: [chunk({ tool_calls: [{ index: 0, ...rest }] }), chunk({}, 'tool_calls')] });
    } else {
      fake.reply({ json: completion({ tool_calls: [tc], finish_reason: 'tool_calls' }) });
    }
    fake.reply({ json: completion({ content: 'Done.' }) });
    await p.start('x', shot);
    await p.step([{ id: 'c1', png: PNG }]);
    const assistant = fake.requests[1].body.messages.find((m) => m.role === 'assistant');
    assert.deepEqual(assistant.tool_calls[0].extra_content, extra, `stream=${stream}`);
    assert.equal(assistant.tool_calls[0].index, undefined);
    await fake.close(); fake = undefined;
  }
});
