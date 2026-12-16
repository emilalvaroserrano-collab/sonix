import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createService } from '../src/server.js';
import { createScriptedProvider } from '../src/providers/scripted.js';
import { createRecordingExecutor } from '../src/executors/recording.js';
import { createSettingsStore } from '../src/settings.js';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const screen = { width: 1280, height: 800 };
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const call = (id, name, input = {}) => ({ id, name, input });
const step = (calls, text = '', done = false) => ({ calls, text, done });

let svc;
afterEach(async () => { await svc?.close(); svc = undefined; });

async function start(steps, opts = {}) {
  svc = createService({
    makeProvider: () => createScriptedProvider(steps),
    executor: createRecordingExecutor({ screen, shots: [PNG] }),
    ...opts,
  });
  const { port } = await svc.listen(0);
  return `http://127.0.0.1:${port}`;
}

const post = (url, body, headers = {}) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** Collect SSE events until `until(event)` is true. */
async function collect(base, until, headers = {}) {
  const res = await fetch(`${base}/events`, { headers });
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const events = [];
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const type = /^event: (.+)$/m.exec(chunk)?.[1];
      const data = /^data: (.+)$/m.exec(chunk)?.[1];
      const id = /^id: (.+)$/m.exec(chunk)?.[1];
      if (!type || !data) continue;
      const ev = { type, ...JSON.parse(data), ...(id ? { sseId: id } : {}) };
      events.push(ev);
      if (until(ev)) { reader.cancel(); return events; }
    }
  }
  return events;
}

/** Raw request so we can set Host freely. */
function rawGet(port, path, headers) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
}

test('GET /health answers ok', async () => {
  const base = await start([]);
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
});

test('POST /run starts a run and /events streams it to done', async () => {
  const base = await start([step([call('a', 'left_click', { coordinate: [1, 1] })], 'Clicking'), step([], 'Done', true)]);
  const res = await post(`${base}/run`, { instruction: 'click it' });
  assert.equal(res.status, 202);
  const { runId, mode } = await res.json();
  assert.ok(runId);
  assert.equal(mode, 'agent');
  const events = await collect(base, (e) => e.type === 'done');
  assert.deepEqual(events.map((e) => e.type), ['run_start', 'observe', 'plan', 'action', 'result', 'verify', 'plan', 'done']);
  assert.ok(events.every((e) => e.runId === runId));
  const observe = events.find((e) => e.type === 'observe');
  assert.equal(observe.png, undefined);
  assert.ok(observe.screenId);
});

test('/events frames carry ids; a reconnect with Last-Event-ID replays only what it missed', async () => {
  const base = await start([step([], 'Done', true)]);
  await post(`${base}/run`, { instruction: 'x' });
  const all = await collect(base, (e) => e.type === 'done');
  assert.ok(all.every((e) => e.sseId), 'every frame has an id');
  assert.equal(new Set(all.map((e) => e.sseId)).size, all.length, 'ids are unique');
  const cut = all[1].sseId;
  const rest = await collect(base, (e) => e.type === 'done', { 'last-event-id': cut });
  assert.deepEqual(rest.map((e) => e.sseId), all.slice(2).map((e) => e.sseId));
  // An id from another service instance (e.g. before a restart) replays everything.
  const fresh = await collect(base, (e) => e.type === 'done', { 'last-event-id': 'someoneelse-3' });
  assert.equal(fresh.length, all.length);
});

test('screens are served as PNG; unknown ids are 404', async () => {
  const base = await start([step([], 'Done', true)]);
  await post(`${base}/run`, { instruction: 'x' });
  const events = await collect(base, (e) => e.type === 'done');
  const { screenId } = events.find((e) => e.type === 'observe');
  const img = await fetch(`${base}/screen/${screenId}`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG);
  assert.equal((await fetch(`${base}/screen/nope`)).status, 404);
});

test('a second run while one is active is rejected with 409', async () => {
  const never = { start: () => new Promise(() => {}), step: async () => ({}) };
  svc = createService({ makeProvider: () => never, executor: createRecordingExecutor({ screen }) });
  const { port } = await svc.listen(0);
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await post(`${base}/run`, { instruction: 'a' })).status, 202);
  assert.equal((await post(`${base}/run`, { instruction: 'b' })).status, 409);
});

test('empty, oversized or malformed instructions are rejected with 400', async () => {
  const base = await start([]);
  assert.equal((await post(`${base}/run`, { instruction: '   ' })).status, 400);
  assert.equal((await post(`${base}/run`, { instruction: 'x'.repeat(4001) })).status, 400);
  const bad = await fetch(`${base}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
  assert.equal(bad.status, 400);
  const huge = await fetch(`${base}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ instruction: 'x', pad: 'y'.repeat(70_000) }) });
  assert.equal(huge.status, 413);
});

test('a foreign Origin is rejected on every route', async () => {
  const base = await start([]);
  const evil = { origin: 'http://evil.example' };
  assert.equal((await fetch(`${base}/health`, { headers: evil })).status, 403);
  assert.equal((await post(`${base}/run`, { instruction: 'x' }, evil)).status, 403);
  assert.equal((await post(`${base}/stop`, {}, evil)).status, 403);
  assert.equal((await fetch(`${base}/events`, { headers: evil })).status, 403);
});

test('a foreign Host header (DNS rebinding) is rejected', async () => {
  await start([]);
  const port = svc.address().port;
  assert.equal(await rawGet(port, '/health', { host: 'evil.example:80' }), 403);
  assert.equal(await rawGet(port, '/health', { host: `localhost:${port}` }), 200);
});

test('an allowed Origin gets CORS headers and preflight succeeds', async () => {
  const base = await start([]);
  const origin = { origin: 'http://localhost:3000' };
  const res = await fetch(`${base}/health`, { headers: origin });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:3000');
  const pre = await fetch(`${base}/run`, { method: 'OPTIONS', headers: { ...origin, 'access-control-request-method': 'POST' } });
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get('access-control-allow-methods'), /POST/);
});

test('approval flow: request over SSE, POST /approve resumes the run', async () => {
  const base = await start([step([call('a', 'type', { text: 'sudo ls' })]), step([], '', true)]);
  await post(`${base}/run`, { instruction: 'x' });
  const upto = await collect(base, (e) => e.type === 'approval_request');
  const req = upto.at(-1);
  assert.equal(req.reason.length > 0, true);
  assert.equal((await post(`${base}/approve`, { approvalId: req.id, approved: true })).status, 204);
  const rest = await collect(base, (e) => e.type === 'done');
  assert.ok(rest.some((e) => e.type === 'approval_result' && e.approved === true));
  assert.equal((await post(`${base}/approve`, { approvalId: 'unknown', approved: true })).status, 404);
});

test('POST /stop ends the active run as stopped', async () => {
  const base = await start([step([call('a', 'type', { text: 'sudo ls' })]), step([], '', true)]);
  await post(`${base}/run`, { instruction: 'x' });
  await collect(base, (e) => e.type === 'approval_request');
  assert.equal((await post(`${base}/stop`, {})).status, 204);
  const events = await collect(base, (e) => e.type === 'stopped');
  assert.equal(events.at(-1).type, 'stopped');
  assert.equal((await post(`${base}/run`, { instruction: 'again' })).status, 202);
});

test('the server listens on 127.0.0.1 only', async () => {
  await start([]);
  assert.equal(svc.address().address, '127.0.0.1');
});

// --- engines, swarm, steer, streaming, backpressure ---

class EngineError extends Error { constructor(m) { super(m); this.name = 'EngineError'; } }

test('POST /run passes the chosen engine to makeProvider; an engine without credentials is 400', async () => {
  const seen = [];
  const base = await start([], {
    resolveEngine: (text) => {
      if (text === 'grok') throw new EngineError('provider "grok" has no credentials: set XAI_API_KEY');
      return { provider: text ?? 'claude', model: 'm' };
    },
    makeProvider: ({ engine } = {}) => { seen.push(engine); return createScriptedProvider([step([], 'ok', true)]); },
  });
  const bad = await post(`${base}/run`, { instruction: 'x', engine: 'grok' });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /XAI_API_KEY/);
  const events = collect(base, (e) => e.type === 'done');
  const ok = await post(`${base}/run`, { instruction: 'x', engine: 'openai' });
  assert.equal(ok.status, 202);
  await events;
  assert.deepEqual(seen, [{ provider: 'openai', model: 'm' }]);
});

test('mode swarm runs the swarm callback; unknown modes and a missing swarm are 400', async () => {
  let ctxSeen;
  const base = await start([], {
    resolveEngine: () => ({ provider: 'claude', model: 'm' }),
    runSwarm: async (ctx) => { ctxSeen = ctx; ctx.emit({ type: 'swarm_report', text: 'done' }); },
  });
  assert.equal((await post(`${base}/run`, { instruction: 'x', mode: 'party' })).status, 400);
  const events = collect(base, (e) => e.type === 'swarm_report');
  const res = await post(`${base}/run`, { instruction: 'two things', mode: 'swarm' });
  assert.equal(res.status, 202);
  assert.equal((await res.json()).mode, 'swarm');
  await events;
  assert.equal(ctxSeen.instruction, 'two things');
  assert.deepEqual(ctxSeen.engine, { provider: 'claude', model: 'm' });
  assert.equal(typeof ctxSeen.takeSteer, 'function');

  await svc.close();
  const base2 = await start([]);
  assert.equal((await post(`${base2}/run`, { instruction: 'x', mode: 'swarm' })).status, 400);
});

test('swarm approvals are keyed by task and call id, so parallel tasks do not collide', async () => {
  let answers;
  const base = await start([], {
    runSwarm: async ({ requestApproval }) => {
      const c = call('a1', 'type', { text: 'sudo x' });
      answers = await Promise.all([
        requestApproval(c, 'r', { taskId: 't1', agent: 'desktop' }),
        requestApproval(c, 'r', { taskId: 't2', agent: 'playwright' }),
      ]);
    },
  });
  const res = await post(`${base}/run`, { instruction: 'x', mode: 'swarm' });
  assert.equal(res.status, 202);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await post(`${base}/approve`, { approvalId: 't2/a1', approved: true })).status, 204);
  assert.equal((await post(`${base}/approve`, { approvalId: 't1/a1', approved: false })).status, 204);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(answers, [false, true]);
});

test('POST /steer queues a note for the next step; 409 without a run, 400 when empty', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const provider = createScriptedProvider([step([], 'done', true)]);
  const base = await start([], {
    makeProvider: () => ({
      ...provider,
      async start() { await gate; return step([call('c1', 'wait', { duration: 0 })], 'waiting'); },
      step: (results, opts) => provider.step(results, opts),
    }),
  });
  assert.equal((await post(`${base}/steer`, { text: 'hi' })).status, 409);
  const events = collect(base, (e) => e.type === 'done');
  await post(`${base}/run`, { instruction: 'x' });
  assert.equal((await post(`${base}/steer`, { text: '  ' })).status, 400);
  assert.equal((await post(`${base}/steer`, { text: 'use the blue button' })).status, 202);
  release();
  const evs = await events;
  assert.ok(evs.some((e) => e.type === 'steer' && e.text === 'use the blue button'));
  assert.deepEqual(provider.notes, ['use the blue button']);
});

test('streaming deltas reach clients as plan_delta and are not kept for replay', async () => {
  const base = await start([], {
    makeProvider: ({ onDelta } = {}) => ({
      async start() { onDelta?.('Hel'); onDelta?.('lo'); await new Promise((r) => setTimeout(r, 80)); return { calls: [], text: 'Hello', done: true }; },
      async step() { throw new Error('unused'); },
    }),
  });
  const events = collect(base, (e) => e.type === 'done');
  await post(`${base}/run`, { instruction: 'x' });
  const evs = await events;
  const deltas = evs.filter((e) => e.type === 'plan_delta').map((e) => e.text).join('');
  assert.equal(deltas, 'Hello');
  assert.ok(evs.findIndex((e) => e.type === 'plan_delta') < evs.findIndex((e) => e.type === 'plan'));
  const replay = await collect(base, (e) => e.type === 'done');
  assert.equal(replay.filter((e) => e.type === 'plan_delta').length, 0);
});

test('a client that stops reading is disconnected once its buffer passes the limit', async () => {
  const big = 'x'.repeat(256 * 1024);
  const steps = [];
  for (let i = 0; i < 40; i++) steps.push(step([call(`w${i}`, 'wait', { duration: 0 })], big)); // 10 MB in all
  steps.push(step([], 'done', true));
  const inner = createRecordingExecutor({ screen, shots: [PNG] });
  // Each action yields to the event loop, so a client that reads keeps up.
  const executor = { ...inner, perform: async (c, o) => { await new Promise((r) => setTimeout(r, 5)); return inner.perform(c, o); } };
  const base = await start(steps, { maxBufferedBytes: 2 * 1024 * 1024, maxSteps: 100, executor });
  const port = Number(new URL(base).port);
  // A raw socket that sends the request and then never reads.
  const stalled = await new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`GET /events HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
      sock.pause();
      resolve(sock);
    });
    sock.on('error', () => {});
    sock.once('error', reject);
  });
  await new Promise((r) => setTimeout(r, 50));
  let closed = false;
  stalled.on('close', () => { closed = true; });
  const events = collect(base, (e) => e.type === 'done');
  await post(`${base}/run`, { instruction: 'x' });
  await events;
  // The paused socket only notices the server's close once it reads what was buffered.
  stalled.resume();
  for (let i = 0; i < 40 && !closed; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(closed, true);
  assert.equal((await (await fetch(`${base}/health`)).json()).sseClients, 0);
});

test('with an access token, control routes, events and screens refuse requests without it', async () => {
  const token = 'tok-123456789';
  const base = await start([step([], 'Done', true)], { token });
  for (const [route, body] of [['/run', { instruction: 'x' }], ['/approve', { approvalId: 'a', approved: true }], ['/steer', { text: 'x' }], ['/stop', {}]]) {
    const res = await post(`${base}${route}`, body);
    assert.equal(res.status, 401, route);
    assert.match((await res.json()).error, /access token/);
    assert.equal((await post(`${base}${route}`, body, { 'x-skydive-token': 'wrong-token-value' })).status, 401, `${route} wrong`);
  }
  assert.equal((await fetch(`${base}/events`)).status, 401);
  assert.equal((await fetch(`${base}/screen/abc`)).status, 401);
  // Health stays open (it holds no secrets) and says whether the presented token is right.
  assert.equal((await (await fetch(`${base}/health`)).json()).tokenOk, false);
  assert.equal((await (await fetch(`${base}/health`, { headers: { 'x-skydive-token': token } })).json()).tokenOk, true);
});

test('with an access token, the header or the token query parameter lets requests through', async () => {
  const token = 'tok-123456789';
  const base = await start([step([], 'Done', true)], { token });
  const viaQuery = await fetch(`${base}/events?token=${token}`); // EventSource cannot send headers
  assert.equal(viaQuery.status, 200);
  await viaQuery.body.cancel();
  const events = collect(base, (e) => e.type === 'done', { 'x-skydive-token': token });
  const res = await post(`${base}/run`, { instruction: 'go' }, { 'x-skydive-token': token });
  assert.equal(res.status, 202);
  const got = await events;
  assert.ok(got.some((e) => e.type === 'done'));
  const pre = await fetch(`${base}/run`, { method: 'OPTIONS', headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'POST' } });
  assert.match(pre.headers.get('access-control-allow-headers'), /x-skydive-token/);
});

const KINDS = ['desktop'];
const newStore = () => createSettingsStore({ path: path.join(mkdtempSync(path.join(os.tmpdir(), 'skydive-srv-')), 'settings.json'), kinds: KINDS });
const put = (url, body, headers = {}) =>
  fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('GET and PUT /settings read and save through the store; bad input is 400 with the field', async () => {
  const settings = newStore();
  const base = await start([step([], '', true)], { settings });
  const got = await (await fetch(`${base}/settings`)).json();
  assert.equal(got.settings.maxSteps, 50);
  assert.deepEqual(got.groups.map((g) => g.id), ['risky_command', 'secret', 'system_keys', 'long_hold']);
  assert.ok(got.lockedRules.length >= 5);
  const ok = await put(`${base}/settings`, { settings: { maxSteps: 20, permissions: { secret: 'block' } } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).settings.maxSteps, 20);
  assert.equal(settings.get().permissions.secret, 'block');
  const bad = await put(`${base}/settings`, { settings: { maxSteps: 500 } });
  assert.equal(bad.status, 400);
  const body = await bad.json();
  assert.equal(body.field, 'maxSteps');
  assert.match(body.error, /1 to 200/);
  assert.equal((await put(`${base}/settings`, { nope: 1 })).status, 400);
  const pre = await fetch(`${base}/settings`, { method: 'OPTIONS', headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'PUT' } });
  assert.match(pre.headers.get('access-control-allow-methods'), /PUT/);
});

test('without a settings store the routes are 404', async () => {
  const base = await start([step([], '', true)]);
  assert.equal((await fetch(`${base}/settings`)).status, 404);
});

test('a write failure is a 500 that names the file', async () => {
  const settings = { get: () => newStore().get(), describe: () => ({}), save: () => { throw new Error('cannot write settings to /x/settings.json: EACCES'); } };
  const base = await start([step([], '', true)], { settings });
  const res = await put(`${base}/settings`, { settings: { maxSteps: 20 } });
  assert.equal(res.status, 500);
  assert.match((await res.json()).error, /cannot write settings to \/x\/settings\.json/);
});

test('a save during a run applies from the next run', async () => {
  const settings = newStore();
  const base = await start([step([call('a', 'type', { text: 'sudo ls' })]), step([], '', true)], { settings });
  await post(`${base}/run`, { instruction: 'first' });
  const req = (await collect(base, (e) => e.type === 'approval_request')).at(-1);
  assert.equal((await put(`${base}/settings`, { settings: { permissions: { risky_command: 'block' } } })).status, 200);
  await post(`${base}/approve`, { approvalId: req.id, approved: true });
  const first = await collect(base, (e) => e.type === 'done');
  assert.ok(first.some((e) => e.type === 'result' && e.id === 'a' && !e.isError), 'the running run kept its snapshot');
  while ((await (await fetch(`${base}/health`)).json()).running) await new Promise((r) => setTimeout(r, 10));
  await post(`${base}/run`, { instruction: 'second' });
  const second = await collect(base, (e) => e.type === 'done');
  assert.ok(!second.some((e) => e.type === 'approval_request'));
  assert.ok(second.some((e) => e.type === 'result' && e.id === 'a' && e.isError && /blocked by your settings/.test(e.text)));
});

test('the run snapshot sets the step limit and the approval timeout', async () => {
  const settings = newStore();
  settings.save({ maxSteps: 1 });
  const base = await start([step([call('a', 'mouse_move', { coordinate: [1, 1] })]), step([call('b', 'mouse_move', { coordinate: [2, 2] })]), step([], '', true)], { settings });
  await post(`${base}/run`, { instruction: 'x' });
  const events = await collect(base, (e) => e.type === 'budget' || e.type === 'done');
  assert.equal(events.at(-1).type, 'budget');
  assert.equal(events.at(-1).maxSteps, 1);
});

test('settings routes need the access token', async () => {
  const base = await start([step([], '', true)], { settings: newStore(), token: 'tok-123456789' });
  assert.equal((await fetch(`${base}/settings`)).status, 401);
  assert.equal((await put(`${base}/settings`, { settings: { maxSteps: 20 } })).status, 401);
  assert.equal((await fetch(`${base}/settings`, { headers: { 'x-skydive-token': 'tok-123456789' } })).status, 200);
});

test('the fast path gets the run snapshot: permissions and approval wait', async () => {
  const settings = newStore();
  settings.save({ permissions: { risky_command: 'block' }, approvalTimeoutS: 15 });
  let seen = null;
  const base = await start([step([], '', true)], { settings, tryFastPath: async (ctx) => { seen = ctx; return { handled: false }; } });
  await post(`${base}/run`, { instruction: 'press enter' });
  await collect(base, (e) => e.type === 'done');
  assert.deepEqual(seen.permissions, settings.get().permissions);
  assert.equal(seen.approvalTimeoutMs, 15000);
});

test('no-touch mode refuses ask-group actions at once, with no approval request', async () => {
  const settings = newStore();
  settings.save({ runMode: 'no-touch' });
  const base = await start([step([call('a', 'type', { text: 'sudo ls' })]), step([], '', true)], { settings });
  await post(`${base}/run`, { instruction: 'x' });
  const events = await collect(base, (e) => e.type === 'done');
  assert.ok(!events.some((e) => e.type === 'approval_request'));
  const result = events.find((e) => e.type === 'result' && e.id === 'a');
  assert.equal(result.isError, true);
  assert.match(result.text, /no one is watching \(no-touch mode\)/);
});

test('a single run on a plan engine drives the run executor through its MCP endpoint', async () => {
  const { runPlanAgent } = await import('../src/agents/plan.js');
  const fakeClaude = new URL('./fixtures/fake-claude.js', import.meta.url).pathname;
  const executor = createRecordingExecutor({ screen, shots: [PNG] });
  let mcpUrl = null;
  const base = await start([step([], '', true)], {
    executor,
    resolveEngine: () => ({ provider: 'claude-plan', model: 'your plan', plan: true, vendor: 'claude' }),
    runPlan: (o) => { mcpUrl = o.mcp.url; return runPlanAgent({ ...o, command: [process.execPath, fakeClaude] }); },
  });
  const res = await post(`${base}/run`, { instruction: 'Click the corner' });
  assert.equal(res.status, 202);
  const events = await collect(base, (e) => e.type === 'done' || e.type === 'error');
  assert.equal(events.at(-1).type, 'done', JSON.stringify(events.filter((e) => e.type === 'error')));
  assert.ok(events.some((e) => e.type === 'plan' && e.text === 'Clicked the corner.'));
  assert.ok(events.some((e) => e.type === 'action' && e.call.name === 'left_click'));
  assert.deepEqual(executor.log.map((c) => c.name), ['screenshot', 'left_click']);
  assert.match(mcpUrl, new RegExp(`^${base}/mcp/[\\w-]+$`));
  while ((await (await fetch(`${base}/health`)).json()).running) await new Promise((r) => setTimeout(r, 10));
  const after = await fetch(mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(after.status, 404, 'the endpoint ends with its run');
});
