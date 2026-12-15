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

const RISKY_KEYS = [
  [/^ctrl\+alt\+(delete|backspace|f\d{1,2})$/i, 'system key combination'],
  [/^super\+l$/i, 'locks the session'],
  [/^alt\+(sysrq|print)/i, 'kernel SysRq'],
];

const ok = () => ({ risk: 'ok' });
const deny = (reason) => ({ risk: 'deny', reason });
const approve = (reason) => ({ risk: 'approve', reason });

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

/**
 * Classify one model-requested action.
 * @param {import('./types.js').ToolCall} call
 * @param {{width: number, height: number}} screen  Model-space screen size.
 * @returns {{risk: 'ok'|'approve'|'deny', reason?: string}}
 */
export function classify(call, screen) {
  const name = call?.name;
  const input = call?.input && typeof call.input === 'object' ? call.input : {};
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
      if (secret) return approve(`text looks like a ${secret}`);
      const risky = firstMatch(RISKY_TEXT, input.text);
      return risky ? approve(`text contains ${risky}`) : ok();
    }
    case 'key': {
      if (typeof input.text !== 'string' || !input.text.trim()) return deny('key requires text');
      if (input.repeat !== undefined && !(Number.isInteger(input.repeat) && input.repeat >= 1 && input.repeat <= 100)) {
        return deny('repeat must be 1..100');
      }
      const risky = firstMatch(RISKY_KEYS, input.text.trim());
      return risky ? approve(risky) : ok();
    }
    case 'hold_key': {
      if (typeof input.text !== 'string' || !input.text.trim()) return deny('hold_key requires text');
      const bad = checkDuration(input.duration, MAX_WAIT_S);
      if (bad) return bad;
      const risky = firstMatch(RISKY_KEYS, input.text.trim());
      if (risky) return approve(risky);
      return input.duration > HOLD_APPROVAL_S ? approve(`holds a key for ${input.duration}s`) : ok();
    }
    case 'wait':
      return checkDuration(input.duration, MAX_WAIT_S) ?? ok();
    default:
      return ok();
  }
}
