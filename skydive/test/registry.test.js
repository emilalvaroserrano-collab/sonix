import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROVIDERS, parseEngine, availableProviders, createProvider, probeModels, EngineError } from '../src/providers/registry.js';
import { DEFAULT_MODEL } from '../src/providers/claude.js';
import { startFakeOpenAI, completion } from './fixtures/fake-openai.js';

const PNG = Buffer.from('fakepng');
const shot = { png: PNG, width: 1280, height: 800 };

const home = mkdtempSync(join(tmpdir(), 'skydive-home-'));
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
/** An environment with no credentials at all (and a HOME without an `ant` profile). */
const bare = (extra = {}) => ({ HOME: home, ...extra });

let fake;
afterEach(async () => { await fake?.close(); fake = undefined; });

test('PROVIDERS lists the five providers with their settings', () => {
  assert.deepEqual(Object.keys(PROVIDERS), ['claude', 'openai', 'grok', 'openrouter', 'gemini']);
  assert.equal(PROVIDERS.claude.defaultModel, DEFAULT_MODEL);
  assert.equal(PROVIDERS.claude.keyEnv, 'ANTHROPIC_API_KEY');
  assert.deepEqual(
    Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, [v.keyEnv, v.baseURL, v.strict, v.reasoningEffort]])),
    {
      claude: ['ANTHROPIC_API_KEY', undefined, false, false],
      openai: ['OPENAI_API_KEY', 'https://api.openai.com/v1', true, true],
      grok: ['XAI_API_KEY', 'https://api.x.ai/v1', false, false],
      openrouter: ['OPENROUTER_API_KEY', 'https://openrouter.ai/api/v1', false, false],
      gemini: ['GEMINI_API_KEY', 'https://generativelanguage.googleapis.com/v1beta/openai', false, false],
    },
  );
  assert.deepEqual(PROVIDERS.openrouter.headers, { 'X-Title': 'Sonix Skydive' });
  for (const p of Object.values(PROVIDERS)) {
    assert.equal(typeof p.label, 'string');
    assert.equal(typeof p.defaultModel, 'string');
  }
});

test('parseEngine: provider, provider:model (model may contain : and /)', () => {
  const env = bare({ OPENAI_API_KEY: 'k', OPENROUTER_API_KEY: 'k', ANTHROPIC_API_KEY: 'k' });
  assert.deepEqual(parseEngine('openai', env), { provider: 'openai', model: PROVIDERS.openai.defaultModel });
  assert.deepEqual(parseEngine('openai:gpt-x', env), { provider: 'openai', model: 'gpt-x' });
  assert.deepEqual(parseEngine('openrouter:vendor/model:free', env), { provider: 'openrouter', model: 'vendor/model:free' });
  assert.deepEqual(parseEngine('claude', env), { provider: 'claude', model: DEFAULT_MODEL });
  assert.deepEqual(parseEngine(' OpenAI ', env), { provider: 'openai', model: PROVIDERS.openai.defaultModel });
});

test('parseEngine auto picks the first available in the order claude, openai, gemini, grok, openrouter', () => {
  assert.equal(parseEngine('auto', bare({ OPENROUTER_API_KEY: 'k', XAI_API_KEY: 'k' })).provider, 'grok');
  assert.equal(parseEngine('auto', bare({ OPENROUTER_API_KEY: 'k', GEMINI_API_KEY: 'k', OPENAI_API_KEY: 'k' })).provider, 'openai');
  assert.equal(parseEngine('auto', bare({ GEMINI_API_KEY: 'k', ANTHROPIC_API_KEY: 'k' })).provider, 'claude');
  assert.equal(parseEngine('auto', bare({ OPENROUTER_API_KEY: 'k', GEMINI_API_KEY: 'k' })).provider, 'gemini');
  assert.deepEqual(parseEngine(undefined, bare({ OPENROUTER_API_KEY: 'k' })), { provider: 'openrouter', model: PROVIDERS.openrouter.defaultModel });
  assert.throws(() => parseEngine('auto', bare()), (err) => err instanceof EngineError && /ANTHROPIC_API_KEY/.test(err.message) && /OPENAI_API_KEY/.test(err.message));
});

test('parseEngine rejects an unknown provider and a provider without credentials, naming the env var', () => {
  assert.throws(() => parseEngine('mistral:large', bare()), (err) => err instanceof EngineError && /unknown provider "mistral"/.test(err.message));
  assert.throws(() => parseEngine('openai:gpt-5', bare({ GEMINI_API_KEY: 'k' })), (err) => err instanceof EngineError && /OPENAI_API_KEY/.test(err.message));
  assert.throws(() => parseEngine('grok', bare()), /XAI_API_KEY/);
  assert.throws(() => parseEngine('claude', bare()), /ANTHROPIC_API_KEY/);
  assert.throws(() => parseEngine('openai:', bare({ OPENAI_API_KEY: 'k' })), EngineError);
});

test('availableProviders reports every provider; Claude also counts an auth token or an ant profile', () => {
  const list = availableProviders(bare({ GEMINI_API_KEY: 'k' }));
  assert.deepEqual(list.map((p) => p.name), ['claude', 'openai', 'grok', 'openrouter', 'gemini', 'claude-plan', 'chatgpt-plan']);
  assert.deepEqual(list.slice(0, 5).map((p) => p.available), [false, false, false, false, true]);
  assert.equal(list[4].label, PROVIDERS.gemini.label);
  assert.equal(list[4].model, PROVIDERS.gemini.defaultModel);

  assert.equal(availableProviders(bare({ ANTHROPIC_AUTH_TOKEN: 't' }))[0].available, true);
  const withProfile = mkdtempSync(join(tmpdir(), 'skydive-home-'));
  try {
    mkdirSync(join(withProfile, '.config', 'anthropic'), { recursive: true });
    assert.equal(availableProviders({ HOME: withProfile })[0].available, true);
    assert.equal(parseEngine('auto', { HOME: withProfile }).provider, 'claude');
  } finally {
    rmSync(withProfile, { recursive: true, force: true });
  }
});

for (const name of ['openai', 'grok', 'openrouter', 'gemini']) {
  test(`createProvider(${name}) talks to SKYDIVE_${name.toUpperCase()}_BASE_URL with its key`, async () => {
    fake = await startFakeOpenAI();
    const spec = PROVIDERS[name];
    const env = bare({ [spec.keyEnv]: `${name}-key`, [`SKYDIVE_${name.toUpperCase()}_BASE_URL`]: fake.url });
    fake.reply({ sse: [{ choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] }] });
    const deltas = [];
    const p = createProvider({ engine: parseEngine(`${name}:m-${name}`, env), env, effort: 'xhigh', onDelta: (t) => deltas.push(t) });
    const step = await p.start('hello', shot);
    assert.deepEqual(step, { calls: [], text: 'Done.', done: true });
    assert.deepEqual(deltas, ['Done.']);
    const req = fake.requests[0];
    assert.equal(req.path, '/v1/chat/completions');
    assert.equal(req.headers.authorization, `Bearer ${name}-key`);
    assert.equal(req.body.model, `m-${name}`);
    assert.equal(req.body.tools[0].function.name, 'computer');
    assert.equal(req.body.tools[0].function.strict, spec.strict ? true : undefined);
    assert.equal(req.body.reasoning_effort, spec.reasoningEffort ? 'high' : undefined);
    if (name === 'openrouter') assert.equal(req.headers['x-title'], 'Sonix Skydive');
    assert.equal(typeof p.complete, 'function');
    assert.equal(typeof p.escalate, 'function');
  });
}

test('createProvider(claude) wraps the given Anthropic client', async () => {
  const requests = [];
  const create = async (params) => {
    requests.push(params);
    return { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn', stop_details: null };
  };
  const tool = { name: 'click_element', description: 'd', input_schema: { type: 'object', properties: {} } };
  const p = createProvider({ engine: 'claude', env: bare({ ANTHROPIC_API_KEY: 'k' }), effort: 'low', tools: [tool], anthropicClient: { beta: { messages: { create } } } });
  const step = await p.start('hello', shot);
  assert.equal(step.done, true);
  assert.equal(requests[0].model, DEFAULT_MODEL);
  assert.deepEqual(requests[0].output_config, { effort: 'low' });
  assert.deepEqual(requests[0].tools[1], tool);
});

test('createProvider refuses an engine without credentials', () => {
  assert.throws(() => createProvider({ engine: { provider: 'openai', model: 'x' }, env: bare() }), (err) => err instanceof EngineError && /OPENAI_API_KEY/.test(err.message));
});

test('probeModels lists models and warns when the configured one is missing', async () => {
  fake = await startFakeOpenAI();
  const env = bare({ OPENAI_API_KEY: 'k', SKYDIVE_OPENAI_BASE_URL: fake.url });
  fake.reply({ json: { object: 'list', data: [{ id: 'gpt-a' }, { id: 'gpt-b' }] } });
  const missing = await probeModels({ engine: { provider: 'openai', model: 'gpt-z' }, env });
  assert.equal(fake.requests[0].method, 'GET');
  assert.equal(fake.requests[0].path, '/v1/models');
  assert.equal(fake.requests[0].headers.authorization, 'Bearer k');
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.models, ['gpt-a', 'gpt-b']);
  assert.match(missing.warning, /gpt-z/);

  fake.reply({ json: { object: 'list', data: [{ id: 'gpt-a' }] } });
  assert.deepEqual(await probeModels({ engine: { provider: 'openai', model: 'gpt-a' }, env }), { ok: true, models: ['gpt-a'] });
});

test('probeModels accepts Gemini-style "models/" ids and reports HTTP failures as warnings', async () => {
  fake = await startFakeOpenAI();
  const env = bare({ GEMINI_API_KEY: 'k', SKYDIVE_GEMINI_BASE_URL: fake.url });
  fake.reply({ json: { data: [{ id: 'models/gem-1' }] } });
  assert.equal((await probeModels({ engine: { provider: 'gemini', model: 'gem-1' }, env })).ok, true);

  fake.reply({ status: 401, json: { error: { message: 'bad key' } } });
  const failed = await probeModels({ engine: { provider: 'gemini', model: 'gem-1' }, env });
  assert.equal(failed.ok, false);
  assert.match(failed.warning, /401/);
});

test('probeModels skips Claude', async () => {
  assert.deepEqual(await probeModels({ engine: { provider: 'claude', model: DEFAULT_MODEL }, env: bare({ ANTHROPIC_API_KEY: 'k' }) }), { ok: true });
});

test('availableProviders names the key variable for each provider', () => {
  const list = availableProviders(bare());
  assert.deepEqual(list.map((p) => p.keyEnv), ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY', null, null]);
});

test('createProvider(claude) passes fallbacks:false through', async () => {
  const requests = [];
  const create = async (params) => { requests.push(params); return { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn', stop_details: null }; };
  const p = createProvider({ engine: 'claude', env: bare({ ANTHROPIC_API_KEY: 'k' }), fallbacks: false, anthropicClient: { beta: { messages: { create } } } });
  await p.start('hello', shot);
  assert.equal(requests[0].fallbacks, undefined);
});

test('plan engines are listed, available when their command is on PATH, and never chosen by auto', async () => {
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'reg-plan-'));
  const bin = path.join(dir, 'claude');
  writeFileSync(bin, '#!/bin/sh\n');
  chmodSync(bin, 0o755);
  const env = { PATH: dir, HOME: dir };
  const list = availableProviders(env);
  const claudePlan = list.find((p) => p.name === 'claude-plan');
  assert.deepEqual({ ...claudePlan }, { name: 'claude-plan', label: 'Claude plan (Claude Code)', model: 'your plan', keyEnv: null, plan: true, hint: 'Install Claude Code and sign in with your Claude plan', available: true });
  assert.equal(list.find((p) => p.name === 'chatgpt-plan').available, false);
  assert.deepEqual(parseEngine('claude-plan', env), { provider: 'claude-plan', model: 'your plan', plan: true, vendor: 'claude' });
  assert.deepEqual(parseEngine('Claude-Plan', env).provider, 'claude-plan');
  assert.throws(() => parseEngine('chatgpt-plan', env), /Codex is not installed/);
  assert.throws(() => parseEngine('claude-plan:opus', env), /takes no model/);
  assert.throws(() => parseEngine('auto', env), /no provider has credentials/);
  assert.throws(() => createProvider({ engine: parseEngine('claude-plan', env), env }), /runs whole tasks/);
});
