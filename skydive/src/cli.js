#!/usr/bin/env node
/**
 * Sonix Skydive service entry point.
 *
 *   skydive [--engine auto|provider[:model]] [--agent kind=engine]... [--config skydive.config.json]
 *           [--max-parallel N] [--allow-browser-use] [--headed]
 *           [--display :99] [--port 8787] [--effort high] [--max-steps 50] [--origin URL]...
 *           [--no-fallbacks] [--perception-url URL | --no-perception] [--scripted steps.json] [--recording]
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import { createService } from './server.js';
import { createScriptedProvider } from './providers/scripted.js';
import { availableProviders, createProvider, parseEngine, probeModels } from './providers/registry.js';
import { createRecordingExecutor } from './executors/recording.js';
import { createX11Executor } from './executors/x11.js';
import { createPerceptionClient, createGrounding, GROUNDING_TOOLS } from './perception.js';
import { runFastPath } from './fastpath.js';
import { createDesktopRealtime } from './realtime.js';
import { loadConfig } from './config.js';
import { createSettingsStore, settingsPath } from './settings.js';
import { startConsoleServer } from './console-server.js';
import { AGENT_KINDS, runSwarm } from './swarm.js';
import { CLICK_ELEMENT, buildAgents, createBrowserGrounding, resolveAgentEngines } from './agents.js';
import { BROWSER_TOOLS } from './executors/browser-common.js';

const { values: opt } = parseArgs({
  options: {
    engine: { type: 'string' },
    agent: { type: 'string', multiple: true },
    config: { type: 'string' },
    'max-parallel': { type: 'string' },
    'allow-browser-use': { type: 'boolean', default: false },
    headed: { type: 'boolean', default: false },
    model: { type: 'string' },
    display: { type: 'string', default: process.env.SKYDIVE_DISPLAY ?? ':99' },
    port: { type: 'string', default: '8787' },
    effort: { type: 'string' },
    'max-steps': { type: 'string' },
    origin: { type: 'string', multiple: true },
    'no-fallbacks': { type: 'boolean', default: false },
    'perception-url': { type: 'string', default: process.env.SKYDIVE_PERCEPTION_URL ?? 'http://127.0.0.1:8788' },
    'no-perception': { type: 'boolean', default: false },
    scripted: { type: 'string' },
    recording: { type: 'boolean', default: false },
    'browser-only': { type: 'boolean', default: process.platform === 'darwin' },
    'serve-console': { type: 'string' },
    'console-port': { type: 'string', default: '3000' },
    help: { type: 'boolean', default: false },
  },
  strict: true,
});

if (opt.help) {
  console.log(`Usage: skydive [options]
  --engine E          main engine: auto (default), claude, openai, grok, openrouter, gemini,
                      or provider:model (e.g. openai:gpt-5, openrouter:anthropic/claude-x)
  --agent KIND=E      engine for one swarm agent (repeatable); kinds: ${AGENT_KINDS.join(', ')}
  --config FILE       JSON with {engine, agents: {kind: {engine}}, maxParallel, allowBrowserUse}
  --max-parallel N    swarm tasks that may run at once (1-8, default 3)
  --allow-browser-use enable the browser-use agent (runs model-written Python; each task asks first)
  --headed            show the swarm's browser windows
  --model ID          shorthand for --engine claude:ID
  --display :N        X display to drive (default :99, the sandbox display)
  --port N            HTTP port on 127.0.0.1 (default 8787; 0 = any)
  --effort LEVEL      low | medium | high | xhigh | max (default high)
  --max-steps N       step budget per run (default 50)
  --origin URL        allowed browser origin (repeatable; default the Vite console)
  --no-fallbacks      disable Claude's server-side refusal fallbacks
  --perception-url U  local perception service (default http://127.0.0.1:8788)
  --no-perception     run on screenshots alone
  --scripted FILE     replay scripted steps instead of calling a model
  --recording         record actions instead of touching a display
  --serve-console DIR serve a built console (web/dist) on 127.0.0.1 and allow its origin
  --console-port N    port for --serve-console (default 3000; 0 = any)
  --browser-only      no display: runs use a headless browser, never your screen, in no-touch
                      mode by default (the default on macOS)`);
  process.exit(0);
}

const env = process.env;
const exitWith = (message) => { console.error(`[skydive] ${message}`); process.exit(2); };

// Settings layers: defaults < the --config file < the saved settings file < flags (which lock).
let base;
let cliConfig;
try {
  const file = loadConfig({ config: opt.config });
  base = {
    engine: file.engine,
    maxParallel: file.maxParallel,
    agents: Object.fromEntries(Object.entries(file.agents).map(([k, v]) => [k, { engine: v.engine }])),
  };
  if (file.allowBrowserUse) base.agents.browser_use = { ...base.agents.browser_use, enabled: true };
  cliConfig = loadConfig({
    engine: opt.engine ?? (opt.model ? `claude:${opt.model}` : undefined),
    agent: opt.agent ?? [],
    maxParallel: opt['max-parallel'],
  });
} catch (err) {
  if (err.name !== 'ConfigError') throw err;
  exitWith(err.message);
}
const flags = {};
if (opt.engine !== undefined || opt.model !== undefined) {
  flags.engine = { value: cliConfig.engine, flag: opt.engine !== undefined ? `--engine ${opt.engine}` : `--model ${opt.model}` };
}
for (const [kind, { engine }] of Object.entries(cliConfig.agents)) flags[`agents.${kind}.engine`] = { value: engine, flag: `--agent ${kind}=${engine}` };
if (opt['max-parallel'] !== undefined) flags.maxParallel = { value: cliConfig.maxParallel, flag: `--max-parallel ${opt['max-parallel']}` };
if (opt['max-steps'] !== undefined) flags.maxSteps = { value: Number(opt['max-steps']), flag: `--max-steps ${opt['max-steps']}` };
if (opt.effort !== undefined) flags.effort = { value: opt.effort, flag: `--effort ${opt.effort}` };

const browserOnly = opt['browser-only'] && !opt.recording;
if (browserOnly) {
  // No display to drive: single runs use one headless browser, and no-touch is the default mode.
  base.runMode = 'no-touch';
  try {
    (await import('./executors/playwright.js')).loadPlaywright();
  } catch (err) {
    exitWith(`--browser-only needs Playwright and its Chromium: ${err.message}`);
  }
}
const baseExecutor = opt.recording
  ? createRecordingExecutor({ screen: { width: 1280, height: 800 } })
  : browserOnly
    ? await (await import('./executors/playwright.js')).createPlaywrightExecutor({ headless: !opt.headed })
    : await createX11Executor({ display: opt.display });
const realtime = createDesktopRealtime({ executor: baseExecutor });
const executor = realtime?.executor ?? baseExecutor;

async function probePerception() {
  if (opt['no-perception'] || browserOnly) return null;
  const url = opt['perception-url'];
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) return { url, ...(await res.json()) };
  } catch { /* reported below */ }
  console.warn(`[skydive] perception service not reachable at ${url}; running on screenshots alone`);
  return null;
}
const perceptionInfo = await probePerception();
const perception = perceptionInfo
  ? createPerceptionClient({ url: perceptionInfo.url })
  : { analyze: async () => null }; // targeted instant commands fall back to the agent
const grounding = perceptionInfo ? createGrounding({ perception, executor }) : null;
const desktopTools = browserOnly ? [...BROWSER_TOOLS, CLICK_ELEMENT] : grounding ? GROUNDING_TOOLS : [];
const browserGrounding = browserOnly ? createBrowserGrounding(executor) : null;

/** Desktop loop options: grounding plus the real-time settle and stale checks. */
const desktopRunOptions = (ctx) => (browserOnly ? { ...browserGrounding } : {
  ...(grounding ? grounding(ctx) : {}),
  ...(realtime ? { settle: realtime.settle, isStale: realtime.isStale } : {}),
});

// --- agent kinds this machine can run, the settings store, engines and the swarm ---

// Browser-only: the single-run executor is a browser, so the swarm has no desktop agent.
const kinds = browserOnly ? ['playwright'] : ['desktop'];
let browserFactories = {};
let runBrowserUse = null;
let runMidscene = null;
if (!opt.scripted) {
  const { loadPlaywright } = await import('./executors/playwright.js');
  let hasPlaywright = false;
  try { loadPlaywright(); hasPlaywright = true; if (!kinds.includes('playwright')) kinds.push('playwright'); } catch { /* reported in /health */ }
  const chromedriver = env.SKYDIVE_CHROMEDRIVER ?? fileURLToPath(new URL('../.cache/chromedriver/chromedriver', import.meta.url));
  if (existsSync(chromedriver)) kinds.push('selenium');
  if (!browserOnly) kinds.push('browser_use'); // off unless the settings or --allow-browser-use turn it on
  if (hasPlaywright) {
    try {
      const midscene = await import('./agents/midscene.js');
      await midscene.loadMidscene();
      runMidscene = midscene.runMidsceneAgent;
      kinds.push('midscene');
    } catch { /* optional dependency not installed */ }
  }
  const venvPython = fileURLToPath(new URL('../.cache/bu-venv/bin/python', import.meta.url));
  const browserUsePython = env.SKYDIVE_BROWSER_USE_PYTHON ?? (existsSync(venvPython) ? venvPython : 'python3');
  const headless = !opt.headed;
  browserFactories = {
    playwright: async () => (await import('./executors/playwright.js')).createPlaywrightExecutor({ headless }),
    selenium: async () => (await import('./executors/selenium.js')).createSeleniumExecutor({ headless, chromedriverPath: chromedriver }),
  };
  runBrowserUse = async (o) => (await import('./agents/browser-use.js')).runBrowserUseAgent({ ...o, python: browserUsePython, headless });
  if (opt['allow-browser-use'] && !browserOnly) flags['agents.browser_use.enabled'] = { value: true, flag: '--allow-browser-use' };
}

let store;
try {
  store = createSettingsStore({ path: settingsPath(env), kinds, base, flags });
} catch (err) {
  if (err.name !== 'SettingsError') throw err;
  exitWith(err.message);
}
if (store.fileError) console.warn(`[skydive] ${store.fileError}`);

let makeProvider;
let resolveEngine;
let swarm;
let agentsInfo = () => kinds.map((kind) => ({ kind, engine: null, enabled: store.get().agents[kind].enabled, gated: kind === 'browser_use' }));
if (opt.scripted) {
  const raw = JSON.parse(readFileSync(opt.scripted, 'utf8'));
  const steps = (Array.isArray(raw) ? raw : raw.steps).map((s) => ({ calls: s.calls ?? [], text: s.text ?? '', done: Boolean(s.done) }));
  makeProvider = () => createScriptedProvider(steps);
} else {
  const fallbacks = !opt['no-fallbacks'];
  resolveEngine = (text) => parseEngine(text ?? store.get().engine, env);
  makeProvider = ({ engine, onDelta, tools = desktopTools, effort } = {}) =>
    createProvider({ engine: engine ?? resolveEngine(), env, effort: effort ?? store.get().effort, tools, onDelta, fallbacks });
  const available = () => availableProviders(env).filter((p) => p.available).map((p) => p.name);

  /** Engines for the enabled agent kinds of a settings snapshot. */
  const enginesFor = (main, snap) => {
    // No-touch runs can't answer browser-use's per-task approval, so it sits them out.
    const enabled = kinds.filter((k) => snap.agents[k]?.enabled && !(snap.runMode === 'no-touch' && k === 'browser_use'));
    const agents = Object.fromEntries(enabled.filter((k) => snap.agents[k].engine).map((k) => [k, { engine: snap.agents[k].engine }]));
    return { enabled, engines: resolveAgentEngines({ main, kinds: enabled, agents, parse: (t) => parseEngine(t, env), available: available() }) };
  };

  swarm = async ({ instruction, engine, emit, signal, requestApproval, steerReader, onDelta, openMcp, settings: snap = store.get() }) => {
    const { enabled, engines } = enginesFor(engine, snap);
    const withEffort = (o) => makeProvider({ ...o, effort: snap.effort });
    const approvalTimeoutMs = snap.approvalTimeoutS * 1000;
    const agents = buildAgents({
      kinds: enabled, engines, env, makeProvider: withEffort, browserFactories, runBrowserUse, runMidscene,
      allowBrowserUse: snap.agents.browser_use.enabled, requestApproval, onDelta, takeSteer: steerReader,
      approvalTimeoutMs, permissions: snap.permissions, openMcp, maxSteps: snap.maxSteps,
      desktop: { executor, runOptions: desktopRunOptions, tools: desktopTools },
    });
    // A plan engine can't plan a swarm (it has no structured output): plan with the first API
    // engine, or let the swarm fall back to one task.
    let main;
    if (engine.plan) {
      try { main = withEffort({ engine: parseEngine('auto', env), tools: [] }); } catch {
        main = { complete: async () => { throw new Error('no API engine to plan the swarm'); } };
      }
    } else {
      main = withEffort({ engine, tools: [] });
    }
    return runSwarm({
      instruction, main, agents, emit, signal, requestApproval,
      maxParallel: snap.maxParallel, maxSteps: snap.maxSteps, approvalTimeoutMs, permissions: snap.permissions,
    });
  };

  agentsInfo = () => {
    const snap = store.get();
    let engines = {};
    try { engines = enginesFor(resolveEngine(), snap).engines; } catch { /* no engine has credentials */ }
    return kinds.map((kind) => {
      const e = engines[kind];
      return { kind, enabled: snap.agents[kind].enabled, engine: e ? `${e.provider}:${e.model}` : null, gated: kind === 'browser_use' };
    });
  };

  // Startup report: which engine runs, and whether each provider lists its configured model.
  let main = null;
  try {
    main = resolveEngine();
  } catch (err) {
    console.warn(`[skydive] ${err.message}; runs will be refused until an engine has credentials`);
  }
  if (main) {
    let engines = {};
    try { engines = enginesFor(main, store.get()).engines; } catch (err) { console.warn(`[skydive] ${err.message}`); }
    const unique = new Map([[`${main.provider}:${main.model}`, main], ...Object.values(engines).map((e) => [`${e.provider}:${e.model}`, e])]);
    for (const e of unique.values()) {
      probeModels({ engine: e, env }).then((r) => { if (r.warning) console.warn(`[skydive] ${r.warning}`); });
    }
  }
}

// The console proves it is the user's with this token (from the printed link); agent browsers
// never see it. Removed from the environment so child processes such as browser-use don't inherit it.
const token = process.env.SKYDIVE_TOKEN || randomBytes(24).toString('base64url');
delete process.env.SKYDIVE_TOKEN;

// The Mac app has no dev server: the service serves the built console itself.
let consoleServer = null;
if (opt['serve-console']) {
  try {
    consoleServer = await startConsoleServer({ root: opt['serve-console'], port: Number(opt['console-port']) });
  } catch (err) {
    exitWith(`cannot serve the console: ${err.message}`);
  }
}
const consoleOrigins = consoleServer ? [`http://127.0.0.1:${consoleServer.port}`, `http://localhost:${consoleServer.port}`] : [];
const allowedOrigins = opt.origin?.length || consoleOrigins.length
  ? [...(opt.origin ?? []), ...consoleOrigins] : undefined;

const service = createService({
  token,
  makeProvider,
  executor,
  settings: store,
  runOptions: desktopRunOptions,
  tryFastPath: (ctx) => runFastPath({ ...ctx, executor, perception }),
  ...(resolveEngine ? { resolveEngine } : {}),
  ...(swarm ? { runSwarm: swarm } : {}),
  ...(allowedOrigins ? { allowedOrigins } : {}),
  health: () => {
    let engine = null;
    try { if (resolveEngine) { const e = resolveEngine(); engine = `${e.provider}:${e.model}`; } } catch { /* none available */ }
    return {
      executor: opt.recording ? 'recording' : browserOnly ? 'browser' : 'x11',
      display: opt.recording || browserOnly ? null : opt.display,
      capture: baseExecutor.captureMode ?? null,
      provider: opt.scripted ? 'scripted' : engine?.split(':')[0] ?? null,
      engine,
      providers: opt.scripted ? [] : availableProviders(env),
      agents: agentsInfo(),
      maxParallel: store.get().maxParallel,
      perception: perceptionInfo ? { url: perceptionInfo.url, detector: perceptionInfo.detector } : null,
    };
  },
});

const { port } = await service.listen(Number(opt.port));
console.log(`Sonix Skydive listening on http://127.0.0.1:${port} (${opt.recording ? 'recording executor' : browserOnly ? 'headless browser, no-touch by default' : `display ${opt.display}`})`);
console.log(`Open the console with this link (it carries the access token): ${consoleOrigins[0] ?? opt.origin?.[0] ?? 'http://localhost:3000'}/#token=${token}`);

const shutdown = async () => {
  await service.close();
  await consoleServer?.close();
  realtime?.close();
  baseExecutor.close?.();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
