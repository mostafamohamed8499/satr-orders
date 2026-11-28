#!/bin/zsh -l
cd "$(dirname "$0")"
LOG="$PWD/build.log"
exec > >(tee "$LOG") 2>&1
echo "== Satr Orders: build $(date) =="
npm test || { echo "TESTS FAILED"; echo "BUILD_DONE status=fail"; exit 1; }
npm run dist:mac || { echo "MAC BUILD FAILED"; echo "BUILD_DONE status=fail"; exit 1; }
# install the Intel build over the old app
SRC="dist/mac/Satr Orders.app"
[ "$(uname -m)" = "arm64" ] && SRC="dist/mac-arm64/Satr Orders.app"
osascript -e 'tell application "Satr Orders" to quit' 2>/dev/null
sleep 1
rm -rf "/Applications/Satr Orders.app"
ditto "$SRC" "/Applications/Satr Orders.app" && echo "INSTALLED to /Applications"
echo "== Windows build (may need a Windows PC) =="
npm run dist:win && echo "WIN_OK" || echo "WIN_FAILED"
ls -la dist
echo "BUILD_DONE status=ok"
