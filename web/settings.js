/**
 * Sonix Skydive settings page: reads GET /settings and /health, and saves with PUT /settings.
 * Everything from the service is written with textContent, never as HTML.
 */
import { NO_TOKEN, createApi, readToken, serviceBase } from './service.js';

const AGENTS = {
    desktop: { label: 'Desktop', text: 'Mouse and keyboard on the agent’s display.' },
    playwright: { label: 'Playwright', text: 'A browser it drives through the page’s elements.' },
    selenium: { label: 'Selenium', text: 'Chrome through chromedriver.' },
    browser_use: { label: 'browser-use', text: 'Runs model-written Python on this computer, which the safety gate can’t check. Each task still asks you before it starts.' },
    midscene: { label: 'Midscene', text: 'Acts on what it sees in a browser page, and checks results visually.' },
};
const CHOICES = [['allow', 'Allow'], ['ask', 'Ask'], ['block', 'Block']];
const ALLOW_WARNING = 'Agents will do this without asking you. If a model gets one wrong, nothing stops it.';
const EFFORT_LABELS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Maximum' };
const RUN_MODE_LABELS = { attended: 'Attended: agents may ask me', 'no-touch': 'No-touch: never wait for me' };

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
};

const base = serviceBase();
const api = createApi(base, readToken());
const ui = {
    status: $('status'), fileNote: $('fileNote'), engine: $('engine'), engineModel: $('engineModel'),
    agents: $('agents'), maxParallel: $('maxParallel'), maxSteps: $('maxSteps'), effort: $('effort'),
    approvalTimeoutS: $('approvalTimeoutS'), runMode: $('runMode'), permissions: $('permissions'), lockedRules: $('lockedRules'),
    save: $('saveBtn'), reset: $('resetBtn'), saveStatus: $('saveStatus'),
};
let info = null; // the last GET /settings answer
let providers = [];

function setStatus(text, kind) {
    ui.status.textContent = text;
    ui.status.dataset.kind = kind;
}

// ---- engines ---------------------------------------------------------------------------------
function providerOptions(select, { first, unsupported = [] }) {
    select.replaceChildren(el('option', { value: first[0], textContent: first[1] }));
    for (const p of providers) {
        const o = el('option', { value: p.name, textContent: p.available ? p.label : `${p.label}: ${p.plan ? 'not installed' : `needs ${p.keyEnv}`}` });
        if (!p.available) {
            o.disabled = true;
            o.title = p.plan ? `${p.hint}, then restart the service.` : `Set ${p.keyEnv} in the service's environment to use ${p.label}.`;
        } else if (unsupported.includes(p.name)) {
            o.disabled = true;
            o.title = `This agent can't use ${p.label}.`;
        }
        select.append(o);
    }
}

const splitEngine = (text) => {
    if (!text || text === 'auto') return ['auto', ''];
    const i = text.indexOf(':');
    return i < 0 ? [text, ''] : [text.slice(0, i), text.slice(i + 1)];
};
const joinEngine = (provider, model) => (provider === 'auto' || provider === '' ? provider : model.trim() ? `${provider}:${model.trim()}` : provider);

function modelPlaceholder(select, input) {
    const p = providers.find((x) => x.name === select.value);
    input.placeholder = p?.plan ? 'Set in your own CLI' : p ? `Default: ${p.model}` : 'Provider’s default model';
    input.disabled = select.disabled || !p || Boolean(p.plan);
    if (p?.plan) input.value = '';
}

// ---- building the form -----------------------------------------------------------------------
function buildAgents() {
    ui.agents.replaceChildren();
    for (const [kind, meta] of Object.entries(AGENTS)) {
        const available = info.kinds.includes(kind);
        const id = `agent-${kind}`;
        const toggle = el('input', { type: 'checkbox', id, disabled: !available });
        const engine = el('select', { className: 'agent-engine', ariaLabel: `${meta.label} engine` });
        const unsupported = kind === 'midscene' ? ['claude', 'claude-plan', 'chatgpt-plan'] : kind === 'browser_use' ? ['claude-plan', 'chatgpt-plan'] : [];
        providerOptions(engine, { first: ['', 'Same as main engine'], unsupported });
        const model = el('input', { type: 'text', className: 'agent-model', spellcheck: false, ariaLabel: `${meta.label} model` });
        engine.addEventListener('change', () => modelPlaceholder(engine, model));
        const row = el('div', { className: 'agent' },
            el('label', { className: 'agent-name', htmlFor: id }, toggle, el('span', { textContent: meta.label })),
            el('p', { className: kind === 'browser_use' ? 'agent-text agent-warning' : 'agent-text', textContent: available ? meta.text : `${meta.text} Not available on this machine.` }),
            el('div', { className: 'engine-pick' }, engine, model),
            el('p', { className: 'locked-note', hidden: true }),
            el('p', { className: 'field-error', role: 'alert' }));
        row.dataset.agent = kind;
        row.querySelector('.field-error').dataset.errorFor = `agents.${kind}`;
        ui.agents.append(row);
    }
}

function buildPermissions() {
    ui.permissions.replaceChildren();
    for (const group of info.groups) {
        const warning = el('p', { className: 'perm-warning', textContent: ALLOW_WARNING, hidden: true });
        const choice = el('fieldset', { className: 'perm-choice' }, el('legend', { className: 'visually-hidden', textContent: group.label }));
        for (const [value, label] of CHOICES) {
            const input = el('input', { type: 'radio', name: `perm-${group.id}`, value });
            input.addEventListener('change', () => { warning.hidden = value !== 'allow'; });
            choice.append(el('label', { className: `choice choice-${value}` }, input, el('span', { textContent: label })));
        }
        const row = el('div', { className: 'perm' },
            el('div', { className: 'perm-text' }, el('h3', { textContent: group.label }), el('p', { textContent: group.description })),
            choice, warning,
            el('p', { className: 'field-error', role: 'alert' }));
        row.dataset.group = group.id;
        row.querySelector('.field-error').dataset.errorFor = `permissions.${group.id}`;
        ui.permissions.append(row);
    }
    ui.lockedRules.replaceChildren(...info.lockedRules.map((r) => el('li', { textContent: r })));
}

function lock(field, control, note) {
    const flag = info.locked[field];
    for (const c of [control].flat()) c.disabled = Boolean(flag) || c.disabled;
    if (note) {
        note.hidden = !flag;
        note.textContent = flag ? `Set by ${flag} on the command line. Restart without it to change this here.` : '';
    }
}
const lockNote = (field) => document.querySelector(`[data-locked-for="${field}"]`);

/** Put `s` into the form. Locked fields always show their pinned value. */
function fill(s) {
    const [provider, model] = splitEngine(s.engine);
    ui.engine.value = provider;
    ui.engineModel.value = model;
    modelPlaceholder(ui.engine, ui.engineModel);
    for (const row of ui.agents.children) {
        const kind = row.dataset.agent;
        const a = s.agents[kind];
        const toggle = row.querySelector('input[type="checkbox"]');
        const select = row.querySelector('select');
        const input = row.querySelector('.agent-model');
        toggle.checked = info.kinds.includes(kind) && a.enabled;
        const [p, m] = a.engine ? splitEngine(a.engine) : ['', ''];
        select.value = p;
        input.value = m;
        modelPlaceholder(select, input);
    }
    ui.maxParallel.value = String(s.maxParallel);
    ui.maxSteps.value = String(s.maxSteps);
    ui.effort.value = s.effort;
    ui.approvalTimeoutS.value = String(s.approvalTimeoutS);
    ui.runMode.value = s.runMode ?? 'attended';
    for (const row of ui.permissions.children) {
        const value = s.permissions[row.dataset.group];
        for (const input of row.querySelectorAll('input')) input.checked = input.value === value;
        row.querySelector('.perm-warning').hidden = value !== 'allow';
    }
}

function applyLocks() {
    lock('engine', [ui.engine, ui.engineModel], lockNote('engine'));
    lock('maxParallel', ui.maxParallel, lockNote('maxParallel'));
    lock('maxSteps', ui.maxSteps, lockNote('maxSteps'));
    lock('effort', ui.effort, lockNote('effort'));
    for (const row of ui.agents.children) {
        const kind = row.dataset.agent;
        const note = row.querySelector('.locked-note');
        lock(`agents.${kind}.engine`, [row.querySelector('select'), row.querySelector('.agent-model')], note);
        if (kind === 'browser_use' && info.locked['agents.browser_use.enabled']) lock('agents.browser_use.enabled', row.querySelector('input[type="checkbox"]'), note);
    }
}

const number = (input) => (input.value.trim() === '' ? null : Number(input.value));

/** The settings the form describes. */
function collect() {
    const agents = {};
    for (const row of ui.agents.children) {
        const engine = joinEngine(row.querySelector('select').value, row.querySelector('.agent-model').value);
        agents[row.dataset.agent] = { enabled: row.querySelector('input[type="checkbox"]').checked, engine: engine || null };
    }
    const permissions = {};
    for (const row of ui.permissions.children) permissions[row.dataset.group] = row.querySelector('input:checked')?.value ?? 'ask';
    return {
        engine: joinEngine(ui.engine.value, ui.engineModel.value),
        agents,
        maxParallel: number(ui.maxParallel),
        maxSteps: number(ui.maxSteps),
        effort: ui.effort.value,
        approvalTimeoutS: number(ui.approvalTimeoutS),
        runMode: ui.runMode.value,
        permissions,
    };
}

function clearErrors() {
    for (const p of document.querySelectorAll('[data-error-for]')) p.textContent = '';
}

function showError(err) {
    const field = err.field ?? '';
    const target = document.querySelector(`[data-error-for="${CSS.escape(field)}"]`)
        ?? document.querySelector(`[data-error-for="${CSS.escape(field.split('.').slice(0, 2).join('.'))}"]`);
    const message = field && err.message.startsWith(`${field}: `) ? err.message.slice(field.length + 2) : err.message;
    if (target) target.textContent = message.charAt(0).toUpperCase() + message.slice(1);
    ui.saveStatus.dataset.kind = 'error';
    ui.saveStatus.textContent = target ? 'Not saved. Fix the field marked below and save again.' : `Not saved: ${message}`;
    target?.closest('.field, .agent, .perm, .settings-section')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function render(described) {
    info = described;
    providerOptions(ui.engine, { first: ['auto', 'Automatic: the first provider with a key'] });
    ui.effort.replaceChildren(...info.effortLevels.map((v) => el('option', { value: v, textContent: EFFORT_LABELS[v] ?? v })));
    ui.runMode.replaceChildren(...(info.runModes ?? ['attended']).map((v) => el('option', { value: v, textContent: RUN_MODE_LABELS[v] ?? v })));
    buildAgents();
    buildPermissions();
    fill(info.settings);
    applyLocks();
    ui.fileNote.hidden = !info.fileError;
    ui.fileNote.textContent = info.fileError ? `The service ${info.fileError}. Saving here writes a fresh file.` : '';
}

// ---- actions ---------------------------------------------------------------------------------
async function save() {
    clearErrors();
    ui.save.disabled = true;
    ui.saveStatus.dataset.kind = '';
    ui.saveStatus.textContent = 'Saving…';
    try {
        render(await api('/settings', { method: 'PUT', body: { settings: collect() } }));
        ui.saveStatus.dataset.kind = 'ok';
        ui.saveStatus.textContent = 'Saved. Applies from the next run.';
    } catch (err) {
        showError(err);
    } finally {
        ui.save.disabled = false;
    }
}

function resetToDefaults() {
    clearErrors();
    const s = structuredClone(info.defaults);
    // Fields pinned on the command line keep their value; the service would refuse a change.
    for (const field of Object.keys(info.locked)) {
        const keys = field.split('.');
        const last = keys.pop();
        const from = keys.reduce((o, k) => o[k], info.settings);
        keys.reduce((o, k) => o[k], s)[last] = from[last];
    }
    fill(s);
    ui.saveStatus.dataset.kind = '';
    ui.saveStatus.textContent = 'Defaults filled in. Save to keep them.';
}

async function load() {
    try {
        const health = await api('/health');
        if (health.tokenOk === false) {
            setStatus(NO_TOKEN, 'error');
            return;
        }
        providers = Array.isArray(health.providers) ? health.providers : [];
        render(await api('/settings'));
        const scripted = health.provider === 'scripted';
        if (scripted) {
            ui.engine.disabled = true;
            ui.engineModel.disabled = true;
        }
        setStatus(scripted
            ? `Connected to the service at ${base}. It replays a script, so engine choices don't apply.`
            : `Connected to the service at ${base}. Settings are stored in ${info.path}.`, 'ok');
        ui.save.disabled = false;
        ui.reset.disabled = false;
    } catch (err) {
        setStatus(err.status === 404
            ? `The service at ${base} has no settings. Update and restart it.`
            : `Can't reach the Skydive service at ${base}. Start it with "npm start" in skydive/, then reload.`, 'error');
    }
}

ui.save.addEventListener('click', save);
ui.reset.addEventListener('click', resetToDefaults);
ui.engine.addEventListener('change', () => modelPlaceholder(ui.engine, ui.engineModel));
load();
