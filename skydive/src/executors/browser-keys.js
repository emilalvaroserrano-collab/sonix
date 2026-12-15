/**
 * Key names for the browser executors. Models write xdotool-style names ("Return", "ctrl+a",
 * "Page_Down"); Playwright and WebDriver both use the W3C/DOM `key` names ("Enter", "Control",
 * "PageDown"). The Selenium executor maps these names onto WebDriver key code points.
 */

const NAMED = {
  return: 'Enter', enter: 'Enter', kp_enter: 'Enter',
  ctrl: 'Control', control: 'Control', control_l: 'Control', control_r: 'Control',
  super: 'Meta', super_l: 'Meta', super_r: 'Meta', meta: 'Meta', meta_l: 'Meta', meta_r: 'Meta',
  cmd: 'Meta', win: 'Meta',
  alt: 'Alt', alt_l: 'Alt', alt_r: 'Alt',
  shift: 'Shift', shift_l: 'Shift', shift_r: 'Shift',
  esc: 'Escape', escape: 'Escape',
  backspace: 'Backspace', tab: 'Tab', delete: 'Delete', del: 'Delete', insert: 'Insert',
  home: 'Home', end: 'End',
  page_up: 'PageUp', pageup: 'PageUp', prior: 'PageUp',
  page_down: 'PageDown', pagedown: 'PageDown', next: 'PageDown',
  left: 'ArrowLeft', right: 'ArrowRight', up: 'ArrowUp', down: 'ArrowDown',
  space: 'Space',
  plus: '+', minus: '-', equal: '=', period: '.', comma: ',', slash: '/', backslash: '\\',
  semicolon: ';', apostrophe: "'", grave: '`', bracketleft: '[', bracketright: ']',
};

/** The browser key name for one xdotool-style key name; throws for names it does not know. */
export function toBrowserKey(name) {
  const key = String(name);
  if (Array.from(key).length === 1) return key;
  const lower = key.toLowerCase();
  if (NAMED[lower]) return NAMED[lower];
  const f = /^f(\d{1,2})$/.exec(lower);
  if (f && Number(f[1]) >= 1 && Number(f[1]) <= 12) return `F${Number(f[1])}`;
  throw new Error(`unsupported key "${name}"`);
}

/**
 * Split a key string into chords of browser key names: whitespace separates chords, `+` joins
 * the keys of one chord ("ctrl++" is Control with "+").
 * @returns {string[][]}
 */
export function parseCombo(text) {
  const chords = String(text ?? '').trim().split(/\s+/).filter(Boolean).map((chord) => {
    const parts = chord.length > 1 && chord.endsWith('++')
      ? [...chord.slice(0, -2).split('+'), '+']
      : chord === '+' ? ['+'] : chord.split('+');
    return parts.filter(Boolean).map(toBrowserKey);
  }).filter((c) => c.length);
  if (!chords.length) throw new Error('key requires at least one key; no keys given');
  return chords;
}
