#!/usr/bin/env bash
# deps: the frozen commit's locked dependencies (common.sh snapshot_deps). node_modules is outside the fingerprint.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

src=$W/source
snapshot_deps "$src" "$L/deps" || die "依赖安装失败（见 $L/deps-*.log）"
check 'Electron 二进制就位（client/node_modules/electron/dist/electron）' test -x "$P/desktop/node_modules/electron/dist/electron"
check 'Playwright 可从快照解析' test -d "$src/node_modules/playwright"
check '没有编出原生 .node（ssh2、cpu-features）' test -z "$(dry || find "$src/node_modules" "$P/desktop/node_modules" -name '*.node' -path '*/build/*' -print -quit)"
dry || say "依赖就绪：$(jq -r '.packages | length' "$src/package-lock.json") 个条目（仓库根 package-lock.json）"
