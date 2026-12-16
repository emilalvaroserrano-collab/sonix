/**
 * Provider registry: which engines exist, which have credentials, and how to build them.
 *
 * An engine is written `provider`, `provider:model` (the model may itself contain `:` or `/`) or
 * `auto`. Keys come only from the environment; base URLs can be overridden with
 * `SKYDIVE_<PROVIDER>_BASE_URL` (e.g. a local OpenAI-compatible gateway or a test server).
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { createClaudeProvider, DEFAULT_MODEL } from './claude.js';
import { createOpenAICompatProvider } from './openai-compat.js';
import { PLAN_ENGINES, findPlanCli } from '../agents/plan.js';

/**
 * The non-Claude default models are unverified: their model lists could not be read from the
 * environment this was built in. They are configuration, overridable per run, and
 * `probeModels` warns at startup when a provider does not list the configured model.
 */
export const PROVIDERS = {
  claude: { label: 'Claude', keyEnv: 'ANTHROPIC_API_KEY', defaultModel: DEFAULT_MODEL, strict: false, reasoningEffort: false },
  openai: { label: 'OpenAI', keyEnv: 'OPENAI_API_KEY', baseURL: 'https://api.openai.com/v1', defaultModel: 'gpt-5', strict: true, reasoningEffort: true },
  grok: { label: 'Grok', keyEnv: 'XAI_API_KEY', baseURL: 'https://api.x.ai/v1', defaultModel: 'grok-4', strict: false, reasoningEffort: false },
  openrouter: {
    label: 'OpenRouter', keyEnv: 'OPENROUTER_API_KEY', baseURL: 'https://openrouter.ai/api/v1', defaultModel: 'openai/gpt-5',
    strict: false, reasoningEffort: false, headers: { 'X-Title': 'Sonix Skydive' },
  },
  gemini: {
    label: 'Gemini', keyEnv: 'GEMINI_API_KEY', baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai', defaultModel: 'gemini-2.5-pro',
    strict: false, reasoningEffort: false,
  },
};

const AUTO_ORDER = ['claude', 'openai', 'gemini', 'grok', 'openrouter'];
/** Reasoning levels the OpenAI-compatible APIs accept; Claude's higher levels map to the top one. */
const COMPAT_EFFORTS = ['low', 'medium', 'high'];

export class EngineError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EngineError';
  }
}

const baseURLFor = (name, env) => env[`SKYDIVE_${name.toUpperCase()}_BASE_URL`] || PROVIDERS[name].baseURL;

function hasCredentials(name, env) {
  if (env[PROVIDERS[name].keyEnv]) return true;
  if (name !== 'claude') return false;
  return Boolean(env.ANTHROPIC_AUTH_TOKEN) || existsSync(join(env.HOME || homedir(), '.config', 'anthropic'));
}

const credentialHint = (name) => (name === 'claude'
  ? 'set ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN), or sign in with "ant auth login"'
  : `set ${PROVIDERS[name].keyEnv}`);

const PLAN_HINTS = {
  'claude-plan': 'Install Claude Code and sign in with your Claude plan',
  'chatgpt-plan': 'Install Codex and sign in with your ChatGPT plan',
};

/**
 * API providers, then the plan engines (the user's own Claude Code or Codex, found on PATH).
 * @returns {{name: string, label: string, model: string, keyEnv: string|null, available: boolean, plan?: true, hint?: string}[]}
 */
export function availableProviders(env = process.env) {
  return [
    ...Object.entries(PROVIDERS).map(([name, p]) => ({
      name, label: p.label, model: p.defaultModel, keyEnv: p.keyEnv, available: hasCredentials(name, env),
    })),
    ...Object.entries(PLAN_ENGINES).map(([name, p]) => ({
      name, label: p.label, model: 'your plan', keyEnv: null, plan: true, hint: PLAN_HINTS[name],
      available: Boolean(findPlanCli(p.command, env)),
    })),
  ];
}

/**
 * @param {string|undefined} str  `auto`, `provider` or `provider:model`.
 * @returns {import('../types.js').Engine}
 */
export function parseEngine(str, env = process.env) {
  const text = (str ?? 'auto').trim() || 'auto';
  if (text.toLowerCase() === 'auto') {
    const name = AUTO_ORDER.find((n) => hasCredentials(n, env));
    if (!name) {
      throw new EngineError(`no provider has credentials: set one of ${AUTO_ORDER.map((n) => PROVIDERS[n].keyEnv).join(', ')} (or sign in to Claude with "ant auth login")`);
    }
    return { provider: name, model: PROVIDERS[name].defaultModel };
  }
  const i = text.indexOf(':');
  const name = (i < 0 ? text : text.slice(0, i)).trim().toLowerCase();
  if (Object.hasOwn(PLAN_ENGINES, name)) {
    // Plan engines are never chosen by auto: they run the user's own CLI, so they must be asked for.
    const p = PLAN_ENGINES[name];
    if (i >= 0) throw new EngineError(`${name} takes no model: it uses whatever ${p.label} is set to`);
    if (!findPlanCli(p.command, env)) throw new EngineError(`${p.vendor === 'claude' ? 'Claude Code' : 'Codex'} is not installed: ${PLAN_HINTS[name].toLowerCase()}`);
    return { provider: name, model: 'your plan', plan: true, vendor: p.vendor };
  }
  const model = i < 0 ? PROVIDERS[name]?.defaultModel : text.slice(i + 1).trim();
  if (!Object.hasOwn(PROVIDERS, name)) {
    throw new EngineError(`unknown provider "${name}"; expected auto or one of ${[...Object.keys(PROVIDERS), ...Object.keys(PLAN_ENGINES)].join(', ')}`);
  }
  if (!model) throw new EngineError(`engine "${text}" names no model`);
  if (!hasCredentials(name, env)) throw new EngineError(`provider "${name}" has no credentials: ${credentialHint(name)}`);
  return { provider: name, model };
}

const toEngine = (engine, env) => (typeof engine === 'string' || engine == null ? parseEngine(engine, env) : engine);

/**
 * @param {{engine: import('../types.js').Engine|string, env?: object, effort?: string, system?: string,
 *          tools?: import('../types.js').ToolSpec[], onDelta?: (text: string) => void,
 *          fetchImpl?: typeof fetch, anthropicClient?: any, fallbacks?: boolean}} opts
 * @returns {import('../types.js').Provider}
 */
export function createProvider({ engine, env = process.env, effort, system, tools = [], onDelta, fetchImpl, anthropicClient, fallbacks }) {
  if (typeof engine === 'object' && engine?.plan) {
    throw new EngineError(`${engine.provider} runs whole tasks through its own CLI, not step by step; use runPlanAgent`);
  }
  const { provider: name, model } = toEngine(engine, env);
  const spec = PROVIDERS[name];
  if (!spec) throw new EngineError(`unknown provider "${name}"`);
  if (!anthropicClient && !hasCredentials(name, env)) throw new EngineError(`provider "${name}" has no credentials: ${credentialHint(name)}`);

  if (name === 'claude') {
    const baseURL = env.SKYDIVE_CLAUDE_BASE_URL;
    const client = anthropicClient ?? new Anthropic({
      ...(env.ANTHROPIC_API_KEY ? { apiKey: env.ANTHROPIC_API_KEY } : {}),
      ...(baseURL ? { baseURL } : {}),
    });
    return createClaudeProvider({ client, model, effort, system, extraTools: tools, onDelta, ...(fallbacks === undefined ? {} : { fallbacks }) });
  }

  return createOpenAICompatProvider({
    baseURL: baseURLFor(name, env),
    apiKey: env[spec.keyEnv],
    model,
    headers: spec.headers ?? {},
    strict: spec.strict,
    reasoningEffort: spec.reasoningEffort,
    effort: effort === undefined ? undefined : COMPAT_EFFORTS.includes(effort) ? effort : 'high',
    system,
    tools,
    onDelta,
    fetchImpl,
  });
}

/**
 * Check that the provider lists the configured model. Never throws.
 * @returns {Promise<{ok: boolean, models?: string[], warning?: string}>}
 */
export async function probeModels({ engine, env = process.env, fetchImpl = fetch }) {
  let resolved;
  try {
    resolved = toEngine(engine, env);
  } catch (err) {
    return { ok: false, warning: err.message };
  }
  const { provider: name, model } = resolved;
  if (name === 'claude') return { ok: true };
  const spec = PROVIDERS[name];
  const url = `${baseURLFor(name, env).replace(/\/+$/, '')}/models`;
  let res;
  try {
    res = await fetchImpl(url, {
      headers: { authorization: `Bearer ${env[spec.keyEnv]}`, accept: 'application/json', ...spec.headers },
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    return { ok: false, warning: `${spec.label}: could not list models (${err.message})` };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, warning: `${spec.label}: could not list models (HTTP ${res.status})` };
  }
  let models;
  try {
    const body = await res.json();
    models = (body.data ?? body.models ?? []).map((m) => m.id ?? m.name).filter((id) => typeof id === 'string');
  } catch (err) {
    return { ok: false, warning: `${spec.label}: unreadable model list (${err.message})` };
  }
  const listed = models.some((id) => id === model || id.replace(/^models\//, '') === model);
  if (!listed) return { ok: false, models, warning: `${spec.label} does not list model "${model}"; check the engine setting` };
  return { ok: true, models };
}
