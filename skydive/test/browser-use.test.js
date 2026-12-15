import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runBrowserUseAgent } from '../src/agents/browser-use.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-bridge.py', import.meta.url));
const SKYDIVE = fileURLToPath(new URL('..', import.meta.url));
const VENV = path.join(SKYDIVE, '.cache', 'bu-venv');
const VENV_PY = path.join(VENV, 'bin', 'python');
const REQUIREMENTS = path.join(SKYDIVE, 'native', 'requirements-browser-use.txt');
const CHROMIUM = process.env.SKYDIVE_CHROMIUM ?? '/opt/pw-browsers/chromium';
const ENGINE = { provider: 'openai', model: 'gpt-test' };

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Run the agent against the fake bridge in the given mode; returns the result and the emitted events. */
async function runFake(mode, opts = {}) {
  const events = [];
  const result = await runBrowserUseAgent({
    goal: 'find the docs',
    engine: ENGINE,
    env: { ...process.env, FAKE_MODE: mode, ...opts.env },
    python: 'python3',
    bridge: FAKE,
    emit: (e) => events.push(e),
    signal: opts.signal ?? new AbortController().signal,
    ...opts.extra,
  });
  return { result, events };
}

describe('runBrowserUseAgent with the fake bridge', () => {
  test('step lines reach emit as plan events, and done gives the summary', async () => {
    const { result, events } = await runFake('done');
    assert.deepEqual(result, { status: 'done', summary: 'finished: find the docs' });
    const plans = events.filter((e) => e.type === 'plan');
    assert.equal(plans.length, 2);
    assert.match(plans[0].text, /open the page/);
    assert.match(plans[0].text, /about:blank/);
    assert.match(plans[1].text, /goto\("https:\/\/example\.com"\)/);
  });

  test('a done line with success false is failed, keeping the text', async () => {
    const { result } = await runFake('fail');
    assert.deepEqual(result, { status: 'failed', summary: 'could not find the button' });
  });

  test('an error line gives failed with its message', async () => {
    const { result } = await runFake('error');
    assert.equal(result.status, 'failed');
    assert.match(result.summary, /model rejected the key/);
  });

  test('an exit without a done line gives failed with the stderr tail', async () => {
    const { result } = await runFake('crash');
    assert.equal(result.status, 'failed');
    assert.match(result.summary, /boom in the bridge/);
    assert.match(result.summary, /3/);
  });

  test('abort during a hang gives stopped, and the process is gone within 3 s', async () => {
    const ac = new AbortController();
    let pid;
    const started = Date.now();
    const done = runBrowserUseAgent({
      goal: 'g',
      engine: ENGINE,
      env: { ...process.env, FAKE_MODE: 'hang' },
      bridge: FAKE,
      emit: (e) => { if (e.type === 'plan') ac.abort(); },
      signal: ac.signal,
      onSpawn: (p) => { pid = p; },
    });
    const result = await done;
    assert.equal(result.status, 'stopped');
    assert.ok(pid > 0, 'onSpawn reported the pid');
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    assert.equal(isAlive(pid), false, 'the bridge process is gone');
  });

  test('an already-aborted signal resolves stopped without spawning', async () => {
    const ac = new AbortController();
    ac.abort();
    let spawned = false;
    const { result } = await runFake('done', { signal: ac.signal, extra: { onSpawn: () => { spawned = true; } } });
    assert.equal(result.status, 'stopped');
    assert.equal(spawned, false);
  });

  test('the stdin payload names the key variable but holds no key value', async () => {
    const secret = 'sk-test-0123456789abcdefSECRET';
    const { result } = await runFake('echo', {
      env: { OPENAI_API_KEY: secret, SKYDIVE_OPENAI_BASE_URL: 'http://127.0.0.1:9/v1' },
      extra: { maxSteps: 7, headless: false, chromiumPath: '/opt/chrome' },
    });
    assert.equal(result.status, 'done');
    assert.ok(!result.summary.includes(secret), 'the key value is not in the payload');
    assert.equal(result.summary.trim().split('\n').length, 1, 'one JSON line');
    assert.deepEqual(JSON.parse(result.summary), {
      task: 'find the docs',
      provider: 'openai',
      model: 'gpt-test',
      base_url: 'http://127.0.0.1:9/v1',
      api_key_env: 'OPENAI_API_KEY',
      max_steps: 7,
      headless: false,
      chromium_path: '/opt/chrome',
    });
  });

  test('provider defaults: base URLs and key variables per provider', async () => {
    const cases = [
      ['claude', null, 'ANTHROPIC_API_KEY'],
      ['openai', 'https://api.openai.com/v1', 'OPENAI_API_KEY'],
      ['grok', 'https://api.x.ai/v1', 'XAI_API_KEY'],
      ['openrouter', 'https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY'],
      ['gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', 'GEMINI_API_KEY'],
    ];
    for (const [provider, baseURL, keyEnv] of cases) {
      const env = { ...process.env, FAKE_MODE: 'echo' };
      for (const p of ['OPENAI', 'GROK', 'OPENROUTER', 'GEMINI', 'CLAUDE']) delete env[`SKYDIVE_${p}_BASE_URL`];
      const result = await runBrowserUseAgent({
        goal: 'g', engine: { provider, model: 'm' }, env, bridge: FAKE, emit: () => {}, signal: new AbortController().signal,
      });
      const payload = JSON.parse(result.summary);
      assert.equal(payload.base_url, baseURL, provider);
      assert.equal(payload.api_key_env, keyEnv, provider);
      assert.equal(payload.max_steps, 25);
      assert.equal(payload.headless, true);
    }
  });

  test('an unknown provider fails without spawning', async () => {
    let spawned = false;
    const result = await runBrowserUseAgent({
      goal: 'g', engine: { provider: 'nope', model: 'm' }, bridge: FAKE, emit: () => {},
      signal: new AbortController().signal, onSpawn: () => { spawned = true; },
    });
    assert.equal(result.status, 'failed');
    assert.match(result.summary, /unknown provider "nope"/);
    assert.equal(spawned, false);
  });

  test('a missing interpreter gives failed with a readable message', async () => {
    const { result } = await runFake('done', { extra: { python: '/nonexistent/python3' } });
    assert.equal(result.status, 'failed');
    assert.match(result.summary, /could not start the browser-use bridge/);
  });
});

/**
 * Make sure .cache/bu-venv has browser-use 1.0.12 (installing it when missing).
 * @returns {string|null} null when ready, else the reason to skip.
 */
function ensureVenv() {
  const check = () => spawnSync(VENV_PY, ['-c',
    "import importlib.metadata as m, browser_use; assert m.version('browser-use') == '1.0.12', m.version('browser-use')"],
  { encoding: 'utf8' });
  if (existsSync(VENV_PY) && check().status === 0) return null;
  const mk = spawnSync('python3', ['-m', 'venv', VENV], { encoding: 'utf8' });
  if (mk.status !== 0) return `could not create ${VENV}: ${(mk.stderr || mk.error?.message || '').trim().slice(-300)}`;
  const pip = spawnSync(VENV_PY, ['-m', 'pip', 'install', '-q', '-r', REQUIREMENTS], { encoding: 'utf8', timeout: 540_000 });
  if (pip.status !== 0) return `browser-use install failed: ${(pip.stderr || pip.error?.message || '').trim().slice(-300)}`;
  const ok = check();
  return ok.status === 0 ? null : `browser-use is not importable after install: ${ok.stderr.trim().slice(-300)}`;
}

/**
 * A local OpenAI-compatible Chat Completions server. Each request gets the next scripted reply:
 * {tool, args} answers with that one tool call; {status} answers with that HTTP error; 'hang' never answers.
 */
async function startFakeOpenAI(script) {
  const requests = [];
  const open = new Set();
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-fake', object: 'model' }] }));
        return;
      }
      const parsed = body ? JSON.parse(body) : {};
      requests.push({ url: req.url, auth: req.headers.authorization, body: parsed });
      const reply = script[Math.min(requests.length - 1, script.length - 1)];
      if (reply === 'hang') { open.add(res); return; }
      if (reply.status) {
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: `chatcmpl-${requests.length}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: parsed.model ?? 'gpt-fake',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: `call_${requests.length}`, type: 'function',
              function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => { for (const res of open) res.destroy(); server.closeAllConnections?.(); server.close(); },
  };
}

function chromeProcessesUnder(dir) {
  try { return execFileSync('pgrep', ['-f', dir], { encoding: 'utf8' }).trim().split('\n').filter(Boolean); } catch { return []; }
}

describe('runBrowserUseAgent with the real browser-use 1.0.12 bridge', () => {
  let skipReason = null;
  const tmps = [];
  before(() => {
    if (!existsSync(CHROMIUM)) { skipReason = `no Chromium at ${CHROMIUM}`; return; }
    skipReason = ensureVenv();
  }, { timeout: 600_000 });
  after(() => { for (const dir of tmps) rmSync(dir, { recursive: true, force: true }); });

  /** Run the real bridge against the fake server; TMPDIR and the config dir are private to the run. */
  function runReal(server, { signal = new AbortController().signal, emit = () => {}, onSpawn, envPatch = {} } = {}) {
    const tmp = mkdtempSync(path.join(tmpdir(), 'sdbu-'));
    tmps.push(tmp);
    const env = {
      ...process.env,
      OPENAI_API_KEY: 'sk-fake-local-key',
      SKYDIVE_OPENAI_BASE_URL: server.url,
      TMPDIR: tmp,
      XDG_CONFIG_HOME: path.join(tmp, 'config'),
      ...envPatch,
    };
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
    return {
      tmp,
      done: runBrowserUseAgent({
        goal: 'Report the word "skydive". Do not open any page.',
        engine: { provider: 'openai', model: 'gpt-fake' },
        env, python: VENV_PY, emit, signal, onSpawn, maxSteps: 5, headless: true, chromiumPath: CHROMIUM,
      }),
    };
  }

  test('a single finish action from the model ends the run as done', { timeout: 120_000 }, async (t) => {
    if (skipReason) { t.skip(skipReason); return; }
    const server = await startFakeOpenAI([{ tool: 'finish', args: { result: 'The word is skydive.', success: true } }]);
    try {
      const { done } = runReal(server);
      const result = await done;
      assert.deepEqual(result, { status: 'done', summary: 'The word is skydive.' });
      assert.equal(server.requests.length, 1);
      const [first] = server.requests;
      assert.equal(first.url, '/v1/chat/completions');
      assert.equal(first.auth, 'Bearer sk-fake-local-key');
      const tools = first.body.tools.map((x) => x.function.name);
      assert.ok(tools.includes('finish') && tools.includes('python'), `tools: ${tools}`);
    } finally { server.close(); }
  });

  test('a python cell streams as a step event before the finish', { timeout: 120_000 }, async (t) => {
    if (skipReason) { t.skip(skipReason); return; }
    const server = await startFakeOpenAI([
      { tool: 'python', args: { code: "print('hello from skydive')" } },
      { tool: 'finish', args: { result: 'Printed the greeting.', success: true } },
    ]);
    try {
      const events = [];
      const { done } = runReal(server, { emit: (e) => events.push(e) });
      const result = await done;
      assert.deepEqual(result, { status: 'done', summary: 'Printed the greeting.' });
      const plans = events.filter((e) => e.type === 'plan').map((e) => e.text);
      assert.ok(plans.some((p) => p.includes("print('hello from skydive')")), `plans: ${JSON.stringify(plans)}`);
      const toolResult = server.requests[1].body.messages.find((m) => m.role === 'tool');
      assert.match(String(toolResult?.content), /hello from skydive/);
    } finally { server.close(); }
  });

  test('a missing key fails with the variable name and no model request', { timeout: 60_000 }, async (t) => {
    if (skipReason) { t.skip(skipReason); return; }
    const server = await startFakeOpenAI([{ tool: 'finish', args: { result: 'x', success: true } }]);
    try {
      const { done } = runReal(server, { envPatch: { OPENAI_API_KEY: undefined } });
      const result = await done;
      assert.equal(result.status, 'failed');
      assert.match(result.summary, /OPENAI_API_KEY is not set/);
      assert.equal(server.requests.length, 0);
    } finally { server.close(); }
  });

  test('a 401 from the provider fails the run with a readable message', { timeout: 120_000 }, async (t) => {
    if (skipReason) { t.skip(skipReason); return; }
    const server = await startFakeOpenAI([{ status: 401 }]);
    try {
      const { done } = runReal(server);
      const result = await done;
      assert.equal(result.status, 'failed');
      assert.match(result.summary, /401|Incorrect API key/);
      assert.equal(server.requests.length, 1, 'a 401 is not retried');
      assert.ok(!result.summary.includes('sk-fake-local-key'), 'the key is not echoed');
    } finally { server.close(); }
  });

  test('abort while the model is thinking stops the bridge and its Chromium', { timeout: 120_000 }, async (t) => {
    if (skipReason) { t.skip(skipReason); return; }
    const server = await startFakeOpenAI(['hang']);
    try {
      const ac = new AbortController();
      let pid;
      const { done, tmp: dir } = runReal(server, { signal: ac.signal, onSpawn: (p) => { pid = p; } });
      let early = null;
      done.then((r) => { early = r; });
      for (let i = 0; i < 600 && server.requests.length === 0 && !early; i++) await sleep(100);
      assert.equal(early, null, `the bridge ended before the model request: ${JSON.stringify(early)}`);
      assert.equal(server.requests.length, 1, 'the model request arrived, so the browser is up');
      assert.ok(chromeProcessesUnder(dir).length > 0, 'Chromium is running with its profile in our TMPDIR');
      const t0 = Date.now();
      ac.abort();
      const result = await done;
      assert.equal(result.status, 'stopped');
      assert.ok(Date.now() - t0 < 3000, `stopped in ${Date.now() - t0} ms`);
      assert.throws(() => process.kill(pid, 0), 'the bridge process is gone');
      let left = chromeProcessesUnder(dir);
      for (let i = 0; i < 60 && left.length; i++) { await sleep(100); left = chromeProcessesUnder(dir); }
      assert.deepEqual(left, [], 'no Chromium process is left');
    } finally { server.close(); }
  });
});
