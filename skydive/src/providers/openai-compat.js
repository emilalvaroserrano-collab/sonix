/**
 * OpenAI-compatible provider (OpenAI, Grok, OpenRouter, Gemini): Chat Completions with the
 * computer toolset as one `computer` function.
 *
 * Owns the conversation. History is append-only except for context compression, which replaces
 * the oldest screenshots with a placeholder in chunks so the cached prefix stays stable between
 * compressions. Every tool call gets exactly one `role:'tool'` message in the next turn.
 */
import { ProviderRefusalError, DEFAULT_SYSTEM } from './claude.js';
import { computerFunction, toFunction, fromComputerArgs } from './computer-schema.js';

export class ProviderHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ProviderHttpError';
    this.status = status;
  }
}

const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const BACKOFF_MS = [500, 1000, 2000];
const RETRY_AFTER_MAX_S = 30;
const EFFORTS = ['low', 'medium', 'high'];
const INVALID_ARGS = 'invalid_arguments';
const IMAGE_REMOVED = '[earlier screenshot removed to save context]';

const abortError = (signal) => signal?.reason instanceof Error && signal.reason.name === 'AbortError'
  ? signal.reason
  : new DOMException('The operation was aborted.', 'AbortError');

/** Resolve after `ms`, or reject as soon as `signal` aborts. */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError(signal)); return; }
    const onAbort = () => { clearTimeout(timer); reject(abortError(signal)); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function retryAfterMs(res) {
  const h = res.headers.get('retry-after');
  const v = h === null || h.trim() === '' ? NaN : Number(h);
  return Number.isFinite(v) && v >= 0 && v < RETRY_AFTER_MAX_S ? v * 1000 : null;
}

async function errorDetail(res) {
  const text = await res.text().catch(() => '');
  try {
    const j = JSON.parse(text);
    const e = Array.isArray(j) ? j[0]?.error : j.error;
    return (typeof e === 'string' ? e : e?.message) ?? j.message ?? text;
  } catch {
    return text || res.statusText;
  }
}

const imagePart = (png) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } });

/**
 * @param {{baseURL: string, apiKey: string, model: string, headers?: Record<string, string>,
 *          strict?: boolean, reasoningEffort?: boolean, effort?: string, system?: string,
 *          tools?: import('../types.js').ToolSpec[], maxImages?: number, stream?: boolean,
 *          onDelta?: (text: string) => void, fetchImpl?: typeof fetch, retries?: number}} opts
 * @returns {import('../types.js').Provider}
 */
export function createOpenAICompatProvider({
  baseURL,
  apiKey,
  model,
  headers = {},
  strict = false,
  reasoningEffort = false,
  effort = 'medium',
  system = DEFAULT_SYSTEM,
  tools = [],
  maxImages = 3,
  stream = true,
  onDelta,
  fetchImpl = fetch,
  retries = 3,
}) {
  const url = `${baseURL.replace(/\/+$/, '')}/chat/completions`;
  const functions = [computerFunction({ strict }), ...tools.map((t) => toFunction(t, { strict }))];
  const messages = system ? [{ role: 'system', content: system }] : [];
  let lastCalls = [];
  /** Tool call ids whose arguments were not valid JSON, with the parse error. */
  const invalid = new Map();

  async function post(body, signal) {
    const init = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: body.stream ? 'text/event-stream' : 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...headers,
      },
      body: JSON.stringify(body),
      signal,
    };
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(url, init);
      } catch (err) {
        if (signal?.aborted) throw abortError(signal);
        if (attempt >= retries) throw err;
        await sleep(BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length) - 1], signal);
        continue;
      }
      if (res.ok) return res;
      if (RETRY_STATUS.has(res.status) && attempt < retries) {
        const wait = retryAfterMs(res) ?? BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length) - 1];
        await res.body?.cancel().catch(() => {});
        await sleep(wait, signal);
        continue;
      }
      throw new ProviderHttpError(res.status, `${model}: HTTP ${res.status}: ${await errorDetail(res)}`);
    }
  }

  /** Read an SSE body into the shape of a non-streamed choice. */
  async function readStream(res) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let content = '';
    let refusal = '';
    let finish = null;
    const calls = [];
    const handle = (data) => {
      const c = JSON.parse(data);
      if (c.error) throw new Error(`${model}: ${c.error.message ?? JSON.stringify(c.error)}`);
      const choice = c.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) finish = choice.finish_reason;
      const d = choice.delta ?? {};
      if (typeof d.content === 'string' && d.content) {
        content += d.content;
        onDelta?.(d.content);
      }
      if (typeof d.refusal === 'string') refusal += d.refusal;
      (d.tool_calls ?? []).forEach((tc, i) => {
        const at = tc.index ?? i;
        const acc = (calls[at] ??= { id: undefined, type: 'function', function: { name: '', arguments: '' } });
        if (tc.id) acc.id = tc.id;
        if (tc.function?.name) acc.function.name = tc.function.name;
        if (tc.function?.arguments) acc.function.arguments += tc.function.arguments;
        // Provider metadata such as Gemini's extra_content.google.thought_signature must be echoed back.
        for (const [k, v] of Object.entries(tc)) if (!['index', 'id', 'type', 'function'].includes(k)) acc[k] = v;
      });
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') { await reader.cancel().catch(() => {}); return done_(); }
        if (data) handle(data);
      }
    }
    return done_();
    function done_() {
      const toolCalls = calls.filter(Boolean);
      return {
        message: { role: 'assistant', content: content || null, refusal: refusal || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
        finish_reason: finish,
      };
    }
  }

  /** Replace the oldest screenshots once more than maxImages + 2 are in history. */
  function compress() {
    const parts = [];
    for (const m of messages) {
      if (!Array.isArray(m.content)) continue;
      m.content.forEach((p, i) => { if (p.type === 'image_url') parts.push([m.content, i]); });
    }
    if (parts.length <= maxImages + 2) return;
    for (const [content, i] of parts.slice(0, parts.length - maxImages)) content[i] = { type: 'text', text: IMAGE_REMOVED };
  }

  function toCalls(toolCalls) {
    return toolCalls.map((tc, n) => {
      const id = tc.id || `call_${messages.length}_${n}`;
      tc.id = id;
      const name = tc.function?.name;
      let args;
      try {
        args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments are not an object');
      } catch (err) {
        invalid.set(id, err.message);
        return { id, name: INVALID_ARGS, input: { function: name, arguments: tc.function?.arguments ?? '' } };
      }
      return name === 'computer' ? { id, ...fromComputerArgs(args) } : { id, name, input: args };
    });
  }

  async function send(signal) {
    compress();
    const body = { model, messages, tools: functions, parallel_tool_calls: true, stream };
    if (reasoningEffort) body.reasoning_effort = effort;
    const res = await post(body, signal);
    const choice = stream ? await readStream(res) : (await res.json()).choices?.[0];
    if (!choice?.message) throw new Error(`${model}: response has no message`);
    const { message, finish_reason: finish } = choice;
    if (message.refusal) throw new ProviderRefusalError({ type: 'refusal', category: null, explanation: message.refusal });

    const toolCalls = message.tool_calls ?? [];
    const calls = toCalls(toolCalls);
    const assistant = { role: 'assistant', content: message.content ?? null };
    // Unknown fields (e.g. Gemini's extra_content thought signature) are kept verbatim; index is a stream detail.
    if (toolCalls.length) {
      assistant.tool_calls = toolCalls.map(({ index: _index, ...tc }) => ({
        ...tc, id: tc.id, type: 'function', function: { name: tc.function?.name, arguments: tc.function?.arguments ?? '' },
      }));
    }
    messages.push(assistant);
    lastCalls = calls;

    const text = (typeof message.content === 'string' ? message.content : '').trim();
    if (!calls.length && finish === 'length') throw new Error(`${model}: output hit the length limit before finishing`);
    if (!calls.length && finish === 'content_filter') throw new Error(`${model}: output was blocked by the provider's content filter`);
    return { calls, text, done: calls.length === 0 };
  }

  function toolMessage(r) {
    let content;
    if (invalid.has(r.id)) content = `Error: invalid JSON arguments (${invalid.get(r.id)}). Call the function again with valid JSON.`;
    else if (r.isError) content = /^error\b/i.test(r.text ?? '') ? r.text : `Error: ${r.text ?? 'the action failed'}`;
    else if (r.png) content = '[screenshot attached below]';
    else content = r.text ?? 'OK';
    return { role: 'tool', tool_call_id: r.id, content };
  }

  return {
    async start(instruction, shot, { signal, note } = {}) {
      const content = [{ type: 'text', text: instruction }, imagePart(shot.png)];
      if (shot.note) content.push({ type: 'text', text: shot.note });
      if (note) content.push({ type: 'text', text: note });
      messages.push({ role: 'user', content });
      return send(signal);
    },

    async step(results, { signal, note } = {}) {
      const byId = new Map(results.map((r) => [r.id, r]));
      const ordered = [...results, ...lastCalls.filter((c) => !byId.has(c.id)).map((c) => ({ id: c.id, isError: true, text: 'Error: not executed.' }))];
      for (const r of ordered) messages.push(toolMessage(r));
      for (const r of ordered) invalid.delete(r.id);
      const extra = [];
      for (const r of ordered) {
        if (r.isError || !r.png) continue;
        extra.push(imagePart(r.png));
        if (r.extraText) extra.push({ type: 'text', text: r.extraText });
      }
      if (note) extra.push({ type: 'text', text: note });
      if (extra.length) messages.push({ role: 'user', content: extra });
      return send(signal);
    },

    async complete({ system: sys, prompt, schema, signal }) {
      const body = {
        model,
        messages: [...(sys ? [{ role: 'system', content: sys }] : []), { role: 'user', content: prompt }],
        response_format: { type: 'json_schema', json_schema: { name: 'result', schema, strict: true } },
        stream: false,
      };
      if (reasoningEffort) body.reasoning_effort = effort;
      const res = await post(body, signal);
      const message = (await res.json()).choices?.[0]?.message;
      if (message?.refusal) throw new ProviderRefusalError({ type: 'refusal', category: null, explanation: message.refusal });
      if (typeof message?.content !== 'string') throw new Error(`${model}: structured response has no content`);
      return JSON.parse(message.content);
    },

    escalate() {
      if (!reasoningEffort) return null;
      const i = EFFORTS.indexOf(effort);
      if (i < 0 || i === EFFORTS.length - 1) return null;
      effort = EFFORTS[i + 1];
      return effort;
    },
  };
}
