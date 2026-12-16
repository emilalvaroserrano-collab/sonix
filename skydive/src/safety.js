/**
 * Permission gate for model-requested actions.
 *
 * Every ToolCall is classified before it reaches an executor:
 *   deny    - never executed (malformed, unknown, out of bounds)
 *   approve - executed only after a human approves it
 *   ok      - executed directly
 * Deny rules are evaluated before approve rules.
 */

/** The 17 members of the computer_toolset_20260801 tool. */
export const KNOWN_TOOLS = new Set([
  'screenshot', 'zoom',
  'left_click', 'right_click', 'middle_click', 'double_click', 'triple_click',
  'left_click_drag', 'mouse_move', 'left_mouse_down', 'left_mouse_up', 'cursor_position',
  'scroll', 'type', 'key', 'hold_key', 'wait',
]);

/** Tools the browser executors add (see executors/browser-common.js). */
export const BROWSER_TOOL_NAMES = new Set(['navigate', 'go_back']);
const MAX_URL_CHARS = 2048;

const MAX_WAIT_S = 300;
const HOLD_APPROVAL_S = 10;
const MAX_TYPE_CHARS = 10_000;

const RISKY_TEXT = [
  [/\bsudo\b/i, 'privilege escalation'],
  [/\brm\s+(-[a-z]*[rf][a-z]*\s+)+/i, 'recursive or forced delete'],
  [/\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/i, 'piping a download into a shell'],
  [/\bmkfs(\.\w+)?\b/i, 'filesystem format'],
  [/\bdd\s+if=/i, 'raw disk write'],
  [/:\(\)\s*\{\s*:\|:&\s*\};:/, 'fork bomb'],
  [/\b(shutdown|reboot|poweroff|halt)\b/i, 'power control'],
  [/\bchmod\s+(-R\s+)?[0-7]*7{2}\b/i, 'world-writable permissions'],
];

const SECRET_TEXT = [
  [/\bsk-ant-[A-Za-z0-9_-]{16,}/, 'Anthropic API key'],
  [/\bsk-[A-Za-z0-9]{20,}/, 'API secret key'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, 'GitHub token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
];

/** Canonical key names: every alias the injector (native/xinject.py) resolves maps to one name here. */
const KEY_CANON = {
  ctrl: 'ctrl', control: 'ctrl', control_l: 'ctrl', control_r: 'ctrl',
  alt: 'alt', alt_l: 'alt', alt_r: 'alt', meta_l: 'super', meta_r: 'super',
  super: 'super', super_l: 'super', super_r: 'super', meta: 'super', cmd: 'super', win: 'super',
  shift: 'shift', shift_l: 'shift', shift_r: 'shift',
  del: 'delete', delete: 'delete', backspace: 'backspace',
  print: 'sysrq', sysrq: 'sysrq', sys_req: 'sysrq',
};

/**
 * Split a key string into chords of canonical key names, the way the injector reads it:
 * whitespace separates chords, `+` joins keys inside a chord, modifiers come in any order.
 * @returns {Set<string>[]}
 */
export function parseChords(text) {
  return text.trim().split(/\s+/).filter(Boolean).map((chord) =>
    new Set(chord.split('+').filter(Boolean).map((k) => KEY_CANON[k.toLowerCase()] ?? k.toLowerCase())));
}

const RISKY_CHORDS = [
  [(c) => c.has('ctrl') && c.has('alt') && [...c].some((k) => k === 'delete' || k === 'backspace' || /^f\d{1,2}$/.test(k)),
    'system key combination'],
  [(c) => c.has('super') && c.has('l'), 'locks the session'],
  [(c) => c.has('alt') && c.has('sysrq'), 'kernel SysRq'],
];

/** The reason the first risky chord in `text` is risky, or null. */
function riskyKeys(text) {
  for (const chord of parseChords(text)) {
    for (const [test, reason] of RISKY_CHORDS) if (test(chord)) return reason;
  }
  return null;
}

const ok = () => ({ risk: 'ok' });
const deny = (reason) => ({ risk: 'deny', reason });
/**
 * An approve verdict for every group that matched, as [group, reason] pairs. Each group's own
 * setting is applied later, and the strictest one wins, so allowing one group can never let
 * through text that another, blocked group also caught.
 */
function approveAll(hits) {
  if (!hits.length) return { risk: 'ok' };
  return {
    risk: 'approve',
    reason: hits.map(([, r]) => r).join('; '),
    group: hits[0][0],
    groups: hits.map(([g]) => g),
    reasons: Object.fromEntries(hits),
  };
}
const approve = (reason, group) => approveAll([[group, reason]]);

/** The "ask" groups a user may set to allow, ask or block. Deny rules are not among them. */
export const PERMISSION_GROUPS = [
  { id: 'risky_command', label: 'Risky commands', description: 'Typing text such as sudo, rm -rf, a download piped into a shell, a disk format or a reboot.' },
  { id: 'secret', label: 'Secrets', description: 'Typing text that looks like an API key, an access token or a private key.' },
  { id: 'system_keys', label: 'System key combinations', description: 'Keys such as Ctrl+Alt+Delete, the session lock, or kernel SysRq.' },
  { id: 'long_hold', label: 'Long key holds', description: 'Holding a key down for more than 10 seconds.' },
];

/** What the gate always refuses, whatever the settings say. */
export const LOCKED_RULES = [
  'Opening anything but web pages (file:, javascript:, data:, chrome: and the like)',
  'Link-local and cloud metadata addresses, and URLs with a password in them',
  'Clicks, drags and zooms outside the screen',
  'Tools the gate does not know',
  'Malformed actions: bad coordinates, durations over 300 s, text over 10,000 characters',
];

/**
 * Apply a user's permissions to an approve verdict; deny and ok pass through unchanged. With
 * several groups, any block refuses, any ask asks, and only all-allow runs without asking.
 */
function applyPolicy(verdict, permissions) {
  if (verdict.risk !== 'approve' || !permissions) return verdict;
  const choice = (g) => permissions[g] ?? 'ask';
  const blocked = verdict.groups.find((g) => choice(g) === 'block');
  if (blocked) return { risk: 'deny', reason: `blocked by your settings: ${verdict.reasons[blocked]}`, group: blocked };
  // In no-touch mode "ask" becomes "unattended": nobody can answer, so refuse instead of waiting.
  const unattended = verdict.groups.find((g) => choice(g) === 'unattended');
  if (unattended) return { risk: 'deny', reason: `no one is watching (no-touch mode): ${verdict.reasons[unattended]}`, group: unattended };
  if (verdict.groups.every((g) => choice(g) === 'allow')) return { risk: 'ok', group: verdict.group };
  return verdict;
}

function isPoint(p) {
  return Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === 'number' && Number.isFinite(v));
}

function onScreen([x, y], screen) {
  return x >= 0 && y >= 0 && x < screen.width && y < screen.height;
}

/** Returns a deny verdict for a point argument, or null when it is acceptable. */
function checkPoint(input, key, screen, required) {
  if (!(key in input) || input[key] === undefined) {
    return required ? deny(`missing ${key}`) : null;
  }
  if (!isPoint(input[key])) return deny(`invalid ${key}`);
  if (!onScreen(input[key], screen)) return deny(`${key} ${JSON.stringify(input[key])} is off-screen`);
  return null;
}

function checkDuration(value, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return deny('invalid duration');
  if (value > max) return deny(`duration ${value}s exceeds ${max}s`);
  return null;
}

function firstMatch(rules, text) {
  for (const [re, reason] of rules) if (re.test(text)) return reason;
  return null;
}

/** Cloud metadata services: reachable from a VM, and they hand out credentials. */
const METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata', '[fd00:ec2::254]']);

/** True for link-local addresses (169.254.0.0/16, fe80::/10), in any spelling the URL parser accepts. */
function isLinkLocal(hostname) {
  if (/^169\.254\.\d+\.\d+$/.test(hostname)) return true; // the WHATWG parser normalizes 0xa9fe…, decimal, etc.
  return /^\[fe[89ab][0-9a-f]?:/i.test(hostname);
}

function classifyBrowser(name, input) {
  if (name === 'go_back') return ok();
  if (typeof input.url !== 'string' || !input.url) return deny('navigate requires url');
  if (input.url.length > MAX_URL_CHARS) return deny('url too long');
  let url;
  try { url = new URL(input.url); } catch { return deny('url is not absolute'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return deny(`only http and https URLs, not ${url.protocol}`);
  if (url.username || url.password) return deny('URLs with embedded credentials are not allowed');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (isLinkLocal(host) || METADATA_HOSTS.has(host)) return deny('link-local and cloud metadata addresses are not allowed');
  return ok();
}

/**
 * Classify one model-requested action.
 * @param {import('./types.js').ToolCall} call
 * @param {{width: number, height: number}} screen  Model-space screen size.
 * @param {Record<string, 'allow'|'ask'|'block'>} [permissions]  The run's choice per PERMISSION_GROUPS id.
 * @returns {{risk: 'ok'|'approve'|'deny', reason?: string, group?: string}}
 */
export function classify(call, screen, permissions) {
  return applyPolicy(classifyRaw(call, screen), permissions);
}

function classifyRaw(call, screen) {
  const name = call?.name;
  const input = call?.input && typeof call.input === 'object' ? call.input : {};
  if (BROWSER_TOOL_NAMES.has(name)) return classifyBrowser(name, input);
  if (!KNOWN_TOOLS.has(name)) return deny(`unknown tool "${name}"`);

  switch (name) {
    case 'left_click': case 'right_click': case 'middle_click':
    case 'double_click': case 'triple_click':
      return checkPoint(input, 'coordinate', screen, false) ?? ok();
    case 'mouse_move':
      return checkPoint(input, 'coordinate', screen, true) ?? ok();
    case 'left_click_drag':
      return checkPoint(input, 'start_coordinate', screen, true)
        ?? checkPoint(input, 'coordinate', screen, true) ?? ok();
    case 'scroll': {
      const bad = checkPoint(input, 'coordinate', screen, false);
      if (bad) return bad;
      if (!['up', 'down', 'left', 'right'].includes(input.scroll_direction)) return deny('invalid scroll_direction');
      if (!Number.isInteger(input.scroll_amount) || input.scroll_amount < 0 || input.scroll_amount > 100) {
        return deny('invalid scroll_amount');
      }
      return ok();
    }
    case 'zoom': {
      const r = input.region;
      if (!Array.isArray(r) || r.length !== 4 || !r.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        return deny('invalid region');
      }
      const [x0, y0, x1, y1] = r;
      if (x0 >= x1 || y0 >= y1 || x0 < 0 || y0 < 0 || x1 > screen.width || y1 > screen.height) {
        return deny(`region ${JSON.stringify(r)} is off-screen or empty`);
      }
      return ok();
    }
    case 'type': {
      if (typeof input.text !== 'string') return deny('type requires text');
      if (input.text.length > MAX_TYPE_CHARS) return deny('text too long');
      const secret = firstMatch(SECRET_TEXT, input.text);
      const risky = firstMatch(RISKY_TEXT, input.text);
      return approveAll([
        ...(secret ? [['secret', `text looks like a ${secret}`]] : []),
        ...(risky ? [['risky_command', `text contains ${risky}`]] : []),
      ]);
    }
    case 'key': {
      if (typeof input.text !== 'string' || !input.text.trim()) return deny('key requires text');
      if (input.repeat !== undefined && !(Number.isInteger(input.repeat) && input.repeat >= 1 && input.repeat <= 100)) {
        return deny('repeat must be 1..100');
      }
      const risky = riskyKeys(input.text);
      return risky ? approve(risky, 'system_keys') : ok();
    }
    case 'hold_key': {
      if (typeof input.text !== 'string' || !input.text.trim()) return deny('hold_key requires text');
      const bad = checkDuration(input.duration, MAX_WAIT_S);
      if (bad) return bad;
      const risky = riskyKeys(input.text);
      return approveAll([
        ...(risky ? [['system_keys', risky]] : []),
        ...(input.duration > HOLD_APPROVAL_S ? [['long_hold', `holds a key for ${input.duration}s`]] : []),
      ]);
    }
    case 'wait':
      return checkDuration(input.duration, MAX_WAIT_S) ?? ok();
    default:
      return ok();
  }
}
