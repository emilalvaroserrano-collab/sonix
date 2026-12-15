/**
 * Sonix Skydive console: talks to the local Skydive service (skydive/) over HTTP + Server-Sent Events.
 *
 * Everything the service sends (model text, OCR labels, typed text) is untrusted and is only ever
 * written with textContent, never as HTML.
 */
import { speak } from './tts.js';

const STAGE_DWELL_MS = 180; // each lit stage stays visible at least this long, so fast loops stay readable
const END_EVENTS = new Set(['done', 'stopped', 'budget', 'error']);
const EVENT_TYPES = ['run_start', 'fastpath', 'observe', 'plan', 'action', 'approval_request', 'approval_result',
    'result', 'recover', 'verify', 'done', 'stopped', 'budget', 'error'];

const $ = (id) => document.getElementById(id);

export function initConsole({ baseUrl = window.SKYDIVE_URL ?? 'http://127.0.0.1:8787' } = {}) {
    const base = String(baseUrl).replace(/\/+$/, '');
    const ui = {
        form: $('commandForm'), instruction: $('instruction'), run: $('runBtn'), stop: $('stopBtn'), mic: $('micBtn'),
        status: $('status'), loop: $('loop'), frame: $('frame'), screen: $('screen'), empty: $('screenEmpty'),
        overlay: $('overlay'), showBoxes: $('showBoxes'), narrate: $('narrate'), log: $('log'),
        approval: $('approval'), approvalText: $('approvalText'), approvalReason: $('approvalReason'),
        approve: $('approveBtn'), deny: $('denyBtn'),
    };
    const state = { connected: false, running: false, pendingApproval: null, elements: [], screen: null };

    // ---- status and controls -------------------------------------------------------------------
    function setStatus(text, kind) {
        ui.status.textContent = text;
        ui.status.dataset.kind = kind;
    }
    function syncControls() {
        ui.run.disabled = !state.connected || state.running;
        ui.stop.disabled = !state.connected || !state.running;
    }

    async function refreshHealth() {
        try {
            const res = await fetch(`${base}/health`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const h = await res.json();
            state.screen = h.screen ?? null;
            if (state.screen?.width && state.screen?.height) {
                ui.frame.style.aspectRatio = `${state.screen.width} / ${state.screen.height}`;
            }
            state.running = Boolean(h.running);
            const target = h.executor === 'recording' ? 'dry run (actions are recorded, not performed)' : `display ${h.display}`;
            const brain = h.provider === 'scripted' ? 'scripted steps' : `Claude ${h.model}`;
            const eyes = h.perception ? 'local OCR on' : 'screenshots only';
            setStatus(`Connected: ${target}, ${brain}, ${eyes}.`, 'ok');
        } catch {
            // The event stream's error handler reports the outage.
        }
        syncControls();
    }

    // ---- loop indicator ------------------------------------------------------------------------
    const stageQueue = [];
    let pumping = false;
    function lightStage(stage) {
        for (const li of ui.loop.querySelectorAll('[data-stage]')) li.classList.toggle('active', li.dataset.stage === stage);
    }
    function pumpStages() {
        if (!stageQueue.length) { pumping = false; return; }
        pumping = true;
        lightStage(stageQueue.shift());
        setTimeout(pumpStages, STAGE_DWELL_MS);
    }
    function queueStages(...stages) {
        stageQueue.push(...stages);
        if (!pumping) pumpStages();
    }

    // ---- screen and overlay --------------------------------------------------------------------
    function showScreen(screenId, elements) {
        ui.screen.src = `${base}/screen/${encodeURIComponent(screenId)}`;
        ui.frame.classList.add('has-screen');
        state.elements = Array.isArray(elements) ? elements : [];
        drawOverlay();
    }

    function drawOverlay() {
        const canvas = ui.overlay;
        const rect = ui.frame.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.round(rect.width * dpr);
        canvas.height = Math.round(rect.height * dpr);
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        const modelWidth = state.screen?.width || ui.screen.naturalWidth;
        const show = ui.showBoxes.checked && modelWidth > 0 && rect.width > 0;
        const boxes = show ? state.elements.filter((e) => Array.isArray(e.box) && e.box.length === 4) : [];
        const k = (rect.width / (modelWidth || 1)) * dpr;
        ctx.lineWidth = 1.5 * dpr;
        ctx.font = `600 ${11 * dpr}px system-ui, sans-serif`;
        ctx.textBaseline = 'top';
        for (const e of boxes) {
            const [x0, y0, x1, y1] = e.box.map((v) => v * k);
            const color = e.kind === 'text' ? '#23707A' : '#C3362B';
            ctx.strokeStyle = color;
            ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
            const tag = String(e.id);
            const w = ctx.measureText(tag).width + 6 * dpr;
            ctx.fillStyle = color;
            ctx.fillRect(x0, Math.max(0, y0 - 14 * dpr), w, 14 * dpr);
            ctx.fillStyle = '#FFFFFF';
            ctx.fillText(tag, x0 + 3 * dpr, Math.max(0, y0 - 14 * dpr) + 1.5 * dpr);
        }
        canvas.dataset.boxes = String(boxes.length);
    }

    // ---- log -----------------------------------------------------------------------------------
    /** A one-line description of an action; `full` keeps typed text whole (the approval prompt needs all of it). */
    function describeCall(call, { full = false } = {}) {
        const input = call?.input ?? {};
        const at = Array.isArray(input.coordinate) ? ` at (${input.coordinate.join(', ')})` : '';
        const name = String(call?.name ?? 'action').replaceAll('_', ' ');
        if (typeof input.text === 'string') {
            const shown = !full && input.text.length > 120 ? `${input.text.slice(0, 120)}…` : input.text;
            return `${name} “${shown}”${at}`;
        }
        if (input.element_id !== undefined) return `${name} #${input.element_id}`;
        if (input.scroll_direction) return `${name} ${input.scroll_direction}${at}`;
        return `${name}${at}`;
    }

    function describeEvent(ev) {
        switch (ev.type) {
            case 'run_start': return ev.mode === 'fast'
                ? `Instant command, running locally: ${ev.instruction}`
                : `Run started: ${ev.instruction}`;
            case 'fastpath': return `Sending to Claude (${ev.reason}).`;
            case 'observe': return ev.elements?.length ? `Looked at the screen and found ${ev.elements.length} elements.` : 'Looked at the screen.';
            case 'plan': return ev.text;
            case 'action': return `Doing: ${describeCall(ev.call)}`;
            case 'approval_request': return `Waiting for you to allow: ${describeCall(ev.call)}${ev.reason ? ` (${ev.reason})` : ''}.`;
            case 'approval_result': return ev.approved ? 'Allowed.' : 'Denied. The action was not performed.';
            case 'result': return ev.isError ? `Failed: ${ev.text}` : `Result: ${ev.text}`;
            case 'recover': return `Recovering from an error in ${describeCall(ev.call)}: ${ev.error}`;
            case 'verify': return 'Checked the screen after acting.';
            case 'done': return 'Done.';
            case 'stopped': return 'Stopped. Nothing more will run.';
            case 'budget': return `Stopped after ${ev.maxSteps} steps, the step limit.`;
            case 'error': return `Error: ${ev.message}`;
            default: return ev.type;
        }
    }

    function appendLog(ev) {
        const li = document.createElement('li');
        li.className = `ev ev-${ev.type}${ev.isError ? ' ev-failed' : ''}`;
        li.dataset.type = ev.type;
        li.textContent = describeEvent(ev);
        ui.log.append(li);
        li.scrollIntoView({ block: 'nearest' });
    }

    // ---- approval ------------------------------------------------------------------------------
    function showApproval(ev) {
        state.pendingApproval = ev.id;
        ui.approvalText.textContent = describeCall(ev.call, { full: true });
        ui.approvalReason.textContent = ev.reason ? `Why it needs you: ${ev.reason}` : '';
        ui.approval.hidden = false;
        ui.deny.focus();
    }
    function hideApproval() {
        state.pendingApproval = null;
        ui.approval.hidden = true;
    }
    async function answerApproval(approved) {
        const id = state.pendingApproval;
        if (!id) return;
        hideApproval();
        try {
            await post('/approve', { approvalId: id, approved });
        } catch (err) {
            setStatus(`Couldn't send your answer: ${err.message}`, 'error');
        }
    }

    // ---- events --------------------------------------------------------------------------------
    function onEvent(ev) {
        appendLog(ev);
        switch (ev.type) {
            case 'run_start':
                state.running = true;
                state.elements = [];
                drawOverlay();
                break;
            case 'observe':
                if (ev.screenId) showScreen(ev.screenId, ev.elements);
                queueStages('observe', 'understand');
                break;
            case 'plan':
                queueStages('plan');
                if (ui.narrate.checked) speak(ev.text);
                break;
            case 'action':
                queueStages('execute');
                break;
            case 'approval_request':
                queueStages('execute');
                showApproval(ev);
                if (ui.narrate.checked) speak(`Waiting for your approval to ${describeCall(ev.call)}.`);
                break;
            case 'approval_result':
                if (state.pendingApproval === ev.id) hideApproval();
                break;
            case 'verify':
                if (ev.screenId) showScreen(ev.screenId, ev.elements);
                queueStages('verify', 'understand');
                break;
            default:
                break;
        }
        if (END_EVENTS.has(ev.type)) {
            state.running = false;
            hideApproval();
            queueStages(null);
        }
        syncControls();
    }

    function connect() {
        const source = new EventSource(`${base}/events`);
        source.addEventListener('open', () => {
            state.connected = true;
            refreshHealth();
        });
        source.addEventListener('error', () => {
            state.connected = false;
            syncControls();
            if (source.readyState === EventSource.CLOSED) {
                setStatus(`The Skydive service at ${base} refused this page. Start it with --origin ${location.origin}. Retrying…`, 'error');
                setTimeout(connect, 5000);
            } else {
                setStatus(`Can't reach the Skydive service at ${base}. Start it with "npm start" in skydive/. Retrying…`, 'error');
            }
        });
        for (const type of EVENT_TYPES) {
            source.addEventListener(type, (msg) => {
                let data;
                try { data = JSON.parse(msg.data); } catch { return; }
                onEvent({ ...data, type });
            });
        }
    }

    // ---- commands ------------------------------------------------------------------------------
    async function post(route, body) {
        const res = await fetch(`${base}${route}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body ?? {}),
        });
        if (!res.ok) {
            const detail = await res.json().catch(() => ({}));
            throw new Error(detail.error ?? `HTTP ${res.status}`);
        }
        return res.status === 204 ? null : res.json();
    }

    async function run() {
        const instruction = ui.instruction.value.trim();
        if (!instruction) {
            setStatus('Type an instruction first.', 'error');
            ui.instruction.focus();
            return;
        }
        ui.run.disabled = true;
        try {
            await post('/run', { instruction });
        } catch (err) {
            setStatus(`Couldn't start the run: ${err.message}`, 'error');
            syncControls();
        }
    }

    ui.form.addEventListener('submit', (e) => { e.preventDefault(); run(); });
    ui.instruction.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); run(); }
    });
    ui.stop.addEventListener('click', () => {
        post('/stop').catch((err) => setStatus(`Couldn't stop the run: ${err.message}`, 'error'));
    });
    ui.approve.addEventListener('click', () => answerApproval(true));
    ui.deny.addEventListener('click', () => answerApproval(false));
    ui.showBoxes.addEventListener('change', drawOverlay);
    ui.screen.addEventListener('load', () => {
        ui.empty.hidden = true;
        drawOverlay();
    });
    new ResizeObserver(drawOverlay).observe(ui.frame);

    initDictation(ui);
    connect();
}

/** Voice input through the Web Speech API; the button is hidden where the browser lacks it. */
function initDictation(ui) {
    const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
    if (!Recognition) {
        ui.mic.hidden = true;
        return;
    }
    let recognition = null;
    const setListening = (on) => {
        ui.mic.setAttribute('aria-pressed', String(on));
        ui.mic.textContent = on ? 'Listening…' : 'Dictate';
    };
    ui.mic.addEventListener('click', () => {
        if (recognition) { recognition.stop(); return; }
        recognition = new Recognition();
        recognition.lang = navigator.language || 'en-US';
        recognition.interimResults = true;
        recognition.addEventListener('result', (e) => {
            ui.instruction.value = Array.from(e.results, (r) => r[0].transcript).join('');
        });
        recognition.addEventListener('end', () => { recognition = null; setListening(false); });
        recognition.addEventListener('error', () => { recognition = null; setListening(false); });
        recognition.start();
        setListening(true);
    });
}
