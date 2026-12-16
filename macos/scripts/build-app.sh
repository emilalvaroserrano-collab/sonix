#!/usr/bin/env bash
# Build "Sonix Skydive.app" for Apple Silicon (macOS 14+): the Swift menu-bar app, a Node runtime,
# the Skydive service with its runtime packages, and the built console.
#
# Run on a Mac from anywhere in the repository:  macos/scripts/build-app.sh
# Output: macos/build/Sonix Skydive.app and macos/build/Sonix-Skydive-macOS.zip
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="${OUT:-$ROOT/macos/build}"
NODE_VERSION="${NODE_VERSION:-22.12.0}"
PLAYWRIGHT_VERSION="${PLAYWRIGHT_VERSION:-1.63.0}"
APP="$OUT/Sonix Skydive.app"
RES="$APP/Contents/Resources"

[ "$(uname -s)" = "Darwin" ] || { echo "build-app.sh runs on macOS" >&2; exit 1; }

echo "==> Swift app"
swift build -c release --package-path "$ROOT/macos" --arch arm64
BIN="$(swift build -c release --package-path "$ROOT/macos" --arch arm64 --show-bin-path)"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$RES"
cp "$BIN/SonixSkydive" "$APP/Contents/MacOS/SonixSkydive"
cp "$ROOT/macos/Info.plist" "$APP/Contents/Info.plist"

echo "==> Node $NODE_VERSION"
NODE_DIR="node-v$NODE_VERSION-darwin-arm64"
if [ ! -d "$OUT/$NODE_DIR" ]; then
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/$NODE_DIR.tar.gz" -o "$OUT/node.tar.gz"
  tar -xzf "$OUT/node.tar.gz" -C "$OUT"
  rm "$OUT/node.tar.gz"
fi
mkdir -p "$RES/node/bin"
cp "$OUT/$NODE_DIR/bin/node" "$RES/node/bin/node"

echo "==> Skydive service"
mkdir -p "$RES/skydive"
cp -R "$ROOT/skydive/src" "$ROOT/skydive/package.json" "$RES/skydive/"
# Runtime packages only; Playwright drives the headless browser (Chromium is fetched on first launch).
(cd "$RES/skydive" \
  && npm install --omit=dev --omit=optional --no-audit --no-fund --no-package-lock \
  && npm install --no-save --no-audit --no-fund --no-package-lock "playwright@$PLAYWRIGHT_VERSION")

echo "==> Console"
# The repository ignores lockfiles, so install from package.json unless a lockfile is present.
if [ -f "$ROOT/web/package-lock.json" ]; then WEB_INSTALL=ci; else WEB_INSTALL=install; fi
(cd "$ROOT/web" && npm "$WEB_INSTALL" --no-audit --no-fund && npm run build)
cp -R "$ROOT/web/dist" "$RES/web"

echo "==> Sign (ad hoc) and zip"
codesign --force --deep --sign - "$APP"
(cd "$OUT" && rm -f Sonix-Skydive-macOS.zip && ditto -c -k --keepParent "Sonix Skydive.app" Sonix-Skydive-macOS.zip)
echo "Built $APP"
