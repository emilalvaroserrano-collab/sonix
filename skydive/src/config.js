/**
 * Engine and swarm configuration: an optional JSON file, overridden by command-line flags.
 *
 *   {"engine": "auto", "maxParallel": 3, "allowBrowserUse": false,
 *    "agents": {"desktop": {"engine": "claude"}, "playwright": {"engine": "openai:gpt-5"}}}
 */
import { readFileSync } from 'node:fs';
import { AGENT_KINDS, MAX_TASKS } from './swarm.js';

export class ConfigError extends Error {
  constructor(message) { super(message); this.name = 'ConfigError'; }
}

function checkKind(kind) {
  if (!AGENT_KINDS.includes(kind)) throw new ConfigError(`unknown agent "${kind}"; expected one of ${AGENT_KINDS.join(', ')}`);
}

function parseParallel(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_TASKS) throw new ConfigError(`max-parallel must be an integer from 1 to ${MAX_TASKS}`);
  return n;
}

/**
 * @param {{config?: string, engine?: string, agent?: string[], maxParallel?: string|number,
 *          allowBrowserUse?: boolean, readFile?: (path: string) => string}} opts
 * @returns {{engine: string, agents: Record<string, {engine: string}>, maxParallel: number, allowBrowserUse: boolean}}
 */
export function loadConfig({ config, engine, agent = [], maxParallel, allowBrowserUse, readFile = (p) => readFileSync(p, 'utf8') } = {}) {
  let file = {};
  if (config) {
    let text;
    try { text = readFile(config); } catch (err) { throw new ConfigError(`cannot read ${config}: ${err.message}`); }
    try { file = JSON.parse(text); } catch { throw new ConfigError(`${config}: invalid JSON`); }
    if (!file || typeof file !== 'object' || Array.isArray(file)) throw new ConfigError(`${config}: expected a JSON object`);
  }
  const agents = {};
  for (const [kind, value] of Object.entries(file.agents ?? {})) {
    checkKind(kind);
    if (typeof value?.engine !== 'string' || !value.engine.trim()) throw new ConfigError(`${config}: agents.${kind}.engine must be a string`);
    agents[kind] = { engine: value.engine.trim() };
  }
  for (const pair of agent) {
    const i = pair.indexOf('=');
    if (i <= 0 || i === pair.length - 1) throw new ConfigError(`--agent expects kind=engine, got "${pair}"`);
    const kind = pair.slice(0, i).trim();
    checkKind(kind);
    agents[kind] = { engine: pair.slice(i + 1).trim() };
  }
  const engineText = (engine ?? file.engine ?? 'auto');
  if (typeof engineText !== 'string') throw new ConfigError('engine must be a string');
  return {
    engine: engineText.trim() || 'auto',
    agents,
    maxParallel: parseParallel(maxParallel ?? file.maxParallel ?? 3),
    allowBrowserUse: Boolean(allowBrowserUse || file.allowBrowserUse === true),
  };
}
