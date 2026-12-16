/**
 * End to end: the real service (cli.js) runs a swarm whose main engine and three worker engines
 * are a local fake OpenAI-compatible server. The planner splits the instruction into a Playwright
 * task, a Selenium task (both against a local test site) and a desktop task on Xvfb.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startTestSite } from './fixtures/test-site.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const CHROMEDRIVER = fileURLToPath(new URL('../.cache/chromedriver/chromedriver', import.meta.url));
const DISPLAY = ':87';
const WORKER_DELAY_MS = 150;

const haveXvfb = spawnSync('which', ['Xvfb']).status === 0;
let havePlaywright = true;
try { (await import('../src/executors/playwright.js')).loadPlaywright(); } catch { havePlaywright = false; }
const skip = !haveXvfb ? 'Xvfb is not installed'
  : !havePlaywright ? 'Playwright is not installed'
  : !existsSync(CHROMEDRIVER) ? 'chromedriver missing (run scripts/fetch-chromedriver.sh)' : false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nulls = { coordinate: null, start_coordinate: null, region: null, text: null, scroll_direction: null, scroll_amount: null, duration: null, repeat: null };
const computer = (id, args) => ({ id, type: 'function', function: { name: 'computer', arguments: JSON.stringify({ ...nulls, ...args }) } });
const fn = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

/** Text of every user and tool message in a chat request. */
const allText = (body) => body.messages.flatMap((m) => (typeof m.content === 'string' ? [m.content] : (m.content ?? []).filter((p) => p.type === 'text').map((p) => p.text))).join('\n');

/** The fake engines: route by model name and by how far the conversation has got. */
function startFakeEngines(site) {
  const requests = [];
  const workerReply = (body) => {
    const turn = body.messages.filter((m) => m.role === 'assistant').length;
    const goal = allText({ messages: body.messages.slice(0, 2) });
    if (goal.includes('[hang]')) return { hang: true };
    if (body.model === 'desk') {
      return turn === 0
        ? { calls: [computer('d1', { action: 'left_click', coordinate: [20, 20] })], content: 'Clicking the desktop.' }
        : { content: 'Clicked the desktop.' };
    }
    const word = /"([a-z]+)"/.exec(goal)?.[1];
    if (turn === 0) return { calls: [fn('n1', 'navigate', { url: `${site.url}/` })], content: 'Opening the test site.' };
    if (turn === 1) return { calls: [computer('s1', { action: 'screenshot' })], content: 'Looking at the page.' };
    if (turn === 2) {
      const text = allText(body);
      const id = (label) => Number(new RegExp(`\\[(\\d+)\\][^\\n]*"${label}"`).exec(text)?.[1]);
      return {
        content: `Typing ${word} and submitting.`,
        calls: [
          fn('c1', 'click_element', { element_id: id('Search') }),
          computer('t1', { action: 'type', text: word }),
          fn('c2', 'click_element', { element_id: id('Submit') }),
        ],
      };
    }
    return { content: `Typed ${word} and submitted it.` };
  };

  const plan = (instruction) => {
    const tag = instruction.includes('[hang]') ? ' [hang]' : '';
    return {
      tasks: [
        { id: 'web1', agent: 'playwright', goal: `Type "alpha" into the search box and submit.${tag}`, dependsOn: [] },
        { id: 'web2', agent: 'selenium', goal: `Type "beta" into the search box and submit.${tag}`, dependsOn: [] },
        { id: 'desk', agent: 'desktop', goal: `Click the top-left corner of the desktop.${tag}`, dependsOn: [] },
      ],
    };
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', async () => {
      if (req.method === 'GET' && req.url.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: ['main', 'pw', 'se', 'desk'].map((id) => ({ id })) }));
        return;
      }
      const body = JSON.parse(raw);
      requests.push({ model: body.model, at: Date.now(), body });
      const schema = body.response_format?.json_schema?.schema;
      let reply;
      if (schema?.properties?.tasks) reply = { content: JSON.stringify(plan(allText(body))) };
      else if (schema?.properties?.report) reply = { content: JSON.stringify({ report: 'All three agents finished.' }) };
      else {
        await sleep(WORKER_DELAY_MS);
        reply = workerReply(body);
      }
      if (reply.hang) return;
      const message = { role: 'assistant', content: reply.content ?? null, ...(reply.calls ? { tool_calls: reply.calls } : {}) };
      const finish = reply.calls ? 'tool_calls' : 'stop';
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
        if (message.content) res.write(chunk({ role: 'assistant', content: message.content }));
        (message.tool_calls ?? []).forEach((tc, index) => res.write(chunk({ tool_calls: [{ index, ...tc }] })));
        res.end(`${chunk({}, finish)}data: [DONE]\n\n`);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: finish }] }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); },
  })));
}

/** Every process below `pid`. */
function descendants(pid) {
  const out = execFileSync('ps', ['-e', '-o', 'pid=,ppid=,comm=']).toString().trim().split('\n').map((l) => l.trim().split(/\s+/));
  const kids = new Map();
  for (const [p, pp, comm] of out) { if (!kids.has(pp)) kids.set(pp, []); kids.get(pp).push({ pid: p, comm }); }
  const found = [];
  const walk = (p) => { for (const k of kids.get(String(p)) ?? []) { found.push(k); walk(k.pid); } };
  walk(pid);
  return found;
}

let xvfb;
let site;
let engines;
let cli;
let base;
const TOKEN = 'e2e-swarm-token-0123456789';

before(async () => {
  if (skip) return;
  xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  await sleep(500);
  site = await startTestSite();
  engines = await startFakeEngines(site);
  cli = spawn(process.execPath, [
    CLI, '--display', DISPLAY, '--port', '0', '--no-perception', '--max-parallel', process.env.E2E_MAX_PARALLEL ?? '3',
    '--engine', 'openai:main', '--agent', 'playwright=openai:pw', '--agent', 'selenium=openai:se', '--agent', 'desktop=openai:desk',
  ], {
    env: { ...process.env, OPENAI_API_KEY: 'test-key', SKYDIVE_OPENAI_BASE_URL: engines.url, SKYDIVE_CHROMEDRIVER: CHROMEDRIVER, SKYDIVE_TOKEN: TOKEN },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errText = '';
  cli.stderr.on('data', (d) => { errText += d; });
  base = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`service did not start: ${errText}`)), 15000);
    cli.stdout.on('data', (d) => {
      out += d;
      const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    cli.on('exit', (code) => reject(new Error(`service exited ${code}: ${errText}`)));
  });
});

after(async () => {
  cli?.kill('SIGTERM');
  await sleep(300);
  await engines?.close();
  await site?.close();
  xvfb?.kill();
});

const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-skydive-token': TOKEN }, body: JSON.stringify(body) });

/** Collect SSE events until `until(event)` is true. */
async function collect(until, timeoutMs = 60000) {
  const res = await fetch(`${base}/events`, { headers: { 'x-skydive-token': TOKEN } });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const events = [];
  let buf = '';
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (Date.now() > deadline) { reader.cancel(); throw new Error(`timed out; got ${events.map((e) => e.type).join(',')}`); }
    const { value, done } = await reader.read();
    if (done) return events;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const type = /^event: (.+)$/m.exec(chunk)?.[1];
      const data = /^data: (.+)$/m.exec(chunk)?.[1];
      if (!type || !data) continue;
      const ev = { type, ...JSON.parse(data) };
      events.push(ev);
      if (until(ev, events)) { reader.cancel(); return events; }
    }
  }
}

test('health lists the providers and the agents with their engines', { skip }, async () => {
  const h = await (await fetch(`${base}/health`)).json();
  assert.equal(h.swarm, true);
  assert.equal(h.engine, 'openai:main');
  const openai = h.providers.find((p) => p.name === 'openai');
  assert.equal(openai.available, true);
  const byKind = Object.fromEntries(h.agents.map((a) => [a.kind, a.engine]));
  assert.equal(byKind.desktop, 'openai:desk');
  assert.equal(byKind.playwright, 'openai:pw');
  assert.equal(byKind.selenium, 'openai:se');
});

test('a swarm run: browser tasks overlap, the desktop task runs, both pages show their text, the report arrives', { skip, timeout: 90000 }, async () => {
  const events = collect((e) => e.type === 'swarm_report');
  const res = await post('/run', { instruction: 'Fill in both browsers and click the desktop', mode: 'swarm' });
  assert.equal(res.status, 202);
  assert.equal((await res.json()).mode, 'swarm');
  const evs = await events;

  const plan = evs.find((e) => e.type === 'swarm_plan');
  assert.deepEqual(plan.tasks.map((t) => t.agent), ['playwright', 'selenium', 'desktop']);
  const span = (id) => ({ start: evs.find((e) => e.type === 'task_start' && e.taskId === id).t, end: evs.find((e) => e.type === 'task_end' && e.taskId === id).t });
  const ends = Object.fromEntries(evs.filter((e) => e.type === 'task_end').map((e) => [e.taskId, e]));
  for (const id of ['web1', 'web2', 'desk']) assert.equal(ends[id].status, 'done', `${id}: ${ends[id].summary}`);
  const a = span('web1');
  const b = span('web2');
  assert.ok(a.start < b.end && b.start < a.end, `browser tasks did not overlap: ${JSON.stringify({ a, b })}`);

  assert.ok(evs.some((e) => e.type === 'action' && e.agent === 'desktop' && e.call.name === 'left_click'));
  assert.deepEqual([...site.shown].sort(), ['alpha', 'beta']);
  assert.equal(evs.at(-1).text, 'All three agents finished.');
  assert.ok(evs.some((e) => e.type === 'plan_delta' && e.agent), 'worker text streamed as plan_delta');
  assert.equal(new Set(engines.requests.map((r) => r.model)).size, 4);
});

test('Stop ends every task of a running swarm and leaves no browser behind', { skip, timeout: 60000 }, async () => {
  const started = new Set();
  const t0 = Date.now();
  // Subscribe after the run starts: the service replays the current run from its first event.
  assert.equal((await post('/run', { instruction: 'Do it again [hang]', mode: 'swarm' })).status, 202);
  const events = collect((e, all) => {
    if (e.type === 'task_start') started.add(e.taskId);
    if (started.size === 3 && !all.stopSent) {
      all.stopSent = true;
      setTimeout(() => post('/stop', {}), 300);
    }
    return e.type === 'swarm_report';
  });
  const evs = await events;
  assert.ok(Date.now() - t0 < 20000);
  const ends = evs.filter((e) => e.type === 'task_end');
  assert.deepEqual(ends.map((e) => e.status).sort(), ['stopped', 'stopped', 'stopped']);
  await sleep(1500);
  const left = descendants(cli.pid).filter((p) => /chrom/i.test(p.comm));
  assert.deepEqual(left, []);
  assert.equal((await (await fetch(`${base}/health`)).json()).running, false);
});
