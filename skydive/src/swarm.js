/**
 * The Skydive swarm: the main engine splits an instruction into tasks with dependencies, a
 * scheduler runs ready tasks in parallel on their agents, and the main engine writes the report.
 *
 * Resources: `desktop` tasks hold one exclusive mutex (there is one display). An agent whose
 * tasks share a single `executor` is also run one task at a time, so two tasks never drive the
 * same browser page; an agent with `makeExecutor()` gets a fresh executor per task and runs freely.
 * Every action still passes the safety gate, because loop-driven tasks run through `runAgent`.
 */
import { runAgent } from './loop.js';

/** @type {import('./types.js').AgentKind[]} */
export const AGENT_KINDS = ['desktop', 'playwright', 'selenium', 'browser_use', 'midscene'];
export const MAX_TASKS = 8;

export const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          agent: { type: 'string', enum: AGENT_KINDS },
          goal: { type: 'string' },
          dependsOn: { type: 'array', items: { type: 'string' } },
        },
        required: ['id', 'agent', 'goal', 'dependsOn'],
        additionalProperties: false,
      },
    },
  },
  required: ['tasks'],
  additionalProperties: false,
};

export const REPORT_SCHEMA = {
  type: 'object',
  properties: { report: { type: 'string' } },
  required: ['report'],
  additionalProperties: false,
};

const PLAN_SYSTEM = [
  'You are the planner of Sonix Skydive, a team of computer-use agents.',
  'Split the user instruction into as few tasks as possible; one task is best when one agent can do it all.',
  'Each task names exactly one agent from the list, a self-contained goal, and the ids of tasks whose results it needs (dependsOn).',
  'Tasks without dependencies run in parallel. Only one desktop task runs at a time.',
  `Use at most ${MAX_TASKS} tasks, unique ids, and no dependency cycles.`,
].join(' ');

const REPORT_SYSTEM = 'You are the reporter of Sonix Skydive. Write a short, factual report for the user of what the agents did and found. Do not invent results.';

/** @returns {string|null} why the plan is invalid, or null when it is usable. */
function invalidReason(plan, agents) {
  const tasks = plan?.tasks;
  if (!Array.isArray(tasks) || tasks.length === 0) return 'no tasks';
  if (tasks.length > MAX_TASKS) return `more than ${MAX_TASKS} tasks`;
  const ids = new Set();
  for (const t of tasks) {
    if (typeof t?.id !== 'string' || !t.id) return 'task without id';
    if (ids.has(t.id)) return `duplicate id ${t.id}`;
    ids.add(t.id);
    if (!Object.hasOwn(agents, t.agent)) return `agent ${t.agent} is not available`;
    if (typeof t.goal !== 'string' || !t.goal.trim()) return `task ${t.id} has no goal`;
    if (!Array.isArray(t.dependsOn) || !t.dependsOn.every((d) => typeof d === 'string')) return `task ${t.id} has bad dependsOn`;
  }
  for (const t of tasks) {
    for (const d of t.dependsOn) if (!ids.has(d)) return `task ${t.id} depends on missing ${d}`;
  }
  // Kahn's algorithm: every task must be reachable in dependency order.
  const indegree = new Map(tasks.map((t) => [t.id, t.dependsOn.length]));
  const ready = tasks.filter((t) => t.dependsOn.length === 0).map((t) => t.id);
  let seen = 0;
  while (ready.length) {
    const id = ready.pop();
    seen++;
    for (const t of tasks) {
      if (!t.dependsOn.includes(id)) continue;
      const left = indegree.get(t.id) - t.dependsOn.filter((d) => d === id).length;
      indegree.set(t.id, left);
      if (left === 0) ready.push(t.id);
    }
  }
  return seen === tasks.length ? null : 'dependency cycle';
}

/**
 * Ask the main engine for a task plan; fall back to one task on any failure.
 * @param {{main: import('./types.js').Provider, instruction: string,
 *   agents: Record<string, {description: string}>, signal?: AbortSignal}} opts
 * @returns {Promise<{id: string, agent: string, goal: string, dependsOn: string[]}[]>}
 */
export async function planTasks({ main, instruction, agents, signal }) {
  const kinds = Object.keys(agents);
  if (!kinds.length) throw new Error('the swarm has no agents');
  const preferred = kinds.includes('desktop') ? 'desktop' : kinds[0];
  const fallback = [{ id: 't1', agent: preferred, goal: instruction, dependsOn: [] }];
  const prompt = [
    'Available agents:',
    ...kinds.map((k) => `- ${k}: ${agents[k].description}`),
    '',
    'Instruction:',
    instruction,
  ].join('\n');
  try {
    const plan = await main.complete({ system: PLAN_SYSTEM, prompt, schema: PLAN_SCHEMA, signal });
    if (invalidReason(plan, agents)) return fallback;
    return plan.tasks.map(({ id, agent, goal, dependsOn }) => ({ id, agent, goal, dependsOn: [...dependsOn] }));
  } catch {
    return fallback;
  }
}

const TASK_STATUSES = new Set(['done', 'failed', 'stopped', 'budget']);

/** An AbortController that aborts when `parent` does; `unlink` drops the listener. */
function linkedController(parent) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(parent.reason);
  if (parent.aborted) onAbort();
  else parent.addEventListener('abort', onAbort, { once: true });
  return { controller, unlink: () => parent.removeEventListener('abort', onAbort) };
}

/**
 * Plan, run and report a multi-agent instruction.
 *
 * `agents[kind]` is either loop-driven, `{description, makeProvider(), executor | makeExecutor(),
 * runOptions?(ctx)}`, or external, `{description, run({goal, emit, signal})}` resolving
 * `{status, summary?}`.
 *
 * @param {{
 *   instruction: string,
 *   main: import('./types.js').Provider,
 *   agents: Record<string, object>,
 *   emit: (event: object) => void,
 *   signal: AbortSignal,
 *   requestApproval: (call: import('./types.js').ToolCall, reason: string, ctx?: {taskId: string, agent: string}) => Promise<boolean>,
 *   maxParallel?: number,
 *   approvalTimeoutMs?: number,
 *   maxSteps?: number,
 *   permissions?: Record<string, 'allow'|'ask'|'block'>,
 * }} opts
 * @returns {Promise<{status: 'done'|'stopped'|'failed', results: Record<string, {status: string, summary: string}>, report: string}>}
 */
export async function runSwarm({
  instruction,
  main,
  agents,
  emit: rawEmit,
  signal,
  requestApproval,
  maxParallel = 3,
  approvalTimeoutMs,
  maxSteps,
  permissions,
}) {
  const emit = (e) => rawEmit({ t: Date.now(), ...e });
  emit({ type: 'swarm_planning' }); // before the planner call, so clients can offer Stop at once
  const tasks = await planTasks({ main, instruction, agents, signal });
  emit({ type: 'swarm_plan', tasks });

  /** @type {Map<string, {status: string, summary: string}>} */
  const settled = new Map();
  const pending = [...tasks];
  const held = new Set();
  let running = 0;
  let finish;
  const allSettled = new Promise((r) => { finish = r; });

  const settle = (t, status, summary) => {
    settled.set(t.id, { status, summary });
    if (settled.size === tasks.length) finish();
  };

  /** Resources a task must hold exclusively while it runs. */
  const resourcesOf = (t) => {
    const agent = agents[t.agent];
    const keys = [];
    if (t.agent === 'desktop') keys.push('desktop');
    if (!agent.run && !agent.makeExecutor && agent.executor) keys.push(agent.executor);
    return keys;
  };

  const goalOf = (t) => {
    if (!t.dependsOn.length) return t.goal;
    const lines = t.dependsOn.map((d) => {
      const dep = tasks.find((x) => x.id === d);
      return `- ${d} (${dep.agent}): ${settled.get(d).summary}`;
    });
    return `${t.goal}\n\nResults from earlier tasks:\n${lines.join('\n')}`;
  };

  async function runTask(t) {
    const agent = agents[t.agent];
    const goal = goalOf(t);
    const { controller, unlink } = linkedController(signal);
    let lastPlan = '';
    const taskEmit = (e) => {
      if (e.type === 'plan' && e.text) lastPlan = e.text;
      rawEmit({ ...e, agent: t.agent, taskId: t.id });
    };
    emit({ type: 'task_start', taskId: t.id, agent: t.agent, goal });
    let status;
    let summary;
    let executor;
    try {
      if (agent.run) {
        const out = await agent.run({ goal, emit: taskEmit, signal: controller.signal, taskId: t.id });
        status = TASK_STATUSES.has(out?.status) ? out.status : 'failed';
        summary = out?.summary || lastPlan;
      } else {
        executor = agent.makeExecutor ? await agent.makeExecutor() : agent.executor;
        const ctx = { taskId: t.id, goal, emit: taskEmit, signal: controller.signal, executor };
        const out = await runAgent({
          instruction: goal,
          provider: agent.makeProvider(),
          executor,
          emit: taskEmit,
          signal: controller.signal,
          requestApproval: (call, reason) => requestApproval(call, reason, { taskId: t.id, agent: t.agent }),
          ...(approvalTimeoutMs ? { approvalTimeoutMs } : {}),
          ...(maxSteps ? { maxSteps } : {}),
          ...(permissions ? { permissions } : {}),
          ...(agent.runOptions ? agent.runOptions(ctx) : {}),
        });
        status = out.status;
        summary = lastPlan;
      }
    } catch (err) {
      status = controller.signal.aborted ? 'stopped' : 'failed';
      summary = lastPlan || `Error: ${err.message}`;
      if (status === 'failed') taskEmit({ type: 'error', message: err.message, t: Date.now() });
    } finally {
      unlink();
      if (agent.makeExecutor && executor?.close) {
        try { await executor.close(); } catch { /* a close failure does not change the task outcome */ }
      }
    }
    if (status !== 'done' && signal.aborted) status = 'stopped';
    summary ||= '(no summary)';
    emit({ type: 'task_end', taskId: t.id, agent: t.agent, status, summary });
    return { status, summary };
  }

  function schedule() {
    for (let i = 0; i < pending.length;) {
      const t = pending[i];
      if (signal.aborted) {
        pending.splice(i, 1);
        settle(t, 'stopped', 'Not started: the swarm was stopped.');
        emit({ type: 'task_end', taskId: t.id, agent: t.agent, status: 'stopped', summary: 'Not started: the swarm was stopped.' });
        continue;
      }
      const deps = t.dependsOn.map((d) => settled.get(d));
      const blocker = t.dependsOn.find((d, k) => deps[k] && deps[k].status !== 'done');
      if (blocker) {
        const summary = `Skipped: dependency ${blocker} ended ${settled.get(blocker).status}.`;
        pending.splice(i, 1);
        settle(t, 'skipped', summary);
        emit({ type: 'task_end', taskId: t.id, agent: t.agent, status: 'skipped', summary });
        i = 0; // a skip can unblock (skip) tasks earlier in the list
        continue;
      }
      const keys = resourcesOf(t);
      if (deps.some((d) => !d) || running >= maxParallel || keys.some((k) => held.has(k))) { i++; continue; }
      pending.splice(i, 1);
      running++;
      for (const k of keys) held.add(k);
      const done = ({ status, summary }) => {
        running--;
        for (const k of keys) held.delete(k);
        settle(t, status, summary);
        schedule();
      };
      runTask(t).then(done, (err) => done({ status: 'failed', summary: `Error: ${err.message}` }));
    }
  }

  const onAbort = () => schedule();
  signal.addEventListener('abort', onAbort, { once: true });
  schedule();
  await allSettled;
  signal.removeEventListener('abort', onAbort);

  const results = Object.fromEntries(tasks.map((t) => [t.id, settled.get(t.id)]));
  const status = signal.aborted ? 'stopped' : tasks.every((t) => results[t.id].status === 'done') ? 'done' : 'failed';
  const joined = tasks
    .map((t) => `- ${t.id} (${t.agent}): ${results[t.id].summary}${results[t.id].status === 'done' ? '' : ` [${results[t.id].status}]`}`)
    .join('\n');

  let report = null;
  if (!signal.aborted) {
    try {
      const out = await main.complete({
        system: REPORT_SYSTEM,
        prompt: `Instruction:\n${instruction}\n\nTask results:\n${joined}`,
        schema: REPORT_SCHEMA,
        signal,
      });
      if (typeof out?.report === 'string' && out.report.trim()) report = out.report;
    } catch { /* fall back to the joined summaries */ }
  }
  report ??= joined;
  emit({ type: 'swarm_report', text: report });
  return { status, results, report };
}
