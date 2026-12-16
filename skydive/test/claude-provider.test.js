import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClaudeProvider, ProviderRefusalError } from '../src/providers/claude.js';

const PNG = Buffer.from('fakepng');
const shot = { png: PNG, width: 1280, height: 800 };

function fakeClient(responses) {
  const requests = [];
  const options = [];
  const create = async (params, opts) => {
    requests.push(structuredClone(params));
    options.push(opts);
    const r = responses.shift();
    if (!r) throw new Error('no more responses');
    return r;
  };
  return { requests, options, client: { messages: { create }, beta: { messages: { create } } } };
}

const toolUse = (id, name, input = {}) => ({ type: 'tool_use', id, name, toolset_name: 'computer', input });
const reply = (content, stop_reason = 'tool_use') => ({ content, stop_reason, stop_details: null });

test('first request carries the computer toolset, the instruction and the screenshot', async () => {
  const { client, requests } = fakeClient([reply([{ type: 'text', text: 'Looking.' }, toolUse('t1', 'screenshot')])]);
  const p = createClaudeProvider({ client, fallbacks: false });
  const step = await p.start('Open the menu', shot);

  const req = requests[0];
  assert.equal(req.model, 'claude-opus-5-5');
  assert.deepEqual(req.tools[0], { type: 'computer_toolset_20260801' });
  assert.deepEqual(req.betas, ['thinking-display-updates-2026-08-18']);
  assert.equal(req.fallbacks, undefined);
  assert.deepEqual(req.output_config, { effort: 'high' });
  const [text, image] = req.messages[0].content;
  assert.equal(text.text, 'Open the menu');
  assert.deepEqual(image.source, { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') });

  assert.equal(step.text, 'Looking.');
  assert.deepEqual(step.calls, [{ id: 't1', name: 'screenshot', input: {} }]);
  assert.equal(step.done, false);
});

test('fallbacks are enabled by default through the beta endpoint', async () => {
  const { client, requests } = fakeClient([reply([{ type: 'text', text: 'done' }], 'end_turn')]);
  await createClaudeProvider({ client }).start('x', shot);
  assert.deepEqual(requests[0].betas, ['thinking-display-updates-2026-08-18', 'server-side-fallback-2026-07-01']);
  assert.equal(requests[0].fallbacks, 'default');
});

test('tool results echo toolset_name and ids, images only for screenshot/zoom', async () => {
  const { client, requests } = fakeClient([
    reply([toolUse('a', 'left_click', { coordinate: [1, 2] }), toolUse('b', 'screenshot')]),
    reply([{ type: 'text', text: 'All done.' }], 'end_turn'),
  ]);
  const p = createClaudeProvider({ client, fallbacks: false });
  const first = await p.start('go', shot);
  assert.equal(first.calls.length, 2);

  const step = await p.step([{ id: 'a', text: 'OK' }, { id: 'b', png: PNG }]);
  const msgs = requests[1].messages;
  assert.equal(msgs[1].role, 'assistant');
  assert.deepEqual(msgs[1].content, requests[1].messages[1].content);
  const last = msgs.at(-1);
  assert.equal(last.role, 'user');
  const [r1, r2] = last.content;
  assert.deepEqual(r1, { type: 'tool_result', tool_use_id: 'a', toolset_name: 'computer', content: [{ type: 'text', text: 'OK' }] });
  assert.equal(r2.tool_use_id, 'b');
  assert.equal(r2.toolset_name, 'computer');
  assert.equal(r2.content[0].type, 'image');
  assert.equal(step.done, true);
  assert.equal(step.text, 'All done.');
});

test('assistant content is replayed unmodified, thinking blocks included', async () => {
  const thinking = { type: 'thinking', thinking: '', signature: 'sig' };
  const { client, requests } = fakeClient([
    reply([thinking, toolUse('a', 'screenshot')]),
    reply([{ type: 'text', text: 'ok' }], 'end_turn'),
  ]);
  const p = createClaudeProvider({ client, fallbacks: false });
  await p.start('go', shot);
  await p.step([{ id: 'a', png: PNG }]);
  assert.deepEqual(requests[1].messages[1].content[0], thinking);
});

test('error results carry is_error and the message', async () => {
  const { client, requests } = fakeClient([
    reply([toolUse('a', 'type', { text: 'x' })]),
    reply([{ type: 'text', text: 'ok' }], 'end_turn'),
  ]);
  const p = createClaudeProvider({ client, fallbacks: false });
  await p.start('go', shot);
  await p.step([{ id: 'a', isError: true, text: 'Denied' }]);
  const r = requests[1].messages.at(-1).content[0];
  assert.equal(r.is_error, true);
  assert.equal(r.content, 'Denied');
  assert.equal(r.toolset_name, 'computer');
});

test('refusal rejects with ProviderRefusalError', async () => {
  const { client } = fakeClient([{ content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: 'no' } }]);
  await assert.rejects(createClaudeProvider({ client, fallbacks: false }).start('x', shot), ProviderRefusalError);
});

test('max_tokens without tool calls is an error, not completion', async () => {
  const { client } = fakeClient([reply([{ type: 'text', text: 'trunc' }], 'max_tokens')]);
  await assert.rejects(createClaudeProvider({ client, fallbacks: false }).start('x', shot), /max_tokens/);
});

test('progress-update thinking blocks become the step text, in order with text blocks', async () => {
  const { client, requests } = fakeClient([reply([
    { type: 'thinking', thinking: '', signature: 'a' },
    { type: 'thinking', thinking: 'The menu is closed; opening it.', signature: 'b' },
    toolUse('t1', 'left_click', { coordinate: [5, 5] }),
    { type: 'thinking', thinking: 'This part of the response was interrupted before it finished.', signature: 'c' },
  ])]);
  const p = createClaudeProvider({ client });
  const step = await p.start('Open the menu', shot);
  assert.deepEqual(requests[0].thinking, { type: 'adaptive', display: 'updates' });
  assert.ok(requests[0].betas.includes('thinking-display-updates-2026-08-18'));
  assert.ok(requests[0].betas.includes('server-side-fallback-2026-07-01'));
  assert.equal(step.text, 'The menu is closed; opening it.');
});

test('the abort signal reaches the API request', async () => {
  const { client, options } = fakeClient([reply([toolUse('t1', 'screenshot')])]);
  const p = createClaudeProvider({ client });
  const c = new AbortController();
  await p.start('x', shot, { signal: c.signal });
  assert.equal(options[0]?.signal, c.signal);
});

test('every request sets top-level cache_control for prefix caching', async () => {
  const { client, requests } = fakeClient([
    reply([toolUse('a', 'screenshot')]),
    reply([{ type: 'text', text: 'ok' }], 'end_turn'),
  ]);
  const p = createClaudeProvider({ client, fallbacks: false });
  await p.start('go', shot);
  await p.step([{ id: 'a', png: PNG }]);
  for (const r of requests) assert.deepEqual(r.cache_control, { type: 'ephemeral' });
});

test('the note is appended as text to that user turn, on start and on step', async () => {
  const { client, requests } = fakeClient([
    reply([toolUse('a', 'left_click', { coordinate: [1, 1] })]),
    reply([{ type: 'text', text: 'ok' }], 'end_turn'),
  ]);
  const p = createClaudeProvider({ client, fallbacks: false });
  await p.start('go', { ...shot, note: 'Detected elements:' }, { note: 'Hurry.' });
  const first = requests[0].messages[0].content;
  assert.deepEqual(first.slice(2), [{ type: 'text', text: 'Detected elements:' }, { type: 'text', text: 'Hurry.' }]);

  await p.step([{ id: 'a', text: 'OK' }], { note: 'Use the menu instead.' });
  const last = requests[1].messages.at(-1).content;
  assert.equal(last[0].type, 'tool_result');
  assert.deepEqual(last.at(-1), { type: 'text', text: 'Use the menu instead.' });
  assert.equal(last.length, 2);
});

test('escalate raises effort one level at a time up to max, and later requests use it', async () => {
  const { client, requests } = fakeClient([reply([{ type: 'text', text: 'ok' }], 'end_turn')]);
  const p = createClaudeProvider({ client, fallbacks: false, effort: 'low' });
  assert.equal(p.escalate(), 'medium');
  assert.equal(p.escalate(), 'high');
  assert.equal(p.escalate(), 'xhigh');
  assert.equal(p.escalate(), 'max');
  assert.equal(p.escalate(), null);
  await p.start('x', shot);
  assert.deepEqual(requests[0].output_config, { effort: 'max' });
});

test('complete asks for structured output and returns the parsed JSON', async () => {
  const schema = { type: 'object', properties: { tasks: { type: 'array', items: { type: 'string' } } }, required: ['tasks'], additionalProperties: false };
  const { client, requests, options } = fakeClient([reply([{ type: 'text', text: '{"tasks":["a","b"]}' }], 'end_turn')]);
  const p = createClaudeProvider({ client, fallbacks: false, effort: 'medium' });
  const c = new AbortController();
  const out = await p.complete({ system: 'Plan.', prompt: 'Do two things', schema, signal: c.signal });
  assert.deepEqual(out, { tasks: ['a', 'b'] });
  const req = requests[0];
  assert.deepEqual(req.output_config, { effort: 'medium', format: { type: 'json_schema', schema } });
  assert.equal(req.system, 'Plan.');
  assert.deepEqual(req.messages, [{ role: 'user', content: 'Do two things' }]);
  assert.deepEqual(req.cache_control, { type: 'ephemeral' });
  assert.equal(req.tools, undefined);
  assert.equal(options[0]?.signal, c.signal);
});

test('complete keeps the conversation untouched', async () => {
  const { client, requests } = fakeClient([
    reply([toolUse('a', 'screenshot')]),
    reply([{ type: 'text', text: '{"report":"r"}' }], 'end_turn'),
    reply([{ type: 'text', text: 'ok' }], 'end_turn'),
  ]);
  const p = createClaudeProvider({ client, fallbacks: false });
  await p.start('go', shot);
  await p.complete({ system: 's', prompt: 'p', schema: { type: 'object' } });
  await p.step([{ id: 'a', png: PNG }]);
  assert.equal(requests[2].messages.length, 3);
});

test('complete rejects on refusal', async () => {
  const { client } = fakeClient([{ content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: 'no' } }]);
  await assert.rejects(createClaudeProvider({ client }).complete({ system: 's', prompt: 'p', schema: { type: 'object' } }), ProviderRefusalError);
});

/** A client whose beta.messages.stream emits `events` ([name, ...args]) and then resolves `final`. */
function streamingClient(final, events) {
  const requests = [];
  const options = [];
  const stream = (params, opts) => {
    requests.push(structuredClone(params));
    options.push(opts);
    const handlers = {};
    const emitted = new Promise((resolve) => setImmediate(() => {
      for (const [name, ...args] of events) for (const fn of handlers[name] ?? []) fn(...args);
      resolve();
    }));
    const s = {
      on(name, fn) { (handlers[name] ??= []).push(fn); return s; },
      async finalMessage() { await emitted; return final; },
    };
    return s;
  };
  const create = async () => { throw new Error('create must not be called when streaming'); };
  return { requests, options, client: { beta: { messages: { create, stream } } } };
}

test('with onDelta, the provider streams: text and non-empty thinking deltas, then finalMessage', async () => {
  const final = reply([
    { type: 'thinking', thinking: 'Opening the menu.', signature: 's' },
    { type: 'text', text: 'Clicking.' },
    toolUse('t1', 'left_click', { coordinate: [5, 5] }),
  ]);
  const { client, requests, options } = streamingClient(final, [
    ['thinking', '', ''],
    ['thinking', 'Opening the menu.', 'Opening the menu.'],
    ['text', 'Click', 'Click'],
    ['text', 'ing.', 'Clicking.'],
  ]);
  const deltas = [];
  const p = createClaudeProvider({ client, onDelta: (t) => deltas.push(t) });
  const c = new AbortController();
  const step = await p.start('Open the menu', shot, { signal: c.signal });
  assert.deepEqual(deltas, ['Opening the menu.', 'Click', 'ing.']);
  assert.equal(step.text, 'Opening the menu.\nClicking.');
  assert.deepEqual(step.calls, [{ id: 't1', name: 'left_click', input: { coordinate: [5, 5] } }]);
  assert.deepEqual(requests[0].tools[0], { type: 'computer_toolset_20260801' });
  assert.deepEqual(requests[0].cache_control, { type: 'ephemeral' });
  assert.equal(options[0]?.signal, c.signal);
});

test('without onDelta the provider uses create even when stream exists', async () => {
  const { client, requests } = fakeClient([reply([{ type: 'text', text: 'ok' }], 'end_turn')]);
  client.beta.messages.stream = () => { throw new Error('stream must not be called'); };
  await createClaudeProvider({ client }).start('x', shot);
  assert.equal(requests.length, 1);
});
