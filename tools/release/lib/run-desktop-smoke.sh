#!/usr/bin/env bash
# An Electron smoke on Linux (xvfb) with the GTK and runtime libraries and the certutil the earlier runs used: SCRIPT,
# test:desktop by default, or test:local (the two local Kiri smokes, which also serve build:web's out/web).
# Usage: run-desktop-smoke.sh source CLIENT OUT [SCRIPT]    CLIENT is <root>/apps/client of an installed checkout
#                                                           (snapshot_deps); copy it (without node_modules/out/release/
#                                                           .cache/test-results) to OUT/source/apps/client in the same
#                                                           layout: <root>/tsconfig.base.json (the client's extends),
#                                                           OUT/source/node_modules → <root>/node_modules (the
#                                                           workspaces install), the client's node_modules linked;
#                                                           npm run build (and build:web for test:local), SCRIPT;
#                                                           test:local also gets <root>/apps/workstation (its smokes
#                                                           run ../workstation/kiri/start.mjs and its fixtures)
#        run-desktop-smoke.sh packaged CLIENT OUT [SCRIPT]  SCRIPT in CLIENT itself, on the out/ package:mac built
# OUT/desktop-smoke is the smoke's scratch (CLIENT_SESSION_SCRATCH). CLIENT itself is never written in source mode.
set -euo pipefail
# shellcheck source=common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
mode=${1:?source|packaged}
client=${2:?client dir}
out=${3:?out dir}
script=${4:-test:desktop}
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
    if [[ $script == test:local ]]; then rsync -a "${excludes[@]}" "$root/apps/workstation" "$out/source/apps/"; fi
    cp -p "$root/tsconfig.base.json" "$out/source/"
    ln -s "$root/node_modules" "$out/source/node_modules"
    ln -s "$client/node_modules" "$out/source/apps/client/node_modules"
    cd "$out/source/apps/client"
    npm run build
    if [[ $script == test:local ]]; then npm run build:web; fi
    ;;
  packaged)
    cd "$client"
    test -s out/main/index.js
    ;;
  *) echo 'usage: run-desktop-smoke.sh source|packaged CLIENT OUT [SCRIPT]' >&2; exit 2 ;;
esac
"$CLIENT_SMOKE_CERTUTIL" -H > /dev/null 2>&1 || true
test -x node_modules/electron/dist/electron
xvfb-run -a npm run "$script"
