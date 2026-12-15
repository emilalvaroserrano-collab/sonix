/**
 * Deterministic provider for tests and demos: replays a fixed list of steps.
 * When the script runs out it reports completion.
 */

/**
 * @param {import('../types.js').Step[]} steps
 * @returns {import('../types.js').Provider & {received: import('../types.js').ToolResult[][], instruction?: string}}
 */
export function createScriptedProvider(steps) {
  const queue = [...steps];
  const next = () => queue.shift() ?? { calls: [], text: '', done: true };
  const provider = {
    received: [],
    async start(instruction) {
      provider.instruction = instruction;
      return next();
    },
    async step(results) {
      provider.received.push(results);
      return next();
    },
  };
  return provider;
}
