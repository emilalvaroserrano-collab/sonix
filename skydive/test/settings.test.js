import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SETTINGS, SettingsError, createSettingsStore, settingsPath, validateSettings } from '../src/settings.js';

const KINDS = ['desktop', 'playwright', 'selenium', 'browser_use', 'midscene'];
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'skydive-settings-'));
const store = (opts = {}) => createSettingsStore({ path: path.join(tmp(), 'sub', 'settings.json'), kinds: KINDS, ...opts });

test("defaults match today's behaviour", () => {
  assert.equal(DEFAULT_SETTINGS.engine, 'auto');
  assert.equal(DEFAULT_SETTINGS.maxParallel, 3);
  assert.equal(DEFAULT_SETTINGS.maxSteps, 50);
  assert.equal(DEFAULT_SETTINGS.effort, 'high');
  assert.equal(DEFAULT_SETTINGS.approvalTimeoutS, 60);
  assert.deepEqual(DEFAULT_SETTINGS.permissions, { risky_command: 'ask', secret: 'ask', system_keys: 'ask', long_hold: 'ask' });
  assert.deepEqual(Object.keys(DEFAULT_SETTINGS.agents), KINDS);
  for (const kind of KINDS) {
    assert.deepEqual(DEFAULT_SETTINGS.agents[kind], { enabled: kind !== 'browser_use', engine: null }, kind);
  }
});

test('the path follows SKYDIVE_SETTINGS, then XDG_CONFIG_HOME, then ~/.config', () => {
  assert.equal(settingsPath({ SKYDIVE_SETTINGS: '/x/s.json', XDG_CONFIG_HOME: '/c', HOME: '/h' }), '/x/s.json');
  assert.equal(settingsPath({ XDG_CONFIG_HOME: '/c', HOME: '/h' }), '/c/sonix-skydive/settings.json');
  assert.equal(settingsPath({ HOME: '/h' }), '/h/.config/sonix-skydive/settings.json');
});

test('save validates, writes atomically with mode 0600, and get returns the new snapshot', () => {
  const s = store();
  const before = s.get();
  const out = s.save({ maxSteps: 20, permissions: { risky_command: 'block' }, agents: { playwright: { engine: 'openai:gpt-5' } } });
  assert.equal(out.maxSteps, 20);
  const after = s.get();
  assert.equal(after.maxSteps, 20);
  assert.equal(after.permissions.risky_command, 'block');
  assert.equal(after.permissions.secret, 'ask');
  assert.deepEqual(after.agents.playwright, { enabled: true, engine: 'openai:gpt-5' });
  assert.equal(before.maxSteps, 50, 'an earlier snapshot is not changed by a save');
  const file = s.describe().path;
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).maxSteps, 20);
  assert.equal(createSettingsStore({ path: file, kinds: KINDS }).get().maxSteps, 20, 'survives a restart');
});

test('invalid values are refused naming the field', () => {
  const s = store();
  for (const [input, field] of [
    [{ maxSteps: 0 }, 'maxSteps'],
    [{ maxSteps: 201 }, 'maxSteps'],
    [{ maxParallel: 9 }, 'maxParallel'],
    [{ approvalTimeoutS: 5 }, 'approvalTimeoutS'],
    [{ effort: 'huge' }, 'effort'],
    [{ permissions: { secret: 'maybe' } }, 'permissions.secret'],
    [{ permissions: { everything: 'allow' } }, 'permissions.everything'],
    [{ agents: { robot: { enabled: true } } }, 'agents.robot'],
    [{ agents: { desktop: { enabled: 'yes' } } }, 'agents.desktop.enabled'],
    [{ agents: { desktop: { engine: 'nobody:x' } } }, 'agents.desktop.engine'],
    [{ engine: 42 }, 'engine'],
    [{ engine: 'skynet' }, 'engine'],
    [{ apiKey: 'sk-1' }, 'apiKey'],
  ]) {
    assert.throws(() => s.save(input), (err) => err instanceof SettingsError && err.field === field, JSON.stringify(input));
  }
  assert.equal(s.get().maxSteps, 50);
  assert.equal(existsSync(s.describe().path), false, 'nothing was written');
});

test('turning every agent off is refused', () => {
  const s = store({ kinds: ['desktop'] });
  assert.throws(() => s.save({ agents: { desktop: { enabled: false } } }), (err) => err.field === 'agents' && /at least one agent/.test(err.message));
});

test('a corrupt file is ignored with fileError set, and the layers below apply', () => {
  const dir = tmp();
  const file = path.join(dir, 'settings.json');
  writeFileSync(file, '{ not json');
  const s = createSettingsStore({ path: file, kinds: KINDS, base: { maxParallel: 5 } });
  assert.match(s.fileError, /settings\.json/);
  assert.equal(s.get().maxParallel, 5);
  assert.equal(s.describe().fileError, s.fileError);
  writeFileSync(file, JSON.stringify({ maxSteps: -3 }));
  const t = createSettingsStore({ path: file, kinds: KINDS });
  assert.match(t.fileError, /maxSteps/);
  assert.equal(t.get().maxSteps, 50);
});

test('a locked field cannot change, and nothing is saved', () => {
  const s = store({ flags: { maxParallel: { value: 4, flag: '--max-parallel 4' } } });
  assert.equal(s.get().maxParallel, 4);
  assert.deepEqual(s.describe().locked, { maxParallel: '--max-parallel 4' });
  assert.throws(() => s.save({ maxParallel: 5, maxSteps: 20 }), (err) => err.field === 'maxParallel' && /--max-parallel 4/.test(err.message));
  assert.equal(s.get().maxSteps, 50);
  s.save({ maxParallel: 4, maxSteps: 20 }); // sending the locked value back unchanged is fine
  assert.equal(s.get().maxSteps, 20);
  assert.equal(JSON.parse(readFileSync(s.describe().path, 'utf8')).maxParallel, undefined, 'flag values are not written to the file');
});

test('an unwritable folder fails with the path, and get still returns the old values', () => {
  const dir = tmp();
  writeFileSync(path.join(dir, 'a-file'), '');
  const file = path.join(dir, 'a-file', 'settings.json'); // a folder that can't exist, even for root
  const s = createSettingsStore({ path: file, kinds: KINDS });
  assert.throws(() => s.save({ maxSteps: 20 }), (err) => !(err instanceof SettingsError) && err.message.includes(`cannot write settings to ${file}`));
  assert.equal(s.get().maxSteps, 50);
});

test('an agent kind this machine cannot run cannot be enabled', () => {
  const s = store({ kinds: ['desktop', 'playwright'] });
  assert.equal(s.get().agents.selenium.enabled, false, 'unavailable kinds are off in the effective settings');
  assert.deepEqual(s.describe().kinds, ['desktop', 'playwright']);
  assert.throws(() => s.save({ agents: { selenium: { enabled: true } } }), (err) => err.field === 'agents.selenium.enabled' && /not available/.test(err.message));
});

test('validateSettings returns a complete object from a complete input', () => {
  const v = validateSettings(structuredClone(DEFAULT_SETTINGS), { kinds: KINDS });
  assert.deepEqual(v, DEFAULT_SETTINGS);
});

test('engine text is read the way --engine is: any case, and auto for an agent means same as main', () => {
  const s = store({ base: { engine: 'OpenAI:gpt-5', agents: { desktop: { engine: 'auto' }, playwright: { engine: 'Claude' } } } });
  assert.equal(s.get().engine, 'openai:gpt-5');
  assert.equal(s.get().agents.desktop.engine, null);
  assert.equal(s.get().agents.playwright.engine, 'claude');
  const f = store({ flags: { engine: { value: 'Gemini', flag: '--engine Gemini' } } });
  assert.equal(f.get().engine, 'gemini');
  f.save({ maxSteps: 20 }); // the locked engine, sent back unchanged, is still accepted
  assert.equal(f.get().maxSteps, 20);
});

test('a valid file that leaves no agent this machine can run is skipped, not fatal', () => {
  const dir = tmp();
  const file = path.join(dir, 'settings.json');
  writeFileSync(file, JSON.stringify({ agents: { desktop: { enabled: false }, selenium: { enabled: true } } }));
  const s = createSettingsStore({ path: file, kinds: ['desktop'] }); // e.g. --scripted, or no browser here
  assert.match(s.fileError, /settings\.json.*at least one agent/);
  assert.equal(s.get().agents.desktop.enabled, true);
});

test('the file keeps only what you changed, so --config edits and other machines still count', () => {
  const dir = tmp();
  const file = path.join(dir, 'settings.json');
  const s = createSettingsStore({ path: file, kinds: ['desktop', 'playwright'], base: { maxParallel: 5 } });
  s.save({ maxSteps: 20 });
  const written = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(written, { maxSteps: 20 });
  const later = createSettingsStore({ path: file, kinds: KINDS, base: { maxParallel: 6 } });
  assert.equal(later.get().maxParallel, 6, 'a --config change still applies');
  assert.equal(later.get().maxSteps, 20);
  assert.equal(later.get().agents.selenium.enabled, true, 'this machine did not stamp selenium off');
  later.save({ maxParallel: 6, permissions: { secret: 'block' } });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { maxSteps: 20, permissions: { secret: 'block' } });
});

test('runMode is attended by default and must be attended or no-touch', () => {
  const s = store();
  assert.equal(s.get().runMode, 'attended');
  s.save({ runMode: 'no-touch' });
  assert.equal(s.get().runMode, 'no-touch');
  assert.deepEqual(JSON.parse(readFileSync(s.describe().path, 'utf8')), { runMode: 'no-touch' });
  assert.throws(() => s.save({ runMode: 'robot' }), (err) => err.field === 'runMode');
  assert.deepEqual(s.describe().runModes, ['attended', 'no-touch']);
});

test('plan engines are valid engines, without a model', () => {
  const s = store();
  s.save({ engine: 'claude-plan', agents: { playwright: { engine: 'ChatGPT-Plan' } } });
  assert.equal(s.get().engine, 'claude-plan');
  assert.equal(s.get().agents.playwright.engine, 'chatgpt-plan');
  assert.throws(() => s.save({ engine: 'claude-plan:opus' }), (err) => err.field === 'engine' && /no model/.test(err.message));
});
