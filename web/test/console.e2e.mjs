/**
 * End-to-end test of the Sonix Skydive console against the real service.
 *
 * The service runs with a scripted provider (no model calls), the recording executor (no display)
 * and a stub perception service that reports one element, so the overlay has something to draw.
 * Run: npm run test:e2e   (needs Chromium + Playwright; see README)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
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

const STEPS = [
  { text: 'Opening the settings menu.', calls: [{ id: 's1', name: 'left_click', input: { coordinate: [150, 50] } }] },
  // The risky part comes after 150 harmless characters: the approval prompt must show all of it.
  { text: 'Clearing the cache.', calls: [{ id: 's2', name: 'type', input: { text: `echo ${'x'.repeat(150)}; sudo rm -rf /tmp/cache` } }] },
  { text: 'Trying a reboot instead.', calls: [{ id: 's3', name: 'type', input: { text: 'sudo reboot' } }] },
  { text: 'Finished.', calls: [], done: true },
];
const SCENE = {
  width: 1280, height: 800, ms: 1, changed: [],
  elements: [{ id: 1, kind: 'text', label: 'Settings', box: [100, 40, 200, 60], center: [150, 50], conf: 0.9 }],
};

let tmp, perception, skydive, vite, browser, page, consoleOrigin;
const TOKEN = 'e2e-console-token-0123456789';

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function startStubPerception() {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url === '/health' ? { ok: true, detector: null } : SCENE));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function startSkydive(origin, perceptionUrl, script) {
  const child = spawn(process.execPath, [cli, '--recording', '--scripted', script, '--port', '0',
    '--origin', origin, '--perception-url', perceptionUrl], { env: { ...process.env, SKYDIVE_TOKEN: TOKEN }, stdio: ['ignore', 'pipe', 'pipe'] });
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
  tmp = mkdtempSync(path.join(os.tmpdir(), 'skydive-console-'));
  const script = path.join(tmp, 'steps.json');
  writeFileSync(script, JSON.stringify(STEPS));
  perception = await startStubPerception();
  const vitePort = await freePort();
  const origin = `http://127.0.0.1:${vitePort}`;
  skydive = await startSkydive(origin, `http://127.0.0.1:${perception.address().port}`, script);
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
    window.__stages = [];
    document.addEventListener('DOMContentLoaded', () => {
      const loop = document.getElementById('loop');
      new MutationObserver((records) => {
        for (const r of records) {
          if (r.target.classList?.contains('active') && r.target.dataset.stage) window.__stages.push(r.target.dataset.stage);
        }
      }).observe(loop, { subtree: true, attributes: true, attributeFilter: ['class'] });
    });
  }, skydive.url);
  await page.goto(`${origin}/#token=${TOKEN}`);
  consoleOrigin = origin;
});

after(async () => {
  await browser?.close();
  await vite?.close();
  skydive?.child.kill();
  perception?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const logText = () => page.locator('#log li').allTextContents();

test('the page is branded Sonix Skydive and keeps the voice lab', async () => {
  assert.match(await page.title(), /Sonix Skydive/);
  assert.match(await page.locator('h1').first().textContent(), /Sonix Skydive/);
  const lab = page.locator('#voiceLab');
  assert.equal(await lab.locator('#voiceStyleSelect option').count(), 10);
  assert.equal(await lab.locator('#langSelect option').count(), 31);
  assert.equal(await lab.locator('#generateBtn').count(), 1);
  assert.equal(await page.locator('#narrate').isChecked(), false);
});

test('connects to the service and enables Run', async () => {
  await page.locator('#status').filter({ hasText: /Connected/ }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('#runBtn').isEnabled(), true);
  assert.equal(await page.locator('#stopBtn').isEnabled(), false);
});

test('a run lights the loop in order, shows the screen and boxes, and asks for approval', async () => {
  await page.fill('#instruction', 'Open the settings and clear the cache');
  await page.click('#runBtn');
  await page.locator('#approval').waitFor({ state: 'visible', timeout: 10000 });

  // The indicator is paced so people can follow it; wait for it to play the sequence out.
  const inOrder = await page.waitForFunction(() => {
    const order = ['observe', 'understand', 'plan', 'execute', 'verify'];
    let i = 0;
    for (const s of window.__stages) if (s === order[i]) i += 1;
    return i === order.length;
  }, null, { timeout: 5000 }).then(() => true, () => false);
  assert.ok(inOrder, `stages lit in order; saw ${(await page.evaluate(() => window.__stages)).join(' > ')}`);

  assert.match(await page.locator('#screen').getAttribute('src'), /\/screen\/[\w-]+\?token=/);
  await page.waitForFunction(() => document.getElementById('screen').naturalWidth > 0, null, { timeout: 5000 });
  assert.ok((await page.locator('#log li').count()) >= 6);
  assert.ok((await logText()).some((t) => t.includes('Opening the settings menu.')));
  assert.match(await page.locator('#approvalText').textContent(), /x{150}; sudo rm -rf \/tmp\/cache”$/);
  assert.equal(await page.locator('#stopBtn').isEnabled(), true);
  assert.equal(await page.locator('#runBtn').textContent(), 'Steer'); // during a run the box steers it

  await page.locator('#overlay[data-boxes="1"]').waitFor({ timeout: 5000 });
  await page.uncheck('#showBoxes');
  await page.locator('#overlay[data-boxes="0"]').waitFor({ timeout: 5000 });
  await page.check('#showBoxes');
});

test('Deny hides the approval and logs the denial; Stop ends the run', async () => {
  await page.click('#denyBtn');
  await page.locator('#log li', { hasText: 'Denied' }).waitFor({ timeout: 5000 });
  // The script asks again on the next step; stop while that approval is pending.
  await page.locator('#log li', { hasText: 'Trying a reboot instead.' }).waitFor({ timeout: 5000 });
  await page.locator('#approval').waitFor({ state: 'visible', timeout: 5000 });
  await page.click('#stopBtn');
  await page.locator('#log li', { hasText: 'Stopped' }).waitFor({ timeout: 5000 });
  assert.equal(await page.locator('#approval').isVisible(), false);
  assert.equal(await page.locator('#runBtn').isEnabled(), true);
  assert.equal(await page.locator('#stopBtn').isEnabled(), false);
  assert.ok(!(await logText()).some((t) => t.includes('Finished.')), 'nothing ran after Stop');
});

test('an instant command runs locally', async () => {
  await page.fill('#instruction', 'press enter');
  await page.click('#runBtn');
  await page.locator('#log li', { hasText: 'Done' }).last().waitFor({ timeout: 5000 });
  assert.ok((await logText()).some((t) => /instant command/i.test(t)));
});

test('a page opened without the access token gets no control and is told why', async () => {
  assert.equal(new URL(page.url()).hash, '', 'the token is removed from the address bar');
  const context = await browser.newContext(); // a fresh profile, as an agent's browser would have
  const stranger = await context.newPage();
  await stranger.addInitScript((url) => { window.SKYDIVE_URL = url; }, skydive.url);
  await stranger.goto(consoleOrigin);
  await stranger.locator('#status').filter({ hasText: /no valid access token/ }).waitFor({ timeout: 10000 });
  assert.equal(await stranger.locator('#runBtn').isEnabled(), false);
  const res = await stranger.evaluate(async (url) => (await fetch(`${url}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, skydive.url);
  assert.equal(res, 401);
  await context.close();
});

test('with the service down, the status says so and Run is disabled', async () => {
  skydive.child.kill();
  await page.locator('#status').filter({ hasText: /Can.t reach/ }).waitFor({ timeout: 10000 });
  assert.equal(await page.locator('#runBtn').isEnabled(), false);
});
