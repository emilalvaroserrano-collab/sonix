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
| Cognitive engine | Claude plans the next actions from the screenshot, the element list and the history. Simple commands skip the model entirely. | `skydive/src/providers/claude.js`, `skydive/src/fastpath.js` |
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

## HTTP interface

The service listens on `127.0.0.1:8787`. A request whose `Host` is not that address, or whose
`Origin` is not allowed, gets `403`.

| Route | Answer |
|---|---|
| `GET /health` | Status, `running`, the model-space `screen` size, executor, provider and model, and the perception service. |
| `GET /events` | Server-Sent Events. On connect, it replays the current run. Frames carry ids, so a reconnecting `EventSource` (`Last-Event-ID`) gets only the events it missed. |
| `GET /screen/:id` | A PNG screenshot that an event refers to. The service keeps the latest 200. |
| `POST /run` `{instruction}` | `202 {runId, mode}`, where `mode` is `fast` or `agent`. `409` if a run is active. `400` if the instruction is empty or over 4,000 characters. `413` if the body is over 64 KiB. |
| `POST /approve` `{approvalId, approved}` | `204`, or `404` if no approval with that id is waiting. |
| `POST /stop` | `204`. The run ends with `stopped` before its next action. |

## Events

Every event carries `runId`. Screenshots are sent as `screenId`, never inline.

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

Elements are `{id, kind, label, box: [x0, y0, x1, y1], center, conf}` in screenshot pixels.
`kind` is `text` for OCR lines and the detector's class name for controls.

## Console stages

The console's loop indicator lights the stage the agent is in:

- `observe` and `verify` light up when their events arrive.
- `understand` lights up while the model is working on a new screenshot.
- `plan` lights up when the model replies.
- `execute` lights up for actions and approval requests.

Each stage stays lit for at least 180 ms, so a fast loop is still readable.
