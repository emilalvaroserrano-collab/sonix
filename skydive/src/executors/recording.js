/**
 * An in-memory executor for tests and dry runs: records every call, never touches the OS.
 */

// 1x1 transparent PNG used when no screenshots are queued.
const BLANK_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * @param {{screen: {width: number, height: number}, shots?: Buffer[], failOn?: Set<string>}} opts
 * @returns {import('../types.js').Executor & {log: import('../types.js').ToolCall[]}}
 */
export function createRecordingExecutor({ screen, shots = [], failOn = new Set() }) {
  const queue = [...shots];
  let last = BLANK_PNG;
  let cursor = [0, 0];
  const log = [];

  const nextShot = () => {
    if (queue.length) last = queue.shift();
    return last;
  };

  return {
    screen,
    log,
    async screenshot() {
      return { png: nextShot(), width: screen.width, height: screen.height };
    },
    async perform(call) {
      log.push(call);
      if (failOn.has(call.name)) throw new Error(`simulated failure of ${call.name}`);
      if (call.input?.coordinate) cursor = call.input.coordinate;
      switch (call.name) {
        case 'screenshot':
        case 'zoom':
          return { png: nextShot() };
        case 'cursor_position':
          return { text: `X=${cursor[0]}, Y=${cursor[1]}` };
        default:
          return { text: 'OK' };
      }
    },
  };
}
