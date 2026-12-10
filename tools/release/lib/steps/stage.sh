#!/usr/bin/env bash
# stage: the release's channel upload, in one step: sign the envelopes → build the home page from them → the upload.
#  1. W/channel-input/items.json from this run's artifacts (vm/lib/stage.mjs header has the format):
#       bundle-envelope ×2  W/bundle/<arch>/manifest-<v>.json as package.mjs signed it (uploaded as is) + its components
#       aihub ×2   bundle/full (polyforge#302): W/aihub/polyforge-aihub-<v>-<arch>.tar.zst (aihub.sh) with the deploy
#                  package W/aihub/polyforge-aihub-deploy-<v>.tar.gz, payload imageId, manifestDigest, aihub.sha256
#                  (lib/common.sh aihub_items)
#     by release type (common.sh stage_kinds: bundle → envelopes; app → mac + android; image → base, deps, installer,
#     key, mac; full → all), every image/app envelope with stage0 and security (SECURITY), as IMGUPD reads them:
#       base ×2    arch amd64: W/host/polyforge-base-<v>-amd64.tar.zst (the Linux seedless host image) and arch arm64:
#                  W/host/polyforge-base-<v>-arm64.tar.zst (the Mac's, which the app downloads since MACSPLIT), each
#                  with level, stage0, security, rawSize, imageId, manifestDigest, node, mise (no seedBundle: the image
#                  carries none); amd64's from the installer manifest, arm64's from images.sh's arm64 .json
#       deps       W/caddy/<caddy file> (deps/amd64/, pinned by the installer)
#       installer  W/installer/polyforge-host-installer-v<v>.tar.gz with its base (+ stage0) and caddy pins
#                  (package-installer.sh's .manifest.json) and security
#       mac-app    W/delivery/Polyforge-<v>-arm64.zip (arch arm64, minMacOS 14.0, signing adhoc, baseLevel, stage0,
#                  security, image {version, imageId} of the arm64 base the app pairs with, mac.sh's W/mac-base.json) and its DMG
#                  W/delivery/Polyforge-<v>-arm64.dmg (stage.mjs: payload dmg {file, size, sha256}; owner 2026-12-03)
#       key        keys/public.pem as dl/keys/dev.pem, the one key of release, rc and dev (already published: the same
#                  bytes are skipped); none on the test channel: pf-channel serves the dev key only
#     android-apk  app/full only, when ARTIFACTS/android/<v>/android.json exists (android_item, lib/common.sh): that APK
#                  under the record's file name, channel version = the release's, payload versionCode, versionName
#                  (the APK's own), minSdk, abi, signing, certSha256
#  2. stage.mjs build --site-builder W/source/apps/site/build.mjs: one process signs every new envelope with DIST_KEY on its
#     stdin, verifies each (and package.mjs's) with DIST_PUBKEY, builds the page and install-mac.sh from this upload's
#     mac envelope (the android card from this upload's android envelope, else the channel's live one) and adds
#     them as site/ files: no second stage (PUB's two passes). published = PUBLISHED (the run's), as package.mjs's.
# Output W/channel/: upload/{PROMOTE.json,files/…}, payloads/, plan.json, run. It refuses a name the mirror already
# serves with other bytes and a series whose live version is not older than VERSION.
# Outside a release run (no W/bundle: vm/channel-e2e.sh, test/channel/pipeline-test.sh) the caller writes items.json
# and no page is built.
# A finished stage (W/channel/run exists) is kept on --resume; an unfinished one is rebuilt.
#
# stage.sh --site-only (dev-release.sh site; replaces PUBREL's site-only.sh): only the home page, nothing signed, the
# private key never read. VERSION is the mirror's live index version (dev-release.sh reads it).
#  1. W/source/apps/{site/, workstation/channel/{envelope.mjs,segfetch.sh}, workstation/migrate-v02/{kit.mjs,
#     export-v02.mjs,skills/export-v02/SKILL.md}} ← the commit (HEAD of this checkout, clean, detached, = --commit, with
#     the local gate's valid signed result, common.sh gate_result_check; git archive of those paths, W/source-commit.txt;
#     the pipeline test gives a product tree in SITE_V instead) and its fingerprint (W/source-files.sha256);
#     rehearse/publish-vm verify with that envelope.mjs. The migrate-v02 files are the export skill build.mjs publishes
#     (export-v02/<sha256>.tar).
#  2. The VM's site files (`status --json`) must equal the mirror's (an out-of-band page change stops the run).
#  3. stage.mjs site: build.mjs builds the page from the mirror's live mac/android envelopes (it verifies them with
#     DIST_PUBKEY); only built files whose bytes differ from the mirror's site/ go up (W/channel/upload); plan.json
#     says changed/added/unchanged/remove/liveOnly: remove = live files pf-channel published that the build no longer
#     writes (deleted by this run, b8), liveOnly = the others (never deleted). site_only_guard (lib/common.sh) then
#     refuses anything but site/ files.
#  4. W/channel/site.diff (diff -u live → built) is printed. Nothing changed: W/channel/noop, no upload, no run;
#     dev-release.sh stops there.
# --dry-run: builds into a temp dir from the commit (or SITE_V) and prints the same diff against the mirror; writes
# nothing, no VM.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_channel_context

site_diff() {   # site_diff STAGE_DIR: the files removed and kept live only, diff -u of every changed/added file (live → built)
  local out=$1 p
  jq -r '.site | "主页：变了 \(.changed | length)，新增 \(.added | length)，未变 \(.unchanged | length)，删除 \(.remove | length)（发布过、这次不再生成），只在线上 \(.liveOnly | length)（不是发布写的，保留）"' "$out/plan.json"
  for p in $(jq -r '.site.remove[]' "$out/plan.json"); do printf '删除（发布过、这次不再生成）：site/%s\n' "$p"; done
  for p in $(jq -r '.site.liveOnly[]' "$out/plan.json"); do printf '只在线上（保留）：site/%s\n' "$p"; done
  for p in $(jq -r '.site.changed[], .site.added[]' "$out/plan.json"); do
    diff -u --label "live site/$p" --label "new  site/$p" "$( [[ -f $MIRROR_ROOT/site/$p ]] && echo "$MIRROR_ROOT/site/$p" || echo /dev/null)" \
      "$out/upload/files/site/$p" || true
  done
}

if [[ ${1:-} == --site-only ]]; then
  run_name=$(channel_run_name "$DIST_CHANNEL-site" "$VERSION")
  stage_site() {   # stage_site OUT PRODUCT_TREE: stage.mjs site; its version must be VERSION (the index did not move)
    node "$STAGE_MJS" site --mirror "$MIRROR_ROOT" --channel "$DIST_CHANNEL" --out "$1" --run "$run_name" \
      --site-builder "$2/site/build.mjs" --public-key "$DIST_PUBKEY" < /dev/null || die '只发主页：stage.mjs site 失败'
    [[ $(jq -r .version "$1/plan.json") == "$VERSION" ]] || die "只发主页：线上 index 已不是 $VERSION"
  }
  # site_snapshot DIR: DIR/apps/{site/, the SITE_FILES} from the commit (git archive of HEAD, those paths only) or, set by
  # the pipeline test, from the product tree SITE_V; prints the commit (or SITE_V=…).
  SITE_FILES=(workstation/channel/envelope.mjs workstation/channel/segfetch.sh workstation/migrate-v02/kit.mjs
    workstation/migrate-v02/export-v02.mjs workstation/migrate-v02/skills/export-v02/SKILL.md)
  site_snapshot() {
    local dir=$1 f commit
    local -a excludes=()
    if [[ -n ${SITE_V:-} ]]; then
      for f in site/build.mjs "${SITE_FILES[@]}"; do
        [[ -f $SITE_V/$f ]] || { echo "只发主页：没有 $SITE_V/$f" >&2; return 1; }
      done
      mkdir -p "$dir/apps" || return 1
      for f in "${PRUNE_NAMES[@]}"; do excludes+=(--exclude "$f"); done
      tar -C "$SITE_V" -cf "$dir/.site.tar" "${excludes[@]}" site "${SITE_FILES[@]}" && tar -C "$dir/apps" -xf "$dir/.site.tar" &&
        rm "$dir/.site.tar" || return 1
      echo "SITE_V=$SITE_V"
      return 0
    fi
    commit=$(release_head) || return 1
    mkdir -p "$dir" || return 1
    git -C "$REPO" archive --format=tar -o "$dir/.site.tar" "$commit" -- apps/site "${SITE_FILES[@]/#/apps/}" &&
      tar -x -C "$dir" -f "$dir/.site.tar" && rm "$dir/.site.tar" || return 1
    echo "$commit"
  }
  if dry; then
    note "W/source/apps ← 发布提交（HEAD）的 site/ 与 ${SITE_FILES[*]}（git archive）；实跑要求工作树干净、detached$( [[ -z ${WANT_COMMIT:-} ]] || printf '、HEAD = --commit')"
    for c in checkout_clean checkout_detached; do why=$("$c") || note "实跑会停下：$why"; done
    why=$(gate_result_check "$(release_head)" "$GATE_PUBKEY" 2>&1) || note "实跑会停下：$why"
    note "VM 的主页文件须与镜像目录相同（pub_ssh status --json）；不签名、不读私钥；下面是用该提交的 site/build.mjs 与镜像目录线上信封现在 build 出的主页对线上的 diff"
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    from=$(site_snapshot "$tmp/src") || die '只发主页：取不到主页源码'
    note "主页源码：$from"
    stage_site "$tmp/stage" "$tmp/src/apps" > "$tmp/stage.log"
    cat "$tmp/stage.log"
    if [[ $(jq -r .noop "$tmp/stage/plan.json") == true ]]; then say '主页无变化：实跑会在 stage 之后停下，什么都不发'; exit 0; fi
    site_diff "$tmp/stage"
    exit 0
  fi
  if [[ -f $CW/run && -f $CW/plan.json ]]; then
    site_only_guard "$CW" || die '只发主页：已有的 stage 不是只含主页文件'
    say "已 stage（续跑）：run $(cat "$CW/run")"
    exit 0
  fi
  if [[ -z ${SITE_V:-} ]]; then
    for c in checkout_clean checkout_detached; do why=$("$c") || die "只发主页：$why"; done
    why=$(head_is "${WANT_COMMIT:-}") || die "只发主页：$why"
    why=$(gate_result_check "$(release_head)" "$GATE_PUBKEY" 2>&1) || die "只发主页：$why"
  fi
  rm -rf "$W/source" "$CW"
  mkdir -p "$MIRROR/snapshots"
  from=$(site_snapshot "$W/source") || die '只发主页：取不到主页源码'
  [[ $from == SITE_V=* ]] || printf '%s\n' "$from" > "$W/source-commit.txt"
  say "快照 W/source（$from 的 site + envelope.mjs + segfetch.sh + 导出 skill）：指纹 $(fingerprint_snapshot "$W/source" "$W")"
  # The VM's page must be the mirror's: the diff below is against the mirror, publish-vm compares channels only.
  pub_ssh status --json > "$L/site-vm-status.json" || die '只发主页：取不到 VM 状态'
  pfc_at "$MIRROR_ROOT" status --json > "$L/site-mirror-status.json"
  if [[ $(jq -S '.site // {}' "$L/site-vm-status.json") != "$(jq -S '.site // {}' "$L/site-mirror-status.json")" ]]; then
    diff <(jq -S '.site // {}' "$L/site-mirror-status.json") <(jq -S '.site // {}' "$L/site-vm-status.json") | head -20 || true
    die '只发主页：VM 的主页文件与镜像目录不同（带外改动？）'
  fi
  say "VM 与镜像目录的主页文件相同（$(jq '.site // {} | length' "$L/site-vm-status.json") 个）"
  stage_site "$CW" "$P" > "$L/stage.log"
  cat "$L/stage.log"
  if [[ $(jq -r .noop "$CW/plan.json") == true ]]; then
    : > "$CW/noop"
    say '主页无变化：不发布'
    exit 0
  fi
  site_only_guard "$CW" || die '只发主页：stage 里混进了主页以外的东西'
  site_diff "$CW" > "$CW/site.diff"
  cat "$CW/site.diff"
  printf '%s\n' "$run_name" > "$CW/run"
  jq -r '.pointers | to_entries[] | "site    \(.key) \(.value)"' "$CW/plan.json"
  jq -r '.site.remove[] | "remove  site/\(.)"' "$CW/plan.json"
  exit 0
fi
input=$W/channel-input/items.json
ENVELOPE_MJS=${ENVELOPE_MJS:-$P/workstation/channel/envelope.mjs}   # the frozen snapshot's signer
SITE_BUILDER=$P/site/build.mjs
release_run=0
if [[ -n ${MODE:-} ]]; then need_context; release_run=1; fi

if ! dry && [[ -f $CW/run && -f $CW/plan.json ]]; then
  say "已 stage（续跑）：run $(cat "$CW/run")"
  exit 0
fi
check "签名器 $ENVELOPE_MJS 存在" test -f "$ENVELOPE_MJS"
site=()
if (( release_run )); then
  check "主页构建 $SITE_BUILDER 存在" test -f "$SITE_BUILDER"
  site=(--site-builder "$SITE_BUILDER")
  note "W/channel-input/items.json（$MODE：$(stage_kinds "$MODE")）← $(stages_kind "$MODE" bundle-envelope && printf 'bundle-envelope ×2 ')$(stages_kind "$MODE" aihub && printf 'aihub ×2（存档＋部署包） ')$(stages_kind "$MODE" image && printf 'base ×2（amd64、arm64）、deps（caddy）、installer、key ')$(stages_kind "$MODE" mac && printf 'mac-app ')；每个信封带 stage0 $STAGE0、security $SECURITY"
  if stages_kind "$MODE" android; then note "android-apk ← $ARTIFACTS/android/$VERSION/android.json（存在时；sha256 与大小先核对）"
  else note "android-apk：$MODE 不发客户端（APK 只随 app/full，且都过 android-smoke）"; fi
fi
if (( release_run )) && ! dry; then
  rm -rf "$W/channel-input"
  mkdir -p "$W/channel-input"
  items=()
  if stages_kind "$MODE" bundle-envelope; then
    for arch in "${ARCHES[@]}"; do
      items+=("$(jq -cn --arg a "$arch" --arg e "$W/bundle/$arch/manifest-$VERSION.json" --arg c "$W/bundle/$arch/components" \
        '{kind: "bundle-envelope", arch: $a, envelope: $e, components: $c}')")
    done
  fi
  if stages_kind "$MODE" aihub; then
    aihub=$(aihub_items "$W" "$VERSION") || die "共享 AIHub 的描述不对（$W/aihub/）"
    while IFS= read -r item; do items+=("$item"); done <<< "$aihub"
  fi
  security=$SECURITY
  [[ $security == true || $security == false ]] || die "SECURITY 只能是 true/false（$security）"
  if stages_kind "$MODE" image; then
    # IMGUPD's image check reads base.stage0/stage0 and security (service/host-image.ts); no seedBundle: the image has none.
    manifest=$W/installer/polyforge-host-installer-v$VERSION.manifest.json
    labels=$(jq -c '.[0].Config.Labels' "$W/image-amd64/inspect.json")
    stage0=$(jq -r '.["ai.silgrid.polyforge.stage0"] // empty' <<< "$labels")
    [[ $stage0 == "$STAGE0" ]] || die "amd64 镜像的 label ai.silgrid.polyforge.stage0 是 '${stage0}'，应为 $STAGE0"
    items+=("$(jq -cn --arg f "$W/host/polyforge-base-$VERSION-amd64.tar.zst" --slurpfile m "$manifest" --argjson l "$labels" \
      --argjson s0 "$STAGE0" --argjson sec "$security" \
      '{kind: "base", arch: "amd64", file: $f, payload: {level: $m[0].base.level, stage0: $s0, security: $sec, rawSize: $m[0].base.rawSize,
        imageId: $m[0].base.imageId, manifestDigest: $m[0].base.manifestDigest, node: $l["ai.silgrid.polyforge.base.node"],
        mise: $l["ai.silgrid.polyforge.base.mise"]}}')")
    # The Mac's (MACSPLIT): images.sh's arm64 export; its labels from the arm64 image.
    arm=$W/host/polyforge-base-$VERSION-arm64
    labels_arm=$(jq -c '.[0].Config.Labels' "$W/image-arm64/inspect.json")
    [[ $(jq -r '.stage0' "$arm.json") == "$STAGE0" ]] || die "arm64 镜像的 stage0 不是 $STAGE0（$arm.json）"
    items+=("$(jq -cn --arg f "$arm.tar.zst" --slurpfile b "$arm.json" --argjson l "$labels_arm" --argjson s0 "$STAGE0" --argjson sec "$security" \
      '{kind: "base", arch: "arm64", file: $f, payload: {level: $b[0].level, stage0: $s0, security: $sec, rawSize: $b[0].rawSize,
        imageId: $b[0].imageId, manifestDigest: $b[0].manifestDigest, node: $l["ai.silgrid.polyforge.base.node"],
        mise: $l["ai.silgrid.polyforge.base.mise"]}}')")
    items+=("$(jq -cn --arg f "$W/caddy/$(jq -r .file "$W/caddy/caddy.json")" '{kind: "deps", file: $f}')")
    items+=("$(jq -cn --arg f "$W/installer/$(jq -r .file "$manifest")" --slurpfile m "$manifest" --argjson s0 "$STAGE0" --argjson sec "$security" \
      '{kind: "installer", file: $f, payload: {base: ($m[0].base + {stage0: $s0}), caddy: $m[0].caddy, security: $sec}}')")
    [[ $DIST_CHANNEL == test ]] || items+=("$(jq -cn --arg f "$PUBKEY" --arg n "$DIST_KEY_NAME.pem" '{kind: "key", file: $f, name: $n}')")
  fi
  if stages_kind "$MODE" mac; then
    # The arm64 base the app pairs with (mac.sh: this run's export, or the channel's live base/arm64 in an app run).
    macbase=$W/mac-base.json
    items+=("$(jq -cn --arg f "$W/delivery/Polyforge-$VERSION-arm64.zip" --arg d "$W/delivery/Polyforge-$VERSION-arm64.dmg" --slurpfile b "$macbase" --argjson sec "$security" \
      '{kind: "mac-app", file: $f, dmg: $d, payload: {arch: "arm64", minMacOS: "14.0", signing: "adhoc", baseLevel: $b[0].level,
        stage0: ($b[0].stage0 // 1), security: $sec, image: {version: $b[0].version, imageId: $b[0].imageId}}}')")
  fi
  android=
  if stages_kind "$MODE" android; then
    android=$(android_item "$VERSION") || die "本版本的 Android APK 与记录不符（$ARTIFACTS/android/$VERSION/）"
  fi
  if [[ -n $android ]]; then
    items+=("$android")
    say "android-apk：$(jq -r '"\(.name)（versionName \(.payload.versionName)，versionCode \(.payload.versionCode)）"' <<< "$android")"
  fi
  printf '%s\n' "${items[@]}" | jq -s --arg c "$DIST_CHANNEL" --arg v "$VERSION" --arg p "$PUBLISHED" \
    '{channel: $c, version: $v, published: $p, items: .}' > "$input"
fi
check "输入 $input 存在" test -f "$input"
check "items.json 是 $DIST_CHANNEL $VERSION" \
  test "$(dryval "$DIST_CHANNEL $VERSION" jq -r '"\(.channel) \(.version)"' "$input")" = "$DIST_CHANNEL $VERSION"
run rm -rf "$CW"
run mkdir -p "$MIRROR_ROOT" "$MIRROR/snapshots"
run_name=$(channel_run_name "$DIST_CHANNEL" "$VERSION")
note "run $run_name；镜像目录 $MIRROR_ROOT 是当前频道状态的真源（只读）"
sign_channel "$L/stage.log" build --input "$input" --mirror "$MIRROR_ROOT" --out "$CW" --run "$run_name" \
  --envelope "$ENVELOPE_MJS" --key-name "$DIST_KEY_NAME" --public-key "$DIST_PUBKEY" ${PUBLISHED:+--published "$PUBLISHED"} \
  "${site[@]}" || die "stage 失败（见 $L/stage.log）"
if dry; then exit 0; fi
printf '%s\n' "$run_name" > "$CW/run"
tail -n 1 "$L/stage.log"
jq -r '.pointers | keys[] | "pointer \(.)"' "$CW/plan.json"
jq -r '.files | to_entries[] | "file    \(.key) \(.value.sha256) \(.value.size)"' "$CW/plan.json"
# The page build's removals (b8): site files pf-channel published that this page no longer has; rehearse lists them again.
jq -r '.site.remove // [] | .[] | "remove  site/\(.)（发布过、这次主页不再生成）"' "$CW/plan.json"
