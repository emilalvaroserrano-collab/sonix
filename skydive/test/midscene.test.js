import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  runMidsceneAgent, verifyScreen, loadMidscene, midsceneModelConfig, INSTALL_HINT, createGate,
} from '../src/agents/midscene.js';
import { startFakeMidsceneModel, tap, input, complete } from './fixtures/fake-midscene-model.js';

const require = createRequire(import.meta.url);
const hasMidscene = (() => { try { require.resolve('@midscene/web/playwright/agent'); return true; } catch { return false; } })();
const skip = hasMidscene ? false : '@midscene/web is not installed (optional dependency)';
const engine = { provider: 'openai', model: 'gpt-5' };
const KEY = 'test-key-not-secret';

// A page with fixed geometry so the fake model can answer with exact boxes (1280x800 viewport).
// The in-flow heading gives <html> a box; Midscene waits for a visible <html> after each action.
const PAGE = `<!doctype html><html><body style="margin:0;font:16px sans-serif">
<h1 style="margin:0;height:60px">Midscene test page</h1>
<input id="q" placeholder="Search" style="position:absolute;left:100px;top:100px;width:300px;height:30px">
<button id="go" style="position:absolute;left:100px;top:200px;width:120px;height:40px">Submit</button>
<div id="out" style="position:absolute;left:100px;top:300px">idle</div>
<script>
const report = (k, v) => fetch('/report?' + k + '=' + encodeURIComponent(v));
document.getElementById('go').onclick = () => {
  const out = document.getElementById('out');
  out.textContent = document.getElementById('q').value || 'clicked';
  report('out', out.textContent);
};
document.getElementById('q').oninput = (e) => report('input', e.target.value);
</script></body></html>`;
const INPUT_BOX = [100, 100, 400, 130];
const BUTTON_BOX = [100, 200, 220, 240];

let site;
let siteUrl;
const state = { out: 'idle', inputs: [] };
before(async () => {
  site = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/report') {
      if (u.searchParams.has('out')) state.out = u.searchParams.get('out');
      if (u.searchParams.has('input')) state.inputs.push(u.searchParams.get('input'));
      res.end('ok');
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(PAGE);
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  siteUrl = `http://127.0.0.1:${site.address().port}/`;
});
after(() => new Promise((r) => { site.closeAllConnections(); site.close(r); }));
const resetState = () => { state.out = 'idle'; state.inputs = []; };

const envFor = (fake, extra = {}) => ({
  OPENAI_API_KEY: KEY,
  SKYDIVE_OPENAI_BASE_URL: fake.url,
  ...(process.env.SKYDIVE_CHROMIUM ? { SKYDIVE_CHROMIUM: process.env.SKYDIVE_CHROMIUM } : {}),
  ...extra,
});

/** A playwright module whose launches are recorded, so tests can see the browser was closed. */
function trackedPlaywright() {
  const real = require('playwright');
  const browsers = [];
  return {
    browsers,
    module: { chromium: { launch: async (opts) => { const b = await real.chromium.launch(opts); browsers.push(b); return b; } } },
  };
}

// --- model configuration -------------------------------------------------------------------

test('engine maps onto a per-agent Midscene model config, without touching process.env', () => {
  const before = JSON.stringify(process.env);
  const cfg = midsceneModelConfig(engine, { OPENAI_API_KEY: KEY });
  assert.deepEqual(cfg, {
    MIDSCENE_MODEL_NAME: 'gpt-5',
    MIDSCENE_MODEL_BASE_URL: 'https://api.openai.com/v1',
    MIDSCENE_MODEL_API_KEY: KEY,
    MIDSCENE_MODEL_FAMILY: 'gpt-5',
  });
  assert.equal(JSON.stringify(process.env), before);
  assert.equal(midsceneModelConfig(engine, { OPENAI_API_KEY: KEY, SKYDIVE_OPENAI_BASE_URL: 'http://127.0.0.1:9/v1' })
    .MIDSCENE_MODEL_BASE_URL, 'http://127.0.0.1:9/v1');
});

test('gemini and openrouter use their OpenAI-compatible base URLs and inferred families', () => {
  const g = midsceneModelConfig({ provider: 'gemini', model: 'gemini-2.5-pro' }, { GEMINI_API_KEY: 'g' });
  assert.equal(g.MIDSCENE_MODEL_BASE_URL, 'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(g.MIDSCENE_MODEL_FAMILY, 'gemini');
  const o = midsceneModelConfig({ provider: 'openrouter', model: 'qwen/qwen3-vl-235b-a22b-instruct' }, { OPENROUTER_API_KEY: 'o' });
  assert.equal(o.MIDSCENE_MODEL_BASE_URL, 'https://openrouter.ai/api/v1');
  assert.equal(o.MIDSCENE_MODEL_FAMILY, 'qwen3-vl');
  assert.equal(o.MIDSCENE_MODEL_API_KEY, 'o');
});

test('a model with no known Midscene family needs SKYDIVE_MIDSCENE_MODEL_FAMILY', () => {
  assert.throws(() => midsceneModelConfig({ provider: 'grok', model: 'grok-4' }, { XAI_API_KEY: 'x' }),
    /SKYDIVE_MIDSCENE_MODEL_FAMILY/);
  const cfg = midsceneModelConfig({ provider: 'grok', model: 'grok-4' },
    { XAI_API_KEY: 'x', SKYDIVE_MIDSCENE_MODEL_FAMILY: 'qwen3-vl' });
  assert.equal(cfg.MIDSCENE_MODEL_FAMILY, 'qwen3-vl');
  assert.equal(cfg.MIDSCENE_MODEL_BASE_URL, 'https://api.x.ai/v1');
});

test('missing key and unsupported providers are clear errors', () => {
  assert.throws(() => midsceneModelConfig(engine, {}), /OPENAI_API_KEY/);
  assert.throws(() => midsceneModelConfig({ provider: 'claude', model: 'x' }, { ANTHROPIC_API_KEY: 'a' }), /Midscene/);
  assert.throws(() => midsceneModelConfig({ provider: 'nope', model: 'x' }, {}), /unknown provider/);
});

// --- missing package -----------------------------------------------------------------------

const missingImporter = async (spec) => {
  const err = new Error(`Cannot find package '${spec}'`);
  err.code = 'ERR_MODULE_NOT_FOUND';
  throw err;
};

test('a missing @midscene/web names the install command', async () => {
  await assert.rejects(loadMidscene(missingImporter), (err) => {
    assert.match(err.message, /npm install @midscene\/web/);
    return true;
  });
  assert.match(INSTALL_HINT, /npm install @midscene\/web/);
  const pw = { chromium: { launch: async () => { throw new Error('must not launch'); } } };
  const res = await runMidsceneAgent({
    goal: 'x', engine, env: { OPENAI_API_KEY: KEY }, emit: () => {}, signal: new AbortController().signal,
    startUrl: 'about:blank', importer: missingImporter, playwright: pw,
  });
  assert.equal(res.status, 'failed');
  assert.match(res.summary, /npm install @midscene\/web/);
});

test('a non-http start URL fails before a browser starts', async () => {
  const pw = { chromium: { launch: async () => { throw new Error('must not launch'); } } };
  const res = await runMidsceneAgent({
    goal: 'x', engine, env: { OPENAI_API_KEY: KEY }, emit: () => {}, signal: new AbortController().signal,
    startUrl: 'file:///etc/passwd', playwright: pw,
  });
  assert.equal(res.status, 'failed');
  assert.match(res.summary, /http/);
});

// --- against the fake model and a real browser ---------------------------------------------

test('act clicks the button through the fake model and #out changes', { skip }, async () => {
  resetState();
  const fake = await startFakeMidsceneModel({ plan: [tap('the Submit button', BUTTON_BOX), complete('Clicked Submit')] });
  const events = [];
  const tracked = trackedPlaywright();
  try {
    const res = await runMidsceneAgent({
      goal: 'Click the Submit button', engine, env: envFor(fake), emit: (e) => events.push(e),
      signal: new AbortController().signal, startUrl: siteUrl, playwright: tracked.module,
    });
    assert.equal(res.status, 'done', res.summary);
    assert.equal(res.summary, 'Clicked Submit');
    assert.equal(res.verified, undefined);
    assert.equal(state.out, 'clicked');

    const plans = events.filter((e) => e.type === 'plan').map((e) => e.text);
    assert.ok(plans.some((t) => /Tap/.test(t)), `progress events: ${JSON.stringify(plans)}`);
    assert.equal(plans.at(-1), 'Clicked Submit');

    assert.ok(fake.requests.length >= 2);
    for (const r of fake.requests) {
      assert.equal(r.path, '/v1/chat/completions');
      assert.equal(r.auth, `Bearer ${KEY}`);
      assert.equal(r.model, 'gpt-5');
      assert.equal(r.intent, 'plan');
    }
    assert.equal(tracked.browsers.length, 1);
    assert.equal(tracked.browsers[0].isConnected(), false, 'browser closed on finish');
    assert.equal(fs.existsSync(path.join(process.cwd(), 'midscene_run')), false, 'no run dir in the cwd');
  } finally {
    await fake.close();
  }
});

test('check runs assert: verified follows the fake model', { skip }, async () => {
  for (const truthy of [true, false]) {
    resetState();
    const statements = [];
    const fake = await startFakeMidsceneModel({
      plan: [tap('the Submit button', BUTTON_BOX), complete('Clicked Submit')],
      judge: (s) => { statements.push(s); return truthy && state.out === 'clicked'; },
    });
    const events = [];
    try {
      const res = await runMidsceneAgent({
        goal: 'Click the Submit button', engine, env: envFor(fake), emit: (e) => events.push(e),
        signal: new AbortController().signal, startUrl: siteUrl, check: 'the text below the button reads "clicked"',
      });
      assert.equal(res.verified, truthy);
      assert.equal(res.status, truthy ? 'done' : 'failed', res.summary);
      if (!truthy) assert.match(res.summary, /visual check failed/i);
      const plans = events.filter((e) => e.type === 'plan').map((e) => e.text);
      assert.ok(plans.some((t) => t.startsWith(truthy ? 'Visual check passed' : 'Visual check failed')), JSON.stringify(plans));
      assert.equal(plans.at(-1), res.summary, 'the summary is the last plan text');
      assert.equal(statements.length, 1);
      assert.match(statements[0], /reads "clicked"/);
      assert.ok(fake.requests.some((r) => r.intent === 'assert'));
    } finally {
      await fake.close();
    }
  }
});

test('verifyScreen checks another agent\'s page and catches assert failures', { skip }, async () => {
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless: true, ...(process.env.SKYDIVE_CHROMIUM ? { executablePath: process.env.SKYDIVE_CHROMIUM } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(siteUrl);
    for (const truthy of [true, false]) {
      const fake = await startFakeMidsceneModel({ judge: () => truthy });
      try {
        const r = await verifyScreen({ engine, env: envFor(fake), page, assertion: 'the page shows a Submit button' });
        assert.equal(r.ok, truthy);
        assert.equal(typeof r.reason, 'string');
        if (!truthy) assert.match(r.reason, /Submit button/);
        assert.equal(fake.requests.length >= 1, true);
        assert.ok(fake.requests.every((r2) => r2.intent === 'assert'));
      } finally {
        await fake.close();
      }
    }
    assert.equal(page.isClosed(), false, 'verifyScreen leaves the page open');
    assert.equal(await page.evaluate(() => document.querySelectorAll('style').length), 0, 'no styles injected');
    const bad = await verifyScreen({ engine, env: {}, page, assertion: 'x' });
    assert.equal(bad.ok, false);
    assert.match(bad.reason, /OPENAI_API_KEY/);
  } finally {
    await browser.close();
  }
});

test('abort closes the browser and resolves stopped within 2 s', { skip }, async () => {
  const fake = await startFakeMidsceneModel({ hang: true });
  const tracked = trackedPlaywright();
  const ac = new AbortController();
  try {
    const run = runMidsceneAgent({
      goal: 'Click the Submit button', engine, env: envFor(fake), emit: () => {},
      signal: ac.signal, startUrl: siteUrl, playwright: tracked.module,
    });
    const t0 = Date.now();
    while (fake.requests.length === 0) {
      assert.ok(Date.now() - t0 < 20_000, 'the model was never called');
      await new Promise((r) => setTimeout(r, 50));
    }
    const abortedAt = Date.now();
    ac.abort();
    const res = await run;
    assert.equal(res.status, 'stopped');
    assert.ok(Date.now() - abortedAt < 2000, `stopped after ${Date.now() - abortedAt} ms`);
    assert.equal(tracked.browsers[0].isConnected(), false);
  } finally {
    await fake.close();
  }
});

test('typed text passes the safety gate: risky text is denied without an approver', { skip }, async () => {
  resetState();
  // Like the desktop loop, a denial goes back to the model, which decides how the task ends.
  const fake = await startFakeMidsceneModel({
    plan: [input('the Search input', INPUT_BOX, 'sudo rm -rf /'), complete('The safety gate blocked the command.', false)],
  });
  const events = [];
  try {
    const res = await runMidsceneAgent({
      goal: 'Type a command into Search', engine, env: envFor(fake), emit: (e) => events.push(e),
      signal: new AbortController().signal, startUrl: siteUrl,
    });
    assert.equal(res.status, 'failed', res.summary);
    assert.match(res.summary, /safety gate/);
    assert.ok(!state.inputs.some((v) => v.includes('sudo')), `typed: ${JSON.stringify(state.inputs)}`);
    const plans = fake.requests.filter((r) => r.intent === 'plan');
    assert.equal(plans.length, 2);
    assert.match(JSON.stringify(plans[1].body.messages), /Denied by the Skydive safety gate: text contains privilege escalation/);
    const denied = events.find((e) => e.type === 'denied');
    assert.ok(denied, JSON.stringify(events.map((e) => e.type)));
    assert.deepEqual(denied.call, { id: denied.call.id, name: 'type', input: { text: 'sudo rm -rf /' } });
  } finally {
    await fake.close();
  }
});

test('an approved risky action runs', { skip }, async () => {
  resetState();
  const fake = await startFakeMidsceneModel({
    plan: [input('the Search input', INPUT_BOX, 'sudo ls'), complete('Typed')],
  });
  const events = [];
  const asked = [];
  try {
    const res = await runMidsceneAgent({
      goal: 'Type a command into Search', engine, env: envFor(fake), emit: (e) => events.push(e),
      signal: new AbortController().signal, startUrl: siteUrl,
      requestApproval: async (call, reason) => { asked.push({ call, reason }); return true; },
    });
    assert.equal(res.status, 'done', res.summary);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].call.name, 'type');
    assert.match(asked[0].reason, /privilege escalation/);
    assert.ok(state.inputs.includes('sudo ls'), JSON.stringify(state.inputs));
    assert.deepEqual(events.filter((e) => e.type.startsWith('approval_')).map((e) => e.type), ['approval_request', 'approval_result']);
  } finally {
    await fake.close();
  }
});

test('the Midscene gate refuses navigation the safety gate denies, such as cloud metadata', async () => {
  const sent = [];
  const gate = createGate({ send: (e) => sent.push(e), signal: new AbortController().signal, requestApproval: async () => true, approvalTimeoutMs: 1000, state: {} });
  await assert.rejects(Promise.resolve().then(() => gate('Navigate', { url: 'http://169.254.169.254/latest/' })), /link-local|metadata/);
  await assert.rejects(Promise.resolve().then(() => gate('Navigate', { url: 'file:///etc/passwd' })), /Denied/);
  assert.equal(sent.filter((e) => e.type === 'denied').length, 2);
  await gate('Navigate', { url: 'https://example.com/' });
});

test('the Midscene gate honours permissions', async () => {
  const gate = createGate({ send: () => {}, signal: new AbortController().signal, requestApproval: async () => true, approvalTimeoutMs: 1000, state: {}, permissions: { risky_command: 'block' } });
  await assert.rejects(Promise.resolve().then(() => gate('Input', { value: 'sudo reboot' })), /blocked by your settings/);
});
