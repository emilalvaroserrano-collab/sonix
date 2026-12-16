#!/usr/bin/env python3
"""Run one browser-use 1.0.12 Agent for Sonix Skydive and stream JSON-line events.

stdin, one JSON line:
  {task, provider, model, base_url, api_key_env, max_steps, headless, chromium_path}
stdout, JSON lines:
  {"type": "step", "n": N, "actions": ["<first line of the cell>"]}
  {"type": "done", "success": bool, "text": str}
  {"type": "error", "message": str}

The API key is read from the environment variable named by api_key_env; it is never sent on stdin.
Only protocol lines go to stdout: fd 1 is pointed at stderr before browser-use is imported, so
library output and child processes (Chromium, the REPL worker) cannot corrupt the stream.

browser-use 1.0 has no step callback (Agent(register_new_step_callback=...) raises): each step is one
INFO record "step N: <line>" on the browser_use.agent.loop logger, which a logging.Handler reads.
SIGTERM is handled by browser-use itself (it stops its REPL worker and Chromium, then exits); a
watchdog process it starts cleans Chromium up if this process is killed outright.
"""
import asyncio
import json
import logging
import os
import re
import shutil
import sys
import tempfile

STEP = re.compile(r'^step (\d+): (.*)$', re.S)
OPENAI_COMPATIBLE = ('openai', 'grok', 'openrouter')


class BridgeError(Exception):
    pass


def protocol_stream():
    """A private handle on the real stdout; fd 1 (and sys.stdout) then point at stderr."""
    out = os.fdopen(os.dup(1), 'w', buffering=1, encoding='utf-8')  # os.dup: not inherited by children
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return out


def make_llm(req):
    from browser_use import ChatAnthropic, ChatGoogle, ChatOpenAI

    provider, model = req.get('provider'), req.get('model')
    if not model:
        raise BridgeError('no model given')
    key_env = req.get('api_key_env')
    key = os.environ.get(key_env, '').strip() if key_env else ''
    if not key:
        raise BridgeError(f'{key_env or "the API key variable"} is not set')
    if provider == 'claude':
        return ChatAnthropic(model, api_key=key)
    if provider in OPENAI_COMPATIBLE:
        return ChatOpenAI(model, api_key=key, base_url=req.get('base_url') or None)
    if provider == 'gemini':
        return ChatGoogle(model, api_key=key)
    raise BridgeError(f'unknown provider {provider!r}')


class StepHandler(logging.Handler):
    def __init__(self, send):
        super().__init__(logging.INFO)
        self.send = send

    def emit(self, record):
        try:
            m = STEP.match(record.getMessage())
            if m:
                self.send({'type': 'step', 'n': int(m.group(1)), 'actions': [m.group(2)]})
        except Exception:  # a progress line must never end the run
            pass


async def run(req, send):
    from browser_use import Agent, Browser

    llm = make_llm(req)
    loop_logger = logging.getLogger('browser_use.agent.loop')
    loop_logger.setLevel(logging.INFO)
    loop_logger.addHandler(StepHandler(send))

    browser = Browser(
        'chromium',
        headless=bool(req.get('headless', True)),
        executable_path=req.get('chromium_path') or None,
    )
    workspace = tempfile.mkdtemp(prefix='skydive-bu-')
    try:
        # judge=False: the judge is one more model request per run, and Skydive reports the result itself.
        agent = Agent(req['task'], llm, browser=browser, workspace=workspace, judge=False)
        return await agent.run(max_steps=int(req.get('max_steps') or 25))
    finally:
        shutil.rmtree(workspace, ignore_errors=True)


def main():
    out = protocol_stream()

    def send(obj):
        out.write(json.dumps(obj) + '\n')
        out.flush()

    try:
        req = json.loads(sys.stdin.readline())
        if not isinstance(req, dict) or not str(req.get('task') or '').strip():
            raise BridgeError('the request has no task')
    except (ValueError, BridgeError) as e:
        send({'type': 'error', 'message': f'bad request: {e}'})
        return 2

    os.environ.setdefault('ANONYMIZED_TELEMETRY', 'false')
    os.environ.setdefault('BROWSER_USE_NO_UPDATE_CHECK', '1')
    try:
        result = asyncio.run(run(req, send))
    except BridgeError as e:
        send({'type': 'error', 'message': str(e)})
        return 1
    except Exception as e:  # browser-use raises setup errors (missing extra, bad option) before the run
        send({'type': 'error', 'message': f'{type(e).__name__}: {e}'})
        return 1

    if result.status == 'error':
        send({'type': 'error', 'message': result.error or 'browser-use run failed'})
        return 1
    if result.status == 'completed':
        send({'type': 'done', 'success': result.success is not False, 'text': result.text})
        return 0
    # max_steps or timeout: nothing was delivered; report what the agent had
    send({'type': 'done', 'success': False, 'text': result.text or f'browser-use ended with {result.status}'})
    return 0


if __name__ == '__main__':
    sys.exit(main())
