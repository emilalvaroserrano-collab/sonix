import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const SCRIPT = fileURLToPath(new URL('../demo/click-and-type.json', import.meta.url));

async function startCli(args) {
  const proc = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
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
