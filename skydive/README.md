# Sonix Skydive

Sonix Skydive is an agent that uses a computer the way a person does. You tell it what to do in plain
language. It looks at the screen, decides on the next step, moves the mouse and types, then checks
the result. It keeps going until the job is done, and it asks you first before doing anything risky.

Claude does the reasoning, through its computer use tool. A local perception service reads the screen with OCR, so the agent can find things by their text
and simple commands can run without a model call. Supertonic, the text-to-speech engine in this
repository, can read each step aloud.

```
 web/ console ──HTTP + SSE──▶ skydive/ service ──XTEST──▶ X display (Xvfb :99 by default)
  (browser)                     │  loop, safety gate,          ▲
                                │  approvals                   │ screenshots
                                ├──▶ Claude (computer use)     │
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

1. **Sign in to the Claude API.** Run `ant auth login`, or set `ANTHROPIC_API_KEY`. The service
   reads your credentials on the machine it runs on. The browser never sees them.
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

Type an instruction, for example "Open a terminal and print the date", and press **Run**. To watch
the sandbox display yourself, run `x11vnc -display :99` and connect a VNC viewer.

To try everything without Claude or a display, replay a script against the recording executor:

```bash
npm start -- --recording --scripted demo/click-and-type.json
```

### Service options

| Flag | Default | Meaning |
|---|---|---|
| `--display :N` | `:99` | The X display to drive. Any display other than the sandbox's must be named explicitly. |
| `--port N` | `8787` | HTTP port. The service binds `127.0.0.1` only. |
| `--model ID` | `claude-opus-5-5` | Claude model. |
| `--effort LEVEL` | `high` | `low`, `medium`, `high`, `xhigh` or `max`. |
| `--max-steps N` | `50` | Step budget per run. |
| `--origin URL` | the Vite dev server | Browser origin allowed to call the service (repeatable). |
| `--no-fallbacks` | | Turn off server-side refusal fallbacks (on by default). |
| `--perception-url U` / `--no-perception` | `http://127.0.0.1:8788` | Where to find perception, or run on screenshots alone. |
| `--scripted FILE` | | Replay scripted model steps instead of calling Claude. |
| `--recording` | | Record actions instead of touching a display. |

## Instant commands

When perception is running, a few command shapes run locally, with no model call, as soon as the
target on screen is unambiguous:

- `click Save`, `double-click report.txt`, `right-click Desktop`
- `type "hello world" into Search` (or `type "…"` to type at the cursor)
- `press enter`, `press ctrl+s`, `press page down`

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

  It asks you before it does any of these:
  - types something that looks like a destructive shell command (`sudo`, `rm -rf`, `curl … | sh`,
    `mkfs`, `dd`, `shutdown`, …);
  - types something that looks like a credential (API keys, cloud keys, private keys);
  - presses system key combinations (`ctrl+alt+Delete`, `super+l`, …);
  - holds a key for more than 10 s.
- **Approvals time out as a denial.** An approval you don't answer within 60 s counts as a denial.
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
cd skydive && npm test                 # unit and integration tests; the X11 tests need Xvfb
cd perception && .venv/bin/pip install -e '.[dev]' && .venv/bin/pytest   # OCR, diff, detector, server
cd web && npm run test:e2e             # console in Chromium against a scripted service
```

`npm run test:e2e` needs Playwright and Chromium. Playwright is not a dependency of `web/`, so
install it without saving it: `cd web && npm i --no-save playwright && npx playwright install chromium`.

## What has not been verified

These parts are built and unit-tested, but have not been run end to end:

- **Live Claude calls.** The Claude provider is tested against recorded request and response
  shapes. The build environment had no API key, so no run used the real API.
- **A real desktop.** All X11 tests ran on Xvfb. A full desktop session with a window manager
  should behave the same through XTEST, but nobody has tried one.
- **Narration with the real voice.** Narration uses the Supertonic web demo, which needs the ONNX
  models in `assets/`. They were not present in the build environment, so narration has only been
  checked to do nothing when the models are missing.
- **A UI-trained YOLO26.** Only the stock weights have been exported and run.

Wayland sessions are not supported. XTEST input and `import` screenshots need X11.
