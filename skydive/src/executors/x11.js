/**
 * X11 executor: injects input through XTEST (native/xinject.py, a persistent helper) and
 * captures the screen through MIT-SHM in the same helper, encoding the PNG in-process
 * (executors/png.js). Without MIT-SHM (remote display, unusual pixel format) it falls back to
 * ImageMagick `import`. Both paths give screenshots of the same size and scaling.
 *
 * Coordinates arriving from the model are in "model space" (the possibly downscaled
 * screenshot); they are mapped to real pixels before injection. External commands are
 * spawned with execFile and an argument vector, never through a shell.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { unlinkSync } from 'node:fs';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { scaleFor, MAX_LONG_EDGE } from './scale.js';
import { startInjector } from './xinject.js';
import { encodePng, bgrxToRgb, downscaleBox } from './png.js';
import { thumb } from '../frames.js';

const run = promisify(execFile);
const MAX_PNG_BYTES = 64 * 1024 * 1024;

const MOUSE_BUTTON = { left_click: 1, middle_click: 2, right_click: 3 };
const SCROLL_BUTTON = { up: 4, down: 5, left: 6, right: 7 };
const TYPE_CHUNK = 50; // characters per injector request, so Stop takes effect mid-text

/** Sleep that rejects with "stopped" when the signal aborts. */
async function pause(ms, signal) {
  try {
    await sleep(ms, undefined, signal ? { signal } : undefined);
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('stopped');
    throw err;
  }
}

function throwIfStopped(signal) {
  if (signal?.aborted) throw new Error('stopped');
}

const MODIFIERS = new Set(['shift', 'ctrl', 'control', 'alt', 'super', 'meta', 'cmd']);

function parseModifiers(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  return text.split('+').map((m) => {
    const key = m.trim().toLowerCase();
    if (!MODIFIERS.has(key)) throw new Error(`unsupported modifier "${m}"`);
    return key;
  });
}

/** Copy a w x h region out of packed RGB. */
function cropRgb(rgb, width, x, y, w, h) {
  const out = Buffer.allocUnsafe(w * h * 3);
  for (let row = 0; row < h; row++) rgb.copy(out, row * w * 3, ((y + row) * width + x) * 3, ((y + row) * width + x + w) * 3);
  return out;
}

/**
 * @param {{display?: string, maxEdge?: number, shm?: boolean}} [opts]  `shm: false` forces `import`.
 * @returns {Promise<import('../types.js').Executor & {
 *   real: {width: number, height: number}, scale: number, captureMode: 'shm'|'import', capturePath: string|null,
 *   frame(): Promise<{png: Buffer, thumb: Uint8Array}>, close(): void}>}
 */
export async function createX11Executor({ display = ':99', maxEdge = MAX_LONG_EDGE, shm = true } = {}) {
  const env = { ...process.env, DISPLAY: display };
  const inj = await startInjector({ display });
  const capture = async (args) =>
    (await run('import', ['-silent', '-window', 'root', ...args, 'png:-'], { env, encoding: 'buffer', maxBuffer: MAX_PNG_BYTES })).stdout;
  const captureRgb = async () =>
    (await run('import', ['-silent', '-window', 'root', '-depth', '8', 'rgb:-'], { env, encoding: 'buffer', maxBuffer: MAX_PNG_BYTES * 2 })).stdout;

  // Probe MIT-SHM once; an older helper without the capture op also means "use import".
  let captureMode = 'import';
  let capturePath = null;
  if (shm) {
    try {
      const probe = await inj.request('capture');
      if (probe.shm) { captureMode = 'shm'; capturePath = probe.path; }
    } catch { /* fall back to import */ }
  }

  // The helper reuses one output file, so a capture and the read of its file must not interleave
  // with another capture.
  let shmQueue = Promise.resolve();
  const grabShm = () => {
    const job = shmQueue.then(async () => {
      const c = await inj.request('capture');
      if (!c.shm) throw new Error('MIT-SHM capture is no longer available');
      const buf = await readFile(c.path);
      return { rgb: bgrxToRgb(buf, c.w, c.h, c.stride), w: c.w, h: c.h };
    });
    shmQueue = job.catch(() => {});
    return job;
  };
  /** Full-resolution RGB of the root window, from SHM, or from `import` when SHM is off or fails. */
  const grabRgb = async () => {
    if (captureMode === 'shm') {
      try {
        return await grabShm();
      } catch {
        captureMode = 'import';
      }
    }
    return { rgb: await captureRgb(), w: realW, h: realH };
  };

  const { width: realW, height: realH } = await inj.request('geometry');
  if (!(realW > 0 && realH > 0)) {
    inj.close();
    throw new Error(`cannot read geometry of display ${display}`);
  }

  const scale = scaleFor(realW, realH, maxEdge);
  const screen = { width: Math.round(realW * scale), height: Math.round(realH * scale) };

  const toReal = ([x, y]) => [
    Math.min(realW - 1, Math.max(0, Math.round(x / scale))),
    Math.min(realH - 1, Math.max(0, Math.round(y / scale))),
  ];
  const toModel = ([x, y]) => [Math.round(x * scale), Math.round(y * scale)];

  const moveTo = async (coordinate) => {
    if (!coordinate) return;
    const [x, y] = toReal(coordinate);
    await inj.request('move', { x, y });
  };

  const withModifiers = async (text, fn) => {
    const mods = parseModifiers(text);
    if (mods.length) await inj.request('keys', { keys: mods, down: true });
    try {
      await fn();
    } finally {
      if (mods.length) await inj.request('keys', { keys: mods, down: false });
    }
  };

  /** Encode a full-resolution frame at the model-space size. */
  const toModelPng = ({ rgb, w, h }) => {
    const out = w === screen.width && h === screen.height ? rgb : downscaleBox(rgb, w, h, screen.width, screen.height);
    return encodePng({ data: out, width: screen.width, height: screen.height, channels: 3 });
  };

  async function screenshot() {
    if (captureMode === 'shm') {
      try {
        return { png: toModelPng(await grabShm()), width: screen.width, height: screen.height };
      } catch {
        captureMode = 'import';
      }
    }
    const args = scale < 1 ? ['-resize', `${screen.width}x${screen.height}!`] : [];
    return { png: await capture(args), width: screen.width, height: screen.height };
  }

  /** The model-space screenshot plus a 64x40 grayscale thumbnail, for the screen watcher. */
  async function frame() {
    const f = await grabRgb();
    return { png: toModelPng(f), thumb: thumb(f.rgb, f.w, f.h) };
  }

  async function zoom([x0, y0, x1, y1]) {
    const [rx0, ry0] = toReal([x0, y0]);
    const [rx1, ry1] = [Math.min(realW, Math.round(x1 / scale)), Math.min(realH, Math.round(y1 / scale))];
    const w = Math.max(1, rx1 - rx0);
    const h = Math.max(1, ry1 - ry0);
    const s = scaleFor(w, h, maxEdge);
    const [tw, th] = s < 1 ? [Math.round(w * s), Math.round(h * s)] : [w, h];
    if (captureMode === 'shm') {
      try {
        const f = await grabShm();
        const cw = Math.min(w, f.w - rx0);
        const ch = Math.min(h, f.h - ry0);
        let out = cropRgb(f.rgb, f.w, rx0, ry0, cw, ch);
        if (tw !== cw || th !== ch) out = downscaleBox(out, cw, ch, tw, th);
        return encodePng({ data: out, width: tw, height: th, channels: 3 });
      } catch {
        captureMode = 'import';
      }
    }
    const args = ['-crop', `${w}x${h}+${rx0}+${ry0}`, '+repage'];
    if (s < 1) args.push('-resize', `${tw}x${th}!`);
    return capture(args);
  }

  async function perform(call, { signal } = {}) {
    const input = call.input ?? {};
    switch (call.name) {
      case 'screenshot':
        return { png: (await screenshot()).png };
      case 'zoom':
        return { png: await zoom(input.region) };
      case 'left_click':
      case 'middle_click':
      case 'right_click':
        await moveTo(input.coordinate);
        await withModifiers(input.text, () => inj.request('click', { button: MOUSE_BUTTON[call.name] }));
        return { text: 'OK' };
      case 'double_click':
      case 'triple_click':
        await moveTo(input.coordinate);
        await withModifiers(input.text, () =>
          inj.request('click', { button: 1, count: call.name === 'double_click' ? 2 : 3, delay_ms: 80 }));
        return { text: 'OK' };
      case 'left_click_drag':
        await moveTo(input.start_coordinate);
        await withModifiers(input.text, async () => {
          await inj.request('button', { button: 1, down: true });
          try {
            await sleep(50);
            await moveTo(input.coordinate);
            await sleep(50);
          } finally {
            await inj.request('button', { button: 1, down: false });
          }
        });
        return { text: 'OK' };
      case 'mouse_move':
        await moveTo(input.coordinate);
        return { text: 'OK' };
      case 'left_mouse_down':
        await inj.request('button', { button: 1, down: true });
        return { text: 'OK' };
      case 'left_mouse_up':
        await inj.request('button', { button: 1, down: false });
        return { text: 'OK' };
      case 'cursor_position': {
        const p = await inj.request('pointer');
        const [x, y] = toModel([p.x, p.y]);
        return { text: `X=${x}, Y=${y}` };
      }
      case 'scroll': {
        await moveTo(input.coordinate);
        const amount = input.scroll_amount ?? 3;
        if (amount > 0) {
          await withModifiers(input.text, () =>
            inj.request('click', { button: SCROLL_BUTTON[input.scroll_direction], count: amount, delay_ms: 30 }));
        }
        return { text: 'OK' };
      }
      case 'type': {
        const chars = Array.from(input.text);
        for (let i = 0; i < chars.length; i += TYPE_CHUNK) {
          throwIfStopped(signal);
          await inj.request('type', { text: chars.slice(i, i + TYPE_CHUNK).join('') });
        }
        return { text: 'OK' };
      }
      case 'key': {
        await inj.request('key', { combo: input.text.trim(), repeat: input.repeat ?? 1 });
        return { text: 'OK' };
      }
      case 'hold_key': {
        const keys = input.text.trim().split('+');
        await inj.request('keys', { keys, down: true });
        try {
          await pause(input.duration * 1000, signal);
        } finally {
          await inj.request('keys', { keys, down: false });
        }
        return { text: 'OK' };
      }
      case 'wait':
        await pause(Math.min(300, input.duration) * 1000, signal);
        return { text: 'OK' };
      default:
        throw new Error(`unsupported action "${call.name}"`);
    }
  }

  function close() {
    inj.close();
    // The helper is killed without a chance to clean up, so remove its capture file here.
    if (capturePath) {
      try { unlinkSync(capturePath); } catch { /* already gone */ }
    }
  }

  return {
    screen, real: { width: realW, height: realH }, scale, screenshot, frame, perform, close,
    get captureMode() { return captureMode; },
    capturePath,
  };
}
