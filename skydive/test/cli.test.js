import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const SCRIPT = fileURLToPath(new URL('../demo/click-and-type.json', import.meta.url));

async function startCli(args, env = process.env) {
  const proc = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  for await (const chunk of proc.stdout) {
    out += chunk;
    const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
    const link = /Open the console with this link .*: (\S+)#token=(\S+)/.exec(out);
    if (m && link) return { proc, base: m[1], consoleUrl: link[1], token: link[2] };
  }
  throw new Error(`cli exited: ${out}`);
}

test('cli serves a scripted run on a recording executor', async () => {
  const { proc, base, consoleUrl, token } = await startCli(['--recording', '--scripted', SCRIPT, '--port', '0', '--no-perception']);
  try {
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.executor, 'recording');
    assert.equal(health.provider, 'scripted');
    assert.equal(consoleUrl, 'http://localhost:3000/');
    assert.ok(token.length >= 32, 'a random per-launch token');
    const run = (headers) => fetch(`${base}/run`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ instruction: 'demo' }) });
    assert.equal((await run({})).status, 401);
    assert.equal((await run({ 'x-skydive-token': token })).status, 202);
  } finally {
    proc.kill('SIGTERM');
    await once(proc, 'exit');
  }
});

test('cli rejects unknown flags', async () => {
  const proc = spawn(process.execPath, [CLI, '--bogus'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const [code] = await once(proc, 'exit');
  assert.notEqual(code, 0);
});

test('cli reports perception as off when the service is unreachable', async () => {
  const { proc, base } = await startCli(['--recording', '--scripted', SCRIPT, '--port', '0', '--perception-url', 'http://127.0.0.1:1']);
  try {
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.perception, null);
  } finally {
    proc.kill('SIGTERM');
    await once(proc, 'exit');
  }
});

test('cli saves settings to SKYDIVE_SETTINGS and a flag locks its field', async () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'skydive-cli-')), 'settings.json');
  const env = { ...process.env, SKYDIVE_SETTINGS: file, OPENAI_API_KEY: 'test-key', SKYDIVE_OPENAI_BASE_URL: 'http://127.0.0.1:1/v1' };
  const { proc, base, token } = await startCli(['--recording', '--no-perception', '--port', '0', '--max-parallel', '4'], env);
  try {
    const put = (settings) => fetch(`${base}/settings`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-skydive-token': token }, body: JSON.stringify({ settings }) });
    const got = await (await fetch(`${base}/settings`, { headers: { 'x-skydive-token': token } })).json();
    assert.equal(got.settings.maxParallel, 4);
    assert.equal(got.locked.maxParallel, '--max-parallel 4');
    assert.equal(got.path, file);
    const locked = await put({ maxParallel: 5 });
    assert.equal(locked.status, 400);
    assert.match((await locked.json()).error, /--max-parallel 4/);
    const ok = await put({ maxSteps: 20, permissions: { long_hold: 'block' } });
    assert.equal(ok.status, 200);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.maxSteps, 20);
    assert.equal(saved.permissions.long_hold, 'block');
    assert.equal(saved.maxParallel, undefined);
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.maxParallel, 4);
    assert.ok(health.agents.some((a) => a.kind === 'desktop' && a.enabled === true));
  } finally {
    proc.kill('SIGTERM');
    await once(proc, 'exit');
  }
});

test('cli exits 2 with a clear message when a flag value is out of range', async () => {
  const proc = spawn(process.execPath, [CLI, '--recording', '--no-perception', '--max-steps', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  proc.stderr.on('data', (d) => { err += d; });
  const [code] = await once(proc, 'exit');
  assert.equal(code, 2);
  assert.match(err, /maxSteps/);
});

test('--browser-only serves runs on a headless browser, in no-touch mode, without a desktop agent', async (t) => {
  try { (await import('../src/executors/playwright.js')).loadPlaywright(); } catch { t.skip('Playwright is not installed'); return; }
  const { startTestSite } = await import('./fixtures/test-site.js');
  const site = await startTestSite();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'skydive-bo-'));
  const script = path.join(dir, 'steps.json');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(script, JSON.stringify([
    { calls: [{ id: 'n', name: 'navigate', input: { url: site.url } }], text: 'Opening the page.' },
    { calls: [{ id: 's', name: 'screenshot', input: {} }] },
    { done: true, text: 'Opened it.' },
  ]));
  const env = { ...process.env, SKYDIVE_SETTINGS: path.join(dir, 'settings.json') };
  const { proc, base, token } = await startCli(['--browser-only', '--scripted', script, '--port', '0'], env);
  try {
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.executor, 'browser');
    assert.equal(health.perception, null);
    assert.ok(!health.agents.some((a) => a.kind === 'desktop' || a.kind === 'browser_use'));
    const auth = { 'x-skydive-token': token };
    const settings = await (await fetch(`${base}/settings`, { headers: auth })).json();
    assert.equal(settings.settings.runMode, 'no-touch');
    const res = await fetch(`${base}/run`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify({ instruction: 'open the test page' }) });
    assert.equal(res.status, 202);
    const events = await fetch(`${base}/events?token=${token}`);
    const reader = events.body.getReader();
    let text = '';
    while (!/event: (done|error)/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
    reader.cancel();
    assert.match(text, /event: done/);
    assert.doesNotMatch(text, /"isError":true/);
  } finally {
    proc.kill('SIGTERM');
    await once(proc, 'exit');
    await site.close();
  }
});

test('--serve-console serves the built console and allows its origin', async () => {
  const { writeFileSync } = await import('node:fs');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'skydive-console-'));
  writeFileSync(path.join(dir, 'index.html'), '<title>Sonix Skydive</title>');
  const { proc, base, consoleUrl, token } = await startCli(['--recording', '--scripted', SCRIPT, '--no-perception', '--port', '0', '--serve-console', dir, '--console-port', '0']);
  try {
    const origin = new URL(consoleUrl).origin;
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(origin, 'http://127.0.0.1:3000');
    assert.match(await (await fetch(consoleUrl)).text(), /Sonix Skydive/);
    const health = await fetch(`${base}/health`, { headers: { origin } });
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('access-control-allow-origin'), origin);
    assert.ok(token.length >= 32);
  } finally {
    proc.kill('SIGTERM');
    await once(proc, 'exit');
  }
});
