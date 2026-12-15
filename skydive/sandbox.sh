#!/usr/bin/env bash
# Start a private virtual display for Sonix Skydive to drive, with a terminal on it.
# Usage: ./sandbox.sh [:99] [1280x800x24]
set -euo pipefail
DISPLAY_NUM="${1:-:99}"
GEOMETRY="${2:-1280x800x24}"

for bin in Xvfb import python3; do
  command -v "$bin" >/dev/null || { echo "missing $bin (apt-get install xvfb imagemagick python3)" >&2; exit 1; }
done

Xvfb "$DISPLAY_NUM" -screen 0 "$GEOMETRY" -nolisten tcp 2>/dev/null &
XVFB_PID=$!
trap 'kill "$XVFB_PID" ${TERM_PID:-} 2>/dev/null || true' EXIT INT TERM

for _ in $(seq 50); do
  DISPLAY="$DISPLAY_NUM" python3 -c "import ctypes,ctypes.util,sys;x=ctypes.cdll.LoadLibrary(ctypes.util.find_library('X11'));x.XOpenDisplay.restype=ctypes.c_void_p;sys.exit(0 if x.XOpenDisplay(None) else 1)" 2>/dev/null && break
  sleep 0.1
done

if command -v xterm >/dev/null; then
  DISPLAY="$DISPLAY_NUM" xterm -geometry 100x30+0+0 &
  TERM_PID=$!
fi

echo "Sandbox display $DISPLAY_NUM ($GEOMETRY) is up. In another shell:"
echo "  cd $(cd "$(dirname "$0")" && pwd) && npm start -- --display $DISPLAY_NUM"
echo "Press Ctrl+C to tear it down."
wait "$XVFB_PID"
