# Skydive Mac App and Plan Engines Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the following:
- a no-touch run mode;
- Claude plan and ChatGPT plan engines, which drive the user's own `claude` and `codex` through a
  per-run MCP endpoint;
- a browser-only service mode for the Mac;
- a Swift menu-bar Mac app that bundles all of the above, built in CI.

**Architecture:**
- **New service pieces:**
  - a JSON-RPC MCP endpoint per run (`/mcp/<runId>`), which runs every call through the existing
    gate and approvals;
  - a plan runner, which spawns a CLI and maps its output to events;
  - a `runMode` setting.
- **Mac app:** it launches the bundled Node service with `--browser-only` and shows the console in
  a WebKit view.

**Tech Stack:** Node 20 ESM with `node:test`, `@modelcontextprotocol/sdk` (a dev dependency, used as
a conformance client in tests), Swift 5.9 with AppKit and WebKit, and GitHub Actions `macos-14`.

**Spec:** `docs/superpowers/specs/2026-12-16-skydive-mac-and-plans-design.md`

## Global Constraints

- **Plan credentials:** Skydive never reads, stores or forwards them. Before spawning a plan CLI it
  deletes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`, `CODEX_API_KEY` and
  `SKYDIVE_TOKEN` from the child's environment.
- **Engine names:** `claude-plan` (label "Claude plan (Claude Code)", command `claude`) and
  `chatgpt-plan` (label "ChatGPT plan (Codex)", command `codex`).
- **No-touch refusal reason:** `no one is watching (no-touch mode): <reason>`.
- **MCP endpoint:**
  - path `/mcp/<runId>`;
  - auth by `Authorization: Bearer <runSecret>` or `x-skydive-token: <runSecret>`;
  - protocol version `2025-06-18`;
  - methods `initialize`, `notifications/initialized`, `tools/list`, `tools/call` and `ping`;
  - answers are `application/json`;
  - a run that is unknown or has ended answers `404`.
- **Copy and commits:** sentence-case copy. Commits end with the attribution lines. No model
  identifiers in commits or docs.

## Review Focus

- A plan CLI that isn't signed in, or that hits a usage limit → the run ends with an `error` event
  carrying the CLI's message, and nothing hangs. Test: Task 3.
- Stop during a plan run → the CLI gets SIGINT, then SIGTERM after 3 s, the run ends `stopped`, and
  the MCP endpoint answers 404 from then on. Test: Task 3.
- An MCP `tools/call` for a gated action → the same classify, permissions, approval and events as a
  loop run. A denied action returns an MCP error result, not a crash. Test: Task 2.
- No-touch mode with an action set to Ask → refused at once, with no approval event. Test: Task 1.
- The Mac app's service child dies → the menu shows "Service stopped" and offers Restart. Test:
  Task 6, as a unit test of the supervisor logic.

---

### Task 1: No-touch run mode
- **Files:**
  - `skydive/src/settings.js` (`runMode`, default `attended`);
  - `skydive/src/safety.js` (choice `unattended` gives the no-touch refusal);
  - `skydive/src/server.js` (the snapshot maps `ask` to `unattended` when `runMode` is
    `no-touch`);
  - `skydive/src/cli.js` (in no-touch mode, swarm kinds drop `browser_use`);
  - the matching tests.
- **Tests:**
  - in safety: an `unattended` choice gives a deny with the no-touch reason;
  - in settings: `runMode` is validated;
  - in server: "no-touch mode refuses ask-group actions at once, with no approval request".

### Task 2: Per-run MCP endpoint
- **Files:** `skydive/src/mcp.js`, exporting `createMcpHandler({getRun})` and
  `MCP_TOOLS(executor)`; `skydive/src/server.js` (routing, and run registration with a secret);
  `skydive/test/mcp.test.js`.
- **Tools:**
  - `screenshot` returns MCP image content (base64 PNG);
  - `click` `{x,y,button?}` maps to left, right or double click;
  - `type` `{text}`, `key` `{keys}`, `scroll` `{x,y,direction,amount}` and `wait` `{seconds}`;
  - `navigate` `{url}` and `go_back` only when the executor has browser tools.

  Each call goes through `classify(call, screen, run.permissions)`, then approvals through the run's
  `requestApproval`, then `emit` action and result. Denials return `isError:true` content.
- **Tests:**
  - the official SDK client connects, lists the tools, and calls screenshot and click;
  - a risky `type` triggers an approval;
  - a blocked action returns `isError`;
  - a wrong secret gets 401, and an ended run gets 404.

### Task 3: Plan runner
- **Files:**
  - `skydive/src/agents/plan.js`, exporting `PLAN_ENGINES`, `findPlanCli(name, env)` and
    `runPlanAgent({vendor, goal, mcp:{url, secret}, emit, signal, maxTurns, env, command?})`, which
    resolves to `{status, summary}`;
  - fake CLIs: `skydive/test/fixtures/fake-claude.js` and `fake-codex.js`, which read their args,
    call the MCP URL with the SDK client, and print stream-json or JSONL;
  - `skydive/test/plan.test.js`.
- **Tests:**
  - claude and codex runs each produce `plan` text and a real MCP click, and finish done with a
    summary;
  - the "not signed in" exit becomes an error event with the CLI's message;
  - Stop sends SIGINT, then SIGTERM, and the run ends stopped;
  - the child environment has no API keys;
  - the args contain the exact documented flags.

### Task 4: Engine wiring
- **Files:** `skydive/src/providers/registry.js` (`availableProviders` adds the plan engines, with
  `available` meaning the command is on `PATH`), `skydive/src/settings.js` (engine validation
  accepts them), `skydive/src/server.js` and `skydive/src/cli.js`.
- **Behaviour:**
  - a single run whose engine is a plan engine runs `runPlanAgent` against the run's executor
    through MCP;
  - a swarm worker whose engine is a plan engine becomes an external agent;
  - the swarm planner uses the first API engine, or falls back to one task.
- **Tests:**
  - in server: a single run with engine `claude-plan` (with the fake CLI on `PATH`) emits plan
    text, an MCP action and done;
  - in settings: `claude-plan` and `chatgpt-plan` are valid engines.

### Task 5: Browser-only mode (the Mac path)
- **Files:** `skydive/src/cli.js`, where `--browser-only` means:
  - no X11;
  - the single-run executor is a persistent headless Playwright executor with the browser tools;
  - perception is off;
  - the desktop and browser-use kinds are unavailable;
  - no-touch is the default run mode.

  On `darwin`, `--browser-only` is implied. Test: `skydive/test/cli.test.js` with `--browser-only`
  checks `/health` and a scripted run navigating the test site.

### Task 6: The Mac app
- **Files:**
  - `macos/Package.swift`;
  - `macos/Sources/SkydiveApp/*.swift`: the app delegate and menu, `ServiceSupervisor`,
    `ConsoleWindow` (WebKit) and `StaticServer` for the console build;
  - `macos/Tests/SkydiveAppTests/*.swift`, covering the supervisor's restart logic and argument
    building;
  - `macos/scripts/build-app.sh`, which assembles `Sonix Skydive.app` with Node, the service, the
    console and `Info.plist` (with `LSUIElement`);
  - `.github/workflows/macos-app.yml`, which runs `swift test`, `build-app.sh`, launches the bundled
    service headless and checks `/health`, then uploads the zip.
- **Verification:** CI checks on the PR.

### Task 7: Docs
- The README gets "Mac app" and "Claude and ChatGPT plans" sections. The architecture doc gets the
  MCP endpoint and the plan runner. Run every suite, then commit.
