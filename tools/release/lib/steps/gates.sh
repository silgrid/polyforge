#!/usr/bin/env bash
# gates (bundle, app, image, full; RELFLOW A): the six security gates of a release as one step, on exactly the bytes
# this run uploads (W/channel/upload from stage), after stage and before rehearse: nothing reaches the VM unless every
# gate passes. One report, W/gates/report.txt (a PASS/FAIL/SKIP line per gate, then each gate's lines); any FAIL fails
# the step. Read only outside W/gates and the scan cache.
#  1. secrets: lib/gates/secret-scan.py --self-test (throwaway keys), then every uploaded file, nested archives to depth
#     8, for the signing key (DIST_KEY = KEY on release, rc, dev; stdin only, scan_with_key; --expect-key-id = DIST_PUBKEY's id: the
#     key on stdin is the channel's) and generic secrets; known
#     harmless matches in lib/gates/secret-allow.tsv; cache STATE_DIR/scan-cache (unchanged content is replayed);
#     hits W/gates/secret-hits.tsv (categories, member paths, match digests: never content);
#  2. trust chain: the mirror's live dl/keys/dev.pem is DIST_PUBKEY (key id DEV_KEY_ID: release, rc, dev); every staged
#     envelope verifies with it (lib/gates/envelopes.mjs); the host images' channel.json, app.asar and install-mac*.sh
#     carry that key only (lib/gates/trust-chain.py). A rehearsal's test channel has no published key: its anchor is
#     DIST_PUBKEY itself, and the Mac app, which pins the dev channel's key in its code, must carry the dev key only;
#  3. test knobs: the knob-audit step (before stage) ended 0 and W/knob-audit/report.txt has no FAIL line;
#  4. APK (when one is staged): the APK's own source's android/e2e/check_apk_hooks.py --owner (W/android-src from
#     android-smoke, else V/android), aapt2 from android_build_tools;
#  5. VM exposure: vm/vm-check.sh (read only) exits 0 (RELEASE_VM_CHECK: another script, the unit tests' stub); SKIP in
#     a rehearsal, which asks nothing online;
#  6. seedless images (when an image is staged): no seed under /opt/polyforge, base.json stage0 = STAGE0 and version =
#     VERSION, label stage0 = STAGE0 (trust-chain.py, both images as shipped).
set -uo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
need_channel_context
out=$W/gates
up=$CW/upload
report=$out/report.txt
VM_CHECK=${RELEASE_VM_CHECK:-$VM_KIT/vm-check.sh}
want_id=$(key_id "$DIST_PUBKEY" "$DIST_KEY_NAME")
live_key=$MIRROR_ROOT/dl/keys/$DIST_KEY_NAME.pem
[[ $REHEARSAL != 1 ]] || live_key=$DIST_PUBKEY
jobs=$(nproc 2> /dev/null || echo 4)
(( jobs <= 8 )) || jobs=8
fails=0
verdicts=()
gate() {   # gate N NAME LOG CMD...: one gate, CMD's output in LOG; PASS when CMD exits 0
  local n=$1 name=$2 log=$3
  shift 3
  if dry; then printf '    # 门 %s %s\n' "$n" "$name"; "$@"; return 0; fi
  if "$@" > "$log" 2>&1; then verdicts+=("PASS  门 $n $name"); else verdicts+=("FAIL  门 $n $name（$log）"); fails=$((fails + 1)); fi
}
skip() { verdicts+=("SKIP  门 $1 $2：$3"); }
in_dry() { if dry; then printf '    $ %s\n' "$(shq "$@")"; else "$@"; fi; }

note "上传内容：$up（stage 的产物）；报告 $report"
run rm -rf "$out"
run mkdir -p "$out"
if ! dry; then
  [[ -f $up/PROMOTE.json ]] || die "没有 $up/PROMOTE.json：先跑 stage"
  mapfile -t files < <(find "$up" -type f | LC_ALL=C sort)
else
  files=("$up/…")
fi

# 1. secrets
secrets() {
  in_dry python3 -I "$LIB/gates/secret-scan.py" --self-test || { echo '扫描器自测失败'; return 1; }
  dry || [[ -f $DIST_KEY && ! -L $DIST_KEY ]] || { echo "签名私钥 $DIST_KEY 不是普通文件"; return 1; }
  dry || install -d -m 0700 "$STATE_DIR" "$STATE_DIR/scan-cache"   # its entries name the hits
  local log=$out/gate1-scan.log
  scan_with_key "$log" --cache "$STATE_DIR/scan-cache" --allow "$LIB/gates/secret-allow.tsv" --expect-key-id "$want_id" \
    --jobs "$jobs" --hits "$out/secret-hits.tsv" "${files[@]}"
}
gate 1 '密钥扫描（签名私钥 + 通用密钥，嵌套压缩包，缓存）' "$out/gate1.log" secrets

# 2. trust chain
trust() {
  local linux macimg mac
  if ! dry; then
    [[ $REHEARSAL == 1 ]] || cmp -s "$live_key" "$DIST_PUBKEY" || { echo "镜像目录的线上公钥 $live_key 与 DIST_PUBKEY 不同"; return 1; }
    [[ $DIST_KEY_NAME != dev || $want_id == "$DEV_KEY_ID" ]] || { echo "公钥的 key id $want_id 不是 $DEV_KEY_ID"; return 1; }
  fi
  in_dry node "$LIB/gates/envelopes.mjs" "$P/workstation/channel/envelope.mjs" "$live_key" "$want_id" "$DIST_CHANNEL" \
    "$VERSION" "$up/files" || return 1
  if stages_kind "$MODE" mac; then
    local default_channel minimum
    default_channel=$(mac_default_channel "$DIST_CHANNEL") || return 1
    minimum=$(mac_min_base_level "$P" 2> /dev/null || mac_min_base_level "$APPS") || return 1
    if stages_kind "$MODE" image; then
      # The rehearsal channel stands in for a public channel's staged first boot.
      [[ $REHEARSAL != 1 || $DIST_CHANNEL != test ]] || default_channel=test
      in_dry mac_base "$up/files" "$default_channel" "$minimum" "$VERSION" "$live_key" "$want_id" || return 1
    else
      in_dry mac_base "$MIRROR_ROOT" "$default_channel" "$minimum" || return 1
    fi
  fi
  linux=$(find "$up/files/dl/channels/$DIST_CHANNEL/base/amd64" -name '*.tar.zst' 2> /dev/null | head -n 1)
  macimg=$(find "$up/files/dl/channels/$DIST_CHANNEL/base/arm64" -name '*.tar.zst' 2> /dev/null | head -n 1)
  mac=$(find "$up/files/dl/channels/$DIST_CHANNEL/mac" -name '*.zip' 2> /dev/null | head -n 1)
  local -a installs=()
  mapfile -t installs < <(find "$up/files/site" -maxdepth 1 -name 'install-mac*.sh' 2> /dev/null | LC_ALL=C sort)
  if dry; then
    stages_kind "$MODE" image && { linux="$up/files/dl/channels/$DIST_CHANNEL/base/amd64/polyforge-base-$VERSION-amd64.tar.zst"
      macimg="$up/files/dl/channels/$DIST_CHANNEL/base/arm64/polyforge-base-$VERSION-arm64.tar.zst"; }
    stages_kind "$MODE" mac && { mac="$up/files/dl/channels/$DIST_CHANNEL/mac/Polyforge-$VERSION-arm64.zip"
      installs=("$up/files/site/install-mac.sh"); }
  fi
  # --upload: the shared AIHub's archive and deploy package against its envelope, and its aihub against the same upload's
  # Bundle (polyforge#302); an upload without aihub manifests passes that part
  local args=(--pubkey "$live_key" --key-id "$want_id" --channel "$DIST_CHANNEL" --version "$VERSION" --stage0 "$STAGE0"
    --upload "$up/files")
  [[ -z $linux ]] || args+=(--linux-image "$linux")
  [[ -z $macimg ]] || args+=(--mac-image "$macimg")
  [[ -z $mac || $REHEARSAL == 1 ]] || args+=(--mac-zip "$mac")
  local script
  for script in "${installs[@]}"; do args+=(--install-mac "$script"); done
  in_dry python3 -I "$LIB/gates/trust-chain.py" "${args[@]}" || return 1
  [[ -n $mac && $REHEARSAL == 1 ]] || return 0
  in_dry python3 -I "$LIB/gates/trust-chain.py" --pubkey "$PUBKEY" --key-id "$DEV_KEY_ID" --channel dev --version "$VERSION" \
    --stage0 "$STAGE0" --mac-zip "$mac"
}
gate 2 '信任链（线上公钥、信封验签、镜像/应用/安装脚本内嵌公钥、共享 AIHub 与 Bundle 同源）' "$out/gate2.log" trust

# 3. knob-audit (its own step)
knobs() {
  local rc
  rc=$(steps_last_rc "$W/steps.tsv" knob-audit)
  [[ $rc == 0 ]] || { echo "knob-audit 步骤的结果是 ${rc:-未运行}"; return 1; }
  [[ -f $W/knob-audit/report.txt ]] || { echo "没有 $W/knob-audit/report.txt"; return 1; }
  ! grep -n '^FAIL' "$W/knob-audit/report.txt" || return 1
  echo "knob-audit：$(grep -c '^PASS' "$W/knob-audit/report.txt") PASS，$(grep -c '^WARN' "$W/knob-audit/report.txt") WARN，0 FAIL"
}
if dry; then note "门 3 测试开关：knob-audit 步骤 rc 0，W/knob-audit/report.txt 没有 FAIL"; else gate 3 '测试开关（knob-audit 步骤）' "$out/gate3.log" knobs; fi

# 4. APK
apk=$(find "$up/files/dl/channels/$DIST_CHANNEL/android" -name '*.apk' 2> /dev/null | head -n 1)
dry && stages_kind "$MODE" android && apk="$up/files/dl/channels/$DIST_CHANNEL/android/<本版本的 APK>"
apk_gate() {
  local checker=$P/android/e2e/check_apk_hooks.py bt
  [[ -f $W/android-src/e2e/check_apk_hooks.py ]] && checker=$W/android-src/e2e/check_apk_hooks.py
  bt=$(android_build_tools)
  # shellcheck disable=SC2016  # the literal $PATH is what the dry run shows
  if dry; then printf '    $ PATH=%s:$PATH python3 -I %s --owner %s\n' "$bt" "$checker" "$apk"; return 0; fi
  [[ -x $bt/aapt2 ]] || { echo "找不到 aapt2（ANDROID_BUILD_TOOLS 或 ~/Android/Sdk/build-tools）"; return 1; }
  PATH="$bt:$PATH" python3 -I "$checker" --owner "$apk"
}
if [[ -n $apk ]]; then gate 4 'APK（无导出的测试钩子、无测试 CA）' "$out/gate4.log" apk_gate; else skip 4 APK '本次没有上传 APK'; fi

# 5. VM exposure
if [[ $REHEARSAL == 1 ]]; then
  if dry; then note '门 5 VM 暴露面：演练不连 VM，SKIP'; else skip 5 'VM 暴露面' '演练不连 VM'; fi
else
  gate 5 'VM 暴露面（vm-check.sh，只读）' "$out/gate5.log" in_dry bash "$VM_CHECK"
fi

# 6. seedless images: lines of gate 2's trust-chain.py
seedless() {
  grep -q 'gate 6' "$out/gate2.log" || { echo 'trust-chain.py 没有输出 gate 6 行'; return 1; }
  grep 'gate 6' "$out/gate2.log"
  ! grep -q '^FAIL.*gate 6' "$out/gate2.log"
}
if dry; then note "门 6 无种子镜像：trust-chain.py 的 gate 6 行（stage0 $STAGE0、无 seed、标签）"
elif grep -q 'gate 6' "$out/gate2.log" 2> /dev/null; then gate 6 '无种子镜像（stage0、无 seed、标签）' "$out/gate6.log" seedless
else skip 6 无种子镜像 '本次没有上传主机镜像'; fi

if dry; then exit 0; fi
{
  printf '# 安全门 %s %s（%s）\n' "$MODE" "$VERSION" "$(utc)"
  printf '%s\n' "${verdicts[@]}"
  for f in "$out"/gate[0-9].log "$out"/gate1-scan.log; do
    [[ -f $f ]] || continue
    printf '\n## %s\n' "${f##*/}"
    grep -v '^progress: ' "$f"
  done
} > "$report"
printf '%s\n' "${verdicts[@]}"
grep -h '^summary:' "$out/gate1-scan.log" 2> /dev/null || true
say "报告：$report"
(( fails == 0 )) || die "安全门有 $fails 项失败（见上面 FAIL 行与 $report）"
