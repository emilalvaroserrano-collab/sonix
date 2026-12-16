/**
 * Scripted OpenAI-compatible HTTP server for tests (127.0.0.1, any port).
 *
 * Every request is recorded ({method, path, headers, body}) and answered with the next queued
 * reply: `{json, status?, headers?}` for a JSON body, `{sse: [chunk, ...]}` for a streamed body
 * (each chunk is sent as one `data:` event, then `data: [DONE]`), or `{hang: true}` to never
 * answer. With the queue empty the server answers 500.
 */
import http from 'node:http';

/** A non-streamed chat completion with one choice. */
export function completion({ content = null, tool_calls, finish_reason = 'stop', refusal = null } = {}) {
  const message = { role: 'assistant', content, refusal };
  if (tool_calls) message.tool_calls = tool_calls;
  return { id: 'chatcmpl-1', object: 'chat.completion', choices: [{ index: 0, message, finish_reason }] };
}

/** One tool call in a completion message; `args` is an object (serialized) or a raw string. */
export function toolCall(id, name, args) {
  return { id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } };
}

/** One streamed chunk carrying `delta`, optionally with a finish reason. */
export function chunk(delta, finish_reason = null) {
  return { id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] };
}

export async function startFakeOpenAI() {
  const queue = [];
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      requests.push({ method: req.method, path: req.url, headers: req.headers, body, at: Date.now() });
      const r = queue.shift() ?? { status: 500, json: { error: { message: 'fake server: no scripted reply' } } };
      if (r.hang) return;
      if (r.sse) {
        res.writeHead(200, { 'content-type': 'text/event-stream', ...r.headers });
        for (const c of r.sse) res.write(`data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json', ...r.headers });
      res.end(JSON.stringify(r.json ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    /** Queue one or more replies. */
    reply(...replies) { queue.push(...replies); },
    pending: () => queue.length,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
