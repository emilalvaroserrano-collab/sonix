import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpHandler } from '../src/mcp.js';
import { PLAN_ENGINES, findPlanCli, runPlanAgent } from '../src/agents/plan.js';
import { createRecordingExecutor } from '../src/executors/recording.js';

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const screen = { width: 1280, height: 800 };
const SECRET = 'plan-run-secret-0123456789';

let server;
afterEach(async () => { await new Promise((r) => (server ? server.close(r) : r())); server = undefined; });

/** A live MCP endpoint for run r1 on a recording executor. */
async function endpoint(signal) {
  const executor = createRecordingExecutor({ screen });
  const events = [];
  const run = { secret: SECRET, executor, emit: (e) => events.push(e), signal, requestApproval: async () => true };
  const handle = createMcpHandler({ lookup: (id) => (id === 'r1' ? run : null) });
  server = http.createServer((req, res) => handle(req, res, req.url.split('/')[2]));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/mcp/r1`, executor, mcpEvents: events };
}

const fake = (vendor) => [process.execPath, path.join(FIXTURES, `fake-${vendor}.js`)];
const logFile = () => path.join(mkdtempSync(path.join(os.tmpdir(), 'plan-log-')), 'calls.jsonl');
const lastCall = (file) => JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1));

async function runWith(vendor, goal, { env = {}, signal = new AbortController().signal } = {}) {
  const { url, executor, mcpEvents } = await endpoint(signal);
  const events = [];
  const log = logFile();
  const out = await runPlanAgent({
    vendor, goal, mcp: { url, secret: SECRET }, emit: (e) => events.push(e), signal, maxTurns: 7,
    command: fake(vendor), env: { ...process.env, FAKE_PLAN_LOG: log, ...env },
  });
  return { out, events, executor, mcpEvents, log };
}

for (const vendor of ['claude', 'codex']) {
  test(`${vendor}: the plan text arrives as plan events, actions go through MCP, and the run ends done`, async () => {
    const { out, events, executor } = await runWith(vendor, 'Click the corner');
    assert.equal(out.status, 'done');
    assert.equal(out.summary, 'Clicked the corner.');
    assert.deepEqual(executor.log.map((c) => c.name), ['screenshot', 'left_click']);
    assert.deepEqual(events.filter((e) => e.type === 'plan').map((e) => e.text), ['Looking at the screen.', 'Clicked the corner.']);
    assert.equal(events[0].type, 'run_start');
    assert.equal(events.at(-1).type, 'done');
  });

  test(`${vendor}: a CLI that is not signed in ends the run with its own message`, async () => {
    const { out, events } = await runWith(vendor, 'Click [not-signed-in]');
    assert.equal(out.status, 'failed');
    const err = events.find((e) => e.type === 'error');
    assert.match(err.message, /[Nn]ot logged in/);
  });

  test(`${vendor}: a usage limit ends the run with the CLI's message`, async () => {
    const { out, events } = await runWith(vendor, 'Click [usage-limit]');
    assert.equal(out.status, 'failed');
    assert.match(events.find((e) => e.type === 'error').message, /usage limit/);
  });

  test(`${vendor}: Stop interrupts the CLI and the run ends stopped`, async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = runWith(vendor, 'Click [hang]', { signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    const { out, events } = await pending;
    assert.equal(out.status, 'stopped');
    assert.equal(events.at(-1).type, 'stopped');
    assert.ok(Date.now() - started < 3000, 'SIGINT ends it without waiting for SIGTERM');
  });

  test(`${vendor}: the CLI gets no API keys or service token, and the MCP secret only through its environment`, async () => {
    const { log } = await runWith(vendor, 'Click the corner', {
      env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 'k', OPENAI_API_KEY: 'k', CODEX_API_KEY: 'k', SKYDIVE_TOKEN: 'k' },
    });
    const call = lastCall(log);
    assert.deepEqual(call.env, {
      ANTHROPIC_API_KEY: false, ANTHROPIC_AUTH_TOKEN: false, OPENAI_API_KEY: false, CODEX_API_KEY: false, SKYDIVE_TOKEN: false, SKYDIVE_MCP_TOKEN: true,
    });
    assert.ok(!call.args.join(' ').includes(SECRET), 'the secret is never on the command line');
    assert.notEqual(call.cwd, process.cwd(), 'it runs in an empty folder of its own');
  });
}

test('claude gets the documented flags', async () => {
  const { log } = await runWith('claude', 'Click the corner');
  const { args } = lastCall(log);
  for (const flag of ['--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--permission-mode', 'dontAsk']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__skydive__*');
  assert.equal(args[args.indexOf('--max-turns') + 1], '7');
  assert.ok(args.includes('--append-system-prompt'));
  const cfg = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
  assert.equal(cfg.mcpServers.skydive.type, 'http');
  assert.deepEqual(cfg.mcpServers.skydive.headers, { 'x-skydive-token': '${SKYDIVE_MCP_TOKEN}' });
  assert.ok(!args.includes('--dangerously-skip-permissions'));
});

test('codex gets the documented flags', async () => {
  const { log } = await runWith('codex', 'Click the corner');
  const { args } = lastCall(log);
  assert.equal(args[0], 'exec');
  for (const flag of ['--json', '--skip-git-repo-check', '--ephemeral']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(args.includes('mcp_servers.skydive.bearer_token_env_var="SKYDIVE_MCP_TOKEN"'));
  assert.ok(args.some((a) => /^mcp_servers\.skydive\.url="http:\/\/127\.0\.0\.1:\d+\/mcp\/r1"$/.test(a)));
  assert.ok(!args.some((a) => a.includes('dangerously')));
});

test('findPlanCli looks on PATH for the engine command', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'plan-path-'));
  const bin = path.join(dir, 'codex');
  writeFileSync(bin, '#!/bin/sh\n');
  chmodSync(bin, 0o755);
  assert.equal(findPlanCli(PLAN_ENGINES['chatgpt-plan'].command, { PATH: `/nonexistent:${dir}` }), bin);
  assert.equal(findPlanCli(PLAN_ENGINES['claude-plan'].command, { PATH: dir }), null);
  assert.deepEqual(Object.keys(PLAN_ENGINES), ['claude-plan', 'chatgpt-plan']);
  assert.equal(PLAN_ENGINES['claude-plan'].label, 'Claude plan (Claude Code)');
  assert.equal(PLAN_ENGINES['chatgpt-plan'].label, 'ChatGPT plan (Codex)');
});
