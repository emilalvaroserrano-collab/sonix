# Sonix Skydive on the Mac, with Claude and ChatGPT plans: design

## Why

The user wants Skydive as an app on their own Mac, running on the Claude and ChatGPT plans they
already pay for instead of API keys. They asked for "what's best in a no-touch mode", so the
decisions below are mine, made for unattended use.

## Decisions

### 1. No-touch mode

Runs never wait on a person, and they never act on your own screen.

- **Approvals:** anything a permission group would *Ask* about is refused at once, with the reason
  "no one is watching (no-touch mode)". Allow and Block behave as before, and the always-blocked
  rules still apply.
- **Where agents act:**
  - **On the Mac:** headless browsers only (Playwright, Selenium, Midscene), which never move your
    cursor and never touch your apps or windows. The desktop agent is off, because on a Mac it
    would drive your real screen. A single run uses a headless Playwright browser instead.
  - **On Linux:** the private `:99` display, as today.
- **browser-use is unavailable.** It needs a per-task human approval, which no-touch mode can't
  give.
- **Setting:** a Settings field, `runMode: "no-touch" | "attended"`. The Mac app starts in
  no-touch mode. The Linux service defaults to attended, which is today's behaviour.

### 2. Plan engines

There are two new engines: **Claude plan (Claude Code)** and **ChatGPT plan (Codex)**.

- **Your own tool, your own login.** Skydive starts the user's own installed, unmodified `claude`
  or `codex` command, which uses the login the user already made in it. Skydive never reads,
  stores or forwards plan credentials. API-key variables are removed from that process's
  environment so the plan is what gets used.
- **Policy, checked in the Claude Code docs:**
  - **Allowed:** "an end user … signing in to the unmodified Claude Code binary with their own
    Claude subscription".
  - **Not allowed:** apps that "collect, store, or intermediate Claude.ai credentials", or route
    plan credentials "on behalf of their users".

  Skydive is a personal tool that launches the user's own CLI, so it stays on the allowed side. The
  same rules mean this mode must not be offered to other people. OpenAI's Codex terms couldn't be
  read from this environment (their docs host is blocked), and the README says so.
- **How a plan run works:**
  - **MCP endpoint per run:** each plan run gets its own endpoint, `/mcp/<runId>`, which takes a
    one-run secret as a bearer token or `x-skydive-token`.
  - **Tools:** it offers Skydive's action tools for that run's executor. These are screenshot,
    click, type, key, scroll and wait, plus navigate and go_back for browsers.
  - **The gate:** every call goes through the same safety gate, permissions, approvals, events and
    Stop as any other run.
  - **Lifetime:** the endpoint stops working when the run ends.
- **Claude Code invocation** (flags from the official docs):

  ```
  claude -p <goal> --output-format stream-json --verbose --mcp-config <json>
    --strict-mcp-config --allowedTools mcp__skydive__* --permission-mode dontAsk
    --max-turns <maxSteps> --append-system-prompt <rules>
  ```

  The MCP config sends `x-skydive-token`. Stop sends SIGINT, then SIGTERM after a grace period.
- **Codex invocation** (flags from `codex --help`, version 0.178.0):

  ```
  codex exec --json --skip-git-repo-check --ephemeral --sandbox read-only -C <empty temp dir>
    -c mcp_servers.skydive.url="<url>"
    -c mcp_servers.skydive.bearer_token_env_var="SKYDIVE_MCP_TOKEN" <goal>
  ```

  The token goes in that variable. The JSONL events are `thread.started`, `turn.started`,
  `item.started`, `item.updated`, `item.completed` (with item types `agent_message`,
  `mcp_tool_call` and `reasoning`), `turn.completed` and `turn.failed`.

  Known gap: Codex keeps its own shell tool. Read-only, in an empty folder, is the most this
  version's flags allow. It can still read files the user can read, and the README says so.
- **Mapping to events:** the CLI's text becomes `plan` events. Its tool calls show up as Skydive's
  own `action` and `result` events, because they arrive through the MCP endpoint. The CLI's final
  message becomes the summary. A failure, including a usage limit, becomes an `error` with the
  CLI's own message.
- **Availability:** an engine is available when its command is on `PATH`. If it isn't signed in,
  the run fails with the CLI's own message, such as "Not logged in". Plan engines work for single
  runs and as swarm workers. A swarm's planner needs structured output, so it stays on an
  API-key engine when there is one, and falls back to one task otherwise.

### 3. The Mac app

- **What it is:** a menu-bar app, "Sonix Skydive", for Apple Silicon on macOS 14 or later, written
  in Swift with AppKit and WebKit.
- **What it bundles:** a Node runtime, the Skydive service and the built console. On first launch
  it installs Playwright's Chromium into `~/Library/Application Support/Sonix Skydive`.
- **How it runs the service:** it starts the service in no-touch mode on `127.0.0.1` with a fresh
  access token, and serves the console from the same origin the service allows.
- **What you see:** a window with the console (a WebKit view with the token), and a menu with Open
  console, Settings, Stop all runs and Quit. Quitting stops the service.
- **No macOS permission prompts:** no-touch mode never needs Screen Recording or Accessibility.
- **One unavoidable step:** the build is not signed with an Apple Developer ID, so the first launch
  needs right-click → Open. The README says how.

### 4. Not in this build

- Driving the Mac's own screen, an attended "hands-on" mode. It needs a macOS executor and the
  Screen Recording and Accessibility permissions.
- A Linux VM sandbox on the Mac.
- Notarization.

## Verification

- **Tested here:** everything Node is tested in this Linux environment against fake `claude` and
  `codex` programs. These speak the documented output formats and really call the MCP endpoint.
- **Built on GitHub's macOS runners:** the Mac app is compiled and smoke-tested there by a workflow
  on this branch. It builds the app bundle, starts the bundled service, and checks `/health`. The
  results are read from the PR's checks.
- **Not tested anywhere:** neither a real plan login nor the app on the user's own Mac. The final
  report says so.
