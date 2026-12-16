# Sonix Skydive phase 2: multi-provider engines, tool-agent swarm, real-time engine (design)

Status: the user asked to "execute now" and opted out of questions. The decisions below are the
implementer's calls, stated so they can be corrected.

## Intent
Make the main reasoning engine selectable among five cloud providers (Claude, OpenAI, Grok,
OpenRouter, Gemini). Add browser tool agents (Playwright, Selenium, browser-use) next to the
existing desktop computer-use agent. Each agent can use its own model, and agents run in parallel
under a planner ("swarm"). Apply the user's 32-item real-time optimization list wherever it is
technically meaningful for a system built on cloud model APIs, and say plainly where it is not.

## Goals
- `engine` is chosen per run (console picker, `POST /run {engine}`, CLI `--engine`) as
  `provider:model` or `auto`. `GET /health` lists which providers have credentials.
- Four agent kinds: `desktop` (X11 computer use), `playwright`, `selenium`, `browser_use`.
  Each has its own `provider:model`, from `skydive.config.json` or CLI flags.
- `swarm` mode: the main engine splits an instruction into tasks with dependencies. The
  scheduler runs ready tasks concurrently and passes results to dependent tasks. The main engine
  writes the final report. Every event carries `agent` and `taskId`, so the console shows one lane
  per agent.
- The safety gate, approvals, Stop and budgets apply to every agent.
- The optimization items in the table below that are marked "build" are built and tested.

## Non-goals
- Training or hosting models. Replacing provider SDK features with home-grown ones.
- Mid-conversation history editing for Claude: Opus 5.5 preserved thinking makes that risky.
- A Windows or macOS desktop executor.

## Anti-goals
- Claiming an optimization that is not actually performed: no "speculative decoding" label on
  code that doesn't do it.
- Several agents driving the same mouse and keyboard at once.
- API keys in the browser or in committed files.

## Constraints (found in this environment)
- No API keys for any provider. api.openai.com, api.x.ai, openrouter.ai and youtube.com are
  blocked by the sandbox network. Every non-Claude provider is tested against a local
  OpenAI-compatible fake server that speaks the real wire format (tool calls, images, SSE
  streaming). Live calls stay unverified.
- Chrome 158 is installed. The bundled chromedriver is 147, which does not match, and Selenium
  Manager's download host is blocked. The matching chromedriver comes from Chrome for Testing on
  storage.googleapis.com (verified: 158.0.8127.88), fetched by a script into a git-ignored cache.
- browser-use 1.0.12 installs from PyPI. It is a whole agent with its own LLM client, so it is
  wrapped as an external agent rather than as an executor.
- Model IDs for the non-Claude providers cannot be checked here. Defaults are configurable. At
  startup the service probes `GET /models` when a key is present and warns if the configured
  model is missing.

## Approaches considered
1. **Two adapters behind the existing Provider interface (chosen).** Claude keeps its native
   computer-use toolset. OpenAI, Grok, OpenRouter and Gemini share one adapter: each exposes an
   OpenAI-compatible Chat Completions endpoint, called with a `computer` function whose `action`
   enum is the same 17 actions. The loop, safety gate and executors stay unchanged.
   Trade-off: the non-Claude providers use generic function calling, not their native
   computer-use models.
2. One adapter per provider SDK. This adds four dependencies and four code paths for little
   gain, because the wire formats are already the same.
3. An LLM gateway (LiteLLM or similar). It adds a Python service and hides failures behind
   another hop.

For the agents:
1. **Browser agents are executors (chosen).** Playwright and Selenium implement the same
   `Executor` interface (screenshot and perform) on a 1280x800 browser viewport, plus browser
   tools (`navigate`, `back`). Grounding comes from a DOM accessibility walk instead of OCR. Any
   provider drives them through the same `runAgent` loop and gate.
2. browser-use is an **external agent**: a Python bridge runs `browser_use.Agent` with the
   configured LLM and streams JSON-line events back.

## Swarm design
- Planner: `main.complete({system, prompt, schema})` returns `{tasks: [{id, agent, goal,
  dependsOn}]}`. It uses structured output: `output_config.format` on Claude and
  `response_format: json_schema` on the others. One task means no orchestration overhead.
- Scheduler: tasks run when their dependencies are done. Resources:
  - `desktop` holds an exclusive mutex, because there is one display;
  - each browser agent gets its own browser context;
  - at most `maxParallel` tasks run at once (default 3).

  A failed task fails the tasks that depend on it, and the others continue. Stop aborts all of
  them.
- Results: each task ends with a summary (its last plan text). A dependent task gets its
  dependencies' summaries in its goal. The main engine writes the final report from all
  summaries.

## Real-time optimization engine: decisions per item
Key: **build** = implemented and tested in this phase; **have** = already present; **provider**
= done by the provider, and we turn it on; **n/a** = not possible through cloud model APIs, with
the reason.

| # | Item | Decision |
|---|---|---|
| 01 | Zero-copy frame processing | build, partly: MIT-SHM capture, so the X server writes into shared memory and no socket copy is made. The PNG encode still copies. |
| 02 | Hardware-accelerated capture | build: XShm capture in `xinject.py` replaces spawning ImageMagick (`import` stays as the fallback). |
| 03 | Dynamic frame-rate adaptation | build: the screen watcher polls fast while the screen changes and backs off when idle. |
| 04 | Frame differencing | have (perception tiles), plus build: frame hashes in Node. |
| 05 | Region of interest | have (perception changed regions). The changed regions are now listed in the model note. |
| 06 | Duplicate frame elimination | build: an identical screenshot is sent as the text "screen unchanged" instead of an image. |
| 07 | Incremental visual encoding | build, partly: a duplicate frame is replaced by text, and the model is told which regions changed. Partial-image deltas are n/a, because the models take whole images. |
| 08 | Persistent model sessions | have/build: keep-alive HTTP connections, and the persistent injector, perception and browser sessions. |
| 09 | KV-cache reuse | n/a directly: the provider manages KV. Prefix caching (#10) is how a client gets it. |
| 10 | Prefix caching | provider: `cache_control` breakpoints on Claude. The other providers cache automatically on a stable prefix, so their history is kept append-only. |
| 11 | Streaming token generation | build: providers stream, and the console shows `plan_delta` text as it arrives. |
| 12 | Speculative decoding | n/a: it happens inside the provider's server and no cloud API exposes it. |
| 13 | Structured action decoding | build: strict JSON-schema function tools where the provider supports `strict`, and local validation (the safety gate) everywhere. |
| 14 | Parallel perception and reasoning | build: the watcher pre-analyzes settled frames in the background, so the loop's analyze hits the cache. The swarm runs agents concurrently. |
| 15 | Asynchronous action dispatch | build: events are emitted without blocking, and browser agents act concurrently. |
| 16 | Event-driven UI state detection | build: after each action, settle detection waits for the frame to stop changing (or a timeout) instead of a fixed delay. |
| 17 | Intelligent keyboard shortcuts | build: fast-path verbs (`save`, `copy`, `paste`, `undo`, `select all`, `find`, `new tab`, `close tab`), and a prompt hint to prefer shortcuts. |
| 18 | Accessibility tree caching | build: the browser executors cache the interactive-element list until the DOM mutates. |
| 19 | Adaptive visual resolution | have: the `zoom` action gives the model full detail when it asks. Changing the base resolution mid-run is rejected, because it would shift the coordinate space the model's next clicks are in. |
| 20 | GPU-accelerated preprocessing | build, opportunistic: perception uses CUDA or DirectML ONNX Runtime providers when available. Untested here, because there is no GPU. |
| 21 | Model quantization | build INT8 for the local YOLO26 (ONNX Runtime dynamic and static quantization script, with parity and latency checks). INT4 is n/a for these conv models, and cloud models are quantized by their providers. |
| 22 | Dynamic model routing | build: `auto` engine selection; retry with backoff; failover to the next provider, restarted from a compressed summary plus the current screenshot. |
| 23 | Predictive UI state verification | build: after a fast-path `type`, local OCR confirms that the text appeared, so no model call is needed. |
| 24 | Action sequence batching | have (Claude batches; OpenAI parallel tool calls). |
| 25 | Stale-action cancellation | build: before a batch's first coordinate action, if the screen changed since the model's screenshot, the batch is cancelled and a fresh screenshot is returned. |
| 26 | Context window compression | build for the OpenAI-compatible providers: keep the last K images and replace older ones in chunks, so the cache prefix stays mostly stable. Claude stays append-only (see Non-goals); failover uses a summary. |
| 27 | Latest-frame prioritization | build: the watcher keeps only the newest frame, and older unprocessed frames are dropped. |
| 28 | Zero-blocking event queues | build: SSE has a per-client backpressure cap, and slow clients are dropped instead of blocking the loop. |
| 29 | Adaptive reasoning depth | build: effort starts at the configured level and rises one level after a failed step. On Claude this costs a cache miss once. |
| 30 | Continuous feedback verification | have. |
| 31 | Human input priority scheduling | build: `POST /steer` queues a user note that goes before the next model call. Approve and Stop already preempt. |
| 32 | Automatic error recovery | have, plus build: provider failover and restarting a browser agent after a crash. |

## Left to the builder
- Exact default model IDs, kept in one registry.
- Backoff constants.
- The DOM-walk heuristics.
- The console lane layout.
- How the swarm planner's prompt is worded.
