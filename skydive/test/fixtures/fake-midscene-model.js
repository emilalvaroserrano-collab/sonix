/**
 * A local OpenAI-compatible Chat Completions server that plays a Midscene model.
 *
 * It speaks the wire format Midscene's OpenAI client sends (`POST /v1/chat/completions`, bearer
 * key, JSON or SSE reply) and answers in the text formats Midscene's prompts ask for:
 *   - planning (system prompt "expert to manipulate the UI"): `<planning>`, `<log>`,
 *     `<action-type>`, `<action-param-json>` or `<complete success="...">`;
 *   - insight/assert (`<DATA_DEMAND>` with `StatementIsTruthy`): `<observation>` and `<data-json>`.
 * Read from @midscene/core 1.20.1 (prompt/planning, prompt/insight and their XML parsers).
 */
import http from 'node:http';

/** A planning reply that taps the element inside `bbox` ([x0, y0, x1, y1] in screenshot pixels). */
export const tap = (prompt, bbox, log = `Tap ${prompt}`) =>
  `<planning>${log}</planning>\n<log>${log}</log>\n<action-type>Tap</action-type>\n` +
  `<action-param-json>\n${JSON.stringify({ locate: { prompt, bbox } })}\n</action-param-json>`;

/** A planning reply that types `value` into the element inside `bbox`. */
export const input = (prompt, bbox, value, log = `Type into ${prompt}`) =>
  `<planning>${log}</planning>\n<log>${log}</log>\n<action-type>Input</action-type>\n` +
  `<action-param-json>\n${JSON.stringify({ value, locate: { prompt, bbox } })}\n</action-param-json>`;

/** A planning reply that ends the task. */
export const complete = (message, success = true) =>
  `<planning>The instruction is fulfilled.</planning>\n<complete success="${success}">${message}</complete>`;

const textOf = (content) => (typeof content === 'string'
  ? content
  : (content ?? []).filter((p) => p.type === 'text').map((p) => p.text).join('\n'));

/** What a request asks for: 'plan', 'assert' (with its statement) or 'other'. */
function classifyRequest(body) {
  const system = textOf(body.messages?.find((m) => m.role === 'system')?.content);
  // The user turn is last; the system prompt's own examples also contain DATA_DEMAND blocks.
  const all = (body.messages ?? []).map((m) => textOf(m.content)).join('\n');
  const demand = /<DATA_DEMAND>([\s\S]*?)<\/DATA_DEMAND>/.exec(all.slice(all.lastIndexOf('<DATA_DEMAND>')));
  if (demand && demand[1].includes('StatementIsTruthy')) {
    let statement = '';
    try {
      const text = JSON.parse(demand[1]).StatementIsTruthy ?? '';
      statement = text.replace(/^[\s\S]*whether the following statement is true:\s*/, '');
    } catch { /* leave the statement empty */ }
    return { intent: 'assert', statement };
  }
  if (system.includes('manipulate the UI')) return { intent: 'plan' };
  return { intent: 'other' };
}

/**
 * @param {{
 *   plan?: string[],                       planning replies, in order
 *   judge?: (statement: string) => boolean|Promise<boolean>,  answers assert requests
 *   hang?: boolean,                        never answer (abort tests)
 * }} opts
 * @returns {Promise<{url: string, requests: object[], close: () => Promise<void>}>}
 */
export async function startFakeMidsceneModel({ plan = [], judge = () => true, hang = false } = {}) {
  const queue = [...plan];
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `no route ${req.method} ${req.url}` } }));
      return;
    }
    const body = JSON.parse(raw);
    const kind = classifyRequest(body);
    requests.push({ ...kind, path: req.url, auth: req.headers.authorization, model: body.model, stream: body.stream, body });
    if (hang) return; // keep the socket open until the client goes away or close() runs

    let content;
    if (kind.intent === 'plan') {
      content = queue.shift() ?? complete('The fake model has no more planned steps.', false);
    } else if (kind.intent === 'assert') {
      const truthy = Boolean(await judge(kind.statement));
      content = `<observation>Checked: ${kind.statement}</observation>\n` +
        `<data-json>\n${JSON.stringify({ StatementIsTruthy: truthy })}\n</data-json>`;
    } else {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'the fake Midscene model does not handle this request' } }));
      return;
    }

    const usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 };
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta, finish) => `data: ${JSON.stringify({
        id: 'fake', object: 'chat.completion.chunk', created: 0, model: body.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
      res.write(chunk({ role: 'assistant', content }, null));
      res.write(chunk({}, 'stop'));
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'fake', object: 'chat.completion', created: 0, model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage,
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
