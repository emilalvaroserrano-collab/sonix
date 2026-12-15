/**
 * DOM grounding for the browser executors: instead of OCR, the page itself lists its visible
 * interactive elements, and the list is cached until the DOM changes (accessibility caching).
 *
 * The scripts are function sources, run in the page as `(<source>)()` by the executor's
 * `evaluate`. Both executors share them, so Playwright and Selenium see identical element lists.
 */

/**
 * Installs (once per document) a MutationObserver plus input/resize/scroll listeners that bump a
 * counter, and returns the page's version string `<doc token>:<counter>:<scrollX>:<scrollY>`.
 * The doc token is random per document, so a new page never reuses an old page's version.
 */
const INSTALL = `
  const w = window;
  if (!w.__skydiveDom) {
    const state = { token: Math.random().toString(36).slice(2, 10), n: 0 };
    const bump = () => { state.n++; };
    new MutationObserver(bump).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    w.addEventListener('input', bump, true);
    w.addEventListener('change', bump, true);
    w.addEventListener('resize', bump);
    w.__skydiveDom = state;
  }
  const version = w.__skydiveDom.token + ':' + w.__skydiveDom.n + ':' + Math.round(w.scrollX) + ':' + Math.round(w.scrollY);
`;

/** Returns the version string, or null when the observer is not installed in this document. */
export const VERSION_SCRIPT = `() => {
  const s = window.__skydiveDom;
  return s ? s.token + ':' + s.n + ':' + Math.round(window.scrollX) + ':' + Math.round(window.scrollY) : null;
}`;

/** Returns `{version, width, height, elements:[{id, kind, label, box, center}]}`. */
export const ELEMENTS_SCRIPT = `() => {
  ${INSTALL}
  const SELECTOR = 'a, button, input, select, textarea, [role=button], [role=link], [role=tab], ' +
    '[role=menuitem], [role=checkbox], [contenteditable=""], [contenteditable=true]';
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const vh = document.documentElement.clientHeight || window.innerHeight;
  const clean = (s) => (typeof s === 'string' ? s.replace(/\\s+/g, ' ').trim() : '');
  const labelOf = (el) => {
    const candidates = [
      el.getAttribute('aria-label'),
      el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA' ? '' : el.innerText,
      el.getAttribute('placeholder'),
      el.getAttribute('alt'),
      el.getAttribute('title'),
      typeof el.value === 'string' ? el.value : el.getAttribute('value'),
    ];
    for (const c of candidates) {
      const t = clean(c);
      if (t) return Array.from(t).slice(0, 80).join('');
    }
    return '';
  };
  const elements = [];
  for (const el of document.querySelectorAll(SELECTOR)) {
    if (el.tagName === 'INPUT' && el.type === 'hidden') continue;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.visibility === 'collapse' || style.display === 'none' || Number(style.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const x0 = Math.max(0, Math.round(r.left));
    const y0 = Math.max(0, Math.round(r.top));
    const x1 = Math.min(vw, Math.round(r.right));
    const y1 = Math.min(vh, Math.round(r.bottom));
    if (x1 - x0 < 1 || y1 - y0 < 1) continue;
    elements.push({
      id: elements.length + 1,
      kind: el.getAttribute('role') || el.tagName.toLowerCase(),
      label: labelOf(el),
      box: [x0, y0, x1, y1],
      center: [Math.round((x0 + x1) / 2), Math.round((y0 + y1) / 2)],
    });
  }
  return { version, width: vw, height: vh, elements };
}`;

/**
 * A cached element reader. `evaluate(source)` runs a function source in the page and resolves
 * its result. The returned function reads the cheap version first and re-runs ELEMENTS_SCRIPT
 * only when the version changed (or the document has no observer yet).
 * @param {(source: string) => Promise<any>} evaluate
 * @returns {() => Promise<{version: string, elements: object[]}>}
 */
export function createElementCache(evaluate) {
  let cached = null;
  return async () => {
    if (cached) {
      const version = await evaluate(VERSION_SCRIPT);
      if (version && version === cached.version) return cached;
    }
    cached = await evaluate(ELEMENTS_SCRIPT);
    return cached;
  };
}
