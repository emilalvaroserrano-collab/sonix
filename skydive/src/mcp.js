/**
 * A per-run MCP endpoint (Streamable HTTP, JSON responses) that lets a plan engine — the user's
 * own Claude Code or Codex — act through Skydive. Every tool call goes through the same safety
 * gate, permissions, approvals and events as the agent loop, on that run's executor only.
 *
 * Auth is the run's own secret (`Authorization: Bearer` or `x-skydive-token`); the endpoint
 * exists only while its run does.
 */
import { timingSafeEqual } from 'node:crypto';
import { classify } from './safety.js';

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const DEFAULT_VERSION = '2025-06-18';
const MAX_BODY = 256 * 1024;

const point = { x: { type: 'integer', description: 'Horizontal pixel in the latest screenshot.' }, y: { type: 'integer', description: 'Vertical pixel in the latest screenshot.' } };

/** The tools a run's executor supports; browser executors add navigate and go_back. */
export function mcpToolsFor(executor) {
  const { width, height } = executor.screen;
  const size = `The screen is ${width}x${height} pixels; take a screenshot before acting and use its pixel coordinates.`;
  const tools = [
    { name: 'screenshot', description: `Capture the screen. ${size}`, inputSchema: { type: 'object', properties: {} } },
    {
      name: 'click', description: `Click at a point. ${size}`,
      inputSchema: { type: 'object', properties: { ...point, button: { type: 'string', enum: ['left', 'right', 'double'] } }, required: ['x', 'y'] },
    },
    { name: 'type', description: 'Type text at the keyboard focus.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    {
      name: 'key', description: 'Press a key or chord, such as "Return", "ctrl+s" or "alt+Tab".',
      inputSchema: { type: 'object', properties: { keys: { type: 'string' } }, required: ['keys'] },
    },
    {
      name: 'scroll', description: `Scroll at a point. ${size}`,
      inputSchema: {
        type: 'object',
        properties: { ...point, direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'integer', minimum: 1, maximum: 20 } },
        required: ['x', 'y', 'direction'],
      },
    },
    { name: 'wait', description: 'Wait for the screen to change, in seconds (at most 30).', inputSchema: { type: 'object', properties: { seconds: { type: 'number' } }, required: ['seconds'] } },
  ];
  const names = new Set((executor.tools ?? []).map((t) => t.name));
  if (names.has('navigate')) {
    tools.push({ name: 'navigate', description: 'Open a web page (http or https).', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } });
  }
  if (names.has('go_back')) tools.push({ name: 'go_back', description: 'Go back one page.', inputSchema: { type: 'object', properties: {} } });
  return tools;
}

const CLICKS = { left: 'left_click', right: 'right_click', double: 'double_click' };

/** An MCP tool call as a Skydive ToolCall, or null for an unknown tool. */
function toToolCall(id, name, a = {}) {
  switch (name) {
    case 'screenshot': return { id, name: 'screenshot', input: {} };
    case 'click': return { id, name: CLICKS[a.button ?? 'left'] ?? 'unknown_button', input: { coordinate: [a.x, a.y] } };
    case 'type': return { id, name: 'type', input: { text: a.text } };
    case 'key': return { id, name: 'key', input: { text: a.keys } };
    case 'scroll': return { id, name: 'scroll', input: { coordinate: [a.x, a.y], scroll_direction: a.direction, scroll_amount: a.amount ?? 3 } };
    case 'wait': return { id, name: 'wait', input: { duration: Math.min(Number(a.seconds), 30) } };
    case 'navigate': return { id, name: 'navigate', input: { url: a.url } };
    case 'go_back': return { id, name: 'go_back', input: {} };
    default: return null;
  }
}

const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

/** Wait for a person's answer, bounded by the run's timeout and Stop. */
function awaitApproval(run, call, reason) {
  return new Promise((resolve) => {
    const done = (v) => { clearTimeout(timer); run.signal.removeEventListener('abort', onAbort); resolve(v); };
    const onAbort = () => done({ approved: false, why: 'the run was stopped' });
    const timer = setTimeout(() => done({ approved: false, why: 'approval timed out' }), run.approvalTimeoutMs ?? 60_000);
    run.signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(() => run.requestApproval(call, reason)).then(
      (ok) => done(ok === true ? { approved: true } : { approved: false, why: 'not approved by the user' }),
      (err) => done({ approved: false, why: `approval failed: ${err.message}` }),
    );
  });
}

/** One gated tool call: classify, maybe ask, perform, and report through the run's events. */
async function callTool(run, id, name, args) {
  if (run.signal.aborted) return text('Not executed: the run was stopped.', true);
  const call = toToolCall(id, name, args);
  if (!call || !mcpToolsFor(run.executor).some((t) => t.name === name)) return text(`Unknown tool "${name}".`, true);
  run.emit({ type: 'action', call });
  const finish = (result) => {
    run.emit({ type: 'result', id, isError: Boolean(result.isError), text: result.isError ? result.content[0].text : (result.content[0].type === 'image' ? '[image]' : result.content[0].text) });
    return result;
  };
  const verdict = classify(call, run.executor.screen, run.permissions);
  if (verdict.risk === 'deny') return finish(text(`Denied by the Skydive safety gate: ${verdict.reason}. Do not retry it.`, true));
  if (verdict.risk === 'approve') {
    run.emit({ type: 'approval_request', id, call, reason: verdict.reason });
    const { approved, why } = await awaitApproval(run, call, verdict.reason);
    run.emit({ type: 'approval_result', id, approved });
    if (!approved) return finish(text(`Action ${why} (${verdict.reason}). Do not retry it.`, true));
  }
  if (run.signal.aborted) return finish(text('Not executed: the run was stopped.', true));
  try {
    const out = await run.executor.perform(call, { signal: run.signal });
    if (out?.png) {
      run.emit({ type: 'observe', png: out.png });
      return finish({ content: [{ type: 'image', data: Buffer.from(out.png).toString('base64'), mimeType: 'image/png' }] });
    }
    return finish(text(out?.text ?? 'OK'));
  } catch (err) {
    return finish(text(`Error: ${err.message}`, true));
  }
}

function secretOk(req, secret) {
  const auth = req.headers.authorization;
  const given = auth?.startsWith('Bearer ') ? auth.slice(7) : req.headers['x-skydive-token'] ?? '';
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(secret));
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const reply = (res, status, body, headers = {}) => {
  res.writeHead(status, { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers });
  res.end(body === undefined ? undefined : JSON.stringify(body));
};

/**
 * @param {{lookup: (runId: string) => null | {secret: string, executor: object, emit: Function,
 *   signal: AbortSignal, requestApproval: Function, approvalTimeoutMs?: number, permissions?: object}}} opts
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, runId: string) => Promise<void>}
 */
export function createMcpHandler({ lookup }) {
  let seq = 0;
  return async (req, res, runId) => {
    const run = lookup(runId);
    if (!run || run.signal.aborted) return reply(res, 404, { error: 'no such run' });
    if (!secretOk(req, run.secret)) return reply(res, 401, { error: 'missing or wrong run secret' });
    if (req.method !== 'POST') return reply(res, 405, { error: 'POST only' }, { allow: 'POST' });

    let msg;
    try {
      msg = JSON.parse(await readBody(req));
    } catch (err) {
      if (err.status) return reply(res, err.status, { error: err.message });
      return reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
      return reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
    }
    if (msg.id === undefined || msg.id === null) return reply(res, 202); // a notification
    const ok = (result) => reply(res, 200, { jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => reply(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code, message } });

    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params?.protocolVersion;
        return ok({
          protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : DEFAULT_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'sonix-skydive', version: '1.0.0' },
          instructions: 'Act on the screen only through these tools. Take a screenshot first, act, then check with another screenshot. Risky actions may be refused by the Skydive safety gate; do not retry a refused action.',
        });
      }
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: mcpToolsFor(run.executor) });
      case 'tools/call': {
        const name = msg.params?.name;
        if (typeof name !== 'string') return fail(-32602, 'params.name is required');
        return ok(await callTool(run, `mcp-${++seq}`, name, msg.params?.arguments ?? {}));
      }
      default: return fail(-32601, `Method not found: ${msg.method}`);
    }
  };
}
