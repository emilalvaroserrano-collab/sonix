/**
 * End-to-end test of the console's engine picker, swarm mode, agent lanes, streaming text and
 * steering, against the real service with a fake OpenAI-compatible engine (no real model calls)
 * and the recording executor (no display).
 * Run: npm run test:e2e   (needs Chromium + Playwright; see README)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { createServer: createVite } = await import('vite');

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');
const cli = path.resolve(webRoot, '../skydive/src/cli.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let tmp, engine, skydive, vite, browser, page;
const TOKEN = 'e2e-swarm-console-token-0123456789';

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const textOf = (messages) => messages.flatMap((m) => (typeof m.content === 'string' ? [m.content]
  : (m.content ?? []).filter((p) => p.type === 'text').map((p) => p.text))).join('\n');

/** A fake engine: plans two tasks, streams each worker's text in two chunks, then finishes. */
function startFakeEngine() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', async () => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gpt-5' }] }));
        return;
      }
      const body = JSON.parse(raw);
      requests.push(body);
      const schema = body.response_format?.json_schema?.schema;
      if (schema) {
        if (schema.properties.tasks && textOf(body.messages).includes('plan slowly')) await sleep(4000);
        const content = schema.properties.tasks
          ? JSON.stringify({ tasks: [
            { id: 'd1', agent: 'desktop', goal: 'Click the corner.', dependsOn: [] },
            { id: 'p1', agent: 'playwright', goal: 'Look at the blank page.', dependsOn: [] },
          ] })
          : JSON.stringify({ report: 'The desktop was clicked and the page was blank.' });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
        return;
      }
      const turn = body.messages.filter((m) => m.role === 'assistant').length;
      const slow = textOf(body.messages.slice(0, 2)).includes('slowly');
      await sleep(slow && turn === 0 ? 1500 : 100);
      const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (turn === 0) {
        res.write(chunk({ role: 'assistant', content: 'Clicking ' }));
        await sleep(150);
        res.write(chunk({ content: 'the corner.' }));
        const args = { action: 'left_click', coordinate: [5, 5], start_coordinate: null, region: null, text: null,
          scroll_direction: null, scroll_amount: null, duration: null, repeat: null };
        res.write(chunk({ tool_calls: [{ index: 0, id: 'k1', type: 'function', function: { name: 'computer', arguments: JSON.stringify(args) } }] }));
        res.end(`${chunk({}, 'tool_calls')}data: [DONE]\n\n`);
      } else {
        res.write(chunk({ role: 'assistant', content: 'All done.' }));
        res.end(`${chunk({}, 'stop')}data: [DONE]\n\n`);
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}/v1`, requests,
    close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); },
  })));
}

function startSkydive(origin) {
  const env = { ...process.env, HOME: tmp, OPENAI_API_KEY: 'test-key', SKYDIVE_OPENAI_BASE_URL: engine.url, SKYDIVE_TOKEN: TOKEN };
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'XAI_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY']) delete env[k];
  const child = spawn(process.execPath, [cli, '--recording', '--no-perception', '--port', '0', '--origin', origin], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`skydive did not start:\n${out}`)), 15000);
    const onData = (d) => {
      out += d;
      const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) { clearTimeout(timer); resolve({ child, url: m[1] }); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`skydive exited ${code}:\n${out}`)); });
  });
}

before(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'skydive-swarm-console-'));
  engine = await startFakeEngine();
  const vitePort = await freePort();
  const origin = `http://127.0.0.1:${vitePort}`;
  skydive = await startSkydive(origin);
  vite = await createVite({
    root: webRoot, configFile: path.join(webRoot, 'vite.config.js'), logLevel: 'error',
    server: { host: '127.0.0.1', port: vitePort, strictPort: true, open: false },
  });
  await vite.listen();
  browser = await chromium.launch();
  page = await browser.newPage();
  page.on('pageerror', (err) => console.error('[page error]', err));
  await page.addInitScript((url) => {
    window.SKYDIVE_URL = url;
    window.__liveSeen = [];
    document.addEventListener('DOMContentLoaded', () => {
      new MutationObserver(() => {
        for (const li of document.querySelectorAll('#log .ev-live')) window.__liveSeen.push(li.textContent);
      }).observe(document.getElementById('log'), { subtree: true, childList: true, characterData: true });
    });
  }, skydive.url);
  await page.goto(`${origin}/#token=${TOKEN}`);
  await page.locator('#status').filter({ hasText: /Connected/ }).waitFor({ timeout: 10000 });
});

after(async () => {
  await browser?.close();
  await vite?.close();
  skydive?.child.kill();
  await engine?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const logText = () => page.locator('#log li:not([hidden])').allTextContents();

test('the engine picker lists every provider; ones without a key are disabled and name their variable', async () => {
  await page.locator('#engineField:not([hidden])').waitFor();
  const options = await page.locator('#engine option').evaluateAll((os) => os.map((o) => ({ value: o.value, disabled: o.disabled, title: o.title, text: o.textContent })));
  assert.deepEqual(options.map((o) => o.value), ['', 'claude', 'openai', 'grok', 'openrouter', 'gemini', 'claude-plan', 'chatgpt-plan']);
  const codex = options.find((o) => o.value === 'chatgpt-plan');
  if (codex.disabled) assert.match(codex.title, /Install Codex and sign in with your ChatGPT plan/);
  assert.match(options[0].text, /Default \(openai:gpt-5\)/);
  assert.equal(options.find((o) => o.value === 'openai').disabled, false);
  const grok = options.find((o) => o.value === 'grok');
  assert.equal(grok.disabled, true);
  assert.match(grok.title, /XAI_API_KEY/);
  assert.equal(await page.locator('#swarmMode').isEnabled(), true);
});

test('a single run streams its text live and can be steered while it runs', async () => {
  await page.selectOption('#engine', 'openai');
  await page.fill('#instruction', 'Click the corner slowly');
  await page.click('#runBtn');
  await page.locator('#runBtn', { hasText: 'Steer' }).waitFor({ timeout: 5000 });
  await page.fill('#instruction', 'Use the left corner');
  await page.click('#runBtn');
  await page.waitForFunction(() => document.getElementById('instruction').value === '', null, { timeout: 5000 }); // cleared once sent
  await page.locator('#log li.ev-done').waitFor({ timeout: 15000 });
  const lines = await logText();
  assert.ok(lines.includes('You steered: Use the left corner'), lines.join('\n'));
  assert.ok(lines.includes('Clicking the corner.'));
  assert.ok(engine.requests.some((r) => textOf(r.messages).includes('Use the left corner')), 'the note reached the engine');
  assert.ok((await page.evaluate(() => window.__liveSeen)).some((t) => t.startsWith('Clicking') && t.length < 'Clicking the corner.'.length),
    'a partial line was shown while the text streamed');
  assert.equal(await page.locator('#log .ev-live').count(), 0);
  assert.equal(await page.locator('#runBtn').textContent(), 'Run');
});

test('Stop is available while the swarm is still planning', async () => {
  await page.check('#swarmMode');
  await page.fill('#instruction', 'plan slowly, then click');
  await page.click('#runBtn');
  await page.locator('#log li', { hasText: 'Planning the swarm' }).waitFor({ timeout: 3000 });
  assert.equal(await page.locator('#stopBtn').isEnabled(), true);
  await page.click('#stopBtn');
  await page.waitForFunction(() => document.getElementById('runBtn').textContent === 'Run' && !document.getElementById('runBtn').disabled, null, { timeout: 10000 });
  assert.ok(!(await logText()).some((t) => /Started:/.test(t)), 'no task started');
  await page.uncheck('#swarmMode');
});

test('swarm mode shows the plan, one lane per agent, and the report', async () => {
  await page.check('#swarmMode');
  await page.fill('#instruction', 'Click the corner and look at a page');
  await page.click('#runBtn');
  await page.locator('#report:not([hidden])').waitFor({ timeout: 30000 });
  assert.equal(await page.locator('#reportText').textContent(), 'The desktop was clicked and the page was blank.');
  const lanes = await page.locator('#lanes button').allTextContents();
  assert.ok(lanes.includes('Desktop') && lanes.includes('Playwright'), lanes.join(','));
  const all = await logText();
  assert.ok(all.some((t) => t.startsWith('Swarm plan: d1 on Desktop; p1 on Playwright')), all.join('\n'));
  assert.ok(all.some((t) => /Playwright p1/.test(t) && /Finished \(done\)/.test(t)));

  await page.click('#lanes button[data-lane="playwright"]');
  const only = await page.locator('#log li:not([hidden]) .lane-tag').allTextContents();
  assert.ok(only.length > 0 && only.every((t) => t.startsWith('Playwright')), only.join(','));
  await page.click('#lanes button[data-lane="all"]');
  assert.equal(await page.locator('#runBtn').textContent(), 'Run');
});
