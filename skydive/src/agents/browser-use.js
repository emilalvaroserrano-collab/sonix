/**
 * The browser-use external agent: runs native/browser_use_bridge.py (browser-use's own Agent with
 * its own LLM client) as a child process and turns its JSON-line events into Skydive events.
 *
 * Protocol: one JSON line on stdin
 *   {task, provider, model, base_url, api_key_env, max_steps, headless, chromium_path}
 * then JSON lines on stdout:
 *   {type:'step', n, goal?, actions?, url?}   progress, emitted as {type:'plan', text}
 *   {type:'done', success, text}               the run's answer
 *   {type:'error', message}                    the run failed
 * The API key never goes on stdin: the bridge reads it from the variable named by api_key_env.
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const BRIDGE = fileURLToPath(new URL('../../native/browser_use_bridge.py', import.meta.url));
const KILL_GRACE_MS = 2000; // SIGTERM, then SIGKILL after this
const EXIT_AFTER_RESULT_MS = 10_000; // a bridge that lingers after its result line is stopped
const STDOUT_DRAIN_MS = 1000; // after exit, wait this long for the last stdout lines
const STDERR_TAIL = 4000;

/**
 * Key variable and default base URL per provider (the base URL is overridable with
 * SKYDIVE_<PROVIDER>_BASE_URL). Claude goes through browser-use's Anthropic class, which takes no
 * base URL; Gemini goes through its Google class, which ignores it.
 */
const PROVIDERS = {
  claude: { keyEnv: 'ANTHROPIC_API_KEY', baseURL: null },
  openai: { keyEnv: 'OPENAI_API_KEY', baseURL: 'https://api.openai.com/v1' },
  grok: { keyEnv: 'XAI_API_KEY', baseURL: 'https://api.x.ai/v1' },
  openrouter: { keyEnv: 'OPENROUTER_API_KEY', baseURL: 'https://openrouter.ai/api/v1' },
  gemini: { keyEnv: 'GEMINI_API_KEY', baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai' },
};

function stepText(msg) {
  const parts = [`Step ${msg.n ?? '?'}`];
  if (msg.goal) parts.push(String(msg.goal));
  if (Array.isArray(msg.actions) && msg.actions.length) parts.push(msg.actions.map(String).join('; '));
  if (msg.url) parts.push(`(${msg.url})`);
  return parts.length > 1 ? `${parts[0]}: ${parts.slice(1).join(' ')}` : parts[0];
}

/**
 * @param {{
 *   goal: string,
 *   engine: import('../types.js').Engine,
 *   env?: Record<string, string|undefined>,
 *   python?: string,
 *   bridge?: string,
 *   emit: (event: object) => void,
 *   signal: AbortSignal,
 *   maxSteps?: number,
 *   headless?: boolean,
 *   chromiumPath?: string,
 *   onSpawn?: (pid: number) => void,
 * }} opts
 * @returns {Promise<{status: 'done'|'failed'|'stopped', summary: string}>}
 */
export function runBrowserUseAgent({
  goal,
  engine,
  env = process.env,
  python = process.env.SKYDIVE_BROWSER_USE_PYTHON ?? 'python3',
  bridge = BRIDGE,
  emit,
  signal,
  maxSteps = 25,
  headless = true,
  chromiumPath = process.env.SKYDIVE_CHROMIUM,
  onSpawn,
}) {
  if (signal?.aborted) return Promise.resolve({ status: 'stopped', summary: 'stopped before start' });
  const spec = PROVIDERS[engine?.provider];
  if (!spec) {
    return Promise.resolve({ status: 'failed', summary: `browser-use: unknown provider "${engine?.provider}"` });
  }
  const payload = {
    task: goal,
    provider: engine.provider,
    model: engine.model,
    base_url: spec.baseURL === null ? null : (env[`SKYDIVE_${engine.provider.toUpperCase()}_BASE_URL`] || spec.baseURL),
    api_key_env: spec.keyEnv,
    max_steps: maxSteps,
    headless,
    chromium_path: chromiumPath ?? null,
  };

  return new Promise((resolve) => {
    let settled = false;
    let stderr = '';
    let result = null; // from a done or error line
    let stopped = false;
    let exit = null;
    let stdoutEnded = false;
    const timers = new Set();
    const later = (fn, ms) => { const t = setTimeout(fn, ms); timers.add(t); return t; };

    const proc = spawn(python, ['-u', bridge], {
      env: { ...env, PYTHONUNBUFFERED: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    function finish(value) {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    }

    function kill() {
      if (exit) return;
      proc.kill('SIGTERM');
      later(() => { if (!exit) proc.kill('SIGKILL'); }, KILL_GRACE_MS);
    }

    function onAbort() {
      stopped = true;
      kill();
    }

    function decide() {
      if (stopped && result?.status !== 'done') return finish({ status: 'stopped', summary: 'stopped by the user' });
      if (result) return finish(result);
      const how = exit.signal ? `signal ${exit.signal}` : `code ${exit.code}`;
      const tail = stderr.trim().slice(-1000);
      finish({ status: 'failed', summary: `browser-use bridge exited (${how}) without a result${tail ? `: ${tail}` : ''}` });
    }

    proc.on('error', (err) => {
      finish({ status: 'failed', summary: `could not start the browser-use bridge (${python}): ${err.message}` });
    });
    if (proc.pid) onSpawn?.(proc.pid);
    signal?.addEventListener('abort', onAbort, { once: true });

    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-STDERR_TAIL); });
    proc.stdin.on('error', () => {}); // EPIPE when the bridge dies first; the exit path reports it
    proc.stdin.end(`${JSON.stringify(payload)}\n`);

    createInterface({ input: proc.stdout })
      .on('line', (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.type === 'step') {
          emit({ type: 'plan', text: stepText(msg) });
        } else if ((msg.type === 'done' || msg.type === 'error') && !result) {
          result = msg.type === 'done'
            ? { status: msg.success === false ? 'failed' : 'done', summary: String(msg.text ?? '') }
            : { status: 'failed', summary: `browser-use: ${msg.message ?? 'unknown error'}` };
          later(kill, EXIT_AFTER_RESULT_MS);
        }
      })
      .on('close', () => {
        stdoutEnded = true;
        if (exit) decide();
      });

    proc.on('exit', (code, sig) => {
      exit = { code, signal: sig };
      // Lines can still be buffered when exit fires; a grandchild holding the pipe must not block us.
      if (stdoutEnded || stopped) decide();
      else later(decide, STDOUT_DRAIN_MS);
    });
  });
}
