/**
 * Plan engines: run the user's own, unmodified Claude Code or Codex — signed in with their own
 * Claude or ChatGPT plan — and let it act only through Skydive's per-run MCP endpoint.
 *
 * Skydive never reads, stores or forwards plan credentials: the CLI uses the login it already
 * has. API-key variables and the service token are removed from its environment so the plan is
 * what gets used, and the run's MCP secret reaches it only through an environment variable.
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export const PLAN_ENGINES = {
  'claude-plan': { vendor: 'claude', label: 'Claude plan (Claude Code)', command: 'claude' },
  'chatgpt-plan': { vendor: 'codex', label: 'ChatGPT plan (Codex)', command: 'codex' },
};

/** Removed from the CLI's environment: keys would bypass the plan; the token is Skydive's own. */
export const SCRUBBED_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'SKYDIVE_TOKEN'];
const TOKEN_ENV = 'SKYDIVE_MCP_TOKEN';
const STOP_GRACE_MS = 3000;
const KILL_GRACE_MS = 2000;

const RULES = [
  'You control a computer screen only through the skydive tools (screenshot, click, type, key, scroll, wait, and navigate/go_back where offered).',
  'Take a screenshot first, act, then check the result with another screenshot.',
  'The Skydive safety gate may refuse an action; never retry a refused action, and say what you could not do.',
  'Finish with one short sentence saying what you did.',
].join(' ');

/** The absolute path of `command` on PATH, or null. */
export function findPlanCli(command, env = process.env) {
  for (const dir of String(env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* not here */ }
  }
  return null;
}

/** Arguments for one non-interactive run, from each CLI's documented flags. */
export function planArgs(vendor, { goal, url, maxTurns, workdir }) {
  if (vendor === 'claude') {
    const mcpConfig = { mcpServers: { skydive: { type: 'http', url, headers: { 'x-skydive-token': `\${${TOKEN_ENV}}` } } } };
    return [
      '-p', goal,
      '--output-format', 'stream-json', '--verbose',
      '--mcp-config', JSON.stringify(mcpConfig), '--strict-mcp-config',
      '--allowedTools', 'mcp__skydive__*',
      '--permission-mode', 'dontAsk',
      '--max-turns', String(maxTurns),
      '--append-system-prompt', RULES,
    ];
  }
  if (vendor === 'codex') {
    return [
      'exec', '--json', '--skip-git-repo-check', '--ephemeral',
      '--sandbox', 'read-only', '-C', workdir,
      '-c', `mcp_servers.skydive.url=${JSON.stringify(url)}`,
      '-c', `mcp_servers.skydive.bearer_token_env_var="${TOKEN_ENV}"`,
      `${RULES}\n\nTask: ${goal}`,
    ];
  }
  throw new Error(`unknown plan vendor "${vendor}"`);
}

/** Turn one output line into {plan?, error?, summary?, done?, warn?}. */
function readLine(vendor, line) {
  let ev;
  try { ev = JSON.parse(line); } catch { return {}; }
  if (vendor === 'claude') {
    if (ev.type === 'assistant') {
      const text = (ev.message?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
      return text ? { plan: text } : {};
    }
    if (ev.type === 'system' && ev.subtype === 'init') {
      const s = (ev.mcp_servers ?? []).find((m) => m.name === 'skydive');
      return s && s.status !== 'connected' ? { warn: `Claude Code could not connect to Skydive's tools (${s.status})` } : {};
    }
    if (ev.type === 'system' && ev.subtype === 'api_retry') return { warn: `Claude Code is retrying: ${ev.error ?? 'error'}` };
    if (ev.type === 'result') {
      return ev.is_error ? { error: String(ev.result || ev.subtype || 'Claude Code failed') } : { done: true, summary: String(ev.result ?? '') };
    }
    return {};
  }
  if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') return { plan: String(ev.item.text ?? '').trim() };
  if (ev.type === 'turn.failed') return { error: String(ev.error?.message ?? 'Codex failed') };
  if (ev.type === 'error') return { error: String(ev.message ?? 'Codex failed') };
  if (ev.type === 'turn.completed') return { done: true };
  return {};
}

/**
 * Run one goal on a plan engine. Emits run_start, plan, recover, then done | stopped | error.
 * @param {{vendor: 'claude'|'codex', goal: string, mcp: {url: string, secret: string},
 *   emit: (e: object) => void, signal: AbortSignal, maxTurns?: number, env?: object,
 *   command?: string[]}} opts  `command` replaces the CLI (tests); otherwise it is found on PATH.
 * @returns {Promise<{status: 'done'|'stopped'|'failed', summary: string}>}
 */
export async function runPlanAgent({ vendor, goal, mcp, emit: rawEmit, signal, maxTurns = 50, env = process.env, command }) {
  const emit = (e) => rawEmit({ ...e, t: Date.now() });
  const name = vendor === 'claude' ? 'Claude Code' : 'Codex';
  emit({ type: 'run_start', instruction: goal, engine: `${vendor} plan` });
  if (signal.aborted) {
    emit({ type: 'stopped' });
    return { status: 'stopped', summary: '' };
  }
  const bin = command ?? [findPlanCli(vendor, env)];
  if (!bin[0]) {
    const message = `${name} is not installed: install it and sign in with your plan, then try again.`;
    emit({ type: 'error', message });
    return { status: 'failed', summary: message };
  }

  const workdir = mkdtempSync(path.join(os.tmpdir(), 'skydive-plan-'));
  const childEnv = { ...env, [TOKEN_ENV]: mcp.secret };
  for (const key of SCRUBBED_ENV) delete childEnv[key];
  const child = spawn(bin[0], [...bin.slice(1), ...planArgs(vendor, { goal, url: mcp.url, maxTurns, workdir })], {
    cwd: workdir, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'],
  });

  let lastPlan = '';
  let summary = '';
  let error = null;
  let finished = false;
  let stderr = '';
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const r = readLine(vendor, line);
    if (r.plan) { lastPlan = r.plan; emit({ type: 'plan', text: r.plan }); }
    if (r.warn) emit({ type: 'recover', error: r.warn });
    if (r.error) error = r.error;
    if (r.done) { finished = true; summary = r.summary || lastPlan; }
  });

  // Stop: SIGINT ends the CLI's turn; SIGTERM, then SIGKILL, if it lingers.
  const timers = [];
  const onAbort = () => {
    child.kill('SIGINT');
    timers.push(setTimeout(() => child.kill('SIGTERM'), STOP_GRACE_MS));
    timers.push(setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS + KILL_GRACE_MS));
  };
  signal.addEventListener('abort', onAbort, { once: true });

  const code = await new Promise((resolve) => {
    child.on('error', (err) => { error = `${name} could not start: ${err.message}`; resolve(-1); });
    child.on('close', (c) => resolve(c));
  });
  signal.removeEventListener('abort', onAbort);
  for (const t of timers) clearTimeout(t);
  rmSync(workdir, { recursive: true, force: true });

  if (signal.aborted) {
    emit({ type: 'stopped' });
    return { status: 'stopped', summary: lastPlan };
  }
  if (!error && finished && code === 0) {
    emit({ type: 'done' });
    return { status: 'done', summary };
  }
  const message = error
    ?? (stderr.trim().split('\n').filter((l) => !/^WARNING/.test(l)).at(-1) || `${name} exited with code ${code}`);
  emit({ type: 'error', message: `${name}: ${message}` });
  return { status: 'failed', summary: message };
}
