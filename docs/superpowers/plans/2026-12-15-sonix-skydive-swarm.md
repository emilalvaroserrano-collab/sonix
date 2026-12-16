# Sonix Skydive phase 2 (multi-provider swarm) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:**
- Make the main engine selectable among Claude, OpenAI, Grok, OpenRouter and Gemini.
- Add Playwright, Selenium and browser-use agents next to the desktop agent. Each agent can use its own model, and agents run in parallel under a planner.
- Build the real-time optimization items marked "build" in the design.

**Architecture:**
- Providers sit behind the existing `Provider` interface (`skydive/src/types.js`). Claude is native; the other four share one OpenAI-compatible adapter.
- Browser agents are `Executor`s driven by the same `runAgent` loop and safety gate. browser-use is an external agent behind a Python bridge.
- `swarm.js` plans tasks with the main engine, then schedules them: desktop is exclusive, browser agents run concurrently.

**Tech Stack:**
- Node 22 ESM, `node:test`, `fetch` for the OpenAI-compatible APIs (no SDK), `@anthropic-ai/sdk`
- Playwright (preinstalled), `selenium-webdriver` with a Chrome for Testing chromedriver
- browser-use 1.0.12 (Python)
- Python 3.13 and ONNX Runtime quantization

**Spec:** `docs/superpowers/specs/2026-12-15-sonix-skydive-swarm-design.md` (phase 1: `docs/superpowers/specs/2026-12-15-sonix-skydive-design.md`)

## Global Constraints

- All interfaces are the JSDoc types in `skydive/src/types.js` as committed before dispatch. Do not change that file in a task; propose any change in your report instead.
- No API keys in code or tests. Tests never reach the network: every provider is tested against a local fake HTTP server.
- Default base URLs:
  - openai `https://api.openai.com/v1`
  - grok `https://api.x.ai/v1`
  - openrouter `https://openrouter.ai/api/v1`
  - gemini `https://generativelanguage.googleapis.com/v1beta/openai`
- Key env vars: `ANTHROPIC_API_KEY` (or an `ant auth login` profile), `OPENAI_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`. Base URLs are overridable with `SKYDIVE_<PROVIDER>_BASE_URL`, for example `SKYDIVE_OPENAI_BASE_URL`.
- Every action from every agent passes `classify()` in `skydive/src/safety.js`. Every agent honors the run's `AbortSignal`.
- Claude conversation history stays append-only: no history editing, because of preserved thinking. Thinking blocks are replayed unchanged.
- Services bind `127.0.0.1` only. Weights, chromedriver and browser downloads go into git-ignored caches and are never committed.
- Commit messages end with the two attribution lines given to you. Never include a model identifier in commit messages, code comments or docs. The Claude model default constant `DEFAULT_MODEL` already exists; reuse it.
- Run the whole `skydive` suite (`cd skydive && npm test`) before your final commit, and report the counts.

## Review Focus

- One provider is configured, the user picks another that has no key → clear 400 error, nothing starts.
- A provider returns 429, then succeeds → retried with backoff, and the run continues.
- A provider returns 401 → no retry, and the run fails with a readable message.
- Two swarm tasks both want the desktop → they run one after the other, never interleaved.
- Browser tasks overlap in time.
- Stop during a swarm → every agent stops, including the browser-use Python process.
- A model sends tool arguments as invalid JSON (OpenAI-compatible) → an error result, not a crash.
- A screenshot identical to the previous one → sent as text, not an image.
- The screen changed between observation and a click → the batch is cancelled.
- The INT8 YOLO model gives the same top detections as FP32 on the calibration screenshot, within tolerance.

---

### Task A: Providers: OpenAI-compatible adapter, registry, Claude additions

**Files:**
- Create: `skydive/src/providers/openai-compat.js`, `skydive/src/providers/registry.js`, `skydive/src/providers/computer-schema.js`, `skydive/test/fixtures/fake-openai.js`, `skydive/test/openai-compat.test.js`, `skydive/test/registry.test.js`
- Modify: `skydive/src/providers/claude.js`, `skydive/test/claude-provider.test.js`

Read the `claude-api` skill (Skill tool) before editing `claude.js`.

**Interfaces (produces):**
- `computer-schema.js`:
  - `COMPUTER_FUNCTION` is the OpenAI function definition `{type:'function', function:{name:'computer', description, parameters, strict}}`.
    - `parameters` has `action` (enum of the 17 `KNOWN_TOOLS` members, in their order) and nullable `coordinate`, `start_coordinate`, `region`, `text`, `scroll_direction`, `scroll_amount`, `duration`, `repeat`. All are listed in `required`, with `additionalProperties:false`, so `strict` mode works.
  - `toFunction(toolSpec, {strict})` converts a `ToolSpec`.
  - `fromComputerArgs(obj)` returns `{name: action, input}` with null fields dropped.
- `openai-compat.js`, `createOpenAICompatProvider({baseURL, apiKey, model, headers={}, strict=false, reasoningEffort=false, effort='medium', system, tools=[], maxImages=3, stream=true, onDelta, fetchImpl=fetch, retries=3})` returns a `Provider` with `start`, `step`, `complete` and `escalate`.
  - Requests go to `POST {baseURL}/chat/completions` with `Authorization: Bearer`, `tools:[COMPUTER_FUNCTION, ...tools]`, `parallel_tool_calls: true` and `stream`.
  - `reasoning_effort` is sent only when `reasoningEffort` is true.
  - `start` sends a user message with the instruction text, the screenshot as an `image_url` data URL, and `shot.note`.
  - `step(results, {note})` sends one `role:'tool'` message per result. Its content is the text; errors are prefixed `Error: `; an image result's text is `[screenshot attached below]`. Then one `role:'user'` message carries the result images (and their `extraText`) and the note, when there is either.
  - Tool calls map to `ToolCall`. The computer function becomes `fromComputerArgs`; other functions keep their name. Invalid JSON arguments make the call an error result automatically: the provider answers it in the next `step` as `Error: invalid JSON arguments`. Implement this as a call with `name:'invalid_arguments'`, which the loop's gate denies as an unknown tool, so the model gets a deny result.
  - `done` is true when there are no tool calls and `finish_reason === 'stop'`. `length` with no calls throws. `message.refusal` throws `ProviderRefusalError` (import it from `claude.js`).
  - Streaming parses SSE `data:` lines until `[DONE]`. Content deltas go to `onDelta(text)`. `tool_calls` deltas accumulate by `index` (id, name, argument fragments).
  - Retries cover status 429, 500, 502, 503 and 504, and network errors. There are up to `retries` attempts, with backoff 500 ms, 1 s, 2 s, or the `Retry-After` header in seconds if it is smaller than 30. Other 4xx responses throw `ProviderHttpError {status, message}` with no retry. The abort signal cancels both the fetch and the backoff.
  - Context compression: when more than `maxImages + 2` images are in history, the oldest image parts are replaced by `{type:'text', text:'[earlier screenshot removed to save context]'}` until `maxImages` remain.
  - `complete({system, prompt, schema, signal})` sends `response_format: {type:'json_schema', json_schema:{name:'result', schema, strict:true}}` without streaming and returns the parsed content.
  - `escalate()` steps through `low → medium → high` and returns the new level, or null at `high`. Only providers with `reasoningEffort` send it.
- `claude.js` additions, with existing behavior kept:
  - `complete()` uses `output_config: {effort, format: {type:'json_schema', schema}}` and returns `JSON.parse` of the text.
  - `escalate()` steps through `low → medium → high → xhigh → max`.
  - The `note` option appends `{type:'text', text: note}` to that user turn.
  - Every request sets the top-level `cache_control: {type:'ephemeral'}` (prefix caching).
  - When `onDelta` is given and `client.beta.messages.stream` exists, the provider streams and calls `onDelta` for `text` and non-empty `thinking` deltas, then uses `finalMessage()`. Otherwise it calls `create` as today.
- `registry.js`:
  - `PROVIDERS` has the entries `claude`, `openai`, `grok`, `openrouter` and `gemini`. Each has `{label, keyEnv, baseURL?, defaultModel, strict, reasoningEffort, headers?}`. The default models are `claude-opus-5-5`, `gpt-5`, `grok-4`, `openai/gpt-5` and `gemini-2.5-pro`. Mark the non-Claude defaults as unverified in a comment, because they can't be checked from this environment. Set `strict` for openai only, `reasoningEffort` for openai only, and headers `{'X-Title':'Sonix Skydive'}` for openrouter.
  - `parseEngine(str, env)` returns an `Engine`. It accepts `provider`, `provider:model` (the model may contain `:` or `/`) or `auto`. `auto` picks the first available provider in the order claude, openai, gemini, grok, openrouter. A provider that is unknown, or has no credentials, throws `EngineError` with a message that names the env var.
  - `availableProviders(env)` returns `[{name, label, model, available}]`. Claude is also available when `ANTHROPIC_AUTH_TOKEN` is set or the file `~/.config/anthropic` exists.
  - `createProvider({engine, env=process.env, effort, system, tools=[], onDelta, fetchImpl, anthropicClient})` returns a `Provider` for any of the five.
  - `probeModels({engine, env, fetchImpl})` returns `{ok, models?, warning?}`. It calls `GET {baseURL}/models` for the OpenAI-compatible providers and warns if the model is missing.

- [ ] Tests (write first, watch them fail) in `openai-compat.test.js`, against `fake-openai.js`. The fake is a scripted HTTP server on 127.0.0.1:0 that records requests, replies with queued JSON or SSE chunks, and can return a given status.
  - The request has the computer function (strict when asked), the image data URL and the bearer key.
  - Tool calls map to calls, and `click`/`type` args drop nulls.
  - The `step` message order is tool messages, then one user message with the images and the note.
  - Streaming: content deltas reach `onDelta`, and tool-call fragments are reassembled.
  - 429 then 200 is retried, and `Retry-After` is honored.
  - 401 throws `ProviderHttpError` with no retry.
  - Invalid JSON arguments become an `invalid_arguments` call.
  - Image compression keeps the last 3 images.
  - `complete` returns parsed JSON and sends `response_format`.
  - `refusal` throws `ProviderRefusalError`.
  - Abort cancels a pending request.
- [ ] Tests in `registry.test.js`: `parseEngine` (all forms, unknown provider, missing key), `availableProviders`, `createProvider` for every provider returns working `start` (use the fake server through `SKYDIVE_*_BASE_URL`), and `probeModels` warns on a missing model.
- [ ] Tests in `claude-provider.test.js`: `complete`, `escalate`, the `note`, `cache_control`, and streaming through a fake `stream()` that emits events and resolves `finalMessage`.
- [ ] Implement, run `npm test`, commit `skydive: add OpenAI-compatible providers and a provider registry`.

### Task B: Browser executors (Playwright, Selenium)

**Files:**
- Create: `skydive/src/executors/browser-dom.js`, `skydive/src/executors/browser-keys.js`, `skydive/src/executors/playwright.js`, `skydive/src/executors/selenium.js`, `skydive/scripts/fetch-chromedriver.sh`, `skydive/test/fixtures/test-site.js`, `skydive/test/browser-executors.test.js`
- Modify: `skydive/package.json` (add `selenium-webdriver`), `skydive/.gitignore` (`.cache/`)

**Interfaces (produces):**
- `browser-dom.js`:
  - `ELEMENTS_SCRIPT` is a function source string that runs in the page and returns `{version, elements:[{id, kind, label, box:[x0,y0,x1,y1], center:[cx,cy]}]}` for visible interactive elements.
    - It covers `a`, `button`, `input`, `select`, `textarea`, `[role=button|link|tab|menuitem|checkbox]` and `[contenteditable]`.
    - `kind` is the role or tag. `label` is the first of `aria-label`, trimmed visible text, `placeholder`, `alt`, `title` or `value`, at most 80 characters.
    - The box is in viewport CSS pixels. Ids are 1-based, in document order.
    - `version` is a counter that a `MutationObserver` (installed once) increments on DOM changes, plus `scrollX` and `scrollY`.
  - `createElementCache(evaluate)` returns `async () => scene`. It re-reads only when `version` changed (accessibility caching).
- `browser-keys.js`: `toBrowserKey(xdotoolName)` maps names to Playwright and WebDriver key names: Return→Enter, ctrl/control→Control, super/meta/cmd→Meta, alt, shift, esc→Escape, BackSpace→Backspace, Page_Up→PageUp, Page_Down→PageDown, arrows, F1–F12 and single characters. `parseCombo(text)` returns an array of chords, each an array of key names.
- `createPlaywrightExecutor({headless=true, width=1280, height=800, startUrl='about:blank', executablePath=process.env.SKYDIVE_CHROMIUM})` returns `Promise<Executor>`. Playwright is resolved with `createRequire(import.meta.url)('playwright')`; when it is missing, the error tells you how to install it. The executor has:
  - `screen` equal to the viewport;
  - `screenshot()`: a viewport PNG;
  - `perform(call, {signal})` for all 17 actions plus `navigate {url}` (http and https only; anything else is an error) and `go_back`;
  - `tools` holding the `ToolSpec`s for `navigate` and `go_back`;
  - `annotate(png, opts)`, which returns `{elements, note:'Detected elements:\n…'}` from the element cache in the same format as `formatScene` in `skydive/src/perception.js` (import it);
  - `close()`.

  Typing uses `keyboard.type` in 50-character chunks, checking the signal between chunks. `wait` and `hold_key` are abortable.
- `createSeleniumExecutor({chromedriverPath=process.env.SKYDIVE_CHROMEDRIVER ?? '<skydive>/.cache/chromedriver/chromedriver', chromeBinary=process.env.SKYDIVE_CHROME, headless=true, width=1280, height=800})` returns `Promise<Executor>` with the same surface. It uses the W3C Actions API for pointer and keys, `takeScreenshot` for screenshots, `executeScript` for `ELEMENTS_SCRIPT`, and sets the window size so the viewport is 1280x800 (measure and correct for window chrome).
- `fetch-chromedriver.sh` reads the installed Chrome version (`google-chrome --version` or `$SKYDIVE_CHROME --version`) and downloads `https://storage.googleapis.com/chrome-for-testing-public/<ver>/linux64/chromedriver-linux64.zip` into `skydive/.cache/chromedriver/`. It is idempotent.

- [ ] Tests (first): `test-site.js` serves a page with a heading, a text input (placeholder "Search"), a "Submit" button that writes the input value into `#out`, and a link to `/second`. For each executor (describe blocks; Selenium runs `fetch-chromedriver.sh` in `before` and skips with a reason if it fails):
  - `navigate` loads the page;
  - `annotate` lists the "Search" input and the "Submit" button with boxes inside the viewport;
  - `left_click` at the input center, then `type "hello"`, then `left_click` at Submit makes `#out` read "hello" (checked through the page);
  - `key` "ctrl+a" then "BackSpace" clears the input;
  - `scroll` moves `scrollY`;
  - `navigate` to `file:///etc/passwd` is an error;
  - the element cache does not re-run the script when nothing changed, and does re-run after a DOM change;
  - an abort during `wait 30` rejects within 1 s.
- [ ] Implement, `npm test`, commit `skydive: add Playwright and Selenium browser executors`.

### Task C: browser-use external agent

**Files:**
- Create: `skydive/native/browser_use_bridge.py`, `skydive/src/agents/browser-use.js`, `skydive/test/fixtures/fake-bridge.py`, `skydive/test/browser-use.test.js`, `skydive/native/requirements-browser-use.txt` (`browser-use==1.0.12`)

**Interfaces (produces):**
- `runBrowserUseAgent({goal, engine, env=process.env, python=process.env.SKYDIVE_BROWSER_USE_PYTHON ?? 'python3', bridge=<native/browser_use_bridge.py>, emit, signal, maxSteps=25, headless=true, chromiumPath=process.env.SKYDIVE_CHROMIUM})` returns `Promise<{status:'done'|'failed'|'stopped', summary:string}>`.
  - It spawns the bridge and writes one JSON line to stdin: `{task, provider, model, base_url, api_key_env, max_steps, headless, chromium_path}`.
  - It reads stdout JSON lines:
    - `{type:'step', n, goal?, actions?, url?}` → `emit({type:'plan', text})`;
    - `{type:'done', success, text}`;
    - `{type:'error', message}`.
  - Abort sends SIGTERM to the process, then SIGKILL after 2 s, and resolves `stopped`.
  - A process exit with no `done` line is `failed`, with the stderr tail.
  - Secrets are passed through the environment only; the key value is never written in the stdin JSON.
- The bridge maps providers to browser-use 1.0.12 chat classes, verified against the installed package source:
  - claude → its Anthropic chat class;
  - openai, grok and openrouter → its OpenAI chat class with `base_url`;
  - gemini → its Google chat class.

  It runs `Agent(task, llm, browser…)` with a step callback that prints step lines. Check the exact constructor and callback names in the installed package.

- [ ] Tests (first) with `fake-bridge.py`, a stand-in that speaks the protocol (env `FAKE_MODE=done|error|hang|crash`):
  - the events reach `emit`, and `done` gives `{status:'done', summary}`;
  - an `error` line gives `failed` with its message;
  - a crash gives `failed` with stderr;
  - `hang` plus abort gives `stopped`, with the process gone within 3 s;
  - the stdin payload holds no key value.
- [ ] Integration test: install `browser-use==1.0.12` into a git-ignored venv `skydive/.cache/bu-venv` (skip with a reason if the install fails). Run the real bridge against a local fake OpenAI-compatible server that returns browser-use's expected structured output for a single `done` action, with Chromium from `/opt/pw-browsers` (`SKYDIVE_CHROMIUM`). Expect `done`. Read browser-use's output schema from the installed source to build the fake reply.
- [ ] Implement, `npm test`, commit `skydive: add the browser-use agent bridge`.

### Task D: Real-time engine for the desktop loop

**Files:**
- Modify: `skydive/native/xinject.py`, `skydive/src/executors/x11.js`, `skydive/src/loop.js`, `skydive/test/x11.test.js`, `skydive/test/loop.test.js`
- Create: `skydive/src/executors/png.js`, `skydive/src/frames.js`, `skydive/src/watcher.js`, `skydive/test/png.test.js`, `skydive/test/frames.test.js`, `skydive/test/watcher.test.js`

**Interfaces (produces):**
- `xinject.py` op `capture`: MIT-SHM capture (`XShmQueryExtension`, `XShmCreateImage`, `shmget` and `shmat` through libc, `XShmAttach`, `XShmGetImage`) of the root window into a reusable segment.
  - It writes the raw BGRX pixels to `/dev/shm/skydive-<pid>.raw` (one memcpy) and returns `{w, h, stride, path, shm:true}`.
  - Without XShm it returns `{shm:false}`.
- `png.js`:
  - `encodePng({data, width, height, channels})` returns a `Buffer` (zlib level 1, filter 0);
  - `bgrxToRgb(buf, w, h, stride)`;
  - `downscaleBox(rgb, w, h, tw, th)`.
- `x11.js`: `screenshot()` uses the `capture` op plus `png.js` when SHM is available, and falls back to `import` otherwise. The output is identical in size and scaling. Measure both paths in a test and print the timings; there is no hard threshold.
- `frames.js`:
  - `fingerprint(png)` is the sha1 hex of the bytes;
  - `thumb(rgb, w, h)` is a 64x40 grayscale `Uint8Array`;
  - `changedFraction(a, b, threshold=12)` is the fraction of thumbnail pixels that differ by more than `threshold`.
- `watcher.js`, `createScreenWatcher({capture, minMs=100, maxMs=1000, onFrame})` returns `{start(), stop(), latest(), settle({timeoutMs=1500, stableFrames=2, signal})}`.
  - `capture` resolves `{png, thumb}`.
  - The interval halves on change (down to `minMs`) and doubles when idle (up to `maxMs`).
  - Only the newest frame is kept. `settle` resolves when `stableFrames` consecutive frames are unchanged, or when it times out (a timeout is not an error).
- `loop.js`, new optional `runAgent` options, all off when absent:
  - `settle({signal})` is awaited after each batch, before the verify screenshot.
  - `isStale({signal})` is checked before the first coordinate action of a batch. If it returns true, no call runs. Every call gets the error result `Not executed: the screen changed since your last screenshot. Take a screenshot and try again.`, and the loop emits `{type:'stale'}`.
  - `takeSteer()` returns `string[]`. Anything it returns before a `provider.step` is joined with blank lines into `opts.note`, and the loop emits `{type:'steer', text}`.
  - `escalateOnError` (default true): after a failed step, the loop calls `provider.escalate?.()` and emits `{type:'escalate', effort}` when that returns a level.
  - Duplicate elimination is always on: a `screenshot` result whose PNG fingerprint equals the last PNG sent to the model becomes `{id, text:'Screen unchanged since your last screenshot.'}`. The PNGs sent to the model are the first observation and every image result.
  - The loop passes `{signal, note}` to `provider.step`.

- [ ] Tests (first):
  - PNG round-trip: encode, then decode with `zlib.inflateSync` and check the pixels.
  - `downscaleBox` averages correctly.
  - `changedFraction` is 0 for identical frames and over 0.5 for inverted frames.
  - The watcher, with a fake capture: settles after stable frames, keeps only the latest, adapts the interval (inspect `currentInterval()` too), and `settle` times out without throwing.
  - The loop: `settle` is called once per batch; a stale batch executes nothing and returns the error to the provider; steer notes reach `provider.step`'s `opts.note`; `escalate` is called after a failed step; a duplicate screenshot result becomes text.
  - X11 on Xvfb: the SHM capture PNG has the screen size and matches an `import` capture of the same frame pixel for pixel (decode both, or compare after `downscaleBox` thumbnails, tolerance 0).
- [ ] Implement, `npm test`, commit `skydive: add shared-memory capture, frame dedup, settle and stale-action checks`.

### Task E: Swarm orchestrator

**Files:**
- Create: `skydive/src/swarm.js`, `skydive/test/swarm.test.js`
- Modify: `skydive/src/providers/scripted.js` (add `complete` from a queue: `createScriptedProvider(steps, {completions=[]})`, which shifts the next completion object and throws when the queue is empty)

**Interfaces (produces):**
- `PLAN_SCHEMA` is a JSON schema: `{tasks:[{id:string, agent: enum of kinds, goal:string, dependsOn:string[]}]}`.
- `planTasks({main, instruction, agents, signal})` returns `tasks[]`.
  - `agents` is `{[kind]: {description}}`.
  - It calls `main.complete({system, prompt, schema: PLAN_SCHEMA, signal})` and validates the result:
    - ids are unique;
    - each agent is available;
    - every `dependsOn` entry exists;
    - there are no cycles;
    - there are at most 8 tasks.
  - If validation fails, or `complete` throws, it falls back to a single task `{id:'t1', agent: preferred, goal: instruction, dependsOn:[]}`. `preferred` is `desktop` if available, else the first agent.
- `runSwarm({instruction, main, agents, emit, signal, requestApproval, maxParallel=3, approvalTimeoutMs, maxSteps})` returns `{status, results:{[taskId]:{status, summary}}, report}`.
  - `agents[kind]` is either `{description, makeProvider(), executor, runOptions?(ctx)}` (runs through `runAgent`) or `{description, run({goal, emit, signal})}` (external).
  - Emitted events: `{type:'swarm_plan', tasks}`, then for each task `{type:'task_start'|'task_end', taskId, agent, status?, summary?}`, then every inner event of that task with `{agent, taskId}` added, and finally `{type:'swarm_report', text}`.
  - Scheduling:
    - a task starts when its dependencies are done;
    - `desktop` tasks hold a mutex;
    - at most `maxParallel` tasks run at once;
    - a dependency that failed or stopped marks the dependent task `skipped`;
    - each task gets its own `AbortController` linked to `signal`.
  - The goal passed to a dependent task gets `\n\nResults from earlier tasks:\n- <id> (<agent>): <summary>` appended.
  - A task's summary is the last `plan` text it emitted.
  - The report comes from `main.complete` with schema `{report:string}`; if that throws, the report is the joined summaries.
  - Status is `done` if every task is done, `stopped` if aborted, otherwise `failed`.

- [ ] Tests (first) with scripted providers and recording executors (use executors whose `perform` sleeps 150 ms to measure overlap):
  - the plan is validated, and an invalid plan (cycle, unknown agent, missing dependency) falls back to a single task;
  - two independent browser-kind tasks overlap in time;
  - two desktop tasks never overlap;
  - `maxParallel=1` serializes everything;
  - a dependent task's goal contains the earlier summary (check `provider.received`/start instruction: the scripted provider records `start` instructions, so add a `started` array if needed);
  - a failed dependency skips the dependent task;
  - abort stops every running task and returns `stopped`;
  - events carry `agent` and `taskId`;
  - the report comes from `complete`, with a fallback when it throws.
- [ ] Implement, `npm test`, commit `skydive: add the swarm planner and parallel scheduler`.

### Task F: Perception: INT8 quantization and accelerator selection

**Files:**
- Create: `perception/scripts/quantize_int8.py`, `perception/skydive_perception/accel.py`, `perception/tests/test_accel.py`, `perception/tests/test_quantize.py`
- Modify: `perception/skydive_perception/detector.py`, `perception/skydive_perception/ocr.py` (use `accel.providers()`), `perception/pyproject.toml` (no new runtime dependency)

**Interfaces (produces):**
- `accel.providers(available=None)` returns the ordered list from `['CUDAExecutionProvider','DmlExecutionProvider','CoreMLExecutionProvider','CPUExecutionProvider']` that is in `onnxruntime.get_available_providers()`. CPU is always last. `SKYDIVE_ORT_PROVIDERS` (comma-separated) overrides it.
- `quantize_int8.py --model models/yolo26n.onnx --out models/yolo26n-int8.onnx [--calib DIR]` runs static QDQ quantization (`onnxruntime.quantization.quantize_static`, per-channel, `QuantFormat.QDQ`). Its calibration reader takes letterboxed screenshots from `--calib`, or renders synthetic UI screenshots (Pillow) when none are given. It then prints the FP32 vs INT8 latency (median of 20 runs) and a parity report (top-5 detections IoU and class agreement).
- The detector also accepts the INT8 file, which needs no code change if the I/O is identical; check that.

- [ ] Tests (first):
  - `accel.providers` orders and filters correctly, and the env override works;
  - when `models/yolo26n.onnx` exists (skip otherwise), quantizing to a temp dir gives a model that loads in `Detector`, and on a synthetic screenshot its detections equal the FP32 ones within tolerance (same count ±1, matched boxes IoU ≥ 0.7). Record the speedup in the test output; it is not asserted.
- [ ] Implement; run `cd perception && .venv/bin/pytest -q` (create the venv with `python3 -m venv .venv && .venv/bin/pip install -e '.[dev]'` if missing; copy `models/yolo26n.onnx` from `/home/user/supertonic/perception/models/` if your worktree lacks it). Commit `perception: add INT8 quantization and accelerator selection`.

### Task G: Integration (after A–F merge; done by the controller)

**Files:**
- Modify: `skydive/src/cli.js`, `skydive/src/server.js`, `skydive/src/fastpath.js`, `web/index.html`, `web/console.js`, `web/style.css`, `skydive/README.md`, `docs/skydive-architecture.md`
- Tests: `skydive/test/server.test.js`, `skydive/test/fastpath.test.js`, `skydive/test/swarm-e2e.test.js`, `web/test/console.e2e.mjs`

**CLI and config:**
- `--engine` (default `auto`).
- `--agent kind=engine`, repeatable.
- `--config skydive.config.json`, holding `{engine, agents:{desktop:{engine}, playwright:{engine}, selenium:{engine}, browser_use:{engine}}, maxParallel}`.
- `--max-parallel`.
- At startup, `probeModels` warnings go to the console.

**Server:**
- `POST /run {instruction, engine?, mode?:'agent'|'swarm'}`. An engine without credentials gets 400.
- `POST /steer {text}` returns 202, or 409 when no run is active.
- `/health` adds `providers` (from `availableProviders`) and `agents` (their kinds and engines).
- SSE backpressure: a client whose buffered bytes exceed 8 MiB is disconnected.
- Streaming deltas go out as `{type:'plan_delta', text}`.
- The desktop loop is wired to the watcher (`settle`, `isStale`) and to `takeSteer`.

**Fast path:**
- Shortcut verbs: `save`→ctrl+s, `copy`→ctrl+c, `paste`→ctrl+v, `undo`→ctrl+z, `redo`→ctrl+shift+z, `select all`→ctrl+a, `find`→ctrl+f, `new tab`→ctrl+t, `close tab`→ctrl+w.
- Predictive verification: after `type "x" into T`, the verify OCR must contain `x`. If it doesn't, the run ends `error` with "typed text not visible".

**Console:**
- An engine picker that lists every provider (unavailable ones are disabled, with their env var as the tooltip).
- A Swarm toggle.
- Per-agent lanes in the log, filtered by `agent`.
- `plan_delta` text streaming into a live line.
- While a run is active, the instruction box turns into "Steer", which sends `POST /steer`.

**End-to-end test (`swarm-e2e.test.js`):**
- A fake OpenAI-compatible server plays the main engine and two worker engines.
- The planner returns a Playwright task and a Selenium task against the local test site, plus a desktop task on Xvfb.
- Each worker clicks the input, types and submits.
- Assert:
  - both browser tasks overlap in time;
  - the desktop task ran;
  - every page shows the typed text;
  - the report arrives;
  - Stop in a second run kills everything.

**Docs:** cover providers, agents, the swarm and the optimization table.

- [ ] Write the tests first, implement, run all suites, commit `skydive: wire engines, swarm and real-time engine into the service and console`.

### Task H: Midscene agent and visual verification (added on the user's request)

Midscene (`@midscene/web`, MIT, JavaScript) is a vision-driven UI agent. It contributes two things: an autonomous browser agent that uses vision-grounding models (`act`), and an independent visual check of results (`assert` and `query`).

**Files:**
- Create: `skydive/src/agents/midscene.js`, `skydive/test/midscene.test.js`, `skydive/test/fixtures/fake-midscene-model.js`
- Modify: `skydive/package.json` (`@midscene/web` as an `optionalDependencies` entry, loaded with dynamic `import()`; when it's missing, the error says how to install it)

**Interfaces (produces):**
- `runMidsceneAgent({goal, engine, env=process.env, emit, signal, startUrl, headless=true, check})` returns `Promise<{status:'done'|'failed'|'stopped', summary, verified?: boolean}>`. It:
  - launches its own Playwright Chromium (`createRequire(import.meta.url)('playwright')`; `SKYDIVE_CHROMIUM` as executablePath when set);
  - wraps the page in Midscene's `PlaywrightAgent`;
  - runs `act(goal)`;
  - when `check` (a natural-language assertion) is given, runs `assert(check)` and sets `verified`;
  - emits `plan` events for Midscene's progress, if the installed version exposes a callback for it;
  - closes the browser on finish and on abort (abort resolves `stopped` within 2 s).
- `verifyScreen({engine, env, page, assertion, signal})` returns `{ok, reason}`, wrapping `assert` and catching its error. The swarm or integration can use it to check another agent's browser page.
- Model configuration comes from the `Engine`: map it onto Midscene's documented environment or config keys, as read from the installed package source and docs, in a per-agent config object, never by mutating `process.env` globally. Gemini and the other OpenAI-compatible providers go through their OpenAI-compatible base URLs from `registry.js` (Task A; if it isn't merged in your worktree, take the base URLs from the plan's Global Constraints). Midscene needs vision-grounding models: document which model families it supports, as its source and docs list them.

- [ ] Tests (first):
  - with a fake OpenAI-compatible server returning Midscene's expected planning/locate response format (read it from the installed `@midscene/core` source) against the local test page, `act` clicks the button and `#out` changes;
  - `assert` passes and fails as the fake model says;
  - abort closes the browser and resolves `stopped`;
  - when `@midscene/web` is missing, the error names the install command (simulate this by injecting the importer).

  If Midscene's prompt protocol can't be faked reliably, test the wrapper with an injected agent factory, and report exactly what stays unverified.
- [ ] Implement, `npm test`, commit `skydive: add the Midscene agent and visual verification`.
