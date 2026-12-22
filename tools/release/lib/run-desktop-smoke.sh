#!/usr/bin/env bash
# The Electron smoke (npm run test:desktop) on Linux (xvfb) with the GTK and runtime libraries and the certutil the
# earlier runs used.
# Usage: run-desktop-smoke.sh source CLIENT OUT    build a private copy of <root>/apps/desktop from the installed
#                                                  snapshot (snapshot_deps), then smoke its out/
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
    # Keep relative imports and workspace imports on the same snapshot files.
    for path in node_modules packages apps/hostop/state apps/station/bundle/native-layout.mjs; do
      mkdir -p "$out/source/$(dirname -- "$path")"
      ln -s "$root/$path" "$out/source/$path"
    done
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
if [[ ! -x node_modules/electron/dist/electron ]]; then
  echo "run-desktop-smoke.sh：缺少 Electron 可执行文件 $PWD/node_modules/electron/dist/electron（装依赖或运行 node node_modules/electron/install.js）" >&2
  exit 1
fi
xvfb-run -a npm run test:desktop
