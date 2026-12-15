# Sonix Skydive — real-time agentic computer-use system (design)

Status: approved by the user in conversation ("yes, build the working agent").

## Intent
Turn the `web/` demo (Supertonic 3 TTS) into **Sonix Skydive**: a console that drives a
working agent which perceives a graphical desktop, reasons about it with a multimodal
model, acts through OS-level input, verifies the result, and loops until the goal is met.
Supertonic stays as the on-device voice ("Sonix") that narrates progress and asks for approval.

## Goals
- Working closed loop: Observe → Understand → Plan → Execute → Verify → (Adapt) → repeat.
- Real OS-level execution (mouse, keyboard, drag, scroll) on an X11 display.
- Safe by default: runs on a sandboxed virtual display, permission gate for risky actions,
  human-in-the-loop approval, kill switch, step/time budget.
- Web console: live screen feed, loop-stage indicator, instruction input (text + voice),
  action log, approve/deny, stop.
- Everything testable offline via a scripted model provider and a recording executor.

## Non-goals
- macOS/Windows executors, multi-user hosting, authentication/SaaS, training any model.
- Replacing the existing TTS SDKs in other language directories.

## Anti-goals
- An agent that touches the user's real desktop by default.
- API keys in the browser.
- A mockup that only animates the loop.

## Constraints
- A browser cannot inject OS input, so execution lives in a local Node service.
- Sandbox has Node 22, Xvfb, ImageMagick; no xdotool preinstalled, no ANTHROPIC_API_KEY, so
  live-model runs cannot be verified here — only the loop, executor and UI can.
- `assets/` (ONNX models) is absent from the checkout; narration must degrade gracefully.

## Approaches considered
1. **Local Node service + web console (chosen).** Service owns model calls, executor and
   safety; console talks to it over HTTP + Server-Sent Events. Trade-off: two processes.
2. Browser-only with `getDisplayMedia`. Can see, cannot act — fails the goal.
3. Python agent service. Equivalent capability, but adds a second toolchain; the repo's
   web app and tooling are already Node/Vite.

## Design
`skydive/` (new, ESM, minimal deps: `@anthropic-ai/sdk`):
- `loop.js` — the feedback loop; emits typed events (`observe`, `plan`, `action`,
  `verify`, `recover`, `done`, `error`, `approval_request`); honors abort + budgets.
- `providers/` — `claude.js` (Claude computer-use tool; screenshot in, tool_use out) and
  `scripted.js` (deterministic, for tests).
- `executors/` — `x11.js` (xdotool + ImageMagick `import`, targets a given `DISPLAY`) and
  `recording.js` (tests). Common interface: `screenshot()`, `perform(action)`.
- `safety.js` — classifies actions; risky ones (typing shell/credential patterns, key
  combos like ctrl+alt+del, anything off-display) need approval; default-deny on timeout.
- `server.js` — `POST /run`, `POST /approve`, `POST /stop`, `GET /events` (SSE),
  `GET /screen` (latest PNG); binds to 127.0.0.1 only; CORS limited to the console origin.
- `sandbox.sh` — starts Xvfb on a private `DISPLAY` for the agent to drive.
Web console (`web/`): rebranded to Sonix Skydive; loop visualization, screen feed,
instruction box with Web Speech API mic input, action log, approve/deny, stop; narration
through the existing Supertonic code when models are present, silent otherwise.

## Left to the builder
Exact UI styling, event payload field names, retry/backoff constants, and the xdotool
install path in the sandbox (apt from allowed mirrors).
