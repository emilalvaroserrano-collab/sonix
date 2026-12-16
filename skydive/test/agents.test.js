import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAgents, createBrowserGrounding, resolveAgentEngines, BROWSER_USE_WARNING } from '../src/agents.js';
import { createRecordingExecutor } from '../src/executors/recording.js';
import { createScriptedProvider } from '../src/providers/scripted.js';

const screen = { width: 1280, height: 800 };
const engine = (provider, model = `${provider}-m`) => ({ provider, model });
const parse = (text) => {
  if (text === 'bad') throw Object.assign(new Error('provider "bad" unknown'), { name: 'EngineError' });
  const [provider, model] = text.split(':');
  return engine(provider, model ?? `${provider}-m`);
};

test('each agent kind gets its configured engine, others the main engine', () => {
  const engines = resolveAgentEngines({
    main: engine('claude'), kinds: ['desktop', 'playwright', 'selenium'],
    agents: { playwright: { engine: 'openai:gpt-x' } }, parse, available: ['claude', 'openai'],
  });
  assert.deepEqual(engines, { desktop: engine('claude'), playwright: engine('openai', 'gpt-x'), selenium: engine('claude') });
  assert.throws(() => resolveAgentEngines({ main: engine('claude'), kinds: ['desktop'], agents: { desktop: { engine: 'bad' } }, parse }), /desktop: provider "bad"/);
});

test('midscene never runs on Claude: it takes the first other provider with credentials, or is left out', () => {
  const withOther = resolveAgentEngines({ main: engine('claude'), kinds: ['midscene'], parse, available: ['claude', 'gemini'] });
  assert.deepEqual(withOther, { midscene: engine('gemini') });
  const none = resolveAgentEngines({ main: engine('claude'), kinds: ['midscene'], parse, available: ['claude'] });
  assert.deepEqual(none, {});
});

test('browser grounding: annotate comes from the DOM and click_element clicks the element center', async () => {
  const exec = {
    ...createRecordingExecutor({ screen }),
    annotate: async () => ({ elements: [{ id: 3, label: 'Submit', center: [640, 410] }], note: 'Detected elements:\n[3] Submit' }),
  };
  const g = createBrowserGrounding(exec);
  assert.equal(await g.prepareCall({ id: 'a', name: 'click_element', input: { element_id: 3 } }).then((r) => r.result.isError), true);
  const ann = await g.annotateShot(Buffer.alloc(0), { forModel: true });
  assert.match(ann.note, /Submit/);
  assert.deepEqual(await g.prepareCall({ id: 'a', name: 'click_element', input: { element_id: 3 } }), { id: 'a', name: 'left_click', input: { coordinate: [640, 410] } });
  assert.match((await g.prepareCall({ id: 'b', name: 'click_element', input: { element_id: 9 } })).result.text, /Unknown element id 9/);
  const other = { id: 'c', name: 'navigate', input: { url: 'https://example.com' } };
  assert.equal(await g.prepareCall(other), other);
});

test('browser agents get their own executor per task, browser tools, and the engine for their kind', async () => {
  const made = [];
  const providerCalls = [];
  const agents = buildAgents({
    kinds: ['playwright'],
    engines: { playwright: engine('openai') },
    makeProvider: (opts) => { providerCalls.push(opts); return createScriptedProvider([]); },
    browserFactories: { playwright: async () => { const e = createRecordingExecutor({ screen }); made.push(e); return e; } },
    onDelta: (agent) => (t) => t,
  });
  const a = agents.playwright;
  assert.match(a.description, /Playwright/);
  const ex1 = await a.makeExecutor();
  const ex2 = await a.makeExecutor();
  assert.notEqual(ex1, ex2);
  a.makeProvider();
  assert.deepEqual(providerCalls[0].engine, engine('openai'));
  assert.deepEqual(providerCalls[0].tools.map((t) => t.name).sort(), ['click_element', 'go_back', 'navigate']);
  assert.equal(typeof providerCalls[0].onDelta, 'function');
  const opts = a.runOptions({ executor: ex1, taskId: 't1' });
  assert.equal(typeof opts.prepareCall, 'function');
  assert.equal(typeof opts.annotateShot, 'function');
});

test('browser-use is left out unless allowed, and each task waits for an explicit approval', async () => {
  const off = buildAgents({ kinds: ['browser_use'], engines: { browser_use: engine('openai') }, makeProvider: () => null });
  assert.equal(off.browser_use, undefined);

  const started = [];
  let approve = false;
  const asked = [];
  const agents = buildAgents({
    kinds: ['browser_use'], engines: { browser_use: engine('openai') }, makeProvider: () => null, allowBrowserUse: true,
    runBrowserUse: async (opts) => { started.push(opts); return { status: 'done', summary: 'found it' }; },
    requestApproval: async (call, reason, ctx) => { asked.push({ call, reason, ctx }); return approve; },
  });
  const events = [];
  const signal = new AbortController().signal;
  const denied = await agents.browser_use.run({ goal: 'find the price', emit: (e) => events.push(e), signal, taskId: 't4' });
  assert.equal(denied.status, 'failed');
  assert.match(denied.summary, /not approved/);
  assert.equal(started.length, 0);
  assert.equal(asked[0].reason, BROWSER_USE_WARNING);
  assert.deepEqual(asked[0].ctx, { taskId: 't4', agent: 'browser_use' });
  assert.equal(asked[0].call.input.goal, 'find the price');
  assert.ok(events.some((e) => e.type === 'approval_request' && e.id === asked[0].call.id));

  approve = true;
  const ok = await agents.browser_use.run({ goal: 'find the price', emit: () => {}, signal, taskId: 't5' });
  assert.deepEqual(ok, { status: 'done', summary: 'found it' });
  assert.deepEqual(started[0].engine, engine('openai'));
  assert.equal(started[0].goal, 'find the price');
});

test('midscene runs through its runner with the task approval context', async () => {
  const seen = [];
  const agents = buildAgents({
    kinds: ['midscene'], engines: { midscene: engine('gemini') }, makeProvider: () => null,
    runMidscene: async (opts) => { seen.push(opts); await opts.requestApproval({ id: 'm1', name: 'type', input: { text: 'x' } }, 'r'); return { status: 'done', summary: 'clicked' }; },
    requestApproval: async (call, reason, ctx) => { seen.push(ctx); return true; },
  });
  const out = await agents.midscene.run({ goal: 'click submit', emit: () => {}, signal: new AbortController().signal, taskId: 't9' });
  assert.equal(out.status, 'done');
  assert.deepEqual(seen[0].engine, engine('gemini'));
  assert.deepEqual(seen[1], { taskId: 't9', agent: 'midscene' });
});

test('the desktop agent wraps the given executor and run options', () => {
  const exec = createRecordingExecutor({ screen });
  const agents = buildAgents({
    kinds: ['desktop'], engines: { desktop: engine('claude') }, makeProvider: () => null,
    desktop: { executor: exec, runOptions: () => ({ marker: 1 }), tools: [{ name: 'click_element' }] },
  });
  assert.equal(agents.desktop.executor, exec);
  assert.deepEqual(agents.desktop.runOptions({}), { marker: 1 });
});

const PLAN = { provider: 'claude-plan', model: 'your plan', plan: true, vendor: 'claude' };

test('a loop agent on a plan engine runs the plan CLI on its own executor through an MCP endpoint', async () => {
  const executor = createRecordingExecutor({ screen: { width: 1280, height: 800 } });
  let closed = 0;
  executor.close = async () => { closed++; };
  const opened = [];
  const planned = [];
  const agents = buildAgents({
    kinds: ['playwright'], engines: { playwright: PLAN }, makeProvider: () => { throw new Error('no step provider for plans'); },
    browserFactories: { playwright: async () => executor },
    requestApproval: async () => true, permissions: { secret: 'block' }, approvalTimeoutMs: 5000,
    openMcp: (run) => { opened.push(run); return { url: 'http://127.0.0.1:1/mcp/x', secret: 's', release: () => opened.push('released') }; },
    runPlan: async (o) => { planned.push(o); return { status: 'done', summary: 'did it' }; },
  });
  const a = agents.playwright;
  assert.equal(typeof a.run, 'function', 'a plan agent is external to the loop');
  const out = await a.run({ goal: 'open the page', emit: () => {}, signal: new AbortController().signal, taskId: 't1' });
  assert.deepEqual(out, { status: 'done', summary: 'did it' });
  assert.equal(opened[0].executor, executor);
  assert.deepEqual(opened[0].permissions, { secret: 'block' });
  assert.equal(opened[0].approvalTimeoutMs, 5000);
  assert.equal(opened.at(-1), 'released');
  assert.equal(planned[0].vendor, 'claude');
  assert.equal(planned[0].goal, 'open the page');
  assert.equal(closed, 1, 'its own browser is closed after the task');
});

test('midscene and browser-use never run on a plan engine', () => {
  const parse = (t) => (t === 'claude-plan' ? PLAN : { provider: t, model: 'm' });
  const out = resolveAgentEngines({ main: PLAN, kinds: ['desktop', 'midscene', 'browser_use'], parse, available: ['openai'] });
  assert.equal(out.desktop, PLAN);
  assert.deepEqual(out.midscene, { provider: 'openai', model: 'm' });
  assert.deepEqual(out.browser_use, { provider: 'openai', model: 'm' });
  assert.throws(() => resolveAgentEngines({ main: { provider: 'openai', model: 'm' }, kinds: ['midscene'], agents: { midscene: { engine: 'claude-plan' } }, parse }), /plan engine/);
  assert.deepEqual(Object.keys(resolveAgentEngines({ main: PLAN, kinds: ['midscene'], parse, available: [] })), []);
});
