/**
 * Node client for native/xinject.py, the persistent XTEST input injector.
 * Requests are JSON lines; responses are matched by id. One process per display.
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../native/xinject.py', import.meta.url));
const READY_TIMEOUT_MS = 5000;
const REQUEST_TIMEOUT_MS = 330_000; // longer than the longest hold_key/wait (300 s)

/**
 * @param {{display: string, python?: string}} opts
 * @returns {Promise<{request(op: string, args?: object): Promise<any>, close(): void}>}
 */
export function startInjector({ display, python = 'python3' }) {
  const proc = spawn(python, ['-u', SCRIPT], {
    env: { ...process.env, DISPLAY: display },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  let closed = false;

  proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });

  const failAll = (err) => {
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(err); }
    pending.clear();
  };

  return new Promise((resolve, reject) => {
    const readyTimer = setTimeout(() => {
      proc.kill();
      reject(new Error(`xinject did not start: ${stderr.trim() || 'timeout'}`));
    }, READY_TIMEOUT_MS);

    proc.on('error', (err) => { clearTimeout(readyTimer); reject(err); });
    proc.on('exit', (code) => {
      closed = true;
      clearTimeout(readyTimer);
      const err = new Error(`xinject exited (${code}): ${stderr.trim()}`);
      failAll(err);
      reject(err);
    });

    createInterface({ input: proc.stdout }).on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id === 0) {
        clearTimeout(readyTimer);
        if (!msg.ok) { reject(new Error(`xinject: ${msg.error}`)); return; }
        resolve({ request, close });
        return;
      }
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) { delete msg.id; delete msg.ok; entry.resolve(msg); } else entry.reject(new Error(msg.error));
    });
  });

  function request(op, args = {}) {
    if (closed) return Promise.reject(new Error('xinject is not running'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`xinject ${op} timed out`));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      proc.stdin.write(`${JSON.stringify({ id, op, ...args })}\n`);
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    proc.stdin.end();
    proc.kill();
  }
}
