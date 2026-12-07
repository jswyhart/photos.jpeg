#!/usr/bin/env bash
# photos.jpeg — automated tests for the macOS app (the same suite tests/run.ps1 runs on Windows).
#
#   tests/run.sh                 run the whole suite against the editor in src/ (uses the app in mac/build)
#   tests/run.sh -f export       only the tests whose name contains "export"
#   tests/run.sh -b              test the web files inside the build instead of src/
#   tests/run.sh -k              leave the app open afterwards (to look at what a test did)
#
# The app is started on a scratch catalog in tests/.work — never on your real one — with test
# photos and clips that are generated here. Put your own RAW files in tests/fixtures/raw to
# have the RAW tests run on them too (that folder is not part of the repository).
# Needs: a build of the app (mac/build.sh), Node.js 22+ and the Xcode command line tools.
# ffmpeg on the PATH adds the MKV clip; the optimized-media tests are skipped without it.
set -uo pipefail
FILTER=""; BUILT=0; KEEP=0; PORT=9344
while getopts "f:bkp:" o; do case $o in f) FILTER="$OPTARG";; b) BUILT=1;; k) KEEP=1;; p) PORT="$OPTARG";; *) exit 2;; esac; done
HERE="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(dirname "$HERE")"; WORK="$HERE/.work"
EXE="$ROOT/mac/build/photos.jpeg.app/Contents/MacOS/photosjpeg"
[[ -x "$EXE" ]] || { echo "Build the app first: mac/build.sh"; exit 1; }

# ---- a clean scratch area, and the fixtures ----
rm -rf "${WORK:?}/media" "${WORK:?}/data" "${WORK:?}/out"; mkdir -p "$WORK/media" "$WORK/data" "$WORK/out"
if [[ ! -x "$WORK/fixtures" || "$HERE/fixtures.swift" -nt "$WORK/fixtures" ]]; then
  swiftc -O -o "$WORK/fixtures" "$HERE/fixtures.swift" || exit 1
fi
"$WORK/fixtures" "$WORK/media" || exit 1
if command -v ffmpeg >/dev/null; then
  ffmpeg -hide_banner -loglevel error -y -f lavfi -i 'testsrc2=s=1280x720:r=30:d=2' -c:v libx264 -pix_fmt yuv420p "$WORK/media/clip.mkv"
else echo "ffmpeg not found: the optimized-media tests will be skipped"; fi
if [[ -d "$HERE/fixtures/raw" ]]; then mkdir -p "$WORK/media/raw"; find "$HERE/fixtures/raw" -maxdepth 1 -type f | head -4 | while read -r f; do cp "$f" "$WORK/media/raw/"; done; fi
# The files AI noise reduction downloads on first use are put where a download would have left them,
# so those tests run without the network.
if [[ -d "$ROOT/models" ]]; then mkdir -p "$WORK/data/models"; find "$ROOT/models" -maxdepth 1 -type f ! -name '*.txt' ! -name '*.md' -exec cp {} "$WORK/data/models/" \; ; fi

# ---- the app, on the scratch catalog only ----
APP_PID=""
start_app() {
  local web="$ROOT/src"; [[ $BUILT == 1 ]] && web=""
  # the update check asks this computer, where the suite answers with a made-up release (never the real address)
  PJ_DATA_DIR="$WORK/data" PJ_WEB_ROOT="$web" PJ_UPDATE_URL="http://127.0.0.1:$((PORT + 2))/update.json" PJ_TEST_PORT="$PORT" "$EXE" >"$WORK/app.log" 2>&1 &
  APP_PID=$!
}
stop_app() {
  [[ -n "$APP_PID" ]] || return 0
  kill "$APP_PID" 2>/dev/null
  for _ in $(seq 1 40); do kill -0 "$APP_PID" 2>/dev/null || break; sleep 0.2; done
  kill -9 "$APP_PID" 2>/dev/null; APP_PID=""
}
trap '[[ $KEEP == 1 ]] || stop_app' EXIT

export PJ_TEST_MEDIA="$WORK/media" PJ_TEST_OUT="$WORK/out" PJ_TEST_PORT="$PORT" PJ_TEST_FILTER="$FILTER" PJ_TEST_TRANSPORT=http
start_app
node "$HERE/suite.mjs" main; CODE=$?
if [[ $CODE == 0 && -z "$FILTER" ]]; then
  # what the first session saved must still be there in a second one
  node -e "fetch('http://127.0.0.1:$PORT/eval',{method:'POST',body:'await PJ.Catalog.save(); return true;'}).then(()=>0,()=>0)"
  stop_app; start_app
  node "$HERE/suite.mjs" restart; CODE=$?
fi
exit $CODE
