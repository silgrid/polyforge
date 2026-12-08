#!/usr/bin/env bash
# lanes (bundle, full): this release's official lanes and schedules into the public AIHub's workflow registry, so a host
# of this release finds in the market the very versions its Bundle's table names. Runs after the public AIHub is
# upgraded to this release (between --until rehearse and --resume lanes) and before publish-vm.
#  - every lane of the table, and of its schedules only LANES_MARKET_SCHEDULES (they come with a lane; the others
#    ship with the host and stay out of the market);
#  - the table: workflows/_official.json of the signed Bundle (W/bundle/<arch>/components/workflows.zip), the same bytes
#    for both architectures;
#  - each entry's files: the frozen source's workflows/ (lanes at <name>/, schedules at _schedules/<name>/), encoded
#    with the snapshot's pf-core codec and held to the table's hash (lib/lanes.mjs);
#  - per entry: the registry's newest version has the hash → skipped; the name free → v1; else the next version on
#    --base <newest>; a rerun publishes only what is still missing; nothing is written while anything blocks (the
#    market closed, the key not an admin's, a name deleted or another publisher's);
#  - rollback touches no AIHub: a host installs the versions its own Bundle's table names.
# Settings: PF_RELEASE_AIHUB_ORIGIN and PF_RELEASE_AIHUB_ADMIN_KEY (a file path; lanes.mjs reads the key, never prints it).
# Report: W/lanes/report.json.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

out=$W/lanes
codec=$W/source/packages/pf-core/src/aihub/workflowarchive.ts
run rm -rf "$out"
run mkdir -p "$out"
note "前提：公开 AIHub（${LANES_HUB:-<PF_RELEASE_AIHUB_ORIGIN>}）已升到 $VERSION；市场已打开；PF_RELEASE_AIHUB_ADMIN_KEY 指向一个不限项目的 human admin 的 api key 文件（0600）"
check '发布配置有公开 AIHub 与 admin 密钥文件（只看权限，不读内容）' lanes_config_ok
for arch in "${ARCHES[@]}"; do
  zip=$W/bundle/$arch/components/workflows.zip
  if dry; then
    printf '    $ unzip -p %s workflows/_official.json > %s\n' "$zip" "$out/official-$arch.json"
  else
    unzip -p "$zip" workflows/_official.json > "$out/official-$arch.json" ||
      die "$arch 的 Bundle 没有 workflows/_official.json（官方车道表）：打 Bundle 的 package.mjs 不写它，lanes 无从发布"
  fi
done
check '两个架构的官方车道表逐字节相同' cmp -s "$out/official-amd64.json" "$out/official-arm64.json"
run node "$LIB/lanes.mjs" --official "$out/official-amd64.json" --workflows "$W/source/workflows" --codec "$codec" \
  --hub "${LANES_HUB:-<PF_RELEASE_AIHUB_ORIGIN>}" --key-file "${LANES_KEY_FILE:-<PF_RELEASE_AIHUB_ADMIN_KEY>}" \
  --schedules "$(IFS=,; echo "${LANES_MARKET_SCHEDULES[*]}")" --report "$out/report.json"
