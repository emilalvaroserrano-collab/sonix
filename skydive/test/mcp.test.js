import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createMcpHandler, mcpToolsFor } from '../src/mcp.js';
import { createRecordingExecutor } from '../src/executors/recording.js';

const screen = { width: 1280, height: 800 };
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const SECRET = 'run-secret-0123456789abcdef';

let server;
afterEach(async () => { await new Promise((r) => (server ? server.close(r) : r())); server = undefined; });

async function serve(run) {
  const runs = new Map([['r1', run]]);
  const handle = createMcpHandler({ lookup: (id) => runs.get(id) ?? null });
  server = http.createServer((req, res) => {
    const m = /^\/mcp\/([^/?]+)/.exec(req.url);
    if (!m) { res.writeHead(404); res.end(); return; }
    handle(req, res, m[1]).catch((err) => { res.writeHead(500); res.end(String(err)); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/mcp/r1`, runs };
}

function makeRun(overrides = {}) {
  const events = [];
  const executor = createRecordingExecutor({ screen, shots: [PNG] });
  return {
    events, executor,
    run: {
      secret: SECRET, executor, emit: (e) => events.push(e), signal: new AbortController().signal,
      requestApproval: async () => true, approvalTimeoutMs: 1000, ...overrides,
    },
  };
}

async function connect(url, secret = SECRET) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { 'x-skydive-token': secret } } }));
  return client;
}

test('the official MCP client connects, lists the tools and calls screenshot and click', async () => {
  const { run, events, executor } = makeRun();
  const { url } = await serve(run);
  const client = await connect(url);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ['screenshot', 'click', 'type', 'key', 'scroll', 'wait']);
  assert.match(tools.find((t) => t.name === 'click').description, /1280x800/);
  const shot = await client.callTool({ name: 'screenshot', arguments: {} });
  assert.equal(shot.content[0].type, 'image');
  assert.equal(shot.content[0].mimeType, 'image/png');
  assert.ok(Buffer.from(shot.content[0].data, 'base64').equals(PNG));
  const click = await client.callTool({ name: 'click', arguments: { x: 10, y: 20, button: 'right' } });
  assert.equal(click.isError ?? false, false);
  assert.deepEqual(executor.log.map((c) => [c.name, c.input.coordinate]), [['screenshot', undefined], ['right_click', [10, 20]]]);
  assert.ok(events.some((e) => e.type === 'action' && e.call.name === 'right_click'));
  assert.ok(events.some((e) => e.type === 'observe' && e.png));
  await client.close();
});

test('browser executors also get navigate and go_back', () => {
  const names = mcpToolsFor({ screen, tools: [{ name: 'navigate' }, { name: 'go_back' }] }).map((t) => t.name);
  assert.ok(names.includes('navigate') && names.includes('go_back'));
});

test('a risky action asks for approval through the run, and a denial is an error result', async () => {
  const asked = [];
  const { run, events, executor } = makeRun({ requestApproval: async (call, reason) => { asked.push([call.name, reason]); return false; } });
  const { url } = await serve(run);
  const client = await connect(url);
  const out = await client.callTool({ name: 'type', arguments: { text: 'sudo reboot' } });
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /not approved/);
  assert.equal(asked.length, 1);
  assert.equal(executor.log.length, 0);
  assert.ok(events.some((e) => e.type === 'approval_request'));
  await client.close();
});

test('the run permissions apply: a blocked group never runs and never asks', async () => {
  let asked = 0;
  const { run, executor } = makeRun({ permissions: { risky_command: 'block' }, requestApproval: async () => { asked++; return true; } });
  const { url } = await serve(run);
  const client = await connect(url);
  const out = await client.callTool({ name: 'type', arguments: { text: 'rm -rf /tmp/x' } });
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /blocked by your settings/);
  assert.equal(asked, 0);
  assert.equal(executor.log.length, 0);
  const off = await client.callTool({ name: 'click', arguments: { x: 99999, y: 1 } });
  assert.equal(off.isError, true);
  await client.close();
});

test('a wrong secret is 401, an unknown or ended run is 404, and GET is 405', async () => {
  const { run } = makeRun();
  const { url, runs } = await serve(run);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const post = (u, headers) => fetch(u, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body });
  assert.equal((await post(url, { 'x-skydive-token': 'wrong-secret-0123456789abc' })).status, 401);
  assert.equal((await post(url, {})).status, 401);
  assert.equal((await post(url, { authorization: `Bearer ${SECRET}` })).status, 200);
  assert.equal((await post(url.replace('/r1', '/nope'), { authorization: `Bearer ${SECRET}` })).status, 404);
  assert.equal((await fetch(url, { headers: { authorization: `Bearer ${SECRET}` } })).status, 405);
  runs.delete('r1');
  assert.equal((await post(url, { authorization: `Bearer ${SECRET}` })).status, 404);
});

test('a stopped run answers 404 to further calls', async () => {
  const controller = new AbortController();
  const { run, executor } = makeRun({ signal: controller.signal });
  const { url } = await serve(run);
  const client = await connect(url);
  controller.abort(); // the endpoint ends with its run
  await assert.rejects(client.callTool({ name: 'click', arguments: { x: 1, y: 1 } }), /no such run/);
  assert.equal(executor.log.length, 0);
  await client.close();
});
