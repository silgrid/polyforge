#!/usr/bin/env bash
# deps: the snapshot client's locked dependencies, without install scripts: those would build ssh2's and cpu-features'
# Linux .node files, which electron-vite then bundles into out/ (test:desktop refuses any .node; a Mac package must not
# carry them; dev.22 handoff §5.8). The Electron binary, needed by test:desktop and package:mac, is installed on its own.
# The service has no dependencies. node_modules is outside the fingerprint.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

client=$W/source/client
run_to "$L/deps-client-npm-ci.log" flock "$HEAVY_LOCK" npm --prefix "$client" ci --include=dev --ignore-scripts --no-audit --no-fund
if dry || [[ ! -x $client/node_modules/electron/dist/electron ]]; then
  run_in "$client" "$L/deps-electron-install.log" node node_modules/electron/install.js
fi
check 'Electron 二进制就位' test -x "$client/node_modules/electron/dist/electron"
check 'Playwright 可从快照 client 解析' test -d "$client/node_modules/playwright"
check '没有编出原生 .node（ssh2、cpu-features）' test -z "$(dry || find "$client/node_modules" -name '*.node' -path '*/build/*' -print -quit)"
dry || say "client 依赖就绪：$(jq -r '.packages | length' "$client/package-lock.json") 个包（lockfile）"
