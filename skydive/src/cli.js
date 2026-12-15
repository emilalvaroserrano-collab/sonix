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
import { AGENT_KINDS, runSwarm } from './swarm.js';
import { buildAgents, resolveAgentEngines } from './agents.js';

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
    effort: { type: 'string', default: 'high' },
    'max-steps': { type: 'string', default: '50' },
    origin: { type: 'string', multiple: true },
    'no-fallbacks': { type: 'boolean', default: false },
    'perception-url': { type: 'string', default: process.env.SKYDIVE_PERCEPTION_URL ?? 'http://127.0.0.1:8788' },
    'no-perception': { type: 'boolean', default: false },
    scripted: { type: 'string' },
    recording: { type: 'boolean', default: false },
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
  --recording         record actions instead of touching a display`);
  process.exit(0);
}

const env = process.env;
let config;
try {
  config = loadConfig({
    config: opt.config,
    engine: opt.engine ?? (opt.model ? `claude:${opt.model}` : undefined),
    agent: opt.agent ?? [],
    maxParallel: opt['max-parallel'],
    allowBrowserUse: opt['allow-browser-use'],
  });
} catch (err) {
  if (err.name !== 'ConfigError') throw err;
  console.error(`[skydive] ${err.message}`);
  process.exit(2);
}

const baseExecutor = opt.recording
  ? createRecordingExecutor({ screen: { width: 1280, height: 800 } })
  : await createX11Executor({ display: opt.display });
const realtime = createDesktopRealtime({ executor: baseExecutor });
const executor = realtime?.executor ?? baseExecutor;

async function probePerception() {
  if (opt['no-perception']) return null;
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
const desktopTools = grounding ? GROUNDING_TOOLS : [];

/** Desktop loop options: grounding plus the real-time settle and stale checks. */
const desktopRunOptions = (ctx) => ({
  ...(grounding ? grounding(ctx) : {}),
  ...(realtime ? { settle: realtime.settle, isStale: realtime.isStale } : {}),
});

// --- engines and agents ---

let makeProvider;
let resolveEngine;
let swarm;
const agentInfo = [];
if (opt.scripted) {
  const raw = JSON.parse(readFileSync(opt.scripted, 'utf8'));
  const steps = (Array.isArray(raw) ? raw : raw.steps).map((s) => ({ calls: s.calls ?? [], text: s.text ?? '', done: Boolean(s.done) }));
  makeProvider = () => createScriptedProvider(steps);
} else {
  const fallbacks = !opt['no-fallbacks'];
  resolveEngine = (text) => parseEngine(text ?? config.engine, env);
  makeProvider = ({ engine, onDelta, tools = desktopTools } = {}) =>
    createProvider({ engine: engine ?? resolveEngine(), env, effort: opt.effort, tools, onDelta, fallbacks });

  const { loadPlaywright } = await import('./executors/playwright.js');
  const kinds = ['desktop'];
  let hasPlaywright = false;
  try { loadPlaywright(); hasPlaywright = true; kinds.push('playwright'); } catch { /* reported in /health */ }
  const chromedriver = env.SKYDIVE_CHROMEDRIVER ?? fileURLToPath(new URL('../.cache/chromedriver/chromedriver', import.meta.url));
  if (existsSync(chromedriver)) kinds.push('selenium');
  if (config.allowBrowserUse) kinds.push('browser_use');
  let runMidscene = null;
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
  const browserFactories = {
    playwright: async () => (await import('./executors/playwright.js')).createPlaywrightExecutor({ headless }),
    selenium: async () => (await import('./executors/selenium.js')).createSeleniumExecutor({ headless, chromedriverPath: chromedriver }),
  };
  const runBrowserUse = async (o) => (await import('./agents/browser-use.js')).runBrowserUseAgent({ ...o, python: browserUsePython, headless });
  const available = () => availableProviders(env).filter((p) => p.available).map((p) => p.name);

  const enginesFor = (main) => resolveAgentEngines({
    main, kinds, agents: config.agents, parse: (t) => parseEngine(t, env), available: available(),
  });

  swarm = async ({ instruction, engine, emit, signal, requestApproval, steerReader, onDelta }) => {
    const engines = enginesFor(engine);
    const agents = buildAgents({
      kinds, engines, env, makeProvider, browserFactories, runBrowserUse, runMidscene,
      allowBrowserUse: config.allowBrowserUse, requestApproval, onDelta, takeSteer: steerReader,
      desktop: { executor, runOptions: desktopRunOptions, tools: desktopTools },
    });
    return runSwarm({
      instruction, main: makeProvider({ engine, tools: [] }), agents, emit, signal, requestApproval,
      maxParallel: config.maxParallel, maxSteps: Number(opt['max-steps']),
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
    try { engines = enginesFor(main); } catch (err) { console.warn(`[skydive] ${err.message}`); }
    for (const kind of kinds) {
      const e = engines[kind];
      agentInfo.push({ kind, engine: e ? `${e.provider}:${e.model}` : null, gated: kind === 'browser_use' });
    }
    const unique = new Map([[`${main.provider}:${main.model}`, main], ...Object.values(engines).map((e) => [`${e.provider}:${e.model}`, e])]);
    for (const e of unique.values()) {
      probeModels({ engine: e, env }).then((r) => { if (r.warning) console.warn(`[skydive] ${r.warning}`); });
    }
  } else {
    for (const kind of kinds) agentInfo.push({ kind, engine: null, gated: kind === 'browser_use' });
  }
}

// The console proves it is the user's with this token (from the printed link); agent browsers
// never see it. Removed from the environment so child processes such as browser-use don't inherit it.
const token = process.env.SKYDIVE_TOKEN || randomBytes(24).toString('base64url');
delete process.env.SKYDIVE_TOKEN;

const service = createService({
  token,
  makeProvider,
  executor,
  maxSteps: Number(opt['max-steps']),
  runOptions: desktopRunOptions,
  tryFastPath: (ctx) => runFastPath({ ...ctx, executor, perception }),
  ...(resolveEngine ? { resolveEngine } : {}),
  ...(swarm ? { runSwarm: swarm } : {}),
  ...(opt.origin?.length ? { allowedOrigins: opt.origin } : {}),
  health: () => {
    let engine = null;
    try { if (resolveEngine) { const e = resolveEngine(); engine = `${e.provider}:${e.model}`; } } catch { /* none available */ }
    return {
      executor: opt.recording ? 'recording' : 'x11',
      display: opt.recording ? null : opt.display,
      capture: baseExecutor.captureMode ?? null,
      provider: opt.scripted ? 'scripted' : engine?.split(':')[0] ?? null,
      engine,
      providers: opt.scripted ? [] : availableProviders(env),
      agents: agentInfo,
      maxParallel: config.maxParallel,
      perception: perceptionInfo ? { url: perceptionInfo.url, detector: perceptionInfo.detector } : null,
    };
  },
});

const { port } = await service.listen(Number(opt.port));
console.log(`Sonix Skydive listening on http://127.0.0.1:${port} (${opt.recording ? 'recording executor' : `display ${opt.display}`})`);
console.log(`Open the console with this link (it carries the access token): ${opt.origin?.[0] ?? 'http://localhost:3000'}/#token=${token}`);

const shutdown = async () => {
  await service.close();
  realtime?.close();
  baseExecutor.close?.();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
