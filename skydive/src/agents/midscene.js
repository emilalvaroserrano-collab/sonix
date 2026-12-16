/**
 * Midscene agent: a vision-driven browser agent (`act`) and an independent visual check of a
 * page (`assert`), both from `@midscene/web` (an optional dependency, loaded on demand).
 *
 * Model configuration is passed per agent through Midscene's `modelConfig` option (isolated
 * mode in its ModelConfigManager), so process.env is never changed. Keys used:
 *   MIDSCENE_MODEL_NAME, MIDSCENE_MODEL_BASE_URL, MIDSCENE_MODEL_API_KEY, MIDSCENE_MODEL_FAMILY.
 * Midscene plans and locates from screenshots, so it needs a model family it has an adapter
 * for (its MODEL_FAMILY_VALUES). The family is inferred from the model name where the mapping
 * is unambiguous, and can always be set with SKYDIVE_MIDSCENE_MODEL_FAMILY.
 *
 * Every Midscene action passes the Skydive safety gate (`classify`) through the page's
 * `beforeInvokeAction` hook before it runs.
 */
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { classify } from '../safety.js';
import { APPROVAL_TIMEOUT_MS } from '../loop.js';

export const INSTALL_HINT =
  'Midscene is not installed. It is an optional dependency of skydive: run `npm install @midscene/web` in skydive/.';

/** OpenAI-compatible endpoints and key variables (the same values as the provider registry). */
const PROVIDERS = {
  openai: { baseURL: 'https://api.openai.com/v1', keyEnv: 'OPENAI_API_KEY' },
  grok: { baseURL: 'https://api.x.ai/v1', keyEnv: 'XAI_API_KEY' },
  openrouter: { baseURL: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY' },
  gemini: { baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai', keyEnv: 'GEMINI_API_KEY' },
};

/** Model-name patterns that map onto one Midscene model family. Anything else needs an explicit family. */
const FAMILY_PATTERNS = [
  [/^gemini/, 'gemini'],
  [/^gpt-6/, 'gpt-6'],
  [/^gpt-5/, 'gpt-5'],
  [/^qwen3-vl/, 'qwen3-vl'],
  [/^qwen2\.5-vl/, 'qwen2.5-vl'],
  [/^qwen3\.5/, 'qwen3.5'],
  [/^qwen3\.6/, 'qwen3.6'],
  [/^doubao-seed/, 'doubao-seed'],
  [/^glm-[\d.]+v/, 'glm-v'],
];

const VIEWPORT = { width: 1280, height: 800 };

function inferFamily(model) {
  const name = String(model).toLowerCase().split('/').pop();
  for (const [re, family] of FAMILY_PATTERNS) if (re.test(name)) return family;
  return null;
}

/**
 * Midscene's per-agent model config for an Engine.
 * @param {import('../types.js').Engine} engine
 * @param {Record<string, string|undefined>} [env]
 * @param {{family?: string}} [opts]
 * @returns {Record<string, string>}
 */
export function midsceneModelConfig(engine, env = process.env, { family } = {}) {
  const provider = engine?.provider;
  if (provider === 'claude') {
    throw new Error('Midscene has no model family for Claude models, so it cannot ground clicks with them. '
      + 'Give the Midscene agent another engine (for example a gemini or openai model).');
  }
  const p = PROVIDERS[provider];
  if (!p) throw new Error(`unknown provider "${provider}" for the Midscene agent`);
  const apiKey = env[p.keyEnv];
  if (!apiKey) throw new Error(`The Midscene agent's engine ${provider}:${engine.model} needs ${p.keyEnv}.`);
  const fam = family ?? env.SKYDIVE_MIDSCENE_MODEL_FAMILY ?? inferFamily(engine.model);
  if (!fam) {
    throw new Error(`Midscene needs a vision-grounding model family for ${provider}:${engine.model}; `
      + 'set SKYDIVE_MIDSCENE_MODEL_FAMILY to one Midscene supports (for example gemini, gpt-5, qwen3-vl, doubao-seed).');
  }
  return {
    MIDSCENE_MODEL_NAME: engine.model,
    MIDSCENE_MODEL_BASE_URL: env[`SKYDIVE_${provider.toUpperCase()}_BASE_URL`] ?? p.baseURL,
    MIDSCENE_MODEL_API_KEY: apiKey,
    MIDSCENE_MODEL_FAMILY: fam,
  };
}

const isNotFound = (err) => err?.code === 'ERR_MODULE_NOT_FOUND' || err?.code === 'MODULE_NOT_FOUND';

/**
 * Load Midscene's Playwright agent. `importer` is injectable for tests.
 * @returns {Promise<{PlaywrightAgent: Function, runWithRunDir: ((dir: string, fn: () => any) => any) | null}>}
 */
export async function loadMidscene(importer = (spec) => import(spec)) {
  let web;
  try {
    // The `playwright/agent` entry avoids `@midscene/web/playwright`, which also loads @playwright/test.
    web = await importer('@midscene/web/playwright/agent');
  } catch (err) {
    if (isNotFound(err)) throw new Error(INSTALL_HINT, { cause: err });
    throw err;
  }
  let runWithRunDir = null;
  try {
    ({ runWithMidsceneRunDir: runWithRunDir } = await importer('@midscene/shared/common'));
  } catch { /* older layouts: logs go to Midscene's default directory */ }
  return { PlaywrightAgent: web.PlaywrightAgent, runWithRunDir: runWithRunDir ?? null };
}

function loadPlaywright() {
  try {
    return createRequire(import.meta.url)('playwright');
  } catch (err) {
    if (isNotFound(err)) throw new Error('Playwright is not installed: run `npm install playwright` in skydive/.', { cause: err });
    throw err;
  }
}

/** Midscene writes logs under a run directory; keep it out of the working tree. */
const runDirFor = (env, runDir) =>
  runDir ?? env.SKYDIVE_MIDSCENE_RUN_DIR ?? env.MIDSCENE_RUN_DIR ?? path.join(os.tmpdir(), 'skydive-midscene');

const agentOptions = (modelConfig) => ({
  modelConfig,
  generateReport: false,
  autoPrintReportMsg: false,
  persistExecutionDump: false,
  cache: false,
});

function checkStartUrl(url) {
  if (url === 'about:blank') return;
  let u;
  try { u = new URL(url); } catch { throw new Error(`invalid start URL ${JSON.stringify(url)}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`start URL must be http or https, got ${u.protocol}`);
  }
}

/** Wait for a human decision, bounded by a timeout (deny) and the abort signal (deny). */
function awaitApproval(requestApproval, call, reason, signal, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(false, 'approval timed out'), timeoutMs);
    const onAbort = () => finish(false, 'stopped');
    function finish(approved, why) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ approved, why });
    }
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(() => requestApproval(call, reason))
      .then((ok) => finish(ok === true, ok === true ? undefined : 'not approved by the user'),
        (err) => finish(false, `approval failed: ${err.message}`));
  });
}

/** Map a Midscene action onto the Skydive ToolCall the gate understands, or null for pointer-only actions. */
function toToolCall(id, action, param) {
  switch (action) {
    case 'Input': return { id, name: 'type', input: { text: String(param?.value ?? '') } };
    case 'KeyboardPress': return { id, name: 'key', input: { text: String(param?.keyName ?? '') } };
    case 'Sleep': return { id, name: 'wait', input: { duration: Number(param?.timeMs ?? 0) / 1000 } };
    default: return null;
  }
}

/**
 * The `beforeInvokeAction` hook: classify, ask for approval when needed, and throw to block.
 * Midscene reports the thrown message to the model in its next planning turn (as the desktop
 * loop returns a denied result), and the model decides how to go on. `state.denial` keeps the
 * last block so a failed run's summary can say why.
 */
export function createGate({ send, signal, requestApproval, approvalTimeoutMs, state, permissions }) {
  let n = 0;
  const block = (call, reason) => {
    const message = `Denied by the Skydive safety gate: ${reason}.`;
    state.denial = message;
    send({ type: 'denied', call, reason });
    throw new Error(message);
  };
  return async (action, param) => {
    const id = `midscene-${++n}`;
    if (action === 'Navigate') {
      const call = { id, name: 'navigate', input: { url: String(param?.url ?? '') } };
      const verdict = classify(call, VIEWPORT); // the same URL rules as the browser agents
      if (verdict.risk !== 'ok') block(call, verdict.reason);
      return;
    }
    if (action === 'RegisterFileChooserAccept') {
      block({ id, name: 'file_upload', input: {} }, 'file uploads are not allowed');
    }
    const call = toToolCall(id, action, param);
    if (!call) return;
    const verdict = classify(call, VIEWPORT, permissions);
    if (verdict.risk === 'deny') block(call, verdict.reason);
    if (verdict.risk === 'approve') {
      if (!requestApproval) block(call, `${verdict.reason}, and no approver is available`);
      send({ type: 'approval_request', id, call, reason: verdict.reason });
      const { approved, why } = await awaitApproval(requestApproval, call, verdict.reason, signal, approvalTimeoutMs);
      send({ type: 'approval_result', id, approved });
      if (!approved) block(call, `${verdict.reason} (${why})`);
    }
  };
}

/** Run Midscene's assert and turn its result or error into {ok, reason}. */
async function assertOutcome(agent, assertion, signal) {
  try {
    const r = await agent.aiAssert(assertion, undefined, { abortSignal: signal });
    if (r && r.pass === false) return { ok: false, reason: r.thought || r.message || 'assertion failed' };
    return { ok: true, reason: r?.thought || r?.message || 'assertion passed' };
  } catch (err) {
    return { ok: false, reason: err?.message ?? String(err) };
  }
}

const withTimeout = (promise, ms) =>
  Promise.race([Promise.resolve(promise).catch(() => {}), new Promise((r) => setTimeout(r, ms).unref())]);

/**
 * Run one goal with Midscene's autonomous agent in its own Chromium.
 * Setup and run errors resolve `failed` with the message as the summary (they never throw).
 *
 * @param {{
 *   goal: string, engine: import('../types.js').Engine, env?: Record<string, string|undefined>,
 *   emit?: (event: object) => void, signal?: AbortSignal, startUrl?: string, headless?: boolean,
 *   check?: string, requestApproval?: (call: import('../types.js').ToolCall, reason: string) => Promise<boolean>,
 *   approvalTimeoutMs?: number, permissions?: Record<string, 'allow'|'ask'|'block'>, family?: string, runDir?: string,
 *   importer?: (spec: string) => Promise<any>, playwright?: {chromium: {launch: Function}},
 * }} opts
 * @returns {Promise<{status: 'done'|'failed'|'stopped', summary: string, verified?: boolean}>}
 */
export async function runMidsceneAgent({
  goal, engine, env = process.env, emit = () => {}, signal, startUrl = 'about:blank', headless = true, check,
  requestApproval, approvalTimeoutMs = APPROVAL_TIMEOUT_MS, permissions, family, runDir, importer, playwright,
}) {
  const send = (e) => emit({ ...e, t: Date.now() });
  const stopped = { status: 'stopped', summary: 'Stopped.' };
  const fail = (message) => { send({ type: 'error', message }); return { status: 'failed', summary: message }; };
  if (signal?.aborted) return stopped;

  let modelConfig;
  let lib;
  let pw;
  try {
    checkStartUrl(startUrl);
    modelConfig = midsceneModelConfig(engine, env, { family });
    lib = await loadMidscene(importer);
    pw = playwright ?? loadPlaywright();
  } catch (err) {
    return fail(err.message);
  }

  const state = { denial: null };
  const executablePath = env.SKYDIVE_CHROMIUM || undefined;
  const launching = pw.chromium.launch({ headless, ...(executablePath ? { executablePath } : {}) });
  launching.catch(() => {});
  let agent = null;
  const scoped = lib.runWithRunDir ? (fn) => lib.runWithRunDir(runDirFor(env, runDir), fn) : (fn) => fn();

  const work = (async () => scoped(async () => {
    const browser = await launching;
    const context = await browser.newContext({ viewport: VIEWPORT });
    const page = await context.newPage();
    if (startUrl !== 'about:blank') await page.goto(startUrl);
    agent = new lib.PlaywrightAgent(page, {
      ...agentOptions(modelConfig),
      onTaskStartTip: (tip) => send({ type: 'plan', text: tip }),
      beforeInvokeAction: createGate({ send, signal, requestApproval, approvalTimeoutMs, state, permissions }),
    });
    const message = await agent.aiAct(goal, { abortSignal: signal });
    let summary = typeof message === 'string' && message.trim() ? message.trim() : 'Midscene finished the task.';
    let result = { status: 'done', summary };
    if (check) {
      const v = await assertOutcome(agent, check, signal);
      send({ type: 'plan', text: v.ok ? `Visual check passed: ${v.reason}` : `Visual check failed: ${v.reason}` });
      if (!v.ok) summary = `${summary}\nVisual check failed: ${v.reason}`;
      result = { status: v.ok ? 'done' : 'failed', summary, verified: v.ok };
    }
    // The last plan text is the task summary (the swarm reads it), so it goes out last.
    send({ type: 'plan', text: summary });
    return result;
  }))();

  let onAbort;
  const aborted = new Promise((resolve) => {
    onAbort = () => resolve('stopped');
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  let outcome;
  try {
    outcome = await Promise.race([work, aborted]);
  } catch (err) {
    const message = err?.message ?? String(err);
    outcome = signal?.aborted ? 'stopped'
      : fail(state.denial && !message.includes(state.denial) ? `${message}\n${state.denial}` : message);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  work.catch(() => {});

  // Close on every path; an abort must resolve within 2 s, so cleanup is bounded.
  const close = (async () => {
    if (agent && outcome !== 'stopped') await withTimeout(agent.destroy(), 1000);
    const browser = await launching.catch(() => null);
    await browser?.close().catch(() => {});
  })();
  await withTimeout(close, 1500);

  if (outcome === 'stopped' || signal?.aborted) return stopped;
  return outcome;
}

/**
 * Check a natural-language assertion against any Playwright page (another agent's browser,
 * for example) with Midscene's `assert`. Never throws.
 * @param {{engine: import('../types.js').Engine, env?: Record<string, string|undefined>, page: object,
 *   assertion: string, signal?: AbortSignal, family?: string, runDir?: string, importer?: Function}} opts
 * @returns {Promise<{ok: boolean, reason: string}>}
 */
export async function verifyScreen({ engine, env = process.env, page, assertion, signal, family, runDir, importer }) {
  if (signal?.aborted) return { ok: false, reason: 'stopped' };
  let modelConfig;
  let lib;
  try {
    modelConfig = midsceneModelConfig(engine, env, { family });
    lib = await loadMidscene(importer);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  const scoped = lib.runWithRunDir ? (fn) => lib.runWithRunDir(runDirFor(env, runDir), fn) : (fn) => fn();
  return (async () => scoped(async () => {
    let agent;
    try {
      // The page belongs to another agent: no popup closer and no injected select styling.
      agent = new lib.PlaywrightAgent(page, {
        ...agentOptions(modelConfig), forceSameTabNavigation: false, forceChromeSelectRendering: false,
      });
    } catch (err) {
      return { ok: false, reason: err.message };
    }
    let onAbort;
    const aborted = new Promise((resolve) => {
      onAbort = () => resolve({ ok: false, reason: 'stopped' });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([assertOutcome(agent, assertion, signal), aborted]);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await withTimeout(agent.destroy(), 1000);
    }
  }))().catch((err) => ({ ok: false, reason: err?.message ?? String(err) }));
}
