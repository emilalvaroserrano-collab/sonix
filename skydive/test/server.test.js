import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createService } from '../src/server.js';
import { createScriptedProvider } from '../src/providers/scripted.js';
import { createRecordingExecutor } from '../src/executors/recording.js';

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
