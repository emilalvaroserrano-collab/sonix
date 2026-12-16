# Sonix Skydive architecture

Sonix Skydive is a real-time agent that uses a computer through its screen, mouse and keyboard.
This page maps each layer of the design to the code, follows one turn of the loop, and lists the
events the service sends to the console. For setup and the safety model, see
[`skydive/README.md`](../skydive/README.md).

## Layers

| Layer | What it does | Code |
|---|---|---|
| Perception | Captures the screen, scales it to fit the model's limits, and reads its text and controls. Re-reads only the regions that changed. | `skydive/src/executors/x11.js` (capture), `skydive/src/executors/scale.js`, `perception/skydive_perception/` (OCR, diff, YOLO26), `skydive/src/perception.js` (client, element list, `click_element`, `wait_for_text`) |
| Input | Turns an instruction typed in the console, or dictated with the Web Speech API, into a run. | `web/console.js`, `POST /run` in `skydive/src/server.js` |
| Cognitive engine | The chosen engine plans the next actions from the screenshot, the element list and the history. Claude uses its native computer use tool; OpenAI, Grok, OpenRouter and Gemini share one OpenAI-compatible adapter with a `computer` function. Simple commands skip the model entirely. | `skydive/src/providers/registry.js`, `skydive/src/providers/claude.js`, `skydive/src/providers/openai-compat.js`, `skydive/src/fastpath.js` |
| Swarm | The main engine plans tasks with dependencies; a scheduler runs ready tasks in parallel on their agents, each with its own engine, and the main engine writes the report. | `skydive/src/swarm.js`, `skydive/src/agents.js`, `skydive/src/config.js` |
| Browser agents | Playwright and Selenium executors with page-element grounding; browser-use behind a Python bridge; Midscene's vision agent. | `skydive/src/executors/playwright.js`, `skydive/src/executors/selenium.js`, `skydive/src/agents/browser-use.js`, `skydive/native/browser_use_bridge.py`, `skydive/src/agents/midscene.js` |
| Real time | MIT-SHM capture, frame thumbnails, the adaptive screen watcher, settle and stale-batch checks. | `skydive/src/executors/png.js`, `skydive/src/frames.js`, `skydive/src/watcher.js`, `skydive/src/realtime.js` |
| Execution engine | Injects mouse and keyboard input through XTEST and maps coordinates from screenshot space back to the real screen. Every action first passes the safety gate. | `skydive/native/xinject.py`, `skydive/src/executors/xinject.js`, `skydive/src/executors/x11.js`, `skydive/src/safety.js` |
| Feedback loop | Runs observe, understand, plan, execute, verify and adapt. Feeds every result and a fresh screenshot back to the model, and recovers from errors. | `skydive/src/loop.js` |
| Human in the loop | Asks you to approve risky actions, streams every step to the console, and stops when you press Stop. | `skydive/src/server.js`, `web/console.js` |
| Voice | Supertonic text-to-speech reads the plan and approval requests aloud when narration is on. | `web/tts.js`, `web/helper.js` |

The model provider and the executor are interfaces (`skydive/src/types.js`). The tests swap in a
scripted provider and a recording executor, so the whole loop runs without a model or a display.

## One turn of the loop

```
          ┌──────────────────────────────────────────────────────────────┐
          ▼                                                              │
   Observe: screenshot ──▶ perception ──▶ "Detected elements" list       │
          │                                                              │
   Understand + Plan: Claude returns text and zero or more tool calls    │
          │                       │                                      │
          │ no calls ──▶ done      ▼                                      │
          │              safety gate: ok / ask you / refuse              │
          │                       │                                      │
   Execute: actions run in order; the first failure skips the rest       │
          │                                                              │
   Verify: a fresh screenshot and every result go back to Claude ───────┘
   Adapt: errors become error results. 3 failed steps in a row, 50 steps,
          or Stop end the run.
```

- **Coordinates.** Claude sees a screenshot scaled to at most 2,576 px on the long edge and 4,784
  visual tokens. The executor scales clicks back to real pixels.
- **Batches.** Claude may return several actions at once. They run in order. After the first
  failure, every later action is answered with
  `Not executed: an earlier computer action in this turn failed.`
- **Grounding.** With perception on, each screenshot the model sees is followed by a numbered list
  of the elements on screen. Claude can use `click_element` to click one by its id instead of
  estimating coordinates. `click_element` becomes an ordinary click before it reaches the safety
  gate. `wait_for_text` waits until the given text appears.
- **Instant commands.** An instruction like `click Save` or `press enter` is parsed locally.
  If perception finds exactly one exact match for the target, the action runs through the same
  loop, gate and events, with no model call. Anything else goes to Claude.

## Swarm

```
 POST /run {mode: "swarm"}
        │
   main engine: complete(PLAN_SCHEMA) ──▶ tasks [{id, agent, goal, dependsOn}]   (≤ 8; invalid → one task)
        │
   scheduler: a task starts when its dependencies are done and a slot is free (--max-parallel)
        ├── desktop task     ─ holds the one desktop lock ─ runAgent on the X display
        ├── playwright task  ─ fresh Chromium ─ runAgent with DOM grounding ─ browser closed after
        ├── selenium task    ─ fresh Chrome   ─ runAgent with DOM grounding ─ browser closed after
        ├── browser_use task ─ your approval first ─ Python bridge ─ browser-use
        └── midscene task    ─ own Chromium ─ Midscene act(); actions through the safety gate
        │
   main engine: complete(REPORT_SCHEMA) ──▶ swarm_report
```

- **Inputs from earlier tasks.** A task's goal includes the summaries of the tasks it depends on.
  A task whose dependency did not finish is `skipped`, and so is everything that depends on it.
- **Shared screens.** Loop-driven tasks run through `runAgent`, so every action passes the safety
  gate. Two tasks never share a browser page.
- **Approvals.** Approvals are keyed `taskId/callId`, so parallel tasks cannot answer each other's.
- **Stop.** Stop aborts every task and marks unstarted ones `stopped`. The report is then the joined
  summaries, with no model call.

## Real-time features

The swarm design (`docs/superpowers/specs/2026-12-15-sonix-skydive-swarm-design.md`) weighs 32
real-time techniques. What the code does today:

| # | Technique | Status |
|---|---|---|
| 01 | Zero-copy frame processing | Partly: MIT-SHM capture avoids the socket copy; PNG encoding still copies. |
| 02 | Hardware-accelerated capture | Built: MIT-SHM in `xinject.py`, `import` as fallback. |
| 03 | Dynamic frame-rate adaptation | Built: the watcher halves its interval while the screen changes and doubles it when idle. |
| 04 | Frame differencing | Built: 64x40 thumbnails and changed-pixel fractions; perception diffs tiles. |
| 05 | Region of interest | Have: perception re-reads only changed regions. The regions are not passed to the model. |
| 06 | Duplicate frame elimination | Built: an unchanged screenshot goes to the model as text. |
| 07 | Incremental visual encoding | Partly: only through #06. The models take whole images. |
| 08 | Persistent model sessions | Have: keep-alive HTTP, a persistent injector and perception service. Browsers are per task. |
| 09 | KV-cache reuse | Not applicable: the provider owns the KV cache; #10 is the client-side lever. |
| 10 | Prefix caching | Built: `cache_control` on Claude; append-only history elsewhere so provider caches hit. |
| 11 | Streaming token generation | Built: `plan_delta` events, a live line in the console. |
| 12 | Speculative decoding | Not applicable: no cloud API exposes it. |
| 13 | Structured action decoding | Built: strict function schemas where supported; the safety gate validates everything. |
| 14 | Parallel perception and reasoning | Partly: swarm agents run concurrently. Background pre-analysis of settled frames is not built. |
| 15 | Asynchronous action dispatch | Built: browser agents act concurrently; events never block the loop. |
| 16 | Event-driven UI state detection | Built: settle (two unchanged frames or 1.5 s) instead of fixed sleeps. |
| 17 | Intelligent keyboard shortcuts | Built for instant commands (`save`, `undo`, …). The model gets no extra shortcut hint. |
| 18 | Accessibility tree caching | Built: the browser element list is cached until the page changes. |
| 19 | Adaptive visual resolution | Have: `zoom`. The base resolution stays fixed so coordinates stay valid. |
| 20 | GPU-accelerated preprocessing | Built, untested: CUDA, DirectML or CoreML ONNX Runtime providers when installed. |
| 21 | Model quantization | Built: INT8 YOLO26 (static by default, dynamic optional) with parity checks. |
| 22 | Dynamic model routing | Partly: `auto` picks a provider with a key, and requests retry with backoff. Failover to another provider mid-run is not built. |
| 23 | Predictive UI state verification | Built: after an instant `type … into …`, OCR must show the text. |
| 24 | Action sequence batching | Have: Claude batches; OpenAI-compatible providers use parallel tool calls. |
| 25 | Stale-action cancellation | Built: a batch with coordinates or element ids is refused when the screen changed since the last screenshot the model was sent. After three refusals in a row, the next batch runs unchecked so that a moving screen can't trap the agent. |
| 26 | Context window compression | Built for the OpenAI-compatible providers (older screenshots become text). Claude stays append-only. |
| 27 | Latest-frame prioritization | Built: the watcher keeps only the newest frame. |
| 28 | Zero-blocking event queues | Built: a console more than 8 MiB behind is disconnected. |
| 29 | Adaptive reasoning depth | Built: effort rises one level after a failed step (Claude, OpenAI). |
| 30 | Continuous feedback verification | Have: a verify screenshot after every step. |
| 31 | Human input priority scheduling | Built: `POST /steer`; Approve and Stop preempt. |
| 32 | Automatic error recovery | Have: errors go back to the model, 3 failures in a row end the run. Provider failover and restarting a crashed browser agent are not built. |

## Settings and permissions

`skydive/src/settings.js` keeps the settings in layers, lowest first: the defaults, the `--config`
file, the saved settings file, then command-line flags (which lock their field). Each run takes one
snapshot when it starts, so a save never changes a run in progress. The snapshot carries the
engines, the enabled swarm agents, how many run at once, the step limit, the effort level, the
approval wait, and the permissions.

The safety gate tags every "ask you" verdict with a group: `risky_command`, `secret`,
`system_keys` or `long_hold`. `classify(call, screen, permissions)` turns a group set to `allow`
into ok, and one set to `block` into a refusal ("blocked by your settings: …"). It never relaxes a
refusal. The desktop loop, every swarm loop task and Midscene's gate all pass the run's
permissions, so one policy covers every agent. browser-use's per-task start approval sits outside
the gate and always asks.

## Plan engines and the MCP endpoint

`claude-plan` and `chatgpt-plan` run whole tasks in the user's own Claude Code or Codex
(`skydive/src/agents/plan.js`). For each plan run or swarm task, the service opens an MCP endpoint
(`skydive/src/mcp.js`) at `/mcp/<id>`:
- **How it works:** it speaks Streamable HTTP with JSON responses.
- **Access:** it is authorised by a one-run secret, which the CLI gets in `SKYDIVE_MCP_TOKEN`.
- **Tools:** screenshot, click, type, key, scroll and wait, plus navigate and go_back on browsers.
- **The gate:** each call goes through `classify` with the run's permissions, approvals, and
  action and result events, exactly like a loop step.
- **Lifetime:** the endpoint answers 404 once its run has ended.
- **How the CLIs are started:**
  - **Claude Code:** `-p` with `--output-format stream-json --verbose`, the MCP config,
    `--strict-mcp-config`, `--allowedTools mcp__skydive__*` and `--permission-mode dontAsk`.
  - **Codex:** `exec --json --sandbox read-only --ephemeral`, with the MCP server given through
    `-c` overrides.
- **Output and Stop:** their text becomes `plan` events. Stop sends SIGINT, then SIGTERM after
  3 s.

`--browser-only` (the default on macOS) replaces the X11 executor with one headless Playwright
browser. It turns perception off, leaves out the desktop and browser-use agents, and makes
no-touch the default run mode. In no-touch mode the run's permissions map *ask* to *unattended*,
which the gate refuses at once with "no one is watching (no-touch mode)". `--serve-console DIR`
serves the built console from `127.0.0.1` and allows its origin.

## HTTP interface

The service listens on `127.0.0.1:8787`. A request whose `Host` is not that address, or whose
`Origin` is not allowed, gets `403`. Every route except `/health` and `OPTIONS` also needs the
per-launch access token, sent as `x-skydive-token` or as `?token=` (which `EventSource` and `<img>`
need), and answers `401` without it. The CLI prints the console link that carries the token. Agent
browsers start with fresh profiles and never see it, so a page an agent opens can't approve, steer,
stop or watch a run. `/health` reports `tokenOk` for the token it was sent.

| Route | Answer |
|---|---|
| `GET /health` | Status, `running`, the model-space `screen` size, the executor and capture mode, the `engine`, every provider with `available` and its `keyEnv` (never a key), the swarm `agents` with their engines, `swarm`, `maxParallel`, the number of `sseClients`, and the perception service. |
| `GET /events` | Server-Sent Events. On connect, it replays the current run. Frames carry ids, so a reconnecting `EventSource` (`Last-Event-ID`) gets only the events it missed. |
| `GET /screen/:id` | A PNG screenshot that an event refers to. The service keeps the latest 200. |
| `POST /run` `{instruction, engine?, mode?}` | `202 {runId, mode}`, where `mode` is `fast`, `agent` or `swarm`. `engine` is `provider` or `provider:model`; one without a key gets `400`. `mode: "swarm"` gets `400` where the service has no swarm (scripted mode). `409` if a run is active. `400` if the instruction is empty or over 4,000 characters. `413` if the body is over 64 KiB. |
| `POST /steer` `{text}` | `202`. The note goes to the running agents before their next model call. `409` if no run is active, `400` if the text is empty. |
| `POST /approve` `{approvalId, approved}` | `204`, or `404` if no approval with that id is waiting. A swarm task's approval id is `taskId/id`. |
| `POST /stop` | `204`. The run ends with `stopped` before its next action. |
| `POST /mcp/<id>` | A plan run's MCP endpoint (JSON-RPC), authorised by that run's own secret, not the console token. `404` once the run has ended. |
| `GET /settings` | The current settings, the defaults, the fields locked by command-line flags (with the flag), the agent kinds this machine can run, the permission groups, the always-blocked rules, the settings file's path, and `fileError` if the file was skipped. |
| `PUT /settings` `{settings}` | Merges the given fields over the current settings, validates and saves them, and answers like `GET /settings`. Answers `400 {error, field}` for a bad or locked value (nothing is saved), and `500` if the file can't be written. Applies from the next run. |

## Events

Every event carries `runId`. Screenshots are sent as `screenId`, never inline. Events from a swarm
task also carry `agent` and `taskId`.

| Event | Fields | Meaning |
|---|---|---|
| `run_start` | `instruction`, `mode?` | A run began. `mode: "fast"` marks an instant command. |
| `fastpath` | `handled`, `reason` | The instruction looked like an instant command but went to Claude, and `reason` says why. |
| `observe` | `screenId`, `elements?` | The first screenshot, and the elements perception found on it. |
| `plan` | `text` | What the model says it will do next. |
| `action` | `call` | An action is about to run. |
| `approval_request` | `id`, `call`, `reason` | The gate needs your answer. Answer with `POST /approve`. |
| `approval_result` | `id`, `approved` | Your answer, or a denial when the 60 s timeout or Stop came first. |
| `result` | `id`, `isError`, `text` | The outcome of one action. |
| `recover` | `call`, `error` | An action failed, and the error goes back to the model. |
| `verify` | `screenId`, `elements?` | The screenshot taken after a step's actions. |
| `done` | | The model is finished. |
| `stopped` | | You pressed Stop. |
| `budget` | `maxSteps` | The step budget ran out. |
| `error` | `message` | The run failed, for example after a refusal or 3 failed steps in a row. |
| `plan_delta` | `text`, `agent?` | Model text as it streams, coalesced every 50 ms. Live only: not replayed on reconnect. |
| `steer` | `text` | Your steering note, as it goes to the model. |
| `stale` | | The screen changed since the model's screenshot, so the batch was refused. |
| `escalate` | `effort` | Effort was raised after a failed step. |
| `denied` | `call`, `reason` | Midscene: the safety gate refused an action. |
| `swarm_planning` | | The main engine is planning the swarm. Stop works from here on. |
| `swarm_plan` | `tasks` | The swarm's tasks. |
| `task_start` | `taskId`, `agent`, `goal` | A swarm task started. |
| `task_end` | `taskId`, `agent`, `status`, `summary` | A swarm task ended: `done`, `failed`, `budget`, `stopped` or `skipped`. |
| `swarm_report` | `text` | The swarm's report; the last event of a swarm run. |

Elements are `{id, kind, label, box: [x0, y0, x1, y1], center, conf}` in screenshot pixels.
`kind` is `text` for OCR lines and the detector's class name for controls.

## Console stages

The console's loop indicator lights the stage the agent is in:

- `observe` and `verify` light up when their events arrive.
- `understand` lights up while the model is working on a new screenshot.
- `plan` lights up when the model replies.
- `execute` lights up for actions and approval requests.

Each stage stays lit for at least 180 ms, so a fast loop is still readable.
