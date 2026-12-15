/**
 * Sonix Skydive console: talks to the local Skydive service (skydive/) over HTTP + Server-Sent Events.
 *
 * Everything the service sends (model text, OCR labels, typed text) is untrusted and is only ever
 * written with textContent, never as HTML.
 */
import { speak } from './tts.js';

const STAGE_DWELL_MS = 180; // each lit stage stays visible at least this long, so fast loops stay readable
const END_EVENTS = new Set(['done', 'stopped', 'budget', 'error']);
const EVENT_TYPES = ['run_start', 'fastpath', 'observe', 'plan', 'plan_delta', 'action', 'approval_request', 'approval_result',
    'result', 'recover', 'verify', 'done', 'stopped', 'budget', 'error', 'steer', 'stale', 'escalate', 'denied',
    'swarm_planning', 'swarm_plan', 'task_start', 'task_end', 'swarm_report'];
const AGENT_LABELS = { desktop: 'Desktop', playwright: 'Playwright', selenium: 'Selenium', browser_use: 'browser-use', midscene: 'Midscene' };

/** Approvals from swarm tasks are keyed by task, matching the service. */
const approvalKey = (ev) => (ev.taskId ? `${ev.taskId}/${ev.id}` : ev.id);

const $ = (id) => document.getElementById(id);

const TOKEN_KEY = 'skydive-token';
const NO_TOKEN = 'This page has no valid access token. Open the console link the Skydive service printed when it started (it ends in #token=…).';

/**
 * The access token from the link the service printed (#token=…), kept for this tab only. The
 * fragment is removed from the address bar so it isn't shared by copying the URL.
 */
function readToken() {
    const fromHash = new URLSearchParams(location.hash.slice(1)).get('token');
    if (fromHash) {
        sessionStorage.setItem(TOKEN_KEY, fromHash);
        history.replaceState(null, '', location.pathname + location.search);
    }
    return window.SKYDIVE_TOKEN ?? sessionStorage.getItem(TOKEN_KEY) ?? '';
}

export function initConsole({ baseUrl = window.SKYDIVE_URL ?? 'http://127.0.0.1:8787' } = {}) {
    const base = String(baseUrl).replace(/\/+$/, '');
    const token = readToken();
    const auth = { 'x-skydive-token': token };
    const withToken = (path) => `${base}${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
    const ui = {
        form: $('commandForm'), instruction: $('instruction'), run: $('runBtn'), stop: $('stopBtn'), mic: $('micBtn'),
        status: $('status'), loop: $('loop'), frame: $('frame'), screen: $('screen'), empty: $('screenEmpty'),
        overlay: $('overlay'), showBoxes: $('showBoxes'), narrate: $('narrate'), log: $('log'),
        approval: $('approval'), approvalText: $('approvalText'), approvalReason: $('approvalReason'),
        approve: $('approveBtn'), deny: $('denyBtn'),
        engine: $('engine'), engineField: $('engineField'), swarm: $('swarmMode'), swarmField: $('swarmField'),
        lanes: $('lanes'), report: $('report'), reportText: $('reportText'),
    };
    const state = {
        connected: false, running: false, swarmRun: false, approvals: [], elements: [], screen: null,
        lane: 'all', live: new Map(), providersShown: '',
    };

    // ---- status and controls -------------------------------------------------------------------
    function setStatus(text, kind) {
        ui.status.textContent = text;
        ui.status.dataset.kind = kind;
    }
    function syncControls() {
        // While a run is active, the instruction box steers it instead of starting another.
        ui.run.disabled = !state.connected;
        ui.run.textContent = state.running ? 'Steer' : 'Run';
        ui.run.title = state.running ? 'Send this note to the running agents' : '';
        ui.stop.disabled = !state.connected || !state.running;
        ui.engine.disabled = state.running;
        ui.swarm.disabled = state.running || ui.swarmField.dataset.available !== 'true';
    }

    /** Fill the engine picker once per distinct provider list. */
    function showEngines(h) {
        const providers = Array.isArray(h.providers) ? h.providers : [];
        ui.engineField.hidden = providers.length === 0;
        const signature = JSON.stringify([h.engine, providers]);
        if (signature === state.providersShown) return;
        state.providersShown = signature;
        const chosen = ui.engine.value;
        ui.engine.replaceChildren();
        const auto = document.createElement('option');
        auto.value = '';
        auto.textContent = h.engine ? `Default (${h.engine})` : 'Default (no engine has a key)';
        ui.engine.append(auto);
        for (const p of providers) {
            const o = document.createElement('option');
            o.value = p.name;
            o.textContent = p.available ? `${p.label} (${p.model})` : `${p.label}: needs ${p.keyEnv}`;
            o.disabled = !p.available;
            if (!p.available) o.title = `Set ${p.keyEnv} in the service's environment to use ${p.label}.`;
            ui.engine.append(o);
        }
        if ([...ui.engine.options].some((o) => o.value === chosen && !o.disabled)) ui.engine.value = chosen;
        ui.swarmField.dataset.available = String(Boolean(h.swarm));
        ui.swarmField.title = h.swarm ? 'Split the instruction across parallel agents' : 'Swarm mode is not available in this service';
        for (const a of h.agents ?? []) ensureLane(a.kind);
    }

    async function refreshHealth() {
        try {
            const res = await fetch(`${base}/health`, { headers: auth });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const h = await res.json();
            if (h.tokenOk === false) {
                state.connected = false;
                setStatus(NO_TOKEN, 'error');
                syncControls();
                return;
            }
            state.screen = h.screen ?? null;
            if (state.screen?.width && state.screen?.height) {
                ui.frame.style.aspectRatio = `${state.screen.width} / ${state.screen.height}`;
            }
            state.running = Boolean(h.running);
            const target = h.executor === 'recording' ? 'dry run (actions are recorded, not performed)' : `display ${h.display}`;
            const brain = h.provider === 'scripted' ? 'scripted steps' : h.engine ? `engine ${h.engine}` : 'no engine (set an API key)';
            showEngines(h);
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
        ui.screen.src = withToken(`/screen/${encodeURIComponent(screenId)}`);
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
            case 'fastpath': return `Sending to the engine (${ev.reason}).`;
            case 'observe': return ev.elements?.length ? `Looked at the screen and found ${ev.elements.length} elements.` : 'Looked at the screen.';
            case 'plan': return ev.text;
            case 'plan_delta': return '';
            case 'steer': return `You steered: ${ev.text}`;
            case 'stale': return 'The screen changed before acting; taking a fresh look.';
            case 'escalate': return `Thinking harder after a failed step (effort ${ev.effort}).`;
            case 'denied': return `Blocked by the safety gate: ${describeCall(ev.call)}${ev.reason ? ` (${ev.reason})` : ''}.`;
            case 'swarm_plan': return `Swarm plan: ${ev.tasks.map((t) => `${t.id} on ${AGENT_LABELS[t.agent] ?? t.agent}${t.dependsOn?.length ? ` after ${t.dependsOn.join(', ')}` : ''}`).join('; ')}.`;
            case 'swarm_planning': return 'Planning the swarm…';
            case 'task_start': return `Started: ${ev.goal}`;
            case 'task_end': return `Finished (${ev.status}): ${ev.summary}`;
            case 'swarm_report': return `Report: ${ev.text}`;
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

    // ---- lanes: one filter per agent --------------------------------------------------------------
    function ensureLane(agent) {
        if (!agent || ui.lanes.querySelector(`[data-lane="${CSS.escape(agent)}"]`)) return;
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.lane = agent;
        b.textContent = AGENT_LABELS[agent] ?? agent;
        b.setAttribute('aria-pressed', 'false');
        ui.lanes.append(b);
        ui.lanes.hidden = false;
    }
    function selectLane(lane) {
        state.lane = lane;
        for (const b of ui.lanes.querySelectorAll('[data-lane]')) b.setAttribute('aria-pressed', String(b.dataset.lane === lane));
        for (const li of ui.log.children) li.hidden = !inLane(li.dataset.agent);
    }
    const inLane = (agent) => state.lane === 'all' || !agent || agent === state.lane;

    function appendLog(ev) {
        const li = document.createElement('li');
        li.className = `ev ev-${ev.type}${ev.isError ? ' ev-failed' : ''}`;
        li.dataset.type = ev.type;
        if (ev.agent) {
            li.dataset.agent = ev.agent;
            const tag = document.createElement('span');
            tag.className = 'lane-tag';
            tag.textContent = `${AGENT_LABELS[ev.agent] ?? ev.agent}${ev.taskId ? ` ${ev.taskId}` : ''}`;
            li.append(tag, ' ');
            ensureLane(ev.agent);
        }
        li.append(describeEvent(ev));
        li.hidden = !inLane(ev.agent);
        ui.log.append(li);
        if (!li.hidden) li.scrollIntoView({ block: 'nearest' });
        return li;
    }

    /** Streaming model text: one live line per lane, replaced by the plan event that follows. */
    function appendDelta(ev) {
        const key = ev.agent ?? '';
        let li = state.live.get(key);
        if (!li?.isConnected) {
            li = appendLog({ type: 'plan_delta', agent: ev.agent });
            li.classList.add('ev-live');
            li.dataset.text = '';
            state.live.set(key, li);
        }
        li.dataset.text += ev.text ?? '';
        li.lastChild.textContent = li.dataset.text;
    }
    function endDelta(agent) {
        const li = state.live.get(agent ?? '');
        if (li) { li.remove(); state.live.delete(agent ?? ''); }
    }

    // ---- approval ------------------------------------------------------------------------------
    // Parallel swarm tasks can wait for approval at the same time: they queue, oldest first.
    function renderApproval() {
        const ev = state.approvals[0];
        ui.approval.hidden = !ev;
        if (!ev) return;
        const who = ev.agent ? `${AGENT_LABELS[ev.agent] ?? ev.agent}${ev.taskId ? ` (${ev.taskId})` : ''}: ` : '';
        ui.approvalText.textContent = `${who}${describeCall(ev.call, { full: true })}`;
        ui.approvalReason.textContent = ev.reason ? `Why it needs you: ${ev.reason}` : '';
        ui.deny.focus();
    }
    function showApproval(ev) {
        state.approvals.push(ev);
        renderApproval();
    }
    function dropApproval(key) {
        state.approvals = state.approvals.filter((a) => approvalKey(a) !== key);
        renderApproval();
    }
    function hideApproval() {
        state.approvals = [];
        renderApproval();
    }
    async function answerApproval(approved) {
        const ev = state.approvals[0];
        if (!ev) return;
        dropApproval(approvalKey(ev));
        try {
            await post('/approve', { approvalId: approvalKey(ev), approved });
        } catch (err) {
            setStatus(`Couldn't send your answer: ${err.message}`, 'error');
        }
    }

    // ---- events --------------------------------------------------------------------------------
    function onEvent(ev) {
        if (ev.type === 'plan_delta') { appendDelta(ev); return; }
        if (ev.type === 'plan') endDelta(ev.agent);
        appendLog(ev);
        switch (ev.type) {
            case 'run_start':
            case 'swarm_planning':
            case 'swarm_plan':
                if (ev.type !== 'run_start' || !ev.agent) {
                    state.running = true;
                    state.swarmRun = ev.type !== 'run_start';
                    ui.report.hidden = true;
                }
                if (!ev.agent) { state.elements = []; drawOverlay(); }
                break;
            case 'swarm_report':
                ui.reportText.textContent = ev.text;
                ui.report.hidden = false;
                if (ui.narrate.checked) speak(ev.text);
                break;
            case 'observe':
                if (ev.screenId && inLane(ev.agent)) showScreen(ev.screenId, ev.elements);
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
                dropApproval(approvalKey(ev));
                break;
            case 'verify':
                if (ev.screenId && inLane(ev.agent)) showScreen(ev.screenId, ev.elements);
                queueStages('verify', 'understand');
                break;
            default:
                break;
        }
        // In a swarm, a task's own end events carry its taskId; the swarm ends with its report.
        const ended = ev.type === 'swarm_report' || (END_EVENTS.has(ev.type) && !ev.taskId && !(state.swarmRun && ev.type !== 'error'));
        if (ended) {
            state.running = false;
            state.swarmRun = false;
            hideApproval();
            for (const li of state.live.values()) li.remove();
            state.live.clear();
            queueStages(null);
        }
        syncControls();
    }

    function connect() {
        const source = new EventSource(withToken('/events'));
        source.addEventListener('open', () => {
            state.connected = true;
            refreshHealth();
        });
        source.addEventListener('error', () => {
            state.connected = false;
            syncControls();
            if (source.readyState === EventSource.CLOSED) {
                setStatus(`The Skydive service at ${base} refused this page. Start it with --origin ${location.origin}. Retrying…`, 'error');
                refreshHealth(); // says so instead if the refusal was a missing token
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
            headers: { 'content-type': 'application/json', ...auth },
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
            setStatus(state.running ? 'Type a note to steer the run.' : 'Type an instruction first.', 'error');
            ui.instruction.focus();
            return;
        }
        if (state.running) {
            try {
                await post('/steer', { text: instruction });
                ui.instruction.value = '';
            } catch (err) {
                setStatus(`Couldn't steer the run: ${err.message}`, 'error');
            }
            return;
        }
        ui.run.disabled = true;
        ui.report.hidden = true; // a new run's report replaces the last one
        const body = { instruction };
        if (ui.engine.value) body.engine = ui.engine.value;
        if (ui.swarm.checked && !ui.swarm.disabled) body.mode = 'swarm';
        try {
            await post('/run', body); // the run's first event switches the controls to Steer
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
    ui.lanes.addEventListener('click', (e) => {
        const lane = e.target.closest('[data-lane]')?.dataset.lane;
        if (lane) selectLane(lane);
    });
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
