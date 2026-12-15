/**
 * Claude provider: drives the Messages API with the computer toolset.
 *
 * Owns the conversation. Assistant content (thinking blocks included) is appended
 * unmodified; every tool_use gets exactly one tool_result in the next user turn,
 * and results for computer members echo `toolset_name: "computer"`.
 */
import { KNOWN_TOOLS } from '../safety.js';

export const DEFAULT_MODEL = 'claude-opus-5-5';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
// Text the model writes between tool calls comes back as `thinking` blocks, empty unless display is "updates".
const UPDATES_BETA = 'thinking-display-updates-2026-08-18';
const INTERRUPTED = 'This part of the response was interrupted before it finished.';

export const DEFAULT_SYSTEM = [
  'You are Sonix Skydive, an agent operating a Linux desktop through the computer tools.',
  'Work in a closed loop: observe the screen, decide the next best action, act, then verify the',
  'result with a screenshot before moving on. Prefer keyboard shortcuts when they are reliable.',
  'If an action fails or the screen is not what you expected, adapt and try another approach.',
  'Some actions need human approval; if one is not approved, do not retry it - find another way',
  'or explain what you need. When the objective is complete, reply with a short summary and no',
  'tool calls.',
].join(' ');

export class ProviderRefusalError extends Error {
  constructor(details) {
    super(`model declined the request${details?.category ? ` (${details.category})` : ''}${details?.explanation ? `: ${details.explanation}` : ''}`);
    this.name = 'ProviderRefusalError';
    this.details = details;
  }
}

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Top-level automatic prefix caching: the breakpoint moves to the last cacheable block each turn.
const CACHE = { type: 'ephemeral' };

const image = (png) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } });

/**
 * @param {{client: any, model?: string, maxTokens?: number, system?: string, effort?: string,
 *          fallbacks?: boolean, extraTools?: object[], onDelta?: (text: string) => void}} opts
 *   With `onDelta`, turns are streamed and narration deltas (text and progress-update thinking)
 *   are passed to it as they arrive.
 * @returns {import('../types.js').Provider}
 */
export function createClaudeProvider({
  client,
  model = DEFAULT_MODEL,
  maxTokens = 16000,
  system = DEFAULT_SYSTEM,
  effort = 'high',
  fallbacks = true,
  extraTools = [],
  onDelta,
}) {
  const messages = [];
  let lastCalls = [];

  function toToolResult(r) {
    const call = lastCalls.find((c) => c.id === r.id);
    const block = { type: 'tool_result', tool_use_id: r.id };
    if (!call || KNOWN_TOOLS.has(call.name)) block.toolset_name = 'computer';
    if (r.isError) {
      block.content = r.text ?? 'Error';
      block.is_error = true;
    } else if (r.png) {
      block.content = [image(r.png)];
      if (r.extraText) block.content.push({ type: 'text', text: r.extraText });
    } else {
      block.content = [{ type: 'text', text: r.text ?? 'OK' }];
    }
    return block;
  }

  /** One request: streamed when there is a delta listener and the client can stream. */
  async function request(params, signal) {
    const opts = signal ? { signal } : undefined;
    if (!onDelta || typeof client.beta.messages.stream !== 'function') {
      return client.beta.messages.create(params, opts);
    }
    const stream = client.beta.messages.stream(params, opts);
    stream.on('text', (delta) => { if (delta) onDelta(delta); });
    stream.on('thinking', (delta) => { if (delta && delta.trim() && delta.trim() !== INTERRUPTED) onDelta(delta); });
    return stream.finalMessage();
  }

  async function send(signal) {
    const params = {
      model,
      max_tokens: maxTokens,
      system,
      tools: [{ type: 'computer_toolset_20260801' }, ...extraTools],
      thinking: { type: 'adaptive', display: 'updates' },
      output_config: { effort },
      cache_control: CACHE,
      messages,
      betas: fallbacks ? [UPDATES_BETA, FALLBACK_BETA] : [UPDATES_BETA],
      ...(fallbacks ? { fallbacks: 'default' } : {}),
    };
    const response = await request(params, signal);

    if (response.stop_reason === 'refusal') throw new ProviderRefusalError(response.stop_details);

    const content = response.content ?? [];
    messages.push({ role: 'assistant', content });
    const calls = content
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({ id: b.id, name: b.name, input: b.input ?? {} }));
    const text = content
      .map((b) => (b.type === 'text' ? b.text : b.type === 'thinking' ? b.thinking : ''))
      .filter((t) => t && t.trim() && t.trim() !== INTERRUPTED)
      .join('\n').trim();
    lastCalls = calls;

    if (!calls.length && response.stop_reason === 'max_tokens') {
      throw new Error('model output hit max_tokens before finishing');
    }
    return { calls, text, done: calls.length === 0 };
  }

  return {
    async start(instruction, shot, { signal, note } = {}) {
      const content = [{ type: 'text', text: instruction }, image(shot.png)];
      if (shot.note) content.push({ type: 'text', text: shot.note });
      if (note) content.push({ type: 'text', text: note });
      messages.push({ role: 'user', content });
      return send(signal);
    },
    async step(results, { signal, note } = {}) {
      const content = results.map(toToolResult);
      if (note) content.push({ type: 'text', text: note });
      messages.push({ role: 'user', content });
      return send(signal);
    },
    /** One structured-output call outside the conversation; the conversation is not touched. */
    async complete({ system: sys, prompt, schema, signal }) {
      const response = await client.beta.messages.create({
        model,
        max_tokens: maxTokens,
        ...(sys ? { system: sys } : {}),
        output_config: { effort, format: { type: 'json_schema', schema } },
        cache_control: CACHE,
        messages: [{ role: 'user', content: prompt }],
        ...(fallbacks ? { betas: [FALLBACK_BETA], fallbacks: 'default' } : {}),
      }, signal ? { signal } : undefined);
      if (response.stop_reason === 'refusal') throw new ProviderRefusalError(response.stop_details);
      if (response.stop_reason === 'max_tokens') throw new Error('structured output hit max_tokens before finishing');
      const text = (response.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
      return JSON.parse(text);
    },
    /** Raise effort one level for later turns (one cache miss); null at the top. */
    escalate() {
      const i = EFFORT_LEVELS.indexOf(effort);
      if (i < 0 || i === EFFORT_LEVELS.length - 1) return null;
      effort = EFFORT_LEVELS[i + 1];
      return effort;
    },
  };
}
