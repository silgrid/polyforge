#!/usr/bin/env bash
# stage: the release's channel upload, in one step: sign the envelopes → build the home page from them → the upload.
#  1. W/channel-input/items.json from this run's artifacts (vm/lib/stage.mjs header has the format), by release type
#     (common.sh stage_kinds: host → native-host + aihub; client → mac + linux-client + android; full → all):
#       native-host ×3  W/bundle/<platform>/polyforge-host-<v>-<platform>.tar with the envelope package.sh signed
#                  (manifest-<v>.json, uploaded as is), platform and minClient
#       aihub ×2   W/aihub/polyforge-aihub-<v>-<arch>.tar.zst (aihub.sh) with the deploy package
#                  W/aihub/polyforge-aihub-deploy-<v>.tar.gz, payload imageId, manifestDigest, aihub.sha256
#                  (tools/release/lib/aihub-build.sh aihub_items)
#       mac-app    W/delivery/Polyforge-<v>-arm64.zip (arch arm64, minMacOS the app's own, signing adhoc, security) and its DMG
#                  W/delivery/Polyforge-<v>-arm64.dmg (stage.mjs: payload dmg {file, size, sha256})
#       linux-client  W/delivery/Polyforge-<v>-linux-amd64.tar.gz (platform linux/amd64, security)
#     android-apk  client/full only, when ARTIFACTS/android/<v>/android.json exists (android_item, lib/common.sh): that APK
#                  under the record's file name, channel version = the release's, payload versionCode, versionName
#                  (the APK's own), minSdk, abi, signing, certSha256
#  2. stage.mjs build --site-builder W/source/apps/site/build.mjs: one process signs every new envelope with DIST_KEY on its
#     stdin, verifies each (and package.sh's) with DIST_PUBKEY, builds the page and install-mac.sh from this upload's
#     client envelopes (each card from this upload's envelope, else the channel's live one) and adds them as site/
#     files: no second stage. published = PUBLISHED (the run's), as package.sh's.
# Output W/channel/: upload/{PROMOTE.json,files/…}, payloads/, plan.json, run. It refuses a name the mirror already
# serves with other bytes and a series whose live version is not older than VERSION.
# Outside a release run (no W/bundle: vm/channel-e2e.sh, test/channel/pipeline-test.sh) the caller writes items.json
# and no page is built.
# A finished stage (W/channel/run exists) is kept on --resume; an unfinished one is rebuilt.
#
# stage.sh --site-only (dev-release.sh site; replaces PUBREL's site-only.sh): only the home page, nothing signed, the
# private key never read. VERSION is the mirror's live index version (dev-release.sh reads it).
#  1. W/source/{apps/site/, tools/release/lib/envelope.mjs, packages/contract/src, packages/contract/package.json} ← the
#     commit (HEAD of this checkout, clean, detached, = --commit, with the local gate's valid signed result, common.sh
#     gate_result_check; git archive of those paths, W/source-commit.txt; the pipeline test gives a checkout-shaped tree
#     in SITE_V instead), plus node_modules/@polyforge/contract pointing at packages/contract like the checkout's own
#     workspace link (build.mjs imports @polyforge/contract by name), and its fingerprint
#     (W/source-files.sha256); rehearse/publish-vm verify with that envelope.mjs.
#  2. The VM's site files (`status --json`) must equal the mirror's (an out-of-band page change stops the run).
#  3. stage.mjs site: build.mjs builds the page from the mirror's live client envelopes (it verifies them with
#     DIST_PUBKEY); only built files whose bytes differ from the mirror's site/ go up (W/channel/upload); plan.json
#     says changed/added/unchanged/remove/liveOnly: remove = live files pf-channel published that the build does
#     not write (deleted by this run), liveOnly = the others (never deleted). site_only_guard (lib/common.sh) then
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
  # site_snapshot DIR: DIR/{the SITE_FILES} from the commit (git archive of HEAD, those paths only) or, set by the
  # pipeline test, from the checkout-shaped tree SITE_V; prints the commit (or SITE_V=…). Either way DIR also gets
  # node_modules/@polyforge/contract, the checkout's workspace-style link the builder's import resolves through.
  SITE_FILES=(apps/site tools/release/lib/envelope.mjs packages/contract/src packages/contract/package.json)
  site_snapshot() {
    local dir=$1 f commit
    local -a excludes=()
    if [[ -n ${SITE_V:-} ]]; then
      for f in apps/site/build.mjs tools/release/lib/envelope.mjs packages/contract/src/envelope.ts packages/contract/package.json; do
        [[ -f $SITE_V/$f ]] || { echo "只发主页：没有 $SITE_V/$f" >&2; return 1; }
      done
      mkdir -p "$dir" || return 1
      for f in "${PRUNE_NAMES[@]}"; do excludes+=(--exclude "$f"); done
      tar -C "$SITE_V" -cf "$dir/.site.tar" "${excludes[@]}" "${SITE_FILES[@]}" && tar -C "$dir" -xf "$dir/.site.tar" &&
        rm "$dir/.site.tar" || return 1
      mkdir -p "$dir/node_modules/@polyforge" && ln -sfn ../../packages/contract "$dir/node_modules/@polyforge/contract"
      echo "SITE_V=$SITE_V"
      return 0
    fi
    commit=$(release_head) || return 1
    mkdir -p "$dir" || return 1
    git -C "$REPO" archive --format=tar -o "$dir/.site.tar" "$commit" -- "${SITE_FILES[@]}" &&
      tar -x -C "$dir" -f "$dir/.site.tar" && rm "$dir/.site.tar" || return 1
    mkdir -p "$dir/node_modules/@polyforge" && ln -sfn ../../packages/contract "$dir/node_modules/@polyforge/contract"
    echo "$commit"
  }
  if dry; then
    note "W/source ← 发布提交（HEAD）的 ${SITE_FILES[*]}（git archive）；实跑要求工作树干净、detached$( [[ -z ${WANT_COMMIT:-} ]] || printf '、HEAD = --commit')"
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
  say "快照 W/source（$from 的 site + envelope.mjs + shared/src）：指纹 $(fingerprint_snapshot "$W/source" "$W")"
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
if [[ ${MODE:-} == dev-publish ]]; then
  # Only the series whose content digest differs from the live dev channel: common.sh dev_selected_series.
  need_context
  ENVELOPE_MJS=${ENVELOPE_MJS:-$LIB/envelope.mjs}
  SITE_TEMPLATE=$APPS/site/install-mac-dev.sh
  SEGFETCH=$APPS/site/segfetch.sh
  apk=$FROM/$(dev_android_apk "$VERSION")
  say 'android：dev-publish 固定不跑 Redroid 冒烟（本机无 binder/KVM），只做同源重建比对与 APK 安全门'
  if dry; then
    selected=$(dev_selected_series "$FROM" "$VERSION" "$MIRROR_ROOT") || die "dev-publish：读不了输入侧车或线上摘要（$FROM）"
    [[ -n $selected ]] || die 'dev-publish：内容没有变化（native-host/mac-app/linux-client/android/aihub 均与线上一致），拒绝发布'
    note "dev-publish：内容有变化的系列 $selected；输入 $FROM 的 6 件（各带 .sha256 与 .content-digest）和 Android 源码快照"
    if [[ " $selected " == *" native-host "* ]]; then
      note "签 3 个 native-host 信封（channel dev，minClient 取自 tar 的 .release.json，content-digest 取自侧车）"
      for platform in "${PLATFORMS[@]}"; do
        tar=$FROM/polyforge-host-$VERSION-$platform.tar
        cd=$(dev_input_sidecar "$FROM" "polyforge-host-$VERSION-$platform.tar") || die "缺少或格式不对：$platform 的 .content-digest"
        if [[ -f $tar ]]; then
          minc=$(tar -xOf "$tar" .release.json 2> /dev/null | jq -r .minClient 2> /dev/null || true)
          sha=$(sha256sum "$tar" | cut -d ' ' -f1)
        else
          minc='<minClient>'; sha='<tar 的 sha256>'
        fi
        sign_native "$L/stage.log" sign --tar "$tar" --channel dev --version "$VERSION" --platform "${platform/-//}" \
          --min-client "${minc:-<minClient>}" --public-key "$DIST_PUBKEY" --sha256 "${sha:-<tar 的 sha256>}" \
          --content-digest "$cd" --published "$PUBLISHED" --out "$W/bundle/$platform/manifest-$VERSION.json"
      done
    fi
    if [[ " $selected " == *" mac "* ]]; then
      note "读 $FROM/Polyforge-$VERSION-arm64.dmg 的 Polyforge Dev.app 的 LSMinimumSystemVersion"
      note "node $LIB/render-dev-installer.mjs --template $SITE_TEMPLATE --segfetch $SEGFETCH --out $W/channel-input/install-mac-dev.sh ..."
    fi
    if [[ " $selected " == *" linux-client "* ]]; then
      note "Linux 客户端 $FROM/Polyforge-$VERSION-linux-amd64.tar.gz 随本次上传"
    fi
    if [[ " $selected " == *" android "* ]]; then
      note "安卓 APK：校验包名 dev.polyforge.android.dev 与 versionName = $VERSION；android-pin.sh 存档源码到 $ARTIFACTS/android/$VERSION/"
      android_rebuild_same_source "$W/android-src" "$VERSION" "$apk" "$L/android-rebuild.log" "$L/android-same-source.log" arm64
      note "APK 安全门：python3 -I $W/android-src/e2e/check_apk_hooks.py --owner $apk"
    fi
    if [[ " $selected " == *" aihub "* ]]; then
      note "共享 AIHub 两架构（$FROM/polyforge-aihub-$VERSION-<arch>.tar.zst、polyforge-aihub-deploy-$VERSION.tar.gz 与两个描述）经 aihub_items 进 items.json，带 contentDigest"
    fi
    sign_channel "$L/stage.log" build --input "$W/channel-input/items.json" --mirror "$MIRROR_ROOT" --out "$CW" \
      --run "$(channel_run_name "$DIST_CHANNEL" "$VERSION")" --envelope "$ENVELOPE_MJS" --key-name "$DIST_KEY_NAME" \
      --public-key "$DIST_PUBKEY" --published "$PUBLISHED"
    exit 0
  fi
  check "签名器 $ENVELOPE_MJS 存在" test -f "$ENVELOPE_MJS"
  dev_input_check "$FROM" "$VERSION" || die "dev-publish 输入不符合要求（$FROM）"
  selected=$(dev_selected_series "$FROM" "$VERSION" "$MIRROR_ROOT") || die "dev-publish：读不了输入侧车或线上摘要（$FROM）"
  [[ -n $selected ]] || die 'dev-publish：内容没有变化（native-host/mac-app/linux-client/android/aihub 均与线上一致），拒绝发布'
  say "内容有变化的系列：$selected"
  mac=$FROM/Polyforge-$VERSION-arm64.dmg
  linux_client=$FROM/Polyforge-$VERSION-linux-amd64.tar.gz
  check_files=()
  [[ " $selected " != *" mac "* ]] || check_files+=("$mac")
  [[ " $selected " != *" linux-client "* ]] || check_files+=("$linux_client")
  if (( ${#check_files[@]} )); then
    node "$LIB/client-package-check.mjs" --dmg-tools "${PF_DMG_TOOLS:-$DMG_TOOLS}" "${check_files[@]}" ||
      die "dev-publish 客户端包检查失败（见上；$FROM）"
  fi
  rm -rf "$CW" "$W/channel-input" "$W/bundle" "$W/android-src"
  mkdir -p "$W/channel-input" "$W/bundle"
  items=()
  android=
  if [[ " $selected " == *" android "* ]]; then
    bt=$(android_build_tools)
    [[ -x $bt/aapt2 ]] || die "dev-publish：找不到 aapt2（$bt）"
    badging=$("$bt/aapt2" dump badging "$apk") || die "dev-publish：读不出安卓 APK 的 badging（$apk）"
    pkg=$(sed -n "s/^package: name='\([^']*\)'.*/\1/p" <<< "$badging")
    vname=$(sed -n "s/^package: .* versionName='\([^']*\)'.*/\1/p" <<< "$badging")
    [[ $pkg == dev.polyforge.android.dev ]] || die "dev-publish：APK 的包名是 ${pkg:-读不出}，dev 版必须是 dev.polyforge.android.dev（$apk）"
    [[ $vname == "$VERSION" ]] || die "dev-publish：APK 的 versionName 是 ${vname:-读不出}，应为 $VERSION（$apk）"
    snap=$FROM/$(dev_android_snapshot "$VERSION")
    tree=$W/android-src
    mkdir -p "$tree"
    tar -xzf "$snap" -C "$tree" --strip-components=1 || die "解不开安卓源码快照 $snap"
    android_env_source
    android_rebuild_same_source "$tree" "$VERSION" "$apk" "$L/android-rebuild.log" "$L/android-same-source.log" arm64 ||
      die "安卓 APK 的同源重建比对失败（$apk）"
    android_apk_gate "$apk" "$tree/e2e/check_apk_hooks.py" || die "安卓 APK 安全门失败（$apk）"
    run bash "$LIB/android-pin.sh" "$apk" "$VERSION" "$(sha256sum "$apk" | cut -d ' ' -f1)" "$tree" || die 'android-pin 失败'
    android=$(android_item "$VERSION") || die "本版本的 Android APK 与记录不符（$ARTIFACTS/android/$VERSION/）"
  fi
  if [[ " $selected " == *" native-host "* ]]; then
    for platform in "${PLATFORMS[@]}"; do
      tar=$FROM/polyforge-host-$VERSION-$platform.tar
      cd=$(dev_input_sidecar "$FROM" "polyforge-host-$VERSION-$platform.tar") || die "$platform 的 .content-digest 读不了"
      release_meta=$(tar -xOf "$tar" .release.json 2> /dev/null) || die "$platform tar 里没有 .release.json"
      minc=$(jq -er .minClient <<< "$release_meta") || die "$platform tar 的 .release.json 没有 minClient"
      [[ $(jq -r .version <<< "$release_meta") == "$VERSION" ]] || die "$platform tar 的版本不是 $VERSION"
      [[ $(jq -r .platform <<< "$release_meta") == "${platform/-//}" ]] || die "$platform tar 的平台不是 ${platform/-//}"
      sha=$(sha256sum "$tar" | cut -d ' ' -f1)
      d=$W/bundle/$platform
      mkdir -p "$d"
      manifest=$d/manifest-$VERSION.json
      sign_native "$L/stage.log" sign --tar "$tar" --channel dev --version "$VERSION" --platform "${platform/-//}" \
        --min-client "$minc" --public-key "$DIST_PUBKEY" --sha256 "$sha" --content-digest "$cd" --published "$PUBLISHED" \
        --out "$manifest" || die "$platform 的信封签名失败（见 $L/stage.log）"
      items+=("$(jq -cn --arg p "${platform/-//}" --arg m "$minc" --arg f "$tar" --arg e "$manifest" --arg cd "$cd" \
        '{kind: "native-host", platform: $p, minClient: $m, contentDigest: $cd, file: $f, envelope: $e}')")
    done
  fi
  if [[ " $selected " == *" mac "* ]]; then
    check "install-mac-dev.sh 模板与 segfetch 存在" test -f "$SITE_TEMPLATE" -a -f "$SEGFETCH"
    min_macos=$(dev_mac_min_macos "$mac") || die "读不出 Mac 应用的 minMacOS（$mac）"
    rendered=$W/channel-input/install-mac-dev.sh
    node "$LIB/render-dev-installer.mjs" --template "$SITE_TEMPLATE" --segfetch "$SEGFETCH" --out "$rendered" \
      --public-key "$DIST_PUBKEY" --version "$VERSION" --file "Polyforge-$VERSION-arm64.dmg" \
      --size "$(stat -c %s "$mac")" --sha256 "$(sha256sum "$mac" | cut -d ' ' -f1)" --dl "$DL_ORIGIN" --channel dev \
      --min-macos "$min_macos" --key-id "$(key_id "$DIST_PUBKEY" "$DIST_KEY_NAME")" || die '渲染 install-mac-dev.sh 失败'
    cd=$(dev_input_sidecar "$FROM" "Polyforge-$VERSION-arm64.dmg") || die 'Mac 的 .content-digest 读不了'
    items+=("$(jq -cn --arg f "$mac" --arg n "Polyforge-$VERSION-arm64.dmg" --arg m "$min_macos" --arg cd "$cd" \
      '{kind: "mac-app", file: $f, name: $n, contentDigest: $cd, payload: {arch: "arm64", minMacOS: $m, signing: "adhoc"}}')")
    items+=("$(jq -cn --arg f "$rendered" '{kind: "site", file: $f, path: "install-mac-dev.sh"}')")
  fi
  if [[ " $selected " == *" linux-client "* ]]; then
    cd=$(dev_input_sidecar "$FROM" "Polyforge-$VERSION-linux-amd64.tar.gz") || die 'Linux 客户端的 .content-digest 读不了'
    items+=("$(jq -cn --arg f "$linux_client" --arg n "Polyforge-$VERSION-linux-amd64.tar.gz" --arg cd "$cd" \
      '{kind: "linux-client", arch: "amd64", file: $f, name: $n, contentDigest: $cd, payload: {}}')")
  fi
  if [[ -n $android ]]; then
    acd=$(dev_input_sidecar "$FROM" "$(dev_android_apk "$VERSION")") || die '安卓 APK 的 .content-digest 读不了'
    items+=("$(jq -c --arg cd "$acd" '. + {contentDigest: $cd}' <<< "$android")")
    say "android-apk：$(jq -r '"\(.name)（versionName \(.payload.versionName)，versionCode \(.payload.versionCode)）"' <<< "$android")"
  fi
  if [[ " $selected " == *" aihub "* ]]; then
    acd=$(dev_input_sidecar "$FROM" "polyforge-aihub-deploy-$VERSION.tar.gz") || die 'AIHub 的 .content-digest 读不了'
    aihub=$(aihub_items "$W" "$VERSION" "$FROM") || die "共享 AIHub 的描述不对（$FROM）"
    while IFS= read -r item; do
      items+=("$(jq -c --arg cd "$acd" '. + {contentDigest: $cd}' <<< "$item")")
    done <<< "$aihub"
  fi
  printf '%s\n' "${items[@]}" | jq -s --arg c "$DIST_CHANNEL" --arg v "$VERSION" --arg p "$PUBLISHED" \
    '{channel: $c, version: $v, published: $p, items: .}' > "$W/channel-input/items.json"
  run rm -rf "$CW"
  run mkdir -p "$MIRROR_ROOT" "$MIRROR/snapshots"
  run_name=$(channel_run_name "$DIST_CHANNEL" "$VERSION")
  note "run $run_name；镜像目录 $MIRROR_ROOT 是当前频道状态的真源（只读）"
  sign_channel "$L/stage.log" build --input "$W/channel-input/items.json" --mirror "$MIRROR_ROOT" --out "$CW" \
    --run "$run_name" --envelope "$ENVELOPE_MJS" --key-name "$DIST_KEY_NAME" --public-key "$DIST_PUBKEY" \
    ${PUBLISHED:+--published "$PUBLISHED"} || die "stage 失败（见 $L/stage.log）"
  printf '%s\n' "$run_name" > "$CW/run"
  tail -n 1 "$L/stage.log"
  jq -r '.pointers | keys[] | "pointer \(.)"' "$CW/plan.json"
  jq -r '.files | to_entries[] | "file    \(.key) \(.value.sha256) \(.value.size)"' "$CW/plan.json"
  exit 0
fi
input=$W/channel-input/items.json
ENVELOPE_MJS=${ENVELOPE_MJS:-$W/source/tools/release/lib/envelope.mjs}   # the frozen snapshot's signer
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
  note "W/channel-input/items.json（$MODE：$(stage_kinds "$MODE")）← $(stages_kind "$MODE" native-host && printf 'native-host ×3（%s） ' "${PLATFORMS[*]}")$(stages_kind "$MODE" aihub && printf 'aihub ×2（存档＋部署包） ')$(stages_kind "$MODE" mac && printf 'mac-app、linux-client ')；security $SECURITY"
  if stages_kind "$MODE" android; then note "android-apk ← $ARTIFACTS/android/$VERSION/android.json（存在时；sha256 与大小先核对）"
  else note "android-apk：$MODE 不发客户端（APK 只随 client/full，且都过 android-smoke）"; fi
fi
if (( release_run )) && ! dry; then
  rm -rf "$W/channel-input"
  mkdir -p "$W/channel-input"
  items=()
  if stages_kind "$MODE" native-host; then
    for platform in "${PLATFORMS[@]}"; do
      d=$W/bundle/$platform
      items+=("$(jq -cn --arg p "${platform/-//}" --arg m "$MIN_CLIENT" --arg f "$d/polyforge-host-$VERSION-$platform.tar" \
        --arg e "$d/manifest-$VERSION.json" '{kind: "native-host", platform: $p, minClient: $m, file: $f, envelope: $e}')")
    done
  fi
  if stages_kind "$MODE" aihub; then
    aihub=$(aihub_items "$W" "$VERSION") || die "共享 AIHub 的描述不对（$W/aihub/）"
    while IFS= read -r item; do items+=("$item"); done <<< "$aihub"
  fi
  security=$SECURITY
  [[ $security == true || $security == false ]] || die "SECURITY 只能是 true/false（$security）"
  if stages_kind "$MODE" mac; then
    min_macos=$(python3 -I -c 'import plistlib, sys; print(plistlib.load(open(sys.argv[1], "rb"))["LSMinimumSystemVersion"])' \
      "$W/mac-verify/Polyforge.app/Contents/Info.plist") || die '读不出 Mac 应用的最低 macOS（mac 步骤的 W/mac-verify）'
    items+=("$(jq -cn --arg f "$W/delivery/Polyforge-$VERSION-arm64.zip" --arg d "$W/delivery/Polyforge-$VERSION-arm64.dmg" --arg m "$min_macos" --argjson sec "$security" \
      '{kind: "mac-app", file: $f, dmg: $d, payload: {arch: "arm64", minMacOS: $m, signing: "adhoc", security: $sec}}')")
  fi
  if stages_kind "$MODE" linux-client; then
    for platform in "${LINUX_CLIENT_PLATFORMS[@]}"; do
      items+=("$(jq -cn --arg f "$W/delivery/Polyforge-$VERSION-$platform.tar.gz" --arg a "${platform#*-}" --argjson sec "$security" \
        '{kind: "linux-client", arch: $a, file: $f, payload: {security: $sec}}')")
    done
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
# The page build's removals: site files pf-channel published that this build does not write; rehearse lists them again.
jq -r '.site.remove // [] | .[] | "remove  site/\(.)（发布过、这次主页不再生成）"' "$CW/plan.json"
