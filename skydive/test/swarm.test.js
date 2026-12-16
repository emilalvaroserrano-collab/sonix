import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLAN_SCHEMA, planTasks, runSwarm } from '../src/swarm.js';
import { createScriptedProvider } from '../src/providers/scripted.js';
import { createRecordingExecutor } from '../src/executors/recording.js';

const screen = { width: 1280, height: 800 };
const call = (id, name, input = {}) => ({ id, name, input });
const step = (calls, text = '', done = false) => ({ calls, text, done });
const task = (id, agent, goal = `goal ${id}`, dependsOn = []) => ({ id, agent, goal, dependsOn });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** An executor whose perform takes `ms`; every perform is logged with its start and end time. */
function sleepingExecutor(kind, timeline, ms = 150) {
  const inner = createRecordingExecutor({ screen });
  return {
    ...inner,
    async perform(c, opts) {
      const entry = { kind, id: c.id, start: Date.now() };
      timeline.push(entry);
      await sleep(ms);
      entry.end = Date.now();
      return inner.perform(c, opts);
    },
  };
}

/** A runAgent-driven agent: each task clicks once, narrates `summary`, then finishes. */
function loopAgent(kind, timeline, { summary = `${kind} finished`, ms, failOn } = {}) {
  const providers = [];
  const agent = {
    description: `${kind} agent`,
    executor: failOn ? createRecordingExecutor({ screen, failOn }) : sleepingExecutor(kind, timeline, ms),
    makeProvider() {
      const p = createScriptedProvider([
        step([call('c1', 'left_click', { coordinate: [10, 10] })], 'clicking'),
        step([], summary, true),
      ]);
      providers.push(p);
      return p;
    },
  };
  return { agent, providers };
}

const overlaps = (a, b) => a.start < b.end && b.start < a.end;

function harness({ tasks, agents, report = { report: 'all good' }, ...rest }) {
  const completions = [{ tasks }];
  if (report) completions.push(report);
  const main = createScriptedProvider([], { completions });
  const events = [];
  const controller = new AbortController();
  const run = runSwarm({
    instruction: 'do the big thing',
    main,
    agents,
    emit: (e) => events.push(e),
    signal: controller.signal,
    requestApproval: async () => true,
    ...rest,
  });
  return { main, events, controller, run };
}

// --- scripted provider: complete() ---

test('scripted provider serves completions from a queue and throws when it is empty', async () => {
  const p = createScriptedProvider([], { completions: [{ a: 1 }, { b: 2 }] });
  assert.deepEqual(await p.complete({ system: 's', prompt: 'p', schema: {} }), { a: 1 });
  assert.deepEqual(await p.complete({ system: 's', prompt: 'q', schema: {} }), { b: 2 });
  await assert.rejects(p.complete({ system: 's', prompt: 'r', schema: {} }), /no scripted completion/);
  assert.deepEqual(p.completeRequests.map((r) => r.prompt), ['p', 'q', 'r']);
});

test('scripted provider still works without completions', async () => {
  const p = createScriptedProvider([step([], 'hi', true)]);
  assert.equal((await p.start('x')).text, 'hi');
  assert.equal(p.instruction, 'x');
  await assert.rejects(p.complete({ system: '', prompt: '', schema: {} }));
});

// --- planner ---

const agentsOf = (...kinds) => Object.fromEntries(kinds.map((k) => [k, { description: `${k} agent` }]));

test('PLAN_SCHEMA describes tasks with id, agent kind, goal and dependsOn', () => {
  const item = PLAN_SCHEMA.properties.tasks.items;
  assert.deepEqual(item.required.sort(), ['agent', 'dependsOn', 'goal', 'id']);
  assert.deepEqual(item.properties.agent.enum.sort(), ['browser_use', 'desktop', 'midscene', 'playwright', 'selenium']);
});

test('planTasks calls complete with PLAN_SCHEMA and returns a valid plan', async () => {
  const tasks = [task('a', 'playwright'), task('b', 'desktop', 'use it', ['a'])];
  const main = createScriptedProvider([], { completions: [{ tasks }] });
  const out = await planTasks({ main, instruction: 'ship it', agents: agentsOf('desktop', 'playwright') });
  assert.deepEqual(out, tasks);
  const [req] = main.completeRequests;
  assert.equal(req.schema, PLAN_SCHEMA);
  assert.match(req.prompt, /ship it/);
  assert.match(req.prompt, /playwright/);
  assert.equal(typeof req.system, 'string');
});

const fallback = (agent = 'desktop') => [{ id: 't1', agent, goal: 'ship it', dependsOn: [] }];
const invalidPlans = {
  cycle: [task('a', 'desktop', 'x', ['b']), task('b', 'desktop', 'y', ['a'])],
  'self dependency': [task('a', 'desktop', 'x', ['a'])],
  'unknown agent': [task('a', 'selenium')],
  'missing dependency': [task('a', 'desktop', 'x', ['zzz'])],
  'duplicate ids': [task('a', 'desktop'), task('a', 'playwright')],
  'too many tasks': Array.from({ length: 9 }, (_, i) => task(`t${i}`, 'playwright')),
  'no tasks': [],
  'empty goal': [task('a', 'desktop', '')],
};
for (const [name, tasks] of Object.entries(invalidPlans)) {
  test(`planTasks falls back to a single task on an invalid plan (${name})`, async () => {
    const main = createScriptedProvider([], { completions: [{ tasks }] });
    assert.deepEqual(await planTasks({ main, instruction: 'ship it', agents: agentsOf('desktop', 'playwright') }), fallback());
  });
}

test('planTasks falls back when complete throws, preferring the first agent without desktop', async () => {
  const main = createScriptedProvider([]);
  assert.deepEqual(await planTasks({ main, instruction: 'ship it', agents: agentsOf('selenium', 'playwright') }), fallback('selenium'));
  assert.deepEqual(await planTasks({ main: {}, instruction: 'ship it', agents: agentsOf('playwright', 'desktop') }), fallback('desktop'));
});

test('planTasks accepts exactly 8 tasks', async () => {
  const tasks = Array.from({ length: 8 }, (_, i) => task(`t${i}`, 'playwright'));
  const main = createScriptedProvider([], { completions: [{ tasks }] });
  assert.equal((await planTasks({ main, instruction: 'x', agents: agentsOf('playwright') })).length, 8);
});

// --- scheduler ---

test('two independent browser tasks overlap in time', async () => {
  const timeline = [];
  const { run } = harness({
    tasks: [task('a', 'playwright'), task('b', 'selenium')],
    agents: { playwright: loopAgent('playwright', timeline).agent, selenium: loopAgent('selenium', timeline).agent },
  });
  const out = await run;
  assert.equal(out.status, 'done');
  const [pa] = timeline.filter((e) => e.kind === 'playwright');
  const [se] = timeline.filter((e) => e.kind === 'selenium');
  assert.ok(overlaps(pa, se), `expected overlap: ${JSON.stringify(timeline)}`);
});

test('two desktop tasks never overlap, while a browser task runs beside them', async () => {
  const timeline = [];
  const { run } = harness({
    tasks: [task('d1', 'desktop'), task('d2', 'desktop'), task('p', 'playwright')],
    agents: { desktop: loopAgent('desktop', timeline).agent, playwright: loopAgent('playwright', timeline).agent },
  });
  const out = await run;
  assert.equal(out.status, 'done');
  const [d1, d2] = timeline.filter((e) => e.kind === 'desktop');
  const [p] = timeline.filter((e) => e.kind === 'playwright');
  assert.ok(!overlaps(d1, d2), `desktop tasks interleaved: ${JSON.stringify(timeline)}`);
  assert.ok(overlaps(d1, p), `browser task should run beside the desktop: ${JSON.stringify(timeline)}`);
});

test('two tasks sharing one browser executor do not interleave; makeExecutor gives each its own', async () => {
  const timeline = [];
  const shared = loopAgent('playwright', timeline).agent;
  const { run } = harness({ tasks: [task('a', 'playwright'), task('b', 'playwright')], agents: { playwright: shared } });
  assert.equal((await run).status, 'done');
  assert.ok(!overlaps(timeline[0], timeline[1]), `shared executor interleaved: ${JSON.stringify(timeline)}`);

  const timeline2 = [];
  const closed = [];
  const { executor: _unused, ...rest } = loopAgent('selenium', timeline2).agent;
  const own = {
    ...rest,
    makeExecutor() {
      const ex = sleepingExecutor('selenium', timeline2);
      ex.close = () => { closed.push(ex); };
      return ex;
    },
  };
  const second = harness({ tasks: [task('a', 'selenium'), task('b', 'selenium')], agents: { selenium: own } });
  assert.equal((await second.run).status, 'done');
  assert.ok(overlaps(timeline2[0], timeline2[1]), `own executors should overlap: ${JSON.stringify(timeline2)}`);
  assert.equal(closed.length, 2);
});

test('maxParallel=1 serializes everything', async () => {
  const timeline = [];
  const external = {
    description: 'external',
    async run({ emit }) {
      const entry = { kind: 'browser_use', start: Date.now() };
      timeline.push(entry);
      await sleep(150);
      entry.end = Date.now();
      emit({ type: 'plan', text: 'bu done' });
      return { status: 'done', summary: 'bu done' };
    },
  };
  const { run } = harness({
    tasks: [task('a', 'playwright'), task('b', 'selenium'), task('c', 'browser_use')],
    agents: { playwright: loopAgent('playwright', timeline).agent, selenium: loopAgent('selenium', timeline).agent, browser_use: external },
    maxParallel: 1,
  });
  assert.equal((await run).status, 'done');
  assert.equal(timeline.length, 3);
  for (let i = 0; i < timeline.length; i++) {
    for (let j = i + 1; j < timeline.length; j++) {
      assert.ok(!overlaps(timeline[i], timeline[j]), `overlap: ${JSON.stringify(timeline)}`);
    }
  }
});

test('a dependent task starts after its dependency and gets its summary in the goal', async () => {
  const timeline = [];
  const pw = loopAgent('playwright', timeline, { summary: 'Found the price: 42 EUR' });
  const sel = loopAgent('selenium', timeline);
  const { run } = harness({
    tasks: [task('find', 'playwright', 'find the price'), task('use', 'selenium', 'enter the price', ['find'])],
    agents: { playwright: pw.agent, selenium: sel.agent },
  });
  const out = await run;
  assert.equal(out.status, 'done');
  assert.equal(sel.providers[0].instruction, 'enter the price\n\nResults from earlier tasks:\n- find (playwright): Found the price: 42 EUR');
  assert.equal(pw.providers[0].instruction, 'find the price');
  const [p] = timeline.filter((e) => e.kind === 'playwright');
  const [s] = timeline.filter((e) => e.kind === 'selenium');
  assert.ok(p.end <= s.start);
  assert.deepEqual(out.results.find, { status: 'done', summary: 'Found the price: 42 EUR' });
});

test('a failed dependency skips the dependent task (transitively); others continue', async () => {
  const timeline = [];
  const click = () => step([call('c', 'left_click', { coordinate: [1, 1] })]);
  const broken = {
    description: 'desktop',
    executor: createRecordingExecutor({ screen, failOn: new Set(['left_click']) }),
    makeProvider: () => createScriptedProvider([click(), click(), click(), click()]),
  };
  const sel = loopAgent('selenium', timeline);
  const { run, events } = harness({
    tasks: [task('a', 'desktop'), task('b', 'selenium', 'x', ['a']), task('c', 'selenium', 'y', ['b']), task('d', 'selenium')],
    agents: { desktop: broken, selenium: sel.agent },
    maxSteps: 5,
  });
  const out = await run;
  assert.equal(out.status, 'failed');
  assert.equal(out.results.a.status, 'failed');
  assert.equal(out.results.b.status, 'skipped');
  assert.equal(out.results.c.status, 'skipped');
  assert.equal(out.results.d.status, 'done');
  assert.equal(sel.providers.length, 1, 'only the independent task ran');
  const ends = events.filter((e) => e.type === 'task_end').map((e) => [e.taskId, e.status]);
  assert.deepEqual(Object.fromEntries(ends), { a: 'failed', b: 'skipped', c: 'skipped', d: 'done' });
});

test('abort stops every running task and returns stopped', async () => {
  const hanging = (kind) => ({
    description: kind,
    executor: {
      screen,
      async screenshot() { return { png: Buffer.from('x'), width: 1280, height: 800 }; },
      perform: () => new Promise(() => {}),
    },
    makeProvider: () => createScriptedProvider([step([call('c', 'left_click', { coordinate: [1, 1] })])]),
  });
  const externalSignals = [];
  const external = {
    description: 'external',
    run: ({ signal }) => new Promise((resolve) => {
      externalSignals.push(signal);
      signal.addEventListener('abort', () => resolve({ status: 'stopped', summary: '' }), { once: true });
    }),
  };
  const { run, events, controller } = harness({
    tasks: [task('a', 'playwright'), task('b', 'selenium'), task('c', 'browser_use'), task('d', 'playwright', 'later', ['a'])],
    agents: { playwright: hanging('playwright'), selenium: hanging('selenium'), browser_use: external },
  });
  run.catch(() => {});
  const deadline = Date.now() + 3000;
  while (events.filter((e) => e.type === 'task_start').length < 3) {
    assert.ok(Date.now() < deadline, 'three tasks should have started');
    await sleep(5);
  }
  await sleep(20);
  controller.abort();
  const out = await run;
  assert.equal(out.status, 'stopped');
  assert.deepEqual(Object.values(out.results).map((r) => r.status), ['stopped', 'stopped', 'stopped', 'stopped']);
  assert.equal(externalSignals[0].aborted, true);
  assert.ok(!events.some((e) => e.type === 'task_start' && e.taskId === 'd'));
  assert.equal(events.at(-1).type, 'swarm_report');
});

test('swarm_planning is emitted before the planner is called, so a client can offer Stop at once', async () => {
  const events = [];
  const controller = new AbortController();
  let plannerCalledAfter = null;
  const main = {
    complete: ({ signal }) => {
      plannerCalledAfter = events.map((e) => e.type);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    },
  };
  const run = runSwarm({
    instruction: 'do the big thing', main, agents: { desktop: loopAgent('desktop', []).agent },
    emit: (e) => events.push(e), signal: controller.signal, requestApproval: async () => true,
  });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(plannerCalledAfter, ['swarm_planning']);
  controller.abort();
  const out = await run;
  assert.equal(out.status, 'stopped');
  assert.ok(!events.some((e) => e.type === 'task_start'), 'nothing starts after Stop during planning');
});

test('events: swarm_plan first, inner events carry agent and taskId, swarm_report last', async () => {
  const timeline = [];
  const { run, events } = harness({
    tasks: [task('a', 'playwright'), task('b', 'selenium')],
    agents: { playwright: loopAgent('playwright', timeline).agent, selenium: loopAgent('selenium', timeline).agent },
  });
  const out = await run;
  assert.equal(events[0].type, 'swarm_planning');
  assert.equal(events[1].type, 'swarm_plan');
  assert.deepEqual(events[1].tasks.map((t) => t.id), ['a', 'b']);
  assert.deepEqual(events.at(-1), { ...events.at(-1), type: 'swarm_report', text: 'all good' });
  assert.equal(out.report, 'all good');
  const inner = events.slice(2, -1);
  assert.ok(inner.length > 6);
  for (const e of inner) {
    assert.ok(['a', 'b'].includes(e.taskId), `missing taskId: ${JSON.stringify(e)}`);
    assert.equal(e.agent, e.taskId === 'a' ? 'playwright' : 'selenium');
  }
  for (const id of ['a', 'b']) {
    const mine = inner.filter((e) => e.taskId === id).map((e) => e.type);
    assert.equal(mine[0], 'task_start');
    assert.equal(mine.at(-1), 'task_end');
    assert.ok(mine.includes('action') && mine.includes('plan'));
  }
  const end = inner.find((e) => e.type === 'task_end' && e.taskId === 'a');
  assert.equal(end.status, 'done');
  assert.equal(end.summary, 'playwright finished');
});

test('the report comes from complete with the summaries; it falls back to the joined summaries', async () => {
  const timeline = [];
  const agents = () => ({ playwright: loopAgent('playwright', timeline, { summary: 'PW ok' }).agent, selenium: loopAgent('selenium', timeline, { summary: 'SE ok' }).agent });
  const tasks = [task('a', 'playwright'), task('b', 'selenium')];

  const first = harness({ tasks, agents: agents() });
  assert.equal((await first.run).report, 'all good');
  const req = first.main.completeRequests[1];
  assert.deepEqual(req.schema.required, ['report']);
  assert.match(req.prompt, /PW ok/);
  assert.match(req.prompt, /SE ok/);

  const second = harness({ tasks, agents: agents(), report: null });
  const out = await second.run;
  assert.equal(out.status, 'done');
  assert.match(out.report, /a \(playwright\): PW ok/);
  assert.match(out.report, /b \(selenium\): SE ok/);
  assert.equal(second.events.at(-1).text, out.report);
});

test('an external agent that throws fails its task; one whose provider factory throws fails too', async () => {
  const { run, events } = harness({
    tasks: [task('a', 'browser_use'), task('b', 'playwright')],
    agents: {
      browser_use: { description: 'bu', run: async () => { throw new Error('bridge crashed'); } },
      playwright: { description: 'pw', executor: createRecordingExecutor({ screen }), makeProvider: () => { throw new Error('no key'); } },
    },
  });
  const out = await run;
  assert.equal(out.status, 'failed');
  assert.equal(out.results.a.status, 'failed');
  assert.match(out.results.a.summary, /bridge crashed/);
  assert.equal(out.results.b.status, 'failed');
  assert.ok(events.some((e) => e.type === 'error' && e.taskId === 'a' && e.agent === 'browser_use'));
});

test('runOptions receives the executor the task runs on', async () => {
  const seen = [];
  const made = [];
  const agent = {
    description: 'browser',
    makeExecutor() { const e = createRecordingExecutor({ screen }); made.push(e); return e; },
    makeProvider: () => createScriptedProvider([step([], 'ok', true)]),
    runOptions: (ctx) => { seen.push(ctx.executor); return {}; },
  };
  const { run } = harness({ tasks: [task('a', 'playwright'), task('b', 'playwright')], agents: { playwright: agent } });
  await run;
  assert.equal(seen.length, 2);
  assert.deepEqual(seen, made);
});

test('external agents are told their task id', async () => {
  const ids = [];
  const agent = { description: 'ext', run: async ({ taskId }) => { ids.push(taskId); return { status: 'done', summary: 'ok' }; } };
  const { run } = harness({ tasks: [task('x1', 'browser_use')], agents: { browser_use: agent } });
  await run;
  assert.deepEqual(ids, ['x1']);
});

test('permissions reach every loop task', async () => {
  const executor = createRecordingExecutor({ screen });
  const providers = [];
  const agent = {
    description: 'desktop agent', executor,
    makeProvider() {
      const p = createScriptedProvider([step([call('c1', 'type', { text: 'sudo reboot' })], 'typing'), step([], 'done', true)]);
      providers.push(p);
      return p;
    },
  };
  let asked = 0;
  const { run } = harness({
    tasks: [task('a', 'desktop')], agents: { desktop: agent },
    permissions: { risky_command: 'block' }, requestApproval: async () => { asked++; return true; },
  });
  await run;
  assert.equal(asked, 0);
  assert.equal(executor.log.length, 0);
  assert.match(providers[0].received[0][0].text, /blocked by your settings/);
});
