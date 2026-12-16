/**
 * End-to-end test of the Settings page against the real service (recording executor, no model
 * calls) with the settings file in a temporary folder.
 * Run: npm run test:e2e   (needs Chromium + Playwright; see README)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
const TOKEN = 'e2e-settings-token-0123456789';

let tmp, settingsFile, skydive, vite, browser, page, origin;

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function startSkydive() {
  const env = { ...process.env, HOME: tmp, SKYDIVE_SETTINGS: settingsFile, SKYDIVE_TOKEN: TOKEN,
    OPENAI_API_KEY: 'test-key', SKYDIVE_OPENAI_BASE_URL: 'http://127.0.0.1:1/v1' };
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
  tmp = mkdtempSync(path.join(os.tmpdir(), 'skydive-settings-page-'));
  settingsFile = path.join(tmp, 'settings.json');
  const vitePort = await freePort();
  origin = `http://127.0.0.1:${vitePort}`;
  skydive = await startSkydive();
  vite = await createVite({
    root: webRoot, configFile: path.join(webRoot, 'vite.config.js'), logLevel: 'error',
    server: { host: '127.0.0.1', port: vitePort, strictPort: true, open: false },
  });
  await vite.listen();
  browser = await chromium.launch();
  page = await browser.newPage();
  page.on('pageerror', (err) => console.error('[page error]', err));
  await page.addInitScript((url) => { window.SKYDIVE_URL = url; }, skydive.url);
  await page.goto(`${origin}/settings.html#token=${TOKEN}`);
  await page.locator('#status[data-kind="ok"]').waitFor({ timeout: 10000 });
});

after(async () => {
  await browser?.close();
  await vite?.close();
  skydive?.child.kill();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const perm = (group) => page.locator(`[data-group="${group}"]`);
const checkedPerm = (group) => perm(group).locator('input:checked').getAttribute('value');
const saved = () => JSON.parse(readFileSync(settingsFile, 'utf8'));

test('the page shows engines, agents, limits and permissions from the service', async () => {
  assert.equal(await page.locator('#engine option[value="openai"]').isDisabled(), false);
  const claude = page.locator('#engine option[value="claude"]');
  assert.equal(await claude.isDisabled(), true);
  assert.match(await claude.getAttribute('title'), /ANTHROPIC_API_KEY/);
  assert.equal(await page.locator('[data-agent="desktop"] input[type="checkbox"]').isChecked(), true);
  assert.equal(await page.locator('[data-agent="browser_use"] input[type="checkbox"]').isChecked(), false);
  assert.equal(await page.locator('#maxSteps').inputValue(), '50');
  assert.equal(await page.locator('#effort').inputValue(), 'high');
  assert.equal(await page.locator('#approvalTimeoutS').inputValue(), '60');
  assert.equal(await page.locator('#runMode').inputValue(), 'attended');
  for (const g of ['risky_command', 'secret', 'system_keys', 'long_hold']) assert.equal(await checkedPerm(g), 'ask', g);
  assert.ok((await page.locator('#lockedRules li').count()) >= 5);
  assert.equal(existsSync(settingsFile), false, 'opening the page writes nothing');
  assert.equal(await page.locator('a[href="/"]').count() > 0, true, 'a way back to the console');
});

test('saving writes the file and survives a reload', async () => {
  await perm('risky_command').locator('label', { hasText: 'Block' }).click();
  await page.fill('#maxSteps', '20');
  await page.selectOption('#runMode', 'no-touch');
  await page.click('#saveBtn');
  await page.locator('#saveStatus', { hasText: 'Saved. Applies from the next run.' }).waitFor({ timeout: 5000 });
  assert.equal(saved().runMode, 'no-touch');
  assert.equal(saved().permissions.risky_command, 'block');
  assert.equal(saved().maxSteps, 20);
  await page.reload();
  await page.locator('#status[data-kind="ok"]').waitFor({ timeout: 10000 });
  assert.equal(await checkedPerm('risky_command'), 'block');
  assert.equal(await page.locator('#maxSteps').inputValue(), '20');
  assert.equal(await page.locator('#runMode').inputValue(), 'no-touch');
});

test("a bad value shows the service's message by its field and saves nothing", async () => {
  const before = readFileSync(settingsFile, 'utf8');
  await page.fill('#maxSteps', '500');
  await page.click('#saveBtn');
  await page.locator('[data-error-for="maxSteps"]', { hasText: '1 to 200' }).waitFor({ timeout: 5000 });
  assert.equal(readFileSync(settingsFile, 'utf8'), before);
  assert.doesNotMatch(await page.locator('#saveStatus').textContent(), /^Saved/);
  await page.fill('#maxSteps', '20');
});

test('allowing a group shows the warning first', async () => {
  const warning = perm('secret').locator('.perm-warning');
  assert.equal(await warning.isVisible(), false);
  await perm('secret').locator('label', { hasText: 'Allow' }).click();
  await warning.waitFor({ state: 'visible', timeout: 2000 });
  assert.match(await warning.textContent(), /without asking/);
  await perm('secret').locator('label', { hasText: 'Ask' }).click();
  assert.equal(await warning.isVisible(), false);
});

test('reset to defaults restores Ask everywhere after Save', async () => {
  await page.click('#resetBtn');
  assert.equal(await checkedPerm('risky_command'), 'ask');
  assert.equal(await page.locator('#maxSteps').inputValue(), '50');
  assert.equal(saved().permissions.risky_command, 'block', 'nothing is saved until Save');
  await page.click('#saveBtn');
  await page.locator('#saveStatus', { hasText: 'Saved' }).waitFor({ timeout: 5000 });
  assert.deepEqual(saved(), {}, 'all defaults again, so the file holds no changes');
  await page.reload();
  await page.locator('#status[data-kind="ok"]').waitFor({ timeout: 10000 });
  assert.equal(await checkedPerm('risky_command'), 'ask');
  assert.equal(await page.locator('#maxSteps').inputValue(), '50');
});

test('without the token the page says how to get one', async () => {
  const context = await browser.newContext();
  const stranger = await context.newPage();
  await stranger.addInitScript((url) => { window.SKYDIVE_URL = url; }, skydive.url);
  await stranger.goto(`${origin}/settings.html`);
  await stranger.locator('#status', { hasText: /no valid access token/ }).waitFor({ timeout: 10000 });
  assert.equal(await stranger.locator('#saveBtn').isDisabled(), true);
  await context.close();
});

test('the console header links to Settings', async () => {
  await page.goto(`${origin}/`);
  await page.locator('a[href="/settings.html"]', { hasText: 'Settings' }).waitFor({ timeout: 5000 });
});
