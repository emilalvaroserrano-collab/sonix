/**
 * Local control service for Sonix Skydive: HTTP for commands, Server-Sent Events for the
 * live run. Bound to 127.0.0.1; foreign Origins and Hosts are refused (CSRF and DNS
 * rebinding protection), because POST /run makes this machine act.
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { runAgent } from './loop.js';

const DEFAULT_ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:3000'];
const MAX_BODY = 64 * 1024;
const MAX_INSTRUCTION = 4000;
const MAX_SCREENS = 200;
const MAX_HISTORY = 2000;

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
 *   makeProvider: () => import('./types.js').Provider,
 *   executor: import('./types.js').Executor,
 *   allowedOrigins?: string[],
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
  approvalTimeoutMs,
  maxSteps,
  runOptions = () => ({}),
  tryFastPath,
  health = () => ({}),
}) {
  const origins = new Set(allowedOrigins);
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

  function broadcast(event) {
    const ev = { ...event, seq: ++seq };
    history.push(ev);
    if (history.length > MAX_HISTORY) history = history.slice(-MAX_HISTORY);
    const text = frame(ev);
    for (const res of clients) res.write(text);
  }

  /** The sequence number a Last-Event-ID header refers to, or 0 when it is absent or foreign. */
  function resumeAfter(lastEventId) {
    const m = /^([0-9a-f]{8})-(\d+)$/.exec(lastEventId ?? '');
    return m && m[1] === boot ? Number(m[2]) : 0;
  }

  function requestApproval(call) {
    return new Promise((resolve) => { approvals.set(call.id, resolve); });
  }

  function startRun(instruction) {
    const runId = randomUUID();
    const controller = new AbortController();
    active = { runId, controller };
    history = [];
    approvals.clear();
    const emit = (e) => broadcast(serialize(runId, e));
    const ctx = { instruction, emit, signal: controller.signal, requestApproval };

    let decide;
    const mode = new Promise((r) => { decide = r; });
    const go = async () => {
      if (tryFastPath) {
        const fast = await tryFastPath(ctx);
        if (fast?.handled) {
          decide('fast');
          await fast.done;
          return;
        }
      }
      decide('agent');
      await runAgent({
        instruction,
        provider: makeProvider(),
        executor,
        emit,
        signal: controller.signal,
        requestApproval,
        ...(approvalTimeoutMs ? { approvalTimeoutMs } : {}),
        ...(maxSteps ? { maxSteps } : {}),
        ...runOptions({ emit, signal: controller.signal }),
      });
    };
    go()
      .catch((err) => { decide('agent'); emit({ type: 'error', message: err.message, t: Date.now() }); })
      .finally(() => {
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

  async function handle(req, res) {
    if (!allowedHosts.has(req.headers.host)) throw new HttpError(403, 'host not allowed');
    cors(req, res);
    const url = new URL(req.url, 'http://localhost');
    const route = `${req.method} ${url.pathname}`;

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'content-type');
      res.setHeader('Access-Control-Max-Age', '600');
      return send(res, 204);
    }
    if (route === 'GET /health') {
      return send(res, 200, { ok: true, running: Boolean(active), screen: executor.screen, ...health() });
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
      if (active) throw new HttpError(409, 'a run is already active');
      const run = startRun(instruction);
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
