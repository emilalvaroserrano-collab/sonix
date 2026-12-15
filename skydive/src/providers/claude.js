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

const image = (png) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } });

/**
 * @param {{client: any, model?: string, maxTokens?: number, system?: string, effort?: string,
 *          fallbacks?: boolean, extraTools?: object[]}} opts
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

  async function send(signal) {
    const params = {
      model,
      max_tokens: maxTokens,
      system,
      tools: [{ type: 'computer_toolset_20260801' }, ...extraTools],
      thinking: { type: 'adaptive', display: 'updates' },
      output_config: { effort },
      messages,
      betas: fallbacks ? [UPDATES_BETA, FALLBACK_BETA] : [UPDATES_BETA],
      ...(fallbacks ? { fallbacks: 'default' } : {}),
    };
    const response = await client.beta.messages.create(params, signal ? { signal } : undefined);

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
    async start(instruction, shot, { signal } = {}) {
      const content = [{ type: 'text', text: instruction }, image(shot.png)];
      if (shot.note) content.push({ type: 'text', text: shot.note });
      messages.push({ role: 'user', content });
      return send(signal);
    },
    async step(results, { signal } = {}) {
      messages.push({ role: 'user', content: results.map(toToolResult) });
      return send(signal);
    },
  };
}
