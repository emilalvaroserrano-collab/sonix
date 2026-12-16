/**
 * End-to-end: HTTP service → loop → safety gate → X11 executor → a real xterm on Xvfb.
 * The xterm runs `cat > file`, so what the agent typed is checked byte-for-byte.
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createService } from '../src/server.js';
import { createScriptedProvider } from '../src/providers/scripted.js';
import { createX11Executor } from '../src/executors/x11.js';
import { createPerceptionClient } from '../src/perception.js';
import { runFastPath } from '../src/fastpath.js';

const have = (b) => { try { execFileSync('which', [b], { stdio: 'ignore' }); return true; } catch { return false; } };
const missing = ['Xvfb', 'xterm', 'import', 'python3'].filter((b) => !have(b));
const skip = missing.length ? `missing ${missing.join(', ')}` : false;

const DEMO = JSON.parse(readFileSync(new URL('../demo/click-and-type.json', import.meta.url), 'utf8')).steps;

async function waitFor(fn, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error('timed out');
}

describe('end-to-end on a real X display', { skip }, () => {
  const display = ':96';
  let xvfb;
  let executor;
  let svc;
  let base;
  let steps;
  const out = path.join(mkdtempSync(path.join(tmpdir(), 'skydive-e2e-')), 'typed.txt');
  let term;

  before(async () => {
    xvfb = spawn('Xvfb', [display, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
    await sleep(800);
    term = spawn('xterm', ['-geometry', '80x10+0+0', '-e', 'sh', '-c', `cat > '${out}'`], {
      env: { ...process.env, DISPLAY: display }, stdio: 'ignore',
    });
    await waitFor(() => existsSync(out));
    executor = await createX11Executor({ display });
    svc = createService({ makeProvider: () => createScriptedProvider(steps), executor });
    base = `http://127.0.0.1:${(await svc.listen(0)).port}`;
  });

  after(async () => {
    await svc?.close();
    executor?.close();
    term?.kill();
    xvfb?.kill();
  });

  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const lastEvent = async (type) => {
    const res = await fetch(`${base}/events`);
    const reader = res.body.getReader();
    let text = '';
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      const { value, done } = await Promise.race([reader.read(), sleep(200).then(() => ({ value: undefined, done: false }))]);
      if (done) break;
      if (value) text += new TextDecoder().decode(value);
      if (text.includes(`event: ${type}`)) break;
    }
    reader.cancel();
    const frames = text.split('\n\n').filter((f) => f.includes(`event: ${type}\n`));
    return frames.length ? JSON.parse(/data: (.+)/.exec(frames.at(-1))[1]) : null;
  };

  test('the scripted demo types a command into the terminal', async () => {
    steps = DEMO;
    assert.equal((await post('/run', { instruction: 'run the demo' })).status, 202);
    await waitFor(() => lastEvent('done'));
    await waitFor(() => readFileSync(out, 'utf8').includes('\n'));
    assert.equal(readFileSync(out, 'utf8'), 'echo SKYDIVE_OK\n');
    const verify = await lastEvent('verify');
    const png = Buffer.from(await (await fetch(`${base}/screen/${verify.screenId}`)).arrayBuffer());
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
  });

  test('a risky command waits for approval and, when denied, nothing is typed', async () => {
    steps = [
      { text: 'Typing a risky command.', calls: [{ id: 'r1', name: 'type', input: { text: 'sudo rm -rf /' } }], done: false },
      { text: 'Understood, stopping.', calls: [], done: true },
    ];
    const before = readFileSync(out, 'utf8');
    assert.equal((await post('/run', { instruction: 'do something risky' })).status, 202);
    const req = await waitFor(() => lastEvent('approval_request'));
    assert.match(req.reason, /privilege escalation|delete/);
    assert.equal((await post('/approve', { approvalId: req.id, approved: false })).status, 204);
    await waitFor(() => lastEvent('done'));
    await sleep(300);
    assert.equal(readFileSync(out, 'utf8'), before);
  });
});

const PY = new URL('../../perception/.venv/bin/python', import.meta.url).pathname;
const perceptionSkip = skip || (existsSync(PY) ? false : 'perception venv missing (perception/.venv)');

describe('instant commands with real perception on a real X display', { skip: perceptionSkip }, () => {
  const display = ':91';
  let xvfb; let term; let perc; let executor; let svc; let base;
  const out = path.join(mkdtempSync(path.join(tmpdir(), 'skydive-fast-')), 'typed.txt');

  before(async () => {
    xvfb = spawn('Xvfb', [display, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
    perc = spawn(PY, ['-m', 'skydive_perception.server', '--port', '0', '--model', '/nonexistent.onnx'], {
      cwd: new URL('../../perception/', import.meta.url).pathname, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let log = '';
    perc.stderr.on('data', (d) => { log += d; });
    const url = await waitFor(() => /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1], 30_000)
      .catch(() => { throw new Error(`perception did not start: ${log}`); });
    term = spawn('xterm', ['-geometry', '60x8+0+0', '-fa', 'DejaVu Sans Mono', '-fs', '16', '-e', 'sh', '-c', `echo Ready; cat > '${out}'`], {
      env: { ...process.env, DISPLAY: display }, stdio: 'ignore',
    });
    await waitFor(() => existsSync(out));
    await sleep(1000);
    executor = await createX11Executor({ display });
    const perception = createPerceptionClient({ url });
    svc = createService({
      makeProvider: () => { throw new Error('the model must not be called for instant commands'); },
      executor,
      tryFastPath: (ctx) => runFastPath({ ...ctx, executor, perception }),
    });
    base = `http://127.0.0.1:${(await svc.listen(0)).port}`;
  });

  after(async () => {
    await svc?.close();
    executor?.close();
    term?.kill();
    perc?.kill();
    xvfb?.kill();
  });

  const run = async (instruction) => {
    const res = await fetch(`${base}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ instruction }) });
    const body = await res.json();
    await waitFor(async () => (await (await fetch(`${base}/health`)).json()).running === false);
    return body;
  };

  test('"type ... into Ready" and "press enter" run locally against OCR of the live screen', async () => {
    assert.equal((await run('type "hello fast" into Ready')).mode, 'fast');
    assert.equal((await run('press enter')).mode, 'fast');
    await waitFor(() => readFileSync(out, 'utf8').includes('\n'));
    assert.equal(readFileSync(out, 'utf8'), 'hello fast\n');
  });
});
