/**
 * The swarm's agents: one entry per kind, each with its own engine.
 *
 * - desktop: the computer-use loop on the X display (one at a time, it holds the desktop lock).
 * - playwright, selenium: computer-use loops on a fresh headless browser per task, grounded on
 *   the page's DOM (click_element) and gated like every other action.
 * - browser_use: the browser-use library. It runs model-written Python on this computer, which
 *   the safety gate cannot inspect, so it is off unless allowed and each task needs an approval.
 * - midscene: Midscene's vision-driven browser agent; its actions pass the safety gate.
 */
import { APPROVAL_TIMEOUT_MS } from './loop.js';
import { BROWSER_TOOLS } from './executors/browser-common.js';
import { runPlanAgent } from './agents/plan.js';

export const AGENT_DESCRIPTIONS = {
  desktop: 'Controls the whole desktop with mouse and keyboard (any app, one task at a time).',
  playwright: 'Drives its own Chromium tab with Playwright: web pages, forms and navigation.',
  selenium: 'Drives its own Chrome tab with Selenium WebDriver: web pages, forms and navigation.',
  browser_use: 'The browser-use library: autonomous multi-step web tasks in its own browser.',
  midscene: 'Midscene: a vision-driven browser agent that acts from screenshots alone.',
};

export const BROWSER_USE_WARNING =
  'browser-use runs model-written Python on this computer; the safety gate cannot check it';

/** Midscene has no Claude model family; it needs a vision model from another provider. */
const NO_CLAUDE = new Set(['midscene']);
/** Agents with their own model loop: a plan engine (a whole CLI agent) can't drive them. */
const NO_PLAN = new Set(['midscene', 'browser_use']);

export const CLICK_ELEMENT = {
  name: 'click_element',
  description:
    'Click a page element by the id shown in the "Detected elements" list that accompanies screenshots. ' +
    'The list comes from the page itself, so it is exact. Ids refer to the most recent list you received.',
  input_schema: {
    type: 'object',
    properties: {
      element_id: { type: 'integer', description: 'Element id from the latest "Detected elements" list.' },
      button: { type: 'string', enum: ['left', 'right', 'double'], description: 'Click type (default left).' },
    },
    required: ['element_id'],
    additionalProperties: false,
  },
};
const CLICK_BUTTON = { left: 'left_click', right: 'right_click', double: 'double_click' };

/**
 * @param {{main: import('./types.js').Engine, kinds: string[], agents?: Record<string, {engine?: string}>,
 *          parse: (text: string) => import('./types.js').Engine, available?: string[]}} opts
 * @returns {Record<string, import('./types.js').Engine>} kinds that cannot run are left out
 */
export function resolveAgentEngines({ main, kinds, agents = {}, parse, available = [] }) {
  const out = {};
  for (const kind of kinds) {
    const text = agents[kind]?.engine;
    let engine;
    try {
      engine = text ? parse(text) : main;
    } catch (err) {
      throw Object.assign(new Error(`${kind}: ${err.message}`), { name: err.name });
    }
    const unsupported = (e) => (NO_CLAUDE.has(kind) && e.provider === 'claude') || (NO_PLAN.has(kind) && e.plan);
    if (unsupported(engine)) {
      if (text) {
        const why = engine.plan ? 'a plan engine runs its own CLI and cannot drive this agent' : 'Claude is not supported';
        throw Object.assign(new Error(`${kind}: ${why}; choose another provider`), { name: 'EngineError' });
      }
      engine = null;
      for (const name of available) {
        let e;
        try { e = parse(name); } catch { continue; }
        if (!unsupported(e)) { engine = e; break; }
      }
      if (!engine) continue;
    }
    out[kind] = engine;
  }
  return out;
}

/** DOM grounding for a browser executor: annotate from the page, click_element by id. */
export function createBrowserGrounding(executor) {
  let modelScene = null;
  return {
    async annotateShot(_png, { forModel = false } = {}) {
      const ann = await executor.annotate?.();
      if (ann && forModel) modelScene = ann;
      return ann ?? null;
    },
    async prepareCall(call) {
      if (call.name !== 'click_element') return call;
      const input = call.input ?? {};
      const error = (text) => ({ result: { id: call.id, isError: true, text } });
      if (!Number.isInteger(input.element_id)) return error('element_id must be an integer.');
      const name = CLICK_BUTTON[input.button ?? 'left'];
      if (!name) return error(`button must be one of ${Object.keys(CLICK_BUTTON).join(', ')}.`);
      if (!modelScene) return error('No element list is available yet; take a screenshot first.');
      const el = modelScene.elements.find((e) => e.id === input.element_id);
      if (!el) return error(`Unknown element id ${input.element_id}; take a screenshot to refresh the element list.`);
      return { id: call.id, name, input: { coordinate: [...el.center] } };
    },
  };
}

/** Ask a human before an external agent starts; resolves false on deny, timeout or Stop. */
function approveStart({ requestApproval, emit, signal, taskId, agent, goal, reason, timeoutMs }) {
  if (!requestApproval) return Promise.resolve(false);
  const call = { id: `${agent}-start`, name: agent, input: { goal } };
  emit({ type: 'approval_request', id: call.id, call, reason, t: Date.now() });
  return new Promise((resolve) => {
    const done = (v) => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); resolve(v); };
    const onAbort = () => done(false);
    const timer = setTimeout(() => done(false), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(requestApproval(call, reason, { taskId, agent })).then((v) => done(v === true), () => done(false));
  }).then((approved) => {
    emit({ type: 'approval_result', id: call.id, approved, t: Date.now() });
    return approved;
  });
}

/**
 * @param {{
 *   kinds: string[],
 *   engines: Record<string, import('./types.js').Engine>,
 *   makeProvider: (opts: {engine: import('./types.js').Engine, tools: object[], onDelta?: Function}) => import('./types.js').Provider,
 *   desktop?: {executor: import('./types.js').Executor, runOptions?: (ctx: object) => object, tools?: object[]},
 *   browserFactories?: Record<string, () => Promise<import('./types.js').Executor>>,
 *   runBrowserUse?: (opts: object) => Promise<{status: string, summary: string}>,
 *   runMidscene?: (opts: object) => Promise<{status: string, summary: string}>,
 *   allowBrowserUse?: boolean,
 *   requestApproval?: (call: object, reason: string, ctx: {taskId: string, agent: string}) => Promise<boolean>,
 *   onDelta?: (agent: string) => (text: string) => void,
 *   takeSteer?: () => () => string[],
 *   approvalTimeoutMs?: number,
 *   permissions?: Record<string, 'allow'|'ask'|'block'>,
 *   openMcp?: (run: object) => {url: string, secret: string, release: () => void},
 *   runPlan?: typeof runPlanAgent,
 *   maxSteps?: number,
 *   env?: object,
 * }} opts
 */
export function buildAgents({
  kinds,
  engines,
  makeProvider,
  desktop,
  browserFactories = {},
  runBrowserUse,
  runMidscene,
  allowBrowserUse = false,
  requestApproval,
  onDelta,
  takeSteer,
  approvalTimeoutMs = APPROVAL_TIMEOUT_MS,
  permissions,
  openMcp,
  runPlan = runPlanAgent,
  maxSteps,
  env = process.env,
}) {
  const agents = {};
  /** A loop kind on a plan engine: the user's CLI drives this kind's executor through MCP. */
  const planAgent = (kind, engine, getExecutor, ownsExecutor) => ({
    description: AGENT_DESCRIPTIONS[kind],
    async run({ goal, emit, signal, taskId }) {
      if (!openMcp) return { status: 'failed', summary: 'Plan engines need the Skydive service.' };
      const executor = await getExecutor();
      const mcp = openMcp({
        executor, emit, signal, approvalTimeoutMs, permissions,
        requestApproval: (call, reason) => (requestApproval ? requestApproval(call, reason, { taskId, agent: kind }) : Promise.resolve(false)),
      });
      try {
        return await runPlan({ vendor: engine.vendor, goal, mcp, emit, signal, maxTurns: maxSteps ?? 50, env });
      } finally {
        mcp.release();
        if (ownsExecutor) await executor.close?.();
      }
    },
  });
  const steerOpts = () => (takeSteer ? { takeSteer: takeSteer() } : {});
  for (const kind of kinds) {
    const engine = engines[kind];
    if (!engine) continue;
    const description = AGENT_DESCRIPTIONS[kind];
    const delta = onDelta?.(kind);

    if (engine.plan && (kind === 'desktop' || kind === 'playwright' || kind === 'selenium')) {
      if (kind === 'desktop' && !desktop) continue;
      if (kind !== 'desktop' && !browserFactories[kind]) continue;
      agents[kind] = kind === 'desktop'
        ? planAgent(kind, engine, async () => desktop.executor, false)
        : planAgent(kind, engine, browserFactories[kind], true);
    } else if (kind === 'desktop') {
      if (!desktop) continue;
      agents.desktop = {
        description,
        executor: desktop.executor,
        makeProvider: () => makeProvider({ engine, tools: desktop.tools ?? [], onDelta: delta }),
        runOptions: (ctx) => ({ ...steerOpts(), ...(desktop.runOptions?.(ctx) ?? {}) }),
      };
    } else if (kind === 'playwright' || kind === 'selenium') {
      const factory = browserFactories[kind];
      if (!factory) continue;
      agents[kind] = {
        description,
        makeExecutor: factory,
        makeProvider: () => makeProvider({ engine, tools: [...BROWSER_TOOLS, CLICK_ELEMENT], onDelta: delta }),
        runOptions: ({ executor }) => ({ ...steerOpts(), ...createBrowserGrounding(executor) }),
      };
    } else if (kind === 'browser_use') {
      if (!allowBrowserUse || !runBrowserUse) continue;
      agents.browser_use = {
        description,
        async run({ goal, emit, signal, taskId }) {
          const approved = await approveStart({
            requestApproval, emit, signal, taskId, agent: kind, goal, reason: BROWSER_USE_WARNING, timeoutMs: approvalTimeoutMs,
          });
          if (!approved) return { status: signal.aborted ? 'stopped' : 'failed', summary: 'browser-use was not approved for this task.' };
          return runBrowserUse({ goal, engine, env, emit, signal });
        },
      };
    } else if (kind === 'midscene') {
      if (!runMidscene) continue;
      agents.midscene = {
        description,
        run: ({ goal, emit, signal, taskId }) => runMidscene({
          goal, engine, env, emit, signal, approvalTimeoutMs, permissions,
          requestApproval: (call, reason) => (requestApproval ? requestApproval(call, reason, { taskId, agent: kind }) : Promise.resolve(false)),
        }),
      };
    }
  }
  return agents;
}
