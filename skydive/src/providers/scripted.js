/**
 * Deterministic provider for tests and demos: replays a fixed list of steps.
 * When the script runs out it reports completion. `complete` serves structured-output
 * answers from a queue and throws when the queue is empty (or when the queued item is an Error).
 */

/**
 * @param {import('../types.js').Step[]} steps
 * @param {{completions?: (object|Error)[]}} [opts]
 * @returns {import('../types.js').Provider & {
 *   received: import('../types.js').ToolResult[][],
 *   notes: string[],
 *   instruction?: string,
 *   completeRequests: {system: string, prompt: string, schema: object}[],
 * }}
 */
export function createScriptedProvider(steps, { completions = [] } = {}) {
  const queue = [...steps];
  const answers = [...completions];
  const next = () => queue.shift() ?? { calls: [], text: '', done: true };
  const provider = {
    received: [],
    notes: [],
    completeRequests: [],
    async start(instruction) {
      provider.instruction = instruction;
      return next();
    },
    async step(results, opts) {
      provider.received.push(results);
      if (opts?.note) provider.notes.push(opts.note);
      return next();
    },
    async complete({ system, prompt, schema }) {
      provider.completeRequests.push({ system, prompt, schema });
      if (!answers.length) throw new Error('no scripted completion left');
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return provider;
}
