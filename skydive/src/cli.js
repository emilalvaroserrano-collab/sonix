#!/usr/bin/env node
/**
 * Sonix Skydive service entry point.
 *
 *   skydive [--display :99] [--port 8787] [--model claude-opus-5-5] [--effort high]
 *           [--max-steps 50] [--origin URL]... [--no-fallbacks]
 *           [--perception-url URL | --no-perception] [--scripted steps.json] [--recording]
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createService } from './server.js';
import { createClaudeProvider, DEFAULT_MODEL } from './providers/claude.js';
import { createScriptedProvider } from './providers/scripted.js';
import { createRecordingExecutor } from './executors/recording.js';
import { createX11Executor } from './executors/x11.js';
import { createPerceptionClient, createGrounding, GROUNDING_TOOLS } from './perception.js';
import { runFastPath } from './fastpath.js';

const { values: opt } = parseArgs({
  options: {
    display: { type: 'string', default: process.env.SKYDIVE_DISPLAY ?? ':99' },
    port: { type: 'string', default: '8787' },
    model: { type: 'string', default: DEFAULT_MODEL },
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
  --display :N        X display to drive (default :99, the sandbox display)
  --port N            HTTP port on 127.0.0.1 (default 8787; 0 = any)
  --model ID          Claude model (default ${DEFAULT_MODEL})
  --effort LEVEL      low | medium | high | xhigh | max (default high)
  --max-steps N       step budget per run (default 50)
  --origin URL        allowed browser origin (repeatable; default the Vite console)
  --no-fallbacks      disable server-side refusal fallbacks
  --perception-url U  local perception service (default http://127.0.0.1:8788)
  --no-perception     run on screenshots alone
  --scripted FILE     replay scripted steps instead of calling Claude
  --recording         record actions instead of touching a display`);
  process.exit(0);
}

const executor = opt.recording
  ? createRecordingExecutor({ screen: { width: 1280, height: 800 } })
  : await createX11Executor({ display: opt.display });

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

let makeProvider;
if (opt.scripted) {
  const raw = JSON.parse(readFileSync(opt.scripted, 'utf8'));
  const steps = (Array.isArray(raw) ? raw : raw.steps).map((s) => ({ calls: s.calls ?? [], text: s.text ?? '', done: Boolean(s.done) }));
  makeProvider = () => createScriptedProvider(steps);
} else {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  let client;
  makeProvider = () => {
    client ??= new Anthropic();
    return createClaudeProvider({
      client, model: opt.model, effort: opt.effort, fallbacks: !opt['no-fallbacks'],
      extraTools: grounding ? GROUNDING_TOOLS : [],
    });
  };
}

const service = createService({
  makeProvider,
  executor,
  maxSteps: Number(opt['max-steps']),
  runOptions: (ctx) => (grounding ? grounding(ctx) : {}),
  tryFastPath: (ctx) => runFastPath({ ...ctx, executor, perception }),
  ...(opt.origin?.length ? { allowedOrigins: opt.origin } : {}),
  health: () => ({
    executor: opt.recording ? 'recording' : 'x11',
    display: opt.recording ? null : opt.display,
    provider: opt.scripted ? 'scripted' : 'claude',
    model: opt.scripted ? null : opt.model,
    perception: perceptionInfo ? { url: perceptionInfo.url, detector: perceptionInfo.detector } : null,
  }),
});

const { port } = await service.listen(Number(opt.port));
console.log(`Sonix Skydive listening on http://127.0.0.1:${port} (${opt.recording ? 'recording executor' : `display ${opt.display}`})`);

const shutdown = async () => {
  await service.close();
  executor.close?.();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
