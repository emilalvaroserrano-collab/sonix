import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

const files = (map) => (path) => {
  if (!(path in map)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
  return map[path];
};

test('defaults: auto engine, no per-agent engines, three parallel tasks', () => {
  assert.deepEqual(loadConfig({}), { engine: 'auto', agents: {}, maxParallel: 3, allowBrowserUse: false });
});

test('a config file sets engines and parallelism; flags override it', () => {
  const readFile = files({
    'sky.json': JSON.stringify({
      engine: 'claude', maxParallel: 2, allowBrowserUse: true,
      agents: { playwright: { engine: 'openai:gpt-x' }, selenium: { engine: 'gemini' } },
    }),
  });
  const cfg = loadConfig({ config: 'sky.json', engine: 'grok', agent: ['selenium=openrouter:a/b', 'desktop=claude'], maxParallel: '4', readFile });
  assert.deepEqual(cfg, {
    engine: 'grok',
    agents: { playwright: { engine: 'openai:gpt-x' }, selenium: { engine: 'openrouter:a/b' }, desktop: { engine: 'claude' } },
    maxParallel: 4,
    allowBrowserUse: true,
  });
});

test('bad input names what is wrong', () => {
  const readFile = files({ 'bad.json': '{nope', 'kind.json': JSON.stringify({ agents: { robot: { engine: 'claude' } } }) });
  assert.throws(() => loadConfig({ config: 'missing.json', readFile }), /missing\.json/);
  assert.throws(() => loadConfig({ config: 'bad.json', readFile }), /bad\.json: invalid JSON/);
  assert.throws(() => loadConfig({ config: 'kind.json', readFile }), /unknown agent "robot"/);
  assert.throws(() => loadConfig({ agent: ['desktop'] }), /--agent expects kind=engine/);
  assert.throws(() => loadConfig({ agent: ['robot=claude'] }), /unknown agent "robot"/);
  for (const n of ['0', '9', 'x', '1.5']) assert.throws(() => loadConfig({ maxParallel: n }), /max-parallel must be an integer from 1 to 8/, n);
});
