"""Stand-in for native/browser_use_bridge.py that speaks the same JSON-lines protocol.

FAKE_MODE selects the behavior:
  done   two step lines, then a done line
  echo   a done line whose text is the stdin payload exactly as received
  fail   a done line with success false
  error  an error line, then exit 1
  hang   ignore SIGTERM and sleep forever (the caller must escalate to SIGKILL)
  crash  write to stderr and exit 3 without a done line
"""
import json
import os
import signal
import sys
import time


def send(obj):
    sys.stdout.write(json.dumps(obj) + '\n')
    sys.stdout.flush()


raw = sys.stdin.readline()
payload = json.loads(raw)
mode = os.environ.get('FAKE_MODE', 'done')

if mode == 'done':
    send({'type': 'step', 'n': 1, 'goal': 'open the page', 'url': 'about:blank'})
    send({'type': 'step', 'n': 2, 'actions': ['goto("https://example.com")', 'print(page_info())']})
    send({'type': 'done', 'success': True, 'text': f"finished: {payload['task']}"})
elif mode == 'echo':
    send({'type': 'done', 'success': True, 'text': raw})
elif mode == 'fail':
    send({'type': 'done', 'success': False, 'text': 'could not find the button'})
elif mode == 'error':
    send({'type': 'error', 'message': 'model rejected the key'})
    sys.exit(1)
elif mode == 'hang':
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    send({'type': 'step', 'n': 1, 'goal': 'thinking'})
    while True:
        time.sleep(1)
elif mode == 'crash':
    sys.stderr.write('Traceback (most recent call last):\nRuntimeError: boom in the bridge\n')
    sys.stderr.flush()
    sys.exit(3)
