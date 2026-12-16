# Skydive Settings and Permissions Page Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Settings page beside the console where the user picks the following, saved to a file
and applied from the next run:
- engines;
- the agent kinds that may run;
- limits;
- Allow, Ask or Block for each of the gate's "ask" groups.

**Architecture:**
- **Gate:** the gate tags each "ask" verdict with a group, and a permissions policy maps the group
  to allow, ask or block. `classify(call, screen, permissions)` applies it, and every caller passes
  the current run's permissions.
- **Settings store:** `settings.js` validates the settings, layers them, and persists them.
- **Service:** it serves `GET` and `PUT /settings` and snapshots the settings at the start of each
  run.
- **CLI:** it builds the store from defaults, `--config`, the saved file and flags.
- **Page:** `web/settings.html` is a plain Vite page that uses the console's token handling.

**Tech Stack:** Node 20 ESM with `node:test`, vanilla JS and CSS under Vite, and Playwright for the
page's e2e test.

**Spec:** `docs/superpowers/specs/2026-12-16-skydive-settings-design.md`

## Global Constraints

- **Group ids:** `risky_command`, `secret`, `system_keys`, `long_hold`.
- **Allowed values:** each group is `allow`, `ask` or `block`, with `ask` as the default.
- **Limits:**
  - `maxSteps` is 1–200, default 50.
  - `effort` is one of `low`, `medium`, `high`, `xhigh`, `max`, default `high`.
  - `approvalTimeoutS` is 10–600, default 60.
  - `maxParallel` is 1–8, default 3.
- **Block rules can't be unlocked:** non-web URLs, link-local and metadata addresses, off-screen
  points, unknown tools, malformed input.
- **browser-use always asks first:** its start approval stays, whatever the permissions say.
- **Settings file:** `$SKYDIVE_SETTINGS`, else `$XDG_CONFIG_HOME/sonix-skydive/settings.json`, else
  `~/.config/sonix-skydive/settings.json`. It is written atomically with mode 0600.
- **Layering:** defaults, then `--config`, then the saved file, then flags. A flag-set value is
  locked and named.
- **No API keys:** never in the page, the payloads or the file.
- **Access:** every `/settings` route needs the access token (it is a non-health route).
- **Copy:** sentence case, no "Submit", errors say what to do. Commits end with the attribution
  lines.

## Review Focus

- A hand-edited or corrupt settings file → the service still starts, warns on stderr, uses the
  layers below it, and the page says the file was ignored. Test: Task 2.
- Saving while a run is active → that run keeps its snapshot, and the next run uses the new values.
  Test: Task 3.
- A change to a flag-locked field → `400` naming the flag. The other fields are not saved either.
  Test: Task 3.
- Every agent turned off → `400` "turn on at least one agent". Test: Task 2.
- The settings folder can't be written → `500`, with the message "cannot write settings to <path>:
  …", and the old values stay in effect. Test: Task 2.

---

### Task 1: Permission groups in the gate

**Files:**
- Modify: `skydive/src/safety.js`, `skydive/src/loop.js`, `skydive/src/swarm.js`,
  `skydive/src/agents.js`, `skydive/src/agents/midscene.js`
- Test: `skydive/test/safety.test.js`, `skydive/test/loop.test.js`, `skydive/test/midscene.test.js`

**Interfaces:**
- Produces:
  - `PERMISSION_GROUPS: {id, label, description}[]`, in the order `risky_command`, `secret`,
    `system_keys`, `long_hold`.
  - `LOCKED_RULES: string[]`.
  - `classify(call, screen, permissions?) → {risk, reason?, group?}`.
  - The `runAgent` option `permissions`.
  - The `runSwarm` option `permissions`, forwarded to loop agents.
  - The `buildAgents` option `permissions`, forwarded to Midscene's gate.
  - The `runMidsceneAgent` option `permissions`.

- [ ] **Step 1: Write the failing tests.**
  - In `safety.test.js`:
    - **"approve verdicts carry their permission group":** `sudo ls` → `risky_command`;
      `sk-ant-…` → `secret`; `ctrl+alt+delete` → `system_keys`; a 30 s `hold_key` → `long_hold`.
    - **"a policy turns a group to allow or block, and never unlocks a deny":**
      - `{risky_command:'allow'}` → ok;
      - `{secret:'block'}` → deny, reason matching `/blocked by your settings/`;
      - a `file://` navigate with any policy → deny.
  - In `loop.test.js`, **"permissions reach the gate: allow runs without asking, block never
    runs":**
    - `type 'sudo ls'` with `{risky_command:'allow'}` runs, with no `approval_request` event;
    - with `'block'` there is an error result and nothing is executed.
  - In `midscene.test.js`, **"the Midscene gate honours permissions":** `createGate({...,
    permissions:{risky_command:'block'}})('Input', {value:'sudo reboot'})` rejects with
    `/blocked by your settings/`.
- [ ] **Step 2: Run them.** Run `node --test test/safety.test.js test/loop.test.js
  test/midscene.test.js`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - Add the group to every `approve(...)` in `classify`.
  - Apply the policy at the end of `classify`.
  - Thread `permissions` through `loop.execute`, `runSwarm` (into each loop task's options),
    `buildAgents` → midscene, and `createGate`.
- [ ] **Step 4: Run all tests.** Run `cd skydive && npm test`. Expected: all pass.
- [ ] **Step 5: Commit.** Message: `skydive: permission groups in the safety gate, with a per-run
  allow/ask/block policy`.

### Task 2: Settings store

**Files:**
- Create: `skydive/src/settings.js`, `skydive/test/settings.test.js`

**Interfaces:**
- Produces:
  - `DEFAULT_SETTINGS`.
  - `settingsPath(env) → string`.
  - `class SettingsError extends Error {field}`.
  - `validateSettings(input, {kinds}) → Settings`.
  - `createSettingsStore({path, base, locked, kinds, fs?}) → {get(), save(input), describe(),
    fileError}`.
- `Settings` is `{engine, agents:{[kind]:{enabled, engine|null}}, maxParallel, allowBrowserUse,
  maxSteps, effort, approvalTimeoutS, permissions:{[group]:value}}`.
- `locked` is `{[field]: flagText}`, for example `{maxParallel:'--max-parallel 4'}`.
- `describe()` returns `{settings, defaults, locked, kinds, groups: PERMISSION_GROUPS, lockedRules:
  LOCKED_RULES, path, fileError}`.

- [ ] **Step 1: Write the failing tests** in `settings.test.js`:
  - **"defaults match today's behaviour"**;
  - **"the path follows SKYDIVE_SETTINGS, then XDG_CONFIG_HOME, then ~/.config"**;
  - **"save validates, writes atomically with mode 0600, and get returns the new snapshot"**:
    `statSync(path).mode & 0o777 === 0o600`;
  - **"invalid values are refused naming the field"**: `maxSteps: 0`, `effort: 'huge'`,
    `permissions.secret: 'maybe'`, unknown agent kind, `engine: 42` → `SettingsError` with
    `.field`;
  - **"turning every agent off is refused"**: the message matches `/at least one agent/`;
  - **"a corrupt file is ignored with fileError set, and the layers below apply"**;
  - **"a locked field cannot change, and nothing is saved"**: the error names the flag;
  - **"an unwritable folder fails with the path, and get still returns the old values"**;
  - **"an agent kind this machine cannot run cannot be enabled"**.
- [ ] **Step 2: Run them.** Run `node --test test/settings.test.js`. Expected: FAIL (the module is
  missing).
- [ ] **Step 3: Implement `settings.js`.**
  - The layering is: `{...DEFAULT_SETTINGS, ...base}`, then the file, then `locked` values (from
    `base`).
  - Write to a temporary file in the same folder, then `renameSync`. Create the folder with mode
    0700.
- [ ] **Step 4: Run the tests.** Run `node --test test/settings.test.js`. Expected: PASS.
- [ ] **Step 5: Commit.** Message: `skydive: a validated, layered settings store`.

### Task 3: Service routes and CLI wiring

**Files:**
- Modify: `skydive/src/server.js`, `skydive/src/cli.js`, `skydive/src/config.js` (only if needed)
- Test: `skydive/test/server.test.js`, `skydive/test/cli.test.js`

**Interfaces:**
- Consumes: Task 2's store and Task 1's `permissions` option.
- Produces:
  - **Service options:** `createService({settings})`, where `settings` is a store.
  - **Routes:**
    - `GET /settings` returns `200 describe()`.
    - `PUT /settings {settings}` returns `200 describe()`; `400 {error, field}`; or
      `500 {error}`.
    - Without a store, the routes return `404`.
  - **Per run:** `startRun` snapshots `settings.get()` once and passes `maxSteps`,
    `approvalTimeoutMs = approvalTimeoutS*1000` and `permissions` to `runAgent`. To `runSwarm` it
    passes the whole snapshot as `settings`.

- [ ] **Step 1: Write the failing tests** in `server.test.js`:
  - **"GET and PUT /settings read and save through the store; bad input is 400 with the
    field"**;
  - **"a save during a run applies from the next run"**: run 1 is gated on an approval; PUT
    `permissions.risky_command:'block'`; release run 1, which still asked; run 2 gets a blocked
    result;
  - **"settings routes need the access token"**.

  In `cli.test.js`, **"cli saves settings to SKYDIVE_SETTINGS and a flag locks its field"**: spawn
  with `--max-parallel 4` and `SKYDIVE_SETTINGS` in a temporary folder; PUT `maxParallel 5` → 400
  naming `--max-parallel`; PUT `maxSteps 20` → 200, and the file holds `maxSteps: 20`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **Server routes:** `PUT` reads JSON through the existing 64 KiB `readJson`. Map a
    `SettingsError` to 400, and a write error to 500.
  - **CLI store:** the CLI builds `base` from `loadConfig`, plus `maxSteps`/`effort` from flags.
    `locked` covers each flag the user actually passed (check `process.argv` for the option names).
  - **CLI per run:**
    - The swarm callback uses `ctx.settings`: enabled kinds, `allowBrowserUse`, per-agent engines,
      `maxParallel`, `maxSteps`, `permissions`.
    - `makeProvider` takes `effort` from the snapshot.
    - Health reports agents from the current settings.
  - **CLI startup:** log `fileError` on stderr.
- [ ] **Step 4: Run all tests.** Run `cd skydive && npm test`. Expected: all pass.
- [ ] **Step 5: Commit.** Message: `skydive: settings routes, per-run snapshots, and CLI layering`.

### Task 4: The Settings page

**Files:**
- Create: `web/settings.html`, `web/settings.js`, `web/service.js`, `web/test/settings.e2e.mjs`
- Modify: `web/console.js` (import the token helpers from `service.js`), `web/index.html` (a
  header link), `web/style.css`, `web/vite.config.js` (build input `settings.html`),
  `web/package.json` (add the e2e file)

**Interfaces:**
- Consumes: Task 3's routes, and `/health` for the providers.
- Produces:
  - `service.js` exports `readToken()`, `serviceBase()` and `api(path, {method, body})`.
  - `api` sends `x-skydive-token` and throws `Error(detail.error)` on a non-2xx answer.

- [ ] **Step 1: Write the failing e2e** in `settings.e2e.mjs`. It spawns the CLI with
  `--recording --no-perception`, `OPENAI_API_KEY` set, and `SKYDIVE_SETTINGS`/`SKYDIVE_TOKEN` in a
  temporary folder.
  - **"the page shows engines, agents, limits and permissions from the service"**:
    - OpenAI is enabled and the others are disabled, with their key variable in a title;
    - the locked rules are listed.
  - **"saving writes the file and survives a reload"**: set `risky_command` to Block and steps to
    20, Save; "Saved. Applies from the next run." appears; the file matches; after a reload the
    page shows the same values.
  - **"a bad value shows the service's message by its field and saves nothing"**: steps 500 → the
    field error is shown and the file is unchanged.
  - **"allowing a group shows the warning first"**: picking Allow for `secret` shows the warning
    copy next to it.
  - **"reset to defaults restores Ask everywhere after Save"**.
  - **"without the token the page says how to get one"**.
- [ ] **Step 2: Run it.** Run `cd web && node --test test/settings.e2e.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement the page and the shared token module.** Add the console header link
  "Settings". The design comes from the frontend-design pass.
- [ ] **Step 4: Run every web test.** Run `cd web && npm run test:e2e`. Expected: all pass.
- [ ] **Step 5: Commit.** Message: `web: a settings and permissions page`.

### Task 5: Docs

- [ ] Update `skydive/README.md` (a Settings section, and the effect of a flag on the page) and
  `docs/skydive-architecture.md` (the routes, and the groups in the gate). Run every suite, then
  commit with the message `docs: settings and permissions`.
