#!/usr/bin/env bash
# android-smoke: the release APK's cold-start smoke on a fresh Redroid (lane TESTA, Lody item 1), before anything is
# published. Only when this release ships an APK (ARTIFACTS/android/<v>/android.json, android_item); else nothing.
# The released APK is arm64-v8a, Redroid is x86_64: natively the released file cannot run there. The pinned Redroid image
# has an arm64 native bridge (libnb.so: abilist x86_64,arm64-v8a), so it does run, translated, which is not an arm64
# phone. So the smoke runs the same source's x86_64 build natively AND the released bytes through the bridge:
#  1. the source: ARTIFACTS/android/<v>/android-src.tar.gz (android-pin.sh's 4th argument), else ANDROID_SMOKE_SRC, else
#     V/android as it is now → W/android-src (android_snapshot: no build outputs, with the tsbridge AAR).
#  2. build it offline (~/.local/pf286-android-env.sh): :app:assembleDebug (arm64, the released build type) and
#     :app:assembleRedroid (x86_64, debug + x86_64; no test CA: the station is plain http).
#  3. same-source (lib/smoke/android-smoke.py): the rebuilt arm64 debug APK IS the released APK (bytes, or entries when
#     only the signature block differs) and the x86_64 build has the released versionName, versionCode and
#     certificate. Debug builds reproduce byte for byte (TESTA: two checkouts, same sha256).
#  4. run (android-smoke.py run): a new Redroid pf286-smoke-redroid-<tag> (own network and /data volume, removed at the
#     end), this release's own station and page (W/bundle/amd64/components/{station,web}.zip) on the network gateway;
#     two passes, each a fresh install and a fresh station: the x86_64 build, then the released APK itself (skipped
#     with a WARN on a device without arm64-v8a): install, cold start, host list, manual entry, the host page through
#     the shell (signed in, data-shell=android, no fatal-start marker), the host revokes the device → the shell clears
#     the credential, no crash in logcat.
# Budget: 10 minutes from the build to the cleanup (timeout(1); the driver cleans up on its SIGTERM). Evidence kept on
# success and failure: W/android-smoke/out/{result.json,shots/<pass>/,logcat-<pass>.txt,logcat-crash-<pass>.txt,
# station-<pass>.log,ui-*.xml}.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
BUDGET=${ANDROID_SMOKE_BUDGET:-600}
ANDROID_ENV=${ANDROID_ENV:-${PF_RELEASE_ANDROID_ENV:-}}   # release config (optional key): JDK 21, SDK 36, build-tools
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
  [[ -n $ANDROID_ENV && -f $ANDROID_ENV ]] || die "缺安卓工具链环境 ${ANDROID_ENV:-（发布配置没有 PF_RELEASE_ANDROID_ENV）}（JDK 21、SDK 36、build-tools；见 V/android/README.md）"
  # shellcheck disable=SC1090
  . "$ANDROID_ENV"
  for t in adb node docker; do command -v "$t" > /dev/null || die "缺 $t"; done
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
run_in "$src" "$L/android-smoke-build.log" ./gradlew --offline --no-daemon --console=plain -q :app:assembleDebug :app:assembleRedroid
rebuilt=$src/app/build/outputs/apk/debug/app-debug.apk
smoke_apk=$src/app/build/outputs/apk/redroid/app-redroid.apk
run_to "$L/android-smoke-same-source.log" python3 -I "$LIB/smoke/android-smoke.py" same-source \
  --release "$release_apk" --rebuilt "$rebuilt" --smoke "$smoke_apk" || { cat "$L/android-smoke-same-source.log"; die '冒烟构建不是发布 APK 的同一源码'; }
dry || cat "$L/android-smoke-same-source.log"
# This release's own station and page: the Bundle's components (the same bytes for both arches). An app run packages
# no Bundle: the channel's live one (the mirror's verified pointer and blobs; common.sh bundle_component).
for c in station web; do
  if [[ -f $W/bundle/amd64/components/$c.zip ]] || dry; then zip=$W/bundle/amd64/components/$c.zip
  else zip=$(bundle_component "$MIRROR_ROOT" "$DIST_CHANNEL" amd64 "$c") || die "取不到频道上线 Bundle 的 $c 组件"; fi
  run unzip -q -o "$zip" -d "$out"
done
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
