/**
 * Pieces shared by the Playwright and Selenium executors.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { toBrowserKey } from './browser-keys.js';

export const TYPE_CHUNK = 50; // characters per keyboard call, so Stop takes effect mid-text
export const WHEEL_STEP_PX = 100; // one scroll "click" in CSS pixels
export const MOUSE_BUTTON = { left_click: 'left', middle_click: 'middle', right_click: 'right' };

/** @type {import('../types.js').ToolSpec[]} */
export const BROWSER_TOOLS = [
  {
    name: 'navigate',
    description: 'Load a web page in the browser tab. Only http and https URLs are allowed.',
    input_schema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Absolute http(s) URL to open.' } },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'go_back',
    description: 'Go back one page in the browser history, like the Back button.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

/** Sleep that rejects with "stopped" when the signal aborts. */
export async function pause(ms, signal) {
  try {
    await sleep(ms, undefined, signal ? { signal } : undefined);
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('stopped');
    throw err;
  }
}

export function throwIfStopped(signal) {
  if (signal?.aborted) throw new Error('stopped');
}

/** The URL as a string if it is an absolute http(s) URL; throws otherwise. */
export function checkNavigateUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    throw new Error(`invalid URL ${JSON.stringify(url)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`only http and https URLs can be opened, not ${parsed.protocol}`);
  }
  return parsed.href;
}

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta']);

/** Modifier names held during a click or scroll (`text` such as "ctrl+shift"), as browser key names. */
export function modifierKeys(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  return text.split('+').map((m) => {
    const key = m.trim() ? toBrowserKey(m.trim()) : null;
    if (!MODIFIER_KEYS.has(key)) throw new Error(`unsupported modifier "${m}"`);
    return key;
  });
}
