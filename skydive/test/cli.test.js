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
    if (m) return { proc, base: m[1] };
  }
  throw new Error(`cli exited: ${out}`);
}

test('cli serves a scripted run on a recording executor', async () => {
  const { proc, base } = await startCli(['--recording', '--scripted', SCRIPT, '--port', '0', '--no-perception']);
  try {
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.executor, 'recording');
    assert.equal(health.provider, 'scripted');
    const res = await fetch(`${base}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ instruction: 'demo' }) });
    assert.equal(res.status, 202);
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
