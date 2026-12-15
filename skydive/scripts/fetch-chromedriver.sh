#!/usr/bin/env bash
# Download the Chrome for Testing chromedriver that matches the installed Chrome into
# skydive/.cache/chromedriver/ (git-ignored). Idempotent: nothing is downloaded when the cached
# driver already matches. Prints the driver path on its last line.
#
#   SKYDIVE_CHROME  Chrome binary to match (default: google-chrome on PATH)
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dest="$root/.cache/chromedriver"
chrome="${SKYDIVE_CHROME:-google-chrome}"

if ! version_line="$("$chrome" --version 2>/dev/null)"; then
  echo "cannot run $chrome --version; install Chrome or set SKYDIVE_CHROME" >&2
  exit 1
fi
ver="$(grep -oE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' <<<"$version_line" | head -n 1 || true)"
if [ -z "$ver" ]; then
  echo "cannot read a Chrome version from: $version_line" >&2
  exit 1
fi

if [ -x "$dest/chromedriver" ] && [ "$(cat "$dest/VERSION" 2>/dev/null || true)" = "$ver" ]; then
  echo "$dest/chromedriver"
  exit 0
fi

url="https://storage.googleapis.com/chrome-for-testing-public/$ver/linux64/chromedriver-linux64.zip"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "downloading chromedriver $ver" >&2
if ! curl -fsSL --retry 2 --connect-timeout 20 -o "$tmp/chromedriver.zip" "$url"; then
  echo "download failed: $url" >&2
  exit 1
fi
if command -v unzip >/dev/null 2>&1; then
  unzip -q "$tmp/chromedriver.zip" -d "$tmp/x"
else
  python3 -I -m zipfile -e "$tmp/chromedriver.zip" "$tmp/x"
fi

mkdir -p "$dest"
install -m 0755 "$tmp/x/chromedriver-linux64/chromedriver" "$dest/chromedriver.new"
mv -f "$dest/chromedriver.new" "$dest/chromedriver"
echo "$ver" > "$dest/VERSION"
echo "$dest/chromedriver"
