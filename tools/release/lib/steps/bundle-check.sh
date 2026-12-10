#!/usr/bin/env bash
# bundle-check: each arch's package.mjs output against its inputs (MPK handoff §5 ④: station/launcher compares with the
# snapshot's workstation/launcher, the rest of station with the snapshot's service):
#  channel envelope  verifies with the public key (key id DIST_KEY_ID, kind bundle, channel, version); payload = the signed
#                    bytes in payload-<v>.json; platform, published = PUBLISHED, requires.base = BUNDLE_REQUIRES_BASE,
#                    stage0 = STAGE0, security = SECURITY; exactly the components pf runtime station web workflows; each ZIP's
#                    sha256 and size;
#  components        each unpacked alone into W/bundle-check/<arch>/x (members only under its own root); every tree
#                    recomputed with stage 1's own pf-tree-v1 (launcher/tree.mjs) equals the payload's; bin/pf =
#                    package.mjs PF_WRAPPER, bin/pf.mjs (its pf), runtime/ = runtime_dir's (the pinned Node and its
#                    LICENSE), station/aihub/aihub (its aihub), station/skills/polyforge, station/skills/output-format,
#                    workflows = W/pf-artifact/<arch>/workflows file for file (the factory lanes and the `_` trees)
#                    but workflows/_official.json, the packer's official set, whose
#                    release and lanes equal pf-core's buildOfficialSet over W/pf-artifact/<arch>/workflows; station/station.mjs and station/hub-key.mjs = the snapshot's
#                    bundle/build-station.mjs built again, stamped with bin/pf.mjs's own --json version (CONTRACT 附录 D);
#                    station/src.ts = the snapshot's bundle/station-src.ts (the transition placeholder);
#                    station/skills holds exactly polyforge, output-format and import-v02; station/launcher = the snapshot's
#                    launcher's shipped files (*.mjs, *.md; no test/, fixtures/, *.test.mjs) and nothing else;
#                    station/migrate-v02 + station/skills/import-v02 = the snapshot's migrate-v02 shipped files (*.mjs,
#                    *.md, *.json; no test/, *.test.mjs; skills/import-v02 moved up) and nothing else; every other
#                    station file (package.json, adapters/*.mjs|py, the Pi extensions) = the snapshot's service file
#                    and no service/*.ts beside them; station/pi-extensions = the snapshot's without tests
#                    (workflow-author/index.ts among them) and workflows/_authoring/SKILL.md present (WFS);
#  exporter          export-v02.mjs of the last release (LAST_RUN's snapshot) is this one's or listed in import-v02.mjs's
#                    KNOWN_EXPORTER_SHAS, so a kit users took from the last release still imports (MIG-IMP; common.sh
#                    exporter_registered, which precheck.sh runs before the freeze too);
#                    web = W/web; none of PAGE_FORBIDDEN (工作站 / 客户端 / randomUUID) in the page's JS (common.sh
#                    page_text_scan; precheck.sh scans a fresh build:web of the checkout the same way before the freeze);
#  no old format     no legacy/ (the /bundle/dev2 double ended with dev.28) and no release.json beside the envelope.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
need_channel_context

service=$P/workstation/service
bundle=$P/workstation/bundle
launcher=$P/workstation/launcher
migrate=$P/workstation/migrate-v02
envelope=$P/workstation/channel/envelope.mjs
note "每架构：信封验签与 payload 核对 → 组件分别解包到 W/bundle-check/<arch>/x、树摘要用 launcher/tree.mjs 重算 → 与输入逐字节比"
note "快照的 Pi 扩展清单（不含测试）→ W/pi-extensions-source.txt；launcher 发货清单 → W/launcher-source.txt"
if dry; then exit 0; fi

(cd "$service" && find pi-extensions -type f \( -name '*.ts' -o -name '*.md' \) ! -path '*/test/*' \
  ! -name '*.test.ts' ! -name '*.spec.ts' ! -name '*.d.ts' | LC_ALL=C sort) > "$W/pi-extensions-source.txt"
[[ $(wc -l < "$W/pi-extensions-source.txt") -ge 1 ]] || die '快照里没有 Pi 扩展文件'
(cd "$launcher" && find . \( -name test -o -name fixtures \) -prune -o -type f \( -name '*.mjs' -o -name '*.md' \) \
  ! -name '*.test.mjs' -printf '%P\n' | LC_ALL=C sort) > "$W/launcher-source.txt"
grep -qx supervise.mjs "$W/launcher-source.txt" || die '快照的 launcher 没有 supervise.mjs'
# The migration tools as package.mjs ships them: skills/import-v02/ under station/skills/, the rest under station/migrate-v02/.
(cd "$migrate" && find . -name test -prune -o -type f \( -name '*.mjs' -o -name '*.md' -o -name '*.json' \) \
  ! -name '*.test.mjs' -printf '%P\n' | awk '{ if (index($0, "skills/import-v02/") == 1) print; else print "migrate-v02/" $0 }' \
  | LC_ALL=C sort) > "$W/migrate-source.txt"
for f in migrate-v02/export-v02.mjs migrate-v02/import-v02.mjs migrate-v02/kit.mjs migrate-v02/manifest.schema.json \
    migrate-v02/skills/export-v02/SKILL.md skills/import-v02/SKILL.md; do
  grep -qx "$f" "$W/migrate-source.txt" || die "快照的迁移工具缺 $f"
done
# A kit users took from the last release must still import: its exporter is this one or registered as released.
why=$(exporter_registered "$migrate" "${LAST_RUN:-}") || die "$why"
same_tree() {   # same_tree EXTRACTED REFERENCE [SKIP]: every file under EXTRACTED but ./SKIP equals REFERENCE's file of that path
  local file count=0
  while IFS= read -r -d '' file; do
    [[ -n ${3:-} && $file == "./$3" ]] && continue
    cmp -s "$1/$file" "$2/$file" || { echo "不同或缺失：$1/$file" >&2; return 1; }
    count=$((count + 1))
  done < <(cd "$1" && find . -type f -print0)
  echo "$count"
}
rm -rf "$W/bundle-check"
for arch in "${ARCHES[@]}"; do
  out=$W/bundle/$arch
  x=$W/bundle-check/$arch/x
  payload=$out/payload-$VERSION.json
  node "$envelope" verify --public-key "$DIST_PUBKEY" --key-id "$DIST_KEY_ID" --channel "$DIST_CHANNEL" "$out/manifest-$VERSION.json" \
    > /dev/null || die "$arch 信封验签失败"
  cmp -s <(jq -j .payload "$out/manifest-$VERSION.json" | base64 -d) "$payload" || die "$arch 信封的 payload 不是 payload-$VERSION.json"
  [[ ! -e $out/release.json ]] || die "$arch 有 release.json：镜像不再带种子，package.mjs 不该写它"
  [[ ! -e $out/legacy ]] || die "$arch 有 legacy/：老格式止于 dev.28，package.mjs 不再写它"
  [[ $(jq -r '[.schema, .kind, .channel, .version, .platform, .published, .requires.base, .stage0, .security] | map(tostring) | join(" ")' "$payload") == \
     "2 bundle $DIST_CHANNEL $VERSION linux/$arch $PUBLISHED $BUNDLE_REQUIRES_BASE $STAGE0 $SECURITY" ]] || die "$arch payload 字段不对：$(head -c 300 "$payload")"
  [[ $(jq -r '[.components[].name] | join(" ")' "$payload") == 'pf runtime station web workflows' ]] || die "$arch 组件不是 pf runtime station web workflows"
  mkdir -p "$x"
  for c in pf runtime station web workflows; do
    zip=$out/components/$c.zip
    [[ $(sha256sum "$zip" | cut -d ' ' -f1) == "$(jq -r --arg c "$c" '.components[] | select(.name == $c) | .sha256' "$payload")" ]] || die "$arch $c.zip sha256"
    [[ $(stat -c %s "$zip") == "$(jq -r --arg c "$c" '.components[] | select(.name == $c) | .size' "$payload")" ]] || die "$arch $c.zip size"
    root=$(case $c in pf) echo bin ;; *) echo "$c" ;; esac)
    unzip -Z1 "$zip" | grep -v "^$root/" && die "$arch $c.zip 有 $root/ 以外的成员"
    unzip -q "$zip" -d "$x"
  done
  trees=$(node --input-type=module -e '
    const [tree, dir] = process.argv.slice(1);
    const { treeDigest, COMPONENT_ROOTS } = await import(tree);
    const out = {};
    for (const [name, root] of Object.entries(COMPONENT_ROOTS)) out[name] = await treeDigest(dir, root);
    process.stdout.write(JSON.stringify(out));' "$launcher/tree.mjs" "$x") || die "$arch 树摘要重算失败"
  [[ $trees == "$(jq -c '[.components[] | {key: .name, value: .tree}] | from_entries' "$payload")" ]] ||
    die "$arch 树摘要与 payload 不同：$trees"
  top=$(cd "$x" && find . -mindepth 1 -maxdepth 1 -printf '%f\n' | LC_ALL=C sort | tr '\n' ' ')
  [[ $top == 'bin runtime station web workflows ' ]] || die "$arch 顶层目录是 '$top'"
  cmp "$x/bin/pf.mjs" "$W/pf-artifact/$arch/pf" || die "$arch bin/pf.mjs 不是 pf 制品"
  cmp -s "$x/bin/pf" <(node --input-type=module -e 'process.stdout.write((await import(process.argv[1])).PF_WRAPPER)' "$bundle/package.mjs") ||
    die "$arch bin/pf 不是 package.mjs 的 PF_WRAPPER"
  runtime=$(runtime_dir "$arch") || die "准备不了 $arch 的 Node"
  [[ $(cd "$x/runtime" && find . -type f -printf '%P\n' | LC_ALL=C sort | tr '\n' ' ') == 'LICENSE bin/node ' ]] || die "$arch runtime/ 不只是 bin/node 与 LICENSE"
  for f in bin/node LICENSE; do cmp -s "$x/runtime/$f" "$runtime/$f" || die "$arch runtime/$f 不是 runtime.json 钉住的 Node 的"; done
  cmp "$x/station/aihub/aihub" "$W/pf-artifact/$arch/aihub" || die "$arch station/aihub/aihub 不是 pf 制品的 aihub"
  [[ $(stat -c %a "$x/station/aihub/aihub") == *[1357]* ]] || die "$arch station/aihub/aihub 没有执行位"
  # The station bundle again from the snapshot, with the stamp package.mjs took from bin/pf.mjs: the same bytes.
  stamp=$(node "$x/bin/pf.mjs" --json version) || die "$arch bin/pf.mjs --json version 失败"
  node "$bundle/build-station.mjs" --out "$W/bundle-check/$arch/station-build" --version "$(jq -r .version <<< "$stamp")" \
    --commit "$(jq -r '.commit // ""' <<< "$stamp")" > /dev/null || die "$arch 重建 station 失败"
  for f in station.mjs hub-key.mjs; do cmp -s "$x/station/$f" "$W/bundle-check/$arch/station-build/$f" || die "$arch station/$f 与快照重建的不同"; done
  cmp -s "$x/station/src.ts" "$bundle/station-src.ts" || die "$arch station/src.ts 不是 bundle/station-src.ts 占位"
  test -s "$x/station/skills/polyforge/SKILL.md" || die "$arch 缺 station/skills/polyforge/SKILL.md"
  test -s "$x/station/skills/output-format/SKILL.md" || die "$arch 缺 station/skills/output-format/SKILL.md"
  [[ $(cd "$x/station/skills" && find . -mindepth 1 -maxdepth 1 -printf '%f\n' | LC_ALL=C sort | tr '\n' ' ') == 'import-v02 output-format polyforge ' ]] ||
    die "$arch station/skills 不是 import-v02、output-format、polyforge 三个"
  n_skill=$(same_tree "$x/station/skills/polyforge" "$W/pf-artifact/$arch/skills/polyforge")
  n_format=$(same_tree "$x/station/skills/output-format" "$W/pf-artifact/$arch/skills/output-format")
  n_flow=$(same_tree "$x/workflows" "$W/pf-artifact/$arch/workflows" _official.json)
  n_art=$(cd "$W/pf-artifact/$arch/workflows" && find . -type f | wc -l)
  [[ $n_flow == "$n_art" ]] || die "$arch workflows/ 有 $n_flow 个文件（不算 _official.json），pf 制品有 $n_art 个"
  test -s "$x/workflows/_official.json" || die "$arch 缺 workflows/_official.json"
  node -e 'import(process.argv[1]).then(m => process.stdout.write(JSON.stringify((({ release, lanes }) => ({ release, lanes }))(m.buildOfficialSet(process.argv[2], process.argv[3])))))' \
    "$P/../packages/pf-core/src/workflow/official.ts" "$W/pf-artifact/$arch/workflows" "$VERSION" > "$W/bundle-check/$arch/official.json" ||
    die "$arch 无法重算官方车道表"
  cmp -s <(jq -cS '{release, lanes}' "$x/workflows/_official.json") <(jq -cS . "$W/bundle-check/$arch/official.json") ||
    die "$arch workflows/_official.json 的 release/lanes 与重算的不同"
  lanes_in=$(cd "$x/workflows" && find . -mindepth 2 -maxdepth 2 -name workflow.yaml ! -path './_*' -printf '%h\n' | sed 's|^\./||' | LC_ALL=C sort | paste -sd' ')
  [[ -n $lanes_in && $lanes_in == "$(jq -r '[.lanes[].name] | sort | join(" ")' "$x/workflows/_official.json")" ]] ||
    die "$arch workflows/ 的出厂车道（$lanes_in）与官方表不一致"
  (cd "$x/station/launcher" && find . -type f -printf '%P\n' | LC_ALL=C sort) > "$W/bundle-check/$arch/launcher.txt"
  cmp "$W/launcher-source.txt" "$W/bundle-check/$arch/launcher.txt" || die "$arch station/launcher 的文件清单与快照不同"
  n_launcher=$(same_tree "$x/station/launcher" "$launcher")
  (cd "$x/station" && find migrate-v02 skills/import-v02 -type f 2> /dev/null | LC_ALL=C sort) > "$W/bundle-check/$arch/migrate.txt"
  cmp "$W/migrate-source.txt" "$W/bundle-check/$arch/migrate.txt" || die "$arch 的迁移工具清单与快照不同"
  n_migrate=0
  while IFS= read -r file; do
    cmp -s "$x/station/$file" "$migrate/${file#migrate-v02/}" || die "$arch station/$file 与快照不同"
    n_migrate=$((n_migrate + 1))
  done < "$W/migrate-source.txt"
  test -s "$x/station/pi-extensions/workflow-author/index.ts" || die "$arch 缺 station/pi-extensions/workflow-author/index.ts"
  test -s "$x/workflows/_authoring/SKILL.md" || die "$arch 缺 workflows/_authoring/SKILL.md"
  # Station = the snapshot's service (skills, launcher, the migration tools and the built files checked above aside).
  n_station=0
  while IFS= read -r -d '' file; do
    file=${file#./}
    [[ $file == skills/* || $file == launcher/* || $file == migrate-v02/* || $file == aihub/aihub || $file == station.mjs ||
       $file == hub-key.mjs || $file == src.ts ]] && continue
    [[ $file == pi-extensions/* || $file != *.ts ]] || die "$arch station/$file：service 的 TypeScript 应在 station.mjs 里"
    cmp -s "$x/station/$file" "$service/$file" || die "$arch station/$file 与快照不同"
    n_station=$((n_station + 1))
  done < <(cd "$x/station" && find . -type f -print0)
  (cd "$x/station" && find pi-extensions -type f | LC_ALL=C sort) > "$W/bundle-check/pi-extensions-$arch.txt"
  cmp "$W/pi-extensions-source.txt" "$W/bundle-check/pi-extensions-$arch.txt" || die "$arch 的 Pi 扩展清单与快照不同"
  test -s "$x/web/index.html" || die "$arch 缺 web/index.html"
  n_web=$(same_tree "$x/web" "$W/web")
  why=$(page_text_scan "$x/web") || die "$arch：$why"
  say "$arch ok：信封 $(sha256sum "$out/manifest-$VERSION.json" | cut -c1-12)…，树摘要 4/4 = payload；station.mjs、hub-key.mjs = 快照重建，aihub = 制品，station $n_station + launcher $n_launcher + 迁移工具 $n_migrate 个文件 = 快照，skills $n_skill + output-format $n_format，workflows $n_flow，web $n_web，Pi 扩展 $(wc -l < "$W/pi-extensions-source.txt")"
done
