#!/usr/bin/env bash
# android-smoke: the release APK's cold-start smoke on a fresh Redroid; nothing to do when this release ships no APK.
# long-ok: why two builds run, and what makes the second stand for the first.
#  - The released APK is arm64-v8a and Redroid is x86_64: the image's arm64 native bridge runs the released bytes, but translated,
#    which is no arm64 phone. So the same source's x86_64 build runs natively too, each pass a fresh install and a fresh station.
#  - Same source: the APK is rebuilt offline from its archived source, and the rebuilt arm64 build must be the released APK
#    (bytes, or entries when only the signature block differs), with the released version and certificate on the x86_64 build.
#  - The station and page are this release's own, on the smoke network's gateway.
#  - Budget: 10 minutes from the build to the cleanup (the driver cleans up on timeout(1)'s SIGTERM). Evidence stays in
#    W/android-smoke/out on success and failure.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
BUDGET=${ANDROID_SMOKE_BUDGET:-600}
out=$W/android-smoke
src=$W/android-src
item=$(android_item "$VERSION") || die "android：$VERSION 的存档记录无效"
if [[ -z $item ]]; then
  say "本版本没有 APK（$ARTIFACTS/android/$VERSION/android.json 不存在）：不跑安卓冒烟"
  exit 0
fi
release_apk=$(jq -r .file <<< "$item")
src_tar=$ARTIFACTS/android/$VERSION/android-src.tar.gz
say "发布的 APK：$release_apk（arm64-v8a）。Redroid 是 x86_64，发布文件不能在 Redroid 上原生运行（钉住的 Redroid 镜像有 arm64 原生桥，只能经二进制翻译跑，不等于真 arm64 手机）：冒烟主跑同一源码的 x86_64 redroid 构建（先证明该源码重建出的 arm64 APK 就是发布的 APK），再经翻译跑一遍发布文件本身。"
if ! dry; then
  android_env_source
  for t in adb node docker; do command -v "$t" > /dev/null || die "缺 $t（安卓工具用 tools/android-env.sh install 装）"; done
  exec 8> "$HEAVY_LOCK"
  flock 8
fi
start=$(date +%s)
run rm -rf "$out" "$src"
run mkdir -p "$out"
if [[ -f $src_tar ]] || dry; then
  note "有 $src_tar 时用它（android-pin.sh 的源码存档），否则 ANDROID_SMOKE_SRC，否则冻结提交的 apps/android"
fi
if [[ -f $src_tar ]]; then
  check "$src_tar 是 android.json 记录的 sourceSha256" test "$(sha256sum "$src_tar" | cut -d ' ' -f1)" = \
    "$(jq -r '.sourceSha256 // empty' "$ARTIFACTS/android/$VERSION/android.json")"
  run mkdir -p "$src"
  run tar -xzf "$src_tar" -C "$src" --strip-components=1
  say "源码：$src_tar"
else
  tree=${ANDROID_SMOKE_SRC:-$P/android}
  run android_snapshot "$tree" "$src"
  say "源码：$tree（当前内容的快照 → $src）"
fi
smoke_apk=$src/app/build/outputs/apk/redroid/app-redroid.apk
android_rebuild_same_source "$src" "$VERSION" "$release_apk" "$L/android-smoke-build.log" "$L/android-smoke-same-source.log" full ||
  die '冒烟构建不是发布 APK 的同一源码'
# A client run packages no Bundle: the channel's live one stands in.
host=$W/bundle/linux-amd64/polyforge-host-$VERSION-linux-amd64.tar
if [[ ! -f $host ]] && ! dry; then
  host=$(live_native "$MIRROR_ROOT" "$DIST_CHANNEL" linux-amd64) && [[ -n $host ]] || die "频道 $DIST_CHANNEL 没有可用的 linux-amd64 主机 Bundle"
fi
run tar -xf "$host" -C "$out" station web
left=$(( BUDGET - ($(date +%s) - start) ))
dry || (( left > 60 )) || die "构建用掉了时间预算（剩 ${left} s）"
deadline=$(( $(date +%s) + left - 20 ))
note "android-smoke.py run 的 --deadline = 现在 + 剩余预算；timeout(1) 到点发 SIGTERM，驱动先清理容器再退出"
rc=0
run_to "$L/android-smoke.log" timeout -k 30 "${left}" python3 -I "$LIB/smoke/android-smoke.py" run --apk "$smoke_apk" --release-apk "$release_apk" \
  --station "$out/station" --web "$out/web" --work "$out" --prefix "pf286-smoke-redroid-$TAG" --deadline "$deadline" || rc=$?
if ! dry; then
  grep -E '^(PASS|FAIL|WARN|INFO)' "$L/android-smoke.log" | cut -c1-220
  say "证据：$out/out（result.json、shots/<pass>/、logcat-<pass>.txt、logcat-crash-<pass>.txt、station-<pass>.log）；用时 $(( $(date +%s) - start )) s / 预算 $BUDGET s"
  (( rc == 0 )) || die "安卓冷启动冒烟失败（rc=$rc），证据已保留：$out/out"
fi
