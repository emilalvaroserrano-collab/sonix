# Sonix Skydive

Sonix Skydive is an agent that uses a computer the way a person does. You tell it what to do in plain
language. It looks at the screen, decides on the next step, moves the mouse and types, then checks
the result. It keeps going until the job is done, and it asks you first before doing anything risky.

A cloud model of your choice does the reasoning: Claude, OpenAI, Grok, OpenRouter or Gemini. In
swarm mode, the main engine splits an instruction into tasks and several agents work on them at
once, each with its own engine: the desktop agent, Playwright, Selenium, browser-use and Midscene.
A local perception service reads the screen with OCR, so the agent can find things by their text
and simple commands can run without a model call. Supertonic, the text-to-speech engine in this
repository, can read each step aloud.

```
 web/ console ──HTTP + SSE──▶ skydive/ service ──XTEST──▶ X display (Xvfb :99 by default)
  (browser)                     │  loop, safety gate,          ▲
                                │  approvals, swarm            │ screenshots (MIT-SHM)
                                ├──▶ main engine: Claude | OpenAI | Grok | OpenRouter | Gemini
                                ├──▶ swarm agents: desktop, Playwright, Selenium, browser-use, Midscene
                                └──▶ perception/ (OCR + YOLO26, 127.0.0.1:8788)
```

[`docs/skydive-architecture.md`](../docs/skydive-architecture.md) covers the layers, the loop and
the event protocol.

## Quick start

You need Linux with X11 (or Xvfb), Node 22 or newer, Python 3.10 or newer with `libX11` and
`libXtst`, and ImageMagick (`import`). On Debian or Ubuntu:

```bash
sudo apt-get install xvfb imagemagick xterm libx11-6 libxtst6
```

1. **Give the service a model key.** For Claude, run `ant auth login` or set `ANTHROPIC_API_KEY`.
   For the others, set `OPENAI_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY` or `GEMINI_API_KEY`
   (see [Engines](#engines)). The service reads keys on the machine it runs on. The browser never
   sees them.
2. **Start a private display** for the agent, with a terminal on it:
   ```bash
   cd skydive && ./sandbox.sh          # Xvfb on :99, 1280x800
   ```
3. **Start the service** in another shell:
   ```bash
   cd skydive && npm install && npm start     # listens on http://127.0.0.1:8787
   ```
4. **Optional: start perception** so the agent reads the screen and instant commands work:
   ```bash
   cd perception && python3 -m venv .venv && .venv/bin/pip install -e .
   .venv/bin/python -m skydive_perception.server       # http://127.0.0.1:8788
   ```
   Start it before the service, which checks for it once at startup.
5. **Open the console:**
   ```bash
   cd web && npm install && npm run dev               # http://localhost:3000
   ```
   Then open the link the service printed at start, `http://localhost:3000/#token=…`. The token
   proves the page is yours: without it the console can't start, steer, approve, stop or watch a
   run. A page that one of the agents opens in its own browser never has it, so an agent can't
   press **Allow** on its own approval. It's a new random token on every start; set
   `SKYDIVE_TOKEN` to keep one.

Type an instruction, for example "Open a terminal and print the date", and press **Run**. To watch
the sandbox display yourself, run `x11vnc -display :99` and connect a VNC viewer.

To try everything without Claude or a display, replay a script against the recording executor:

```bash
npm start -- --recording --scripted demo/click-and-type.json
```

### Settings page

Open **Settings** from the console header (`/settings.html`) to choose:
- **Engines:** the main engine, and an engine for each agent.
- **Agents:** which agents a swarm may use, including browser-use, and how many run at once.
- **Limits:** the step limit, the effort level, and how long an approval waits.
- **Permissions:** see [Safety model](#safety-model).

**Save** applies from the next run; a run already going keeps the settings it started with.

**Where settings are kept.** Settings are saved to `~/.config/sonix-skydive/settings.json`
(`$XDG_CONFIG_HOME` is honoured; `SKYDIVE_SETTINGS` names another file). The file is written with
mode 0600 and holds no API keys. Keys stay in the service's environment, and the page only shows
which providers have one.

**Which value wins.** From lowest to highest: the defaults, the `--config` file, the saved settings,
then command-line flags. A value set by a flag is shown locked on the page, with the flag named. To
change it there, restart without the flag. If the settings file can't be read or holds a bad value,
the service starts anyway: it warns, skips the file, and the page says so.

### Service options

| Flag | Default | Meaning |
|---|---|---|
| `--engine E` | `auto` | Main engine: `auto`, a provider (`claude`, `openai`, `grok`, `openrouter`, `gemini`) or `provider:model`. |
| `--agent KIND=E` | the main engine | Engine for one swarm agent (repeatable), e.g. `--agent playwright=gemini`. |
| `--config FILE` | | JSON settings file; see [Swarm](#swarm). Flags override it. |
| `--max-parallel N` | `3` | Swarm tasks that may run at the same time (1 to 8). |
| `--allow-browser-use` | off | Enable the browser-use agent. Read [its safety note](#browser-use) first. |
| `--headed` | off | Show the swarm's browser windows instead of running them headless. |
| `--display :N` | `:99` | The X display to drive. Any display other than the sandbox's must be named explicitly. |
| `--port N` | `8787` | HTTP port. The service binds `127.0.0.1` only. |
| `--model ID` | | Shorthand for `--engine claude:ID`. |
| `--effort LEVEL` | `high` | `low`, `medium`, `high`, `xhigh` or `max`. Locks the field on the Settings page. |
| `--max-steps N` | `50` | Step budget per run (1 to 200). Locks the field on the Settings page. |
| `--origin URL` | the Vite dev server | Browser origin allowed to call the service (repeatable). |
| `--no-fallbacks` | | Turn off Claude's server-side refusal fallbacks (on by default). |
| `--perception-url U` / `--no-perception` | `http://127.0.0.1:8788` | Where to find perception, or run on screenshots alone. |
| `--scripted FILE` | | Replay scripted model steps instead of calling a model. |
| `--recording` | | Record actions instead of touching a display. |

## Engines

| Provider | Key variable | Default model | How it acts |
|---|---|---|---|
| `claude` | `ANTHROPIC_API_KEY` or `ant auth login` | `claude-opus-5-5` | Claude's native computer use tool |
| `openai` | `OPENAI_API_KEY` | `gpt-5` | one `computer` function, strict schema |
| `grok` | `XAI_API_KEY` | `grok-4` | the same function, OpenAI-compatible API |
| `openrouter` | `OPENROUTER_API_KEY` | `openai/gpt-5` | the same function, OpenAI-compatible API |
| `gemini` | `GEMINI_API_KEY` | `gemini-2.5-pro` | the same function, Gemini's OpenAI-compatible API |

- **`auto`** picks the first provider with a key, in the order claude, openai, gemini, grok,
  openrouter.
- **Per-run choice.** The console's engine picker chooses per run. Providers without a key are
  greyed out and name the variable to set.
- **Model names are checked at startup.** The service warns when a provider does not list the
  configured model. The non-Claude defaults could not be checked when this was written, so set the
  model you want with `provider:model`.
- **Other base URLs.** `SKYDIVE_<PROVIDER>_BASE_URL` points a provider at another
  OpenAI-compatible endpoint, such as a gateway or a local server.

### Claude and ChatGPT plans

Two more engines run on the plans you already pay for, instead of API keys:

| Engine | Uses | What you need |
|---|---|---|
| `claude-plan` | your own Claude Code (`claude`) | Claude Code installed and signed in with your Claude plan |
| `chatgpt-plan` | your own Codex (`codex`) | Codex installed and signed in with your ChatGPT plan |

Choose one in the console's engine picker or on the Settings page. They are never picked by `auto`.

**How a plan run works:**
- **Your own CLI does the thinking.** Skydive starts your own, unmodified command. The CLI acts on
  the screen only through Skydive's tools, which it reaches through a private MCP endpoint that
  exists for that one run.
- **The same rules apply.** Every click and keystroke goes through the same safety gate,
  permissions, approvals and Stop as any other run.
- **Skydive never sees your login.** It never reads, stores or passes on your plan's login; the
  CLI uses the one it already has. API-key variables are removed from the CLI's environment, so
  your plan is what gets used. If the CLI isn't signed in, or your plan hits its usage limit, the
  run ends with the CLI's own message.

**Limits:**
- **What doesn't run on a plan engine:** Midscene and browser-use. They have their own model loops,
  so they use an API engine or sit out.
- **Swarm planning:** a swarm whose main engine is a plan is planned by an API engine if you have
  one; otherwise it runs as one task.
- **Live features:** streamed partial text, steering, and stale-click checks don't reach inside the
  CLI's own loop.
- **Codex's own shell:** Codex keeps its shell tool. Skydive starts it read-only, in an empty
  folder, but it can still read files your account can read.

**Terms:**
- **Claude Code:** its terms allow you to sign in to your own, unmodified Claude Code with your own
  plan. They don't allow apps that collect or pass on plan logins, or that offer plan access to
  other people. So use this mode for yourself only.
- **Codex:** OpenAI's Codex terms couldn't be checked from the build environment. Read them before
  relying on this mode.

Every provider gets the same tools, history and safety gate. The OpenAI-compatible providers keep
the last few screenshots in full and replace older ones with text, so long runs stay inside the
context window. Claude's history stays append-only, and its prompt prefix is cached.

## Swarm

Tick **Swarm** in the console, or send `{"mode": "swarm"}` to `POST /run`. The main engine splits
the instruction into at most 8 tasks with dependencies. Tasks whose dependencies are done run in
parallel, up to `--max-parallel`. When all tasks are done, the main engine writes a report.

| Agent | What it drives | Needs |
|---|---|---|
| `desktop` | the X display, through the computer-use loop | always available; one desktop task at a time |
| `playwright` | a fresh headless Chromium per task, with page-element grounding | Playwright |
| `selenium` | a fresh headless Chrome per task, through WebDriver | a matching chromedriver: `scripts/fetch-chromedriver.sh` |
| `browser_use` | the browser-use library in its own browser | `--allow-browser-use` and a Python venv; see below |
| `midscene` | Midscene's vision-driven agent in its own Chromium | the optional `@midscene/web` package and a non-Claude vision model |

- **Separate engines.** Each agent can use its own engine. Set one with `--agent kind=engine` or in
  a config file:

  ```json
  {
    "engine": "claude",
    "maxParallel": 3,
    "agents": {
      "playwright": { "engine": "openai:gpt-5" },
      "selenium": { "engine": "gemini" },
      "midscene": { "engine": "openrouter:qwen/qwen3-vl" }
    }
  }
  ```

- **Browser agents.** Playwright and Selenium tasks get a list of the page's interactive elements
  with every screenshot. They can click one by its id (`click_element`), and they can `navigate`
  (http and https only) and `go_back`.
- **Results and approvals.** A task's summary is passed to the tasks that depend on it. Approvals
  from parallel tasks queue in the console, each labelled with its agent and task.
- **Stop.** Stop ends every task, and the swarm closes the browsers it opened.

### browser-use

browser-use 1.0 works by having the model write Python code that runs on this computer. The safety
gate judges mouse and keyboard actions, so it cannot judge that code. browser-use is therefore off
unless you start the service with `--allow-browser-use`. Even then, each browser-use task asks you
first, in the console, before it starts. Run it only on a machine where that is acceptable.
Install it with:

```bash
cd skydive && python3 -m venv .cache/bu-venv && .cache/bu-venv/bin/pip install -r native/requirements-browser-use.txt
```

### Midscene

[Midscene](https://github.com/web-infra-dev/midscene) (MIT) locates elements from screenshots alone,
with a vision model. Install it with `npm install` (it is an optional dependency). Midscene has no
Claude model family, so it needs another provider. If your main engine is Claude, the agent uses
the first other provider that has a key. If no other provider has a key, the agent is left out.

Each of its actions passes the safety gate:
- typing and key presses are classified like any other action;
- navigation is limited to http and https;
- file-chooser uploads are refused.

Midscene's pointer actions use its own coordinates, so the gate cannot check their bounds. For an
unusual model name, set the family with `SKYDIVE_MIDSCENE_MODEL_FAMILY` (for example `qwen3-vl`).

## Real-time engine

- **Fast screenshots.** On X11 the injector captures through MIT-SHM. That takes about 11 ms at
  1280x800 on the build machine, against about 73 ms for ImageMagick `import`. The service falls
  back to `import` where MIT-SHM is unavailable.
- **Settle, don't sleep.** After each batch of actions, the desktop agent waits until two
  consecutive frames are unchanged, or 1.5 s, before it takes the verifying screenshot.
- **Stale actions are refused.** If the screen changed since the last screenshot the model was
  sent, a batch with coordinates or element ids does not run, and the model is asked to look again.
  The screenshot the service takes after each batch for the console doesn't count, because the
  model never sees it. On a screen that never holds still (a video or an animation), after three
  refused batches in a row the next one runs without the check, and the log says so.
- **No duplicate images.** A screenshot identical to the last one the model saw is sent as text.
- **Steer.** While a run is active, the console's Run button becomes **Steer**. Your note goes to
  the agents before their next model call (`POST /steer`).
- **Live text.** Model text streams into the log as it is written.
- **Effort rises after a failed step.** After a failed step, the effort setting goes up one level,
  on providers that support it.
- **Slow consoles are disconnected.** A console that falls 8 MiB behind on events is disconnected,
  so it never slows the agent down.

## Instant commands

When perception is running, a few command shapes run locally, with no model call, as soon as the
target on screen is unambiguous:

- `click Save`, `double-click report.txt`, `right-click Desktop`
- `type "hello world" into Search` (or `type "…"` to type at the cursor)
- `press enter`, `press ctrl+s`, `press page down`
- shortcuts on their own: `save`, `copy`, `paste`, `undo`, `redo`, `select all`, `find`,
  `new tab`, `close tab`

After `type "…" into …`, the text must show up in the next OCR read of the screen, or the
command ends with "typed text not visible".

A command runs locally only when exactly one on-screen text matches the target exactly. Anything
else goes to Claude: an ambiguous or partial match, a target that isn't visible, or any other
phrasing. The log says why. Instant commands pass the same safety gate as everything else.

## Safety model

- **Private display by default.** The agent drives the `:99` sandbox. Pointing it at your own
  desktop takes an explicit `--display`.
- **Local only.** The service listens on `127.0.0.1` and rejects requests whose `Origin` or `Host`
  is not on its allow-list. That blocks other websites and DNS-rebinding pages from driving it.
- **Every action goes through a gate.** The gate refuses:
  - coordinates outside the screen and unknown tools;
  - malformed input;
  - waits longer than 5 minutes.

  By default it asks you before it does any of these:
  - types something that looks like a destructive shell command (`sudo`, `rm -rf`, `curl … | sh`,
    `mkfs`, `dd`, `shutdown`, …);
  - types something that looks like a credential (API keys, cloud keys, private keys);
  - presses system key combinations (`ctrl+alt+Delete`, `super+l`, …);
  - holds a key for more than 10 s.

  On the Settings page, each of these four groups can be set to **Allow** (no prompt), **Ask** or
  **Block** (refused, and the model is told your settings blocked it). The refusals above are
  locked and can't be turned off. browser-use's per-task approval always stays, whatever the
  groups say.
- **Approvals time out as a denial.** An approval you don't answer within 60 s (changeable on the
  Settings page) counts as a denial.
  Claude is told that the action was denied and that it should not retry.
- **Stop works at any point.** Stop ends the run before its next action, including while an
  approval is waiting.
- **Limits.** A run stops after 50 steps, or after 3 steps in a row that fail.

The gate cannot judge what a click will do inside an application. Run the agent on the sandbox
display, or on a machine where its mistakes are cheap.

## Perception and YOLO26

The perception service (`perception/`) answers `POST /analyze` with the text and controls on the
screen, each with an id and a box. It only re-reads the parts of the screen that changed. On a
4-core CPU at 1280x800, the first full read takes about 1.3 s. After a one-line change it takes
about 0.3 s, and an unchanged frame takes under 0.1 s.

YOLO26 control detection is optional. The stock YOLO26 weights are trained on everyday objects and
do not know UI controls, so OCR does most of the work until you fine-tune a model
(`perception/scripts/train_ui.py`). To add a detector:

```bash
cd perception && .venv/bin/pip install -e '.[export]'
.venv/bin/python scripts/export_yolo26.py            # writes models/yolo26n.onnx
```

**Licence note:** Ultralytics and the YOLO26 weights are AGPL-3.0. They are used only by the
export and training scripts, as an optional extra. The runtime uses ONNX Runtime and does not
import Ultralytics. No weights are committed to this repository. Check the AGPL terms before you
distribute a model you exported or trained.

## Tests

```bash
cd skydive && npm test                 # unit, integration and swarm end-to-end; X11 and swarm tests need Xvfb
cd perception && .venv/bin/pip install -e '.[dev]' && .venv/bin/pytest   # OCR, diff, detector, INT8, server
cd web && npm run test:e2e             # console in Chromium against the real service
```

No test calls a real model. The providers, the swarm and the console are tested against local
fake OpenAI-compatible servers. `test/swarm-e2e.test.js` runs the real service with three tasks:
a Playwright task and a Selenium task against a local site, and a desktop task on Xvfb. It checks
that:
- the two browser tasks overlap in time;
- each page shows its typed text;
- the report arrives;
- Stop leaves no browser running.

Some tests skip, and say why, when an optional piece is missing: Midscene, chromedriver or the
browser-use venv.

`npm run test:e2e` needs Playwright and Chromium. Playwright is not a dependency of `web/`, so
install it without saving it: `cd web && npm i --no-save playwright && npx playwright install chromium`.

## Mac app

`macos/` holds **Sonix Skydive.app**, a menu-bar app for Apple Silicon Macs on macOS 14 or later.
It bundles Node, the Skydive service and the built console, and runs the service in
**browser-only, no-touch** mode:
- **Never your own screen:** single runs and swarm tasks act in headless browsers. Nothing moves
  your cursor or types into your apps, so the app needs no Screen Recording or Accessibility
  permission.
- **Never waits for you:** anything a permission group would ask about is refused at once. Allow
  and Block work as usual. You can switch to attended on the Settings page.
- **No desktop agent or browser-use:** the desktop agent and browser-use are unavailable on the
  Mac. Playwright works always, and Midscene works if installed.

**First launch:**
- **Opening it:** the app is signed ad hoc, not with an Apple Developer ID, so open it the first
  time with right-click → **Open**.
- **Browser download:** it downloads Chromium into `~/Library/Application Support/Sonix Skydive`.
  Then it starts the service and opens the console.
- **The menu:** Open, Settings, Stop all runs, Restart the service, Show the service log, and Quit.
- **The service log:** `~/Library/Logs/Sonix Skydive/service.log`.

**Plan engines:** the app looks for `claude` and `codex` on your login shell's `PATH`, and in the
usual install folders.

**Building it** (on a Mac):

```bash
macos/scripts/build-app.sh      # → macos/build/Sonix Skydive.app and Sonix-Skydive-macOS.zip
swift test --package-path macos # the app's unit tests
```

The `macOS app` GitHub workflow runs the unit tests, builds the app and smoke-tests it on GitHub's
macOS runners. It starts the bundled service and checks it, then launches the app itself and waits
for its service. The zip is a build artifact.

## What has not been verified

These parts are built and unit-tested, but have not been run end to end:

- **The Mac app on a real Mac.** It is built and smoke-tested only on GitHub's macOS runners. Not
  tested: the console window's look and behaviour in WebKit, the menu, and the first-launch
  right-click → Open.
- **Plan engines with real logins.** They are tested against fake `claude` and `codex` programs
  that speak the documented output formats and call the real MCP endpoint. Never run: a signed-in
  Claude Code or Codex.
- **Live model calls, for every provider.** The build environment had no API keys. The OpenAI, xAI
  and OpenRouter hosts were also blocked from it. Every provider is tested against recorded or fake
  request and response shapes only.
  - Untested: whether Gemini's OpenAI-compatible endpoint accepts the nullable union types in the
    `computer` schema.
  - Untested: whether Grok, OpenRouter and Gemini accept screenshots in the shape that is sent.
  - The non-Claude default model names are unverified.
- **browser-use with real providers.** Only its OpenAI chat-completions path ran, against a fake
  server.
- **Midscene with real vision models.** Only the gpt-5 family's reply format was faked.
- **GPU acceleration.** CUDA, DirectML and CoreML were never run. There is no GPU in the build
  environment.
- **A real desktop.** All X11 tests ran on Xvfb. A full desktop session with a window manager
  should behave the same through XTEST, but nobody has tried one.
- **Narration with the real voice.** Narration uses the Supertonic web demo, which needs the ONNX
  models in `assets/`. They were not present in the build environment, so narration has only been
  checked to do nothing when the models are missing.
- **A UI-trained YOLO26.** Only the stock weights have been exported and run. INT8 quantization
  (`perception/scripts/quantize_int8.py`) matched FP32 on synthetic screens and cut the model from
  9.9 MB to 3.2 MB. It was only about 1.1x faster on the shared 4-core build CPU, and 1.4x on one
  thread.

Wayland sessions are not supported. XTEST input and `import` screenshots need X11.
