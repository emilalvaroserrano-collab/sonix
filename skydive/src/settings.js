/**
 * Settings the user can change while the service runs: engines, agents, limits and permissions.
 *
 * Layers, lowest first: DEFAULT_SETTINGS, `base` (the --config file), the saved settings file,
 * then command-line `flags`, which lock their field. Every run takes a snapshot with get(), so a
 * save applies from the next run and never changes a run in progress.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROVIDERS } from './providers/registry.js';
import { PLAN_ENGINES } from './agents/plan.js';
import { AGENT_KINDS, MAX_TASKS } from './swarm.js';
import { LOCKED_RULES, PERMISSION_GROUPS } from './safety.js';

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const PERMISSION_VALUES = ['allow', 'ask', 'block'];
/** attended: agents may ask you. no-touch: nothing waits for a person, so Ask is refused at once. */
export const RUN_MODES = ['attended', 'no-touch'];
export const LIMITS = { maxParallel: [1, MAX_TASKS], maxSteps: [1, 200], approvalTimeoutS: [10, 600] };
const TOP_LEVEL = ['engine', 'agents', 'maxParallel', 'maxSteps', 'effort', 'approvalTimeoutS', 'permissions', 'runMode'];
const MODEL_RE = /^[\w.\-/@:]{1,200}$/;

export const DEFAULT_SETTINGS = deepFreeze({
  engine: 'auto',
  agents: Object.fromEntries(AGENT_KINDS.map((k) => [k, { enabled: k !== 'browser_use', engine: null }])),
  maxParallel: 3,
  maxSteps: 50,
  effort: 'high',
  approvalTimeoutS: 60,
  runMode: 'attended',
  permissions: Object.fromEntries(PERMISSION_GROUPS.map((g) => [g.id, 'ask'])),
});

export class SettingsError extends Error {
  /** @param {string} field  dotted path of the offending setting */
  constructor(field, message) {
    super(`${field}: ${message}`);
    this.name = 'SettingsError';
    this.field = field;
  }
}

/** Where the settings file lives: $SKYDIVE_SETTINGS, else $XDG_CONFIG_HOME, else ~/.config. */
export function settingsPath(env = process.env) {
  if (env.SKYDIVE_SETTINGS) return env.SKYDIVE_SETTINGS;
  const config = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config');
  return path.join(config, 'sonix-skydive', 'settings.json');
}

function deepFreeze(o) {
  for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Merge `over` onto `under`, one level into agents (and each agent) and permissions. */
function merge(under, over) {
  const out = { ...structuredClone(under), ...over };
  if (isObject(under.agents) && isObject(over.agents)) {
    out.agents = structuredClone(under.agents);
    for (const [k, v] of Object.entries(over.agents)) out.agents[k] = isObject(v) && isObject(out.agents[k]) ? { ...out.agents[k], ...v } : v;
  }
  if (isObject(under.permissions) && isObject(over.permissions)) out.permissions = { ...under.permissions, ...over.permissions };
  return out;
}

const getPath = (o, field) => field.split('.').reduce((v, k) => v?.[k], o);
function setPath(o, field, value) {
  const keys = field.split('.');
  const last = keys.pop();
  const parent = keys.reduce((v, k) => (v[k] ??= {}), o);
  if (value === undefined) delete parent[last]; else parent[last] = value;
}

function checkEngine(value, field, { allowAuto }) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new SettingsError(field, 'must be a provider such as "openai", or "openai:<model>"');
  }
  const text = value.trim();
  if (allowAuto && text.toLowerCase() === 'auto') return 'auto';
  const i = text.indexOf(':');
  const provider = (i < 0 ? text : text.slice(0, i)).toLowerCase(); // as parseEngine reads it
  if (Object.hasOwn(PLAN_ENGINES, provider)) {
    if (i >= 0) throw new SettingsError(field, `${provider} takes no model; it uses whatever your own CLI is set to`);
    return provider;
  }
  if (!Object.hasOwn(PROVIDERS, provider)) {
    const names = [...Object.keys(PROVIDERS), ...Object.keys(PLAN_ENGINES)];
    throw new SettingsError(field, `unknown provider "${provider}"; use one of ${names.join(', ')}${allowAuto ? ', or auto' : ''}`);
  }
  if (i >= 0 && !MODEL_RE.test(text.slice(i + 1))) throw new SettingsError(field, 'the model name has characters a model name cannot have');
  return i < 0 ? provider : `${provider}:${text.slice(i + 1)}`;
}

function checkInt(value, field) {
  const [min, max] = LIMITS[field];
  if (!Number.isInteger(value) || value < min || value > max) throw new SettingsError(field, `must be a whole number from ${min} to ${max}`);
  return value;
}

/** What `value` changes relative to `under`: the only fields a saved file needs to hold. */
function diffSettings(value, under) {
  const out = {};
  for (const key of ['engine', 'maxParallel', 'maxSteps', 'effort', 'approvalTimeoutS', 'runMode']) if (value[key] !== under[key]) out[key] = value[key];
  for (const [kind, a] of Object.entries(value.agents)) {
    const u = under.agents[kind];
    const d = {};
    if (a.enabled !== u.enabled) d.enabled = a.enabled;
    if (a.engine !== u.engine) d.engine = a.engine;
    if (Object.keys(d).length) (out.agents ??= {})[kind] = d;
  }
  for (const [group, v] of Object.entries(value.permissions)) if (v !== under.permissions[group]) (out.permissions ??= {})[group] = v;
  return out;
}

/** Drop empty agent entries and empty sections left behind by setPath(..., undefined). */
function prune(o) {
  for (const [kind, a] of Object.entries(o.agents ?? {})) if (!Object.keys(a).length) delete o.agents[kind];
  for (const key of ['agents', 'permissions']) if (o[key] && !Object.keys(o[key]).length) delete o[key];
  return o;
}

/**
 * Validate a complete settings object.
 * @param {object} input
 * @param {{kinds: string[]}} opts  the agent kinds this machine can run
 * @returns {object} a clean copy
 */
export function validateSettings(input, { kinds }) {
  if (!isObject(input)) throw new SettingsError('settings', 'expected an object');
  for (const key of Object.keys(input)) if (!TOP_LEVEL.includes(key)) throw new SettingsError(key, 'is not a setting');
  if (!isObject(input.agents)) throw new SettingsError('agents', 'expected an object');
  if (!isObject(input.permissions)) throw new SettingsError('permissions', 'expected an object');

  const agents = {};
  for (const [kind, value] of Object.entries(input.agents)) {
    if (!AGENT_KINDS.includes(kind)) throw new SettingsError(`agents.${kind}`, `is not an agent; agents are ${AGENT_KINDS.join(', ')}`);
    if (!isObject(value)) throw new SettingsError(`agents.${kind}`, 'expected an object');
    if (typeof value.enabled !== 'boolean') throw new SettingsError(`agents.${kind}.enabled`, 'must be true or false');
    if (value.enabled && !kinds.includes(kind)) throw new SettingsError(`agents.${kind}.enabled`, 'this agent is not available on this machine');
    // An agent's "auto" (accepted by --agent) means the same engine as the main one.
    const engine = value.engine === null || value.engine === undefined || String(value.engine).trim().toLowerCase() === 'auto'
      ? null : checkEngine(value.engine, `agents.${kind}.engine`, { allowAuto: false });
    agents[kind] = { enabled: value.enabled, engine };
  }
  for (const kind of AGENT_KINDS) agents[kind] ??= { enabled: false, engine: null };
  if (!Object.values(agents).some((a) => a.enabled)) throw new SettingsError('agents', 'turn on at least one agent');

  const permissions = {};
  for (const [group, value] of Object.entries(input.permissions)) {
    if (!PERMISSION_GROUPS.some((g) => g.id === group)) throw new SettingsError(`permissions.${group}`, 'is not a permission group');
    if (!PERMISSION_VALUES.includes(value)) throw new SettingsError(`permissions.${group}`, 'must be allow, ask or block');
    permissions[group] = value;
  }
  for (const g of PERMISSION_GROUPS) permissions[g.id] ??= 'ask';

  if (!EFFORT_LEVELS.includes(input.effort)) throw new SettingsError('effort', `must be one of ${EFFORT_LEVELS.join(', ')}`);
  if (!RUN_MODES.includes(input.runMode)) throw new SettingsError('runMode', `must be one of ${RUN_MODES.join(', ')}`);
  return {
    engine: checkEngine(input.engine, 'engine', { allowAuto: true }),
    agents,
    maxParallel: checkInt(input.maxParallel, 'maxParallel'),
    maxSteps: checkInt(input.maxSteps, 'maxSteps'),
    effort: input.effort,
    approvalTimeoutS: checkInt(input.approvalTimeoutS, 'approvalTimeoutS'),
    runMode: input.runMode,
    permissions,
  };
}

/**
 * @param {{path: string, kinds: string[], base?: object,
 *          flags?: Record<string, {value: unknown, flag: string}>, fs?: typeof fs}} opts
 *   `kinds` are the agent kinds this machine can run; `flags` pin fields from the command line.
 */
export function createSettingsStore({ path: file, kinds, base = {}, flags: rawFlags = {}, fs: io = fs }) {
  // Flag values are compared with saved ones, so they get the same normalisation.
  const flags = Object.fromEntries(Object.entries(rawFlags).map(([field, f]) => {
    if (field === 'engine') return [field, { ...f, value: checkEngine(f.value, field, { allowAuto: true }) }];
    if (/^agents\.\w+\.engine$/.test(field)) {
      const auto = typeof f.value === 'string' && f.value.trim().toLowerCase() === 'auto';
      return [field, { ...f, value: auto ? null : checkEngine(f.value, field, { allowAuto: false }) }];
    }
    return [field, f];
  }));
  const below = merge(DEFAULT_SETTINGS, base);
  let saved = {};
  let fileError = null;
  try {
    const text = io.readFileSync(file, 'utf8');
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw new Error(`${file} is not valid JSON`); }
    if (!isObject(parsed)) throw new Error(`${file} does not hold a JSON object`);
    try {
      validateSettings(merge(below, parsed), { kinds: AGENT_KINDS });
    } catch (err) {
      throw new Error(`${file}: ${err.message}`);
    }
    saved = parsed;
  } catch (err) {
    if (err.code !== 'ENOENT') fileError = `ignored the settings file: ${err.message}`;
  }

  /** The effective settings: the layers, flags on top, unavailable agents off. */
  const compute = () => {
    const s = merge(below, saved);
    for (const [field, { value }] of Object.entries(flags)) setPath(s, field, value);
    for (const kind of AGENT_KINDS) if (!kinds.includes(kind) && s.agents[kind]) s.agents[kind].enabled = false;
    return validateSettings(s, { kinds: AGENT_KINDS });
  };
  let current;
  try {
    current = compute();
  } catch (err) {
    // A file valid on its own can still leave nothing this machine runs: skip it, never fail to start.
    if (err.name !== 'SettingsError' || !Object.keys(saved).length) throw err;
    fileError = `ignored the settings file: ${file}: ${err.message}`;
    saved = {};
    current = compute();
  }

  function write(data) {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      io.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      io.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      io.renameSync(tmp, file);
    } catch (err) {
      try { io.rmSync?.(tmp, { force: true }); } catch { /* nothing to clean */ }
      throw new Error(`cannot write settings to ${file}: ${err.message}`);
    }
  }

  return {
    get fileError() { return fileError; },
    /** A copy of the current settings; later saves do not change it. */
    get: () => structuredClone(current),
    /**
     * Merge `input` over the current settings, validate, and persist. Throws SettingsError for a
     * bad or locked value (nothing is saved), or Error when the file can't be written.
     */
    save(input) {
      if (!isObject(input)) throw new SettingsError('settings', 'expected an object');
      for (const key of Object.keys(input)) if (!TOP_LEVEL.includes(key)) throw new SettingsError(key, 'is not a setting');
      const candidate = merge(current, input);
      for (const [field, { value, flag }] of Object.entries(flags)) {
        if (getPath(candidate, field) !== value) {
          throw new SettingsError(field, `is set by ${flag} on the command line; restart without that flag to change it here`);
        }
      }
      const clean = validateSettings(candidate, { kinds });
      // Only what differs from the defaults and --config goes in the file, so later --config
      // edits still apply. Flag values and this machine's missing agents keep the file's own value.
      const toFile = diffSettings(clean, validateSettings(below, { kinds: AGENT_KINDS }));
      for (const field of Object.keys(flags)) setPath(toFile, field, getPath(saved, field));
      for (const kind of AGENT_KINDS) {
        if (!kinds.includes(kind)) setPath(toFile, `agents.${kind}.enabled`, getPath(saved, `agents.${kind}.enabled`));
      }
      prune(toFile);
      write(toFile);
      saved = toFile;
      fileError = null;
      current = compute();
      return structuredClone(current);
    },
    describe: () => ({
      settings: structuredClone(current),
      defaults: structuredClone(DEFAULT_SETTINGS),
      locked: Object.fromEntries(Object.entries(flags).map(([field, { flag }]) => [field, flag])),
      kinds: [...kinds],
      groups: PERMISSION_GROUPS,
      lockedRules: LOCKED_RULES,
      effortLevels: EFFORT_LEVELS,
      runModes: RUN_MODES,
      limits: LIMITS,
      path: file,
      fileError,
    }),
  };
}
