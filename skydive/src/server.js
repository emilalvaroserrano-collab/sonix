/**
 * Local control service for Sonix Skydive: HTTP for commands, Server-Sent Events for the
 * live run. Bound to 127.0.0.1; foreign Origins and Hosts are refused (CSRF and DNS
 * rebinding protection), because POST /run makes this machine act.
 */
import http from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { runAgent } from './loop.js';
import { createMcpHandler } from './mcp.js';
import { runPlanAgent } from './agents/plan.js';

const DEFAULT_ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:3000'];
const MAX_BODY = 64 * 1024;
const MAX_INSTRUCTION = 4000;
const MAX_SCREENS = 200;
const MAX_HISTORY = 2000;
const MAX_BUFFERED = 8 * 1024 * 1024; // an SSE client further behind than this is disconnected
const DELTA_FLUSH_MS = 50;
const MODES = new Set(['agent', 'swarm']);

/** Human notes for a running run; every reader gets each note once. */
function createSteerQueue() {
  const notes = [];
  return {
    push: (text) => notes.push(text),
    reader() {
      let taken = 0;
      return () => { const out = notes.slice(taken); taken = notes.length; return out; };
    },
  };
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (c) => {
      if (tooLarge) return; // keep draining so the 413 response can be delivered
      size += c.length;
      if (size > MAX_BODY) {
        tooLarge = true;
        chunks.length = 0;
        reject(new HttpError(413, 'body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return;
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'invalid JSON')); }
    });
    req.on('error', reject);
  });
}

/**
 * @param {{
 *   makeProvider: (opts?: {engine?: import('./types.js').Engine, onDelta?: (text: string) => void}) => import('./types.js').Provider,
 *   resolveEngine?: (text: string|undefined) => import('./types.js').Engine,
 *   runSwarm?: (ctx: {instruction: string, engine?: import('./types.js').Engine, emit: (e: object) => void,
 *     signal: AbortSignal, requestApproval: Function, takeSteer: () => string[], steerReader: () => () => string[],
 *     onDelta: (agent?: string) => (text: string) => void}) => Promise<unknown>,
 *   maxBufferedBytes?: number,
 *   executor: import('./types.js').Executor,
 *   allowedOrigins?: string[],
 *   token?: string,
 *   settings?: {get: () => object, save: (input: object) => object, describe: () => object},
 *   approvalTimeoutMs?: number,
 *   maxSteps?: number,
 *   runOptions?: (ctx: {emit: (e: object) => void, signal: AbortSignal}) => object,
 *   tryFastPath?: (ctx: {instruction: string, emit: (e: object) => void, signal: AbortSignal,
 *                  requestApproval: (call: object, reason: string) => Promise<boolean>})
 *                 => Promise<{handled: boolean, done?: Promise<unknown>}>,
 *   health?: () => object,
 * }} opts
 */
export function createService({
  makeProvider,
  executor,
  allowedOrigins = DEFAULT_ORIGINS,
  token,
  settings,
  approvalTimeoutMs,
  maxSteps,
  runOptions = () => ({}),
  tryFastPath,
  health = () => ({}),
  resolveEngine,
  runSwarm,
  runPlan = runPlanAgent,
  maxBufferedBytes = MAX_BUFFERED,
}) {
  const origins = new Set(allowedOrigins);
  // Live plan-engine runs, by id: each has its own MCP endpoint and secret while it lasts.
  const mcpRuns = new Map();
  const mcpHandler = createMcpHandler({ lookup: (id) => mcpRuns.get(id) ?? null });
  /** Open an MCP endpoint for one plan run (or swarm task); release() closes it. */
  function openMcp(run) {
    const id = randomUUID();
    const secret = randomBytes(24).toString('base64url');
    mcpRuns.set(id, { ...run, secret });
    return { url: `http://127.0.0.1:${server.address().port}/mcp/${id}`, secret, release: () => mcpRuns.delete(id) };
  }
  const clients = new Set();
  const screens = new Map();
  const approvals = new Map();
  let history = [];
  // SSE ids are `${boot}-${seq}` so a reconnecting EventSource (Last-Event-ID) gets only what it
  // missed, and an id from an earlier service instance replays the whole run.
  const boot = randomUUID().slice(0, 8);
  let seq = 0;
  const frame = (ev) => `id: ${boot}-${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
  let active = null; // { runId, controller }
  let allowedHosts = new Set();

  function storeScreen(png) {
    const id = randomUUID();
    screens.set(id, png);
    while (screens.size > MAX_SCREENS) screens.delete(screens.keys().next().value);
    return id;
  }

  function serialize(runId, event) {
    const { png, ...rest } = event;
    const out = { runId, ...rest };
    if (png) out.screenId = storeScreen(png);
    return out;
  }

  function write(text) {
    for (const res of clients) {
      if (res.writableLength > maxBufferedBytes) {
        clients.delete(res);
        res.destroy();
        continue;
      }
      res.write(text);
    }
  }

  function broadcast(event) {
    const ev = { ...event, seq: ++seq };
    // Streaming deltas are live-only: the plan event that follows carries the full text.
    if (ev.type !== 'plan_delta') {
      history.push(ev);
      if (history.length > MAX_HISTORY) history = history.slice(-MAX_HISTORY);
    }
    write(frame(ev));
  }

  /** The sequence number a Last-Event-ID header refers to, or 0 when it is absent or foreign. */
  function resumeAfter(lastEventId) {
    const m = /^([0-9a-f]{8})-(\d+)$/.exec(lastEventId ?? '');
    return m && m[1] === boot ? Number(m[2]) : 0;
  }

  /** Approvals from swarm tasks are keyed `${taskId}/${callId}`, so parallel tasks never collide. */
  function requestApproval(call, _reason, ctx) {
    const key = ctx?.taskId ? `${ctx.taskId}/${call.id}` : call.id;
    return new Promise((resolve) => { approvals.set(key, resolve); });
  }

  function startRun(instruction, { engine, mode: requested = 'agent' } = {}) {
    const runId = randomUUID();
    const controller = new AbortController();
    const steer = createSteerQueue();
    active = { runId, controller, steer };
    history = [];
    approvals.clear();

    // Deltas are coalesced per agent lane and flushed before any other event, so order holds.
    const pendingDeltas = new Map();
    let flushTimer = null;
    const flush = () => {
      clearTimeout(flushTimer);
      flushTimer = null;
      for (const [agent, text] of pendingDeltas) {
        broadcast(serialize(runId, { type: 'plan_delta', text, ...(agent ? { agent } : {}) }));
      }
      pendingDeltas.clear();
    };
    const emit = (e) => { if (pendingDeltas.size) flush(); broadcast(serialize(runId, e)); };
    const onDelta = (agent) => (text) => {
      if (!text || controller.signal.aborted) return;
      pendingDeltas.set(agent ?? '', (pendingDeltas.get(agent ?? '') ?? '') + text);
      flushTimer ??= setTimeout(flush, DELTA_FLUSH_MS);
    };
    // One snapshot per run: a save while it runs applies from the next run.
    const snap = settings?.get();
    if (snap?.runMode === 'no-touch') {
      snap.permissions = Object.fromEntries(Object.entries(snap.permissions).map(([g, v]) => [g, v === 'ask' ? 'unattended' : v]));
    }
    const limits = {
      ...(snap ? { maxSteps: snap.maxSteps, approvalTimeoutMs: snap.approvalTimeoutS * 1000, permissions: snap.permissions } : {}),
    };
    if (!snap && approvalTimeoutMs) limits.approvalTimeoutMs = approvalTimeoutMs;
    if (!snap && maxSteps) limits.maxSteps = maxSteps;
    const ctx = { instruction, emit, signal: controller.signal, requestApproval };

    let decide;
    const mode = new Promise((r) => { decide = r; });
    const go = async () => {
      if (requested === 'swarm') {
        decide('swarm');
        await runSwarm({
          ...ctx, engine, onDelta, takeSteer: steer.reader(), steerReader: () => steer.reader(), openMcp,
          ...(snap ? { settings: snap } : {}),
        });
        return;
      }
      if (tryFastPath) {
        const fast = await tryFastPath({
          ...ctx,
          ...(limits.permissions ? { permissions: limits.permissions } : {}),
          ...(limits.approvalTimeoutMs ? { approvalTimeoutMs: limits.approvalTimeoutMs } : {}),
        });
        if (fast?.handled) {
          decide('fast');
          await fast.done;
          return;
        }
      }
      decide('agent');
      if (engine?.plan) {
        const mcp = openMcp({
          executor, emit, signal: controller.signal, requestApproval,
          approvalTimeoutMs: limits.approvalTimeoutMs, permissions: limits.permissions,
        });
        try {
          await runPlan({ vendor: engine.vendor, goal: instruction, mcp, emit, signal: controller.signal, maxTurns: limits.maxSteps ?? 50 });
        } finally {
          mcp.release();
        }
        return;
      }
      await runAgent({
        instruction,
        provider: makeProvider({ ...(engine ? { engine } : {}), ...(snap ? { effort: snap.effort } : {}), onDelta: onDelta() }),
        executor,
        emit,
        signal: controller.signal,
        requestApproval,
        ...limits,
        takeSteer: steer.reader(),
        ...runOptions({ emit, signal: controller.signal }),
      });
    };
    go()
      .catch((err) => { decide('agent'); emit({ type: 'error', message: err.message, t: Date.now() }); })
      .finally(() => {
        flush();
        for (const resolve of approvals.values()) resolve(false);
        approvals.clear();
        if (active?.runId === runId) active = null;
      });
    return { runId, mode };
  }

  function cors(req, res) {
    const origin = req.headers.origin;
    if (origin === undefined) return;
    if (!origins.has(origin)) throw new HttpError(403, 'origin not allowed');
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }

  function send(res, status, body) {
    if (body === undefined) { res.writeHead(status); res.end(); return; }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  /**
   * The access token the console got from the link the CLI printed. Agent browsers run in fresh
   * profiles and never see it, so a page an agent opens cannot approve, stop, steer or watch.
   */
  function tokenOk(req, url) {
    if (token === undefined) return true;
    const given = req.headers['x-skydive-token'] ?? url.searchParams.get('token') ?? '';
    const a = Buffer.from(String(given));
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async function handle(req, res) {
    if (!allowedHosts.has(req.headers.host)) throw new HttpError(403, 'host not allowed');
    cors(req, res);
    const url = new URL(req.url, 'http://localhost');
    // A plan run's own endpoint: authorised by that run's secret, not the console token.
    const mcpMatch = /^\/mcp\/([\w-]+)$/.exec(url.pathname);
    if (mcpMatch) return mcpHandler(req, res, mcpMatch[1]);
    const route = `${req.method} ${url.pathname}`;

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'content-type, x-skydive-token');
      res.setHeader('Access-Control-Max-Age', '600');
      return send(res, 204);
    }
    if (route === 'GET /health') {
      return send(res, 200, {
        ok: true, running: Boolean(active), screen: executor.screen, sseClients: clients.size,
        swarm: Boolean(runSwarm), tokenOk: tokenOk(req, url), ...health(),
      });
    }
    if (!tokenOk(req, url)) {
      throw new HttpError(401, 'missing or wrong access token: open the console link the Skydive service printed at start');
    }
    if (route === 'GET /events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': connected\n\n');
      const after = resumeAfter(req.headers['last-event-id']);
      for (const ev of history) if (ev.seq > after) res.write(frame(ev));
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return undefined;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/screen/')) {
      const png = screens.get(url.pathname.slice('/screen/'.length));
      if (!png) return send(res, 404, { error: 'unknown screen' });
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=3600' });
      return res.end(png);
    }
    if (route === 'POST /run') {
      const body = await readJson(req);
      const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
      if (!instruction) throw new HttpError(400, 'instruction is required');
      if (instruction.length > MAX_INSTRUCTION) throw new HttpError(400, `instruction exceeds ${MAX_INSTRUCTION} characters`);
      const mode = body.mode ?? 'agent';
      if (!MODES.has(mode)) throw new HttpError(400, `mode must be one of ${[...MODES].join(', ')}`);
      if (mode === 'swarm' && !runSwarm) throw new HttpError(400, 'swarm mode is not available on this service');
      if (body.engine !== undefined && typeof body.engine !== 'string') throw new HttpError(400, 'engine must be a string');
      let engine;
      if (resolveEngine) {
        try {
          engine = resolveEngine(body.engine?.trim() || undefined);
        } catch (err) {
          if (err.name === 'EngineError') throw new HttpError(400, err.message);
          throw err;
        }
      }
      if (active) throw new HttpError(409, 'a run is already active');
      const run = startRun(instruction, { engine, mode });
      // Answer once we know whether the local fast path took it (one screenshot + OCR at most).
      return send(res, 202, { runId: run.runId, mode: await run.mode });
    }
    if (route === 'POST /approve') {
      const body = await readJson(req);
      const resolve = approvals.get(body.approvalId);
      if (!resolve) return send(res, 404, { error: 'unknown approval' });
      approvals.delete(body.approvalId);
      resolve(body.approved === true);
      return send(res, 204);
    }
    if (route === 'POST /steer') {
      const body = await readJson(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) throw new HttpError(400, 'text is required');
      if (text.length > MAX_INSTRUCTION) throw new HttpError(400, `text exceeds ${MAX_INSTRUCTION} characters`);
      if (!active) throw new HttpError(409, 'no run is active');
      active.steer.push(text);
      return send(res, 202, { queued: true });
    }
    if (settings && route === 'GET /settings') return send(res, 200, settings.describe());
    if (settings && route === 'PUT /settings') {
      const body = await readJson(req);
      if (!body || typeof body.settings !== 'object' || body.settings === null) throw new HttpError(400, 'send {"settings": {...}}');
      try {
        settings.save(body.settings);
      } catch (err) {
        if (err.name === 'SettingsError') return send(res, 400, { error: err.message, field: err.field });
        return send(res, 500, { error: err.message });
      }
      return send(res, 200, settings.describe());
    }
    if (route === 'POST /stop') {
      await readJson(req);
      active?.controller.abort();
      return send(res, 204);
    }
    return send(res, 404, { error: 'not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (res.headersSent) { res.destroy(); return; }
      send(res, err.status ?? 500, { error: err.status ? err.message : 'internal error' });
      if (!err.status) console.error('[skydive] request failed:', err);
    });
  });

  return {
    address: () => server.address(),
    listen(port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          const actual = server.address().port;
          allowedHosts = new Set([`127.0.0.1:${actual}`, `localhost:${actual}`]);
          resolve({ port: actual });
        });
      });
    },
    close() {
      active?.controller.abort();
      for (const res of clients) res.end();
      clients.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
