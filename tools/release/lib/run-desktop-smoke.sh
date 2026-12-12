#!/usr/bin/env bash
# The Electron smoke (npm run test:desktop) on Linux (xvfb) with the GTK and runtime libraries and the certutil the
# earlier runs used.
# Usage: run-desktop-smoke.sh source CLIENT OUT    CLIENT is <root>/apps/desktop of an installed checkout (snapshot_deps);
#                                                  copy it (without node_modules/out/release/.cache/test-results) to
#                                                  OUT/source/apps/desktop in the same layout: <root>/tsconfig.base.json
#                                                  (the client's extends), OUT/source/node_modules → <root>/node_modules
#                                                  (the workspaces install), the client's node_modules linked; npm run
#                                                  build, then the smoke
#        run-desktop-smoke.sh packaged CLIENT OUT  the smoke in CLIENT itself, on the out/ package:mac built
# OUT/desktop-smoke is the smoke's scratch (CLIENT_SESSION_SCRATCH). CLIENT itself is never written in source mode.
set -euo pipefail
# shellcheck source=common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
mode=${1:?source|packaged}
client=${2:?client dir}
out=${3:?out dir}
export LD_LIBRARY_PATH=$DESKTOP_LIBS
export CLIENT_SMOKE_CERTUTIL=$CERTUTIL
export CLIENT_SMOKE_APP_DIR=.
export CLIENT_SESSION_SCRATCH=$out/desktop-smoke
mkdir -p "$CLIENT_SESSION_SCRATCH"
case $mode in
  source)
    root=$(cd -- "$client/../.." && pwd -P)
    rm -rf "$out/source"
    mkdir -p "$out/source/apps"
    excludes=()
    for name in "${PRUNE_NAMES[@]}" release; do excludes+=(--exclude "$name"); done
    rsync -a "${excludes[@]}" "$client" "$out/source/apps/"
    cp -p "$root/tsconfig.base.json" "$out/source/"
    ln -s "$root/node_modules" "$out/source/node_modules"
    ln -s "$client/node_modules" "$out/source/apps/desktop/node_modules"
    cd "$out/source/apps/desktop"
    npm run build
    ;;
  packaged)
    cd "$client"
    test -s out/main/index.js
    ;;
  *) echo 'usage: run-desktop-smoke.sh source|packaged CLIENT OUT' >&2; exit 2 ;;
esac
"$CLIENT_SMOKE_CERTUTIL" -H > /dev/null 2>&1 || true
test -x node_modules/electron/dist/electron
xvfb-run -a npm run test:desktop
