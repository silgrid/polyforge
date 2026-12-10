#!/usr/bin/env bash
# knob-audit: every test-only switch of the product is listed in lib/knobs.tsv and inert in this release's artefacts
# (lane TESTA, Lody item 6; lib/knob-audit.py does the checks, one PASS/WARN/FAIL line each):
#  1. inventory: the frozen commit's sources (W/source/apps: client, workstation, site, ios; W/source/packages: the TS pf,
#     its engine and station packages; W/source/internal/bootloader: the image's stage 0) and the Android source the APK was checked against (W/android-src from
#     android-smoke, else apps/android): every knob the product reads is registered
#     (name, class bypass/trust/test/debug/build, reach, files). A new knob stops the release until it is audited.
#  2. host images: Config.Env, Entrypoint and Cmd of both host images (W/image-<arch>/inspect.json) and of the shipped
#     image tars (W/host: the Linux base/amd64 and, since MACSPLIT, the Mac's base/arm64; the app carries none) and
#     the shared AIHub's image tars (W/aihub, aihub/<arch> since rc.1, polyforge#302) set no knob.
#  3. launch files: the installer's compose.linux.yaml, Caddyfile.linux, install-workstation.sh, segfetch.sh, the Mac
#     package's kiri/start.mjs (its docker run arguments) and the image's enter-station.sh neither set
#     nor pass a knob (a file may read its own: install-workstation.sh's PF_INSTALL_TEST_*, segfetch.sh's SEGFETCH_*).
#  4. shipped JS: the Bundle's pf (bin/pf.mjs), web and station components (both
#     arches) and the Mac app's out/ (W/mac-verify-asar) hold no test file, no harness hook name and no unregistered
#     knob name.
#  5. the release APK (ARTIFACTS/android/<v>, when this release has one): prints its debug status (today a debug build:
#     debuggable, debug-signed, BuildConfig.DEBUG hooks present) and fails only when a knob that bypasses a signature,
#     sha256 or TLS-trust check is reachable by another app (class bypass, reach intent), or the APK trusts extra CAs
#     or is not the arm64 build. Debug hooks other apps can trigger are WARN lines (AND4's list in the TESTA handoff).
# full needs every artefact; another mode checks what it produced. Report: W/knob-audit/report.txt.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
KA=(python3 -I "$LIB/knob-audit.py")
REG=$LIB/knobs.tsv
out=$W/knob-audit
rc=0
audit() {   # audit CMD-ARGS...: one knob-audit.py check; a failure is remembered, the others still run
  if dry; then printf '    $ %s\n' "$(shq "${KA[@]}" "$1" --registry "$REG" "${@:2}")"; return 0; fi
  "${KA[@]}" "$1" --registry "$REG" "${@:2}" | tee -a "$out/report.txt" || rc=1
}
need() {   # need PATH WHAT: full must have produced it; another mode skips the check
  [[ -e $1 ]] && return 0
  dry && return 0
  if [[ $MODE == full ]]; then say "FAIL 缺 $2：$1" | tee -a "$out/report.txt"; rc=1; else say "SKIP $2（本模式不产出）"; fi
  return 1
}
run rm -rf "$out"
run mkdir -p "$out/installer"

android_root=$P/android
[[ -d $W/android-src ]] && android_root=$W/android-src
note "1. 清单：冻结提交的 apps/ 下 client/workstation/site/ios、packages/（TS pf）、internal/bootloader（镜像的 stage 0）+ Android 源码（W/android-src，没有就是 apps/android）"
audit inventory client="$P/client" workstation="$P/workstation" site="$P/site" \
  android="$android_root" ios="$P/ios" packages="$W/source/packages" bootloader="$W/source/internal/bootloader"

note '2. 主机镜像与 AIHub 镜像的 Env/Entrypoint/Cmd'
for arch in "${ARCHES[@]}"; do
  if need "$W/image-$arch/inspect.json" "主机镜像 $arch 的 inspect.json"; then
    audit image-inspect --label "主机镜像 $arch（$(host_tag "$arch")）" "$W/image-$arch/inspect.json"
  fi
done
base_tar=$W/host/polyforge-base-$VERSION-amd64.tar.zst
if need "$base_tar" 'Linux 主机镜像 tar'; then audit image-tar --label 'Linux 主机镜像 tar（发布的字节）' "$base_tar"; fi
mac_base_tar=$W/host/polyforge-base-$VERSION-arm64.tar.zst
if need "$mac_base_tar" 'Mac 主机镜像 tar'; then audit image-tar --label 'Mac 主机镜像 tar（base/arm64，发布的字节）' "$mac_base_tar"; fi
if stages_kind "$MODE" aihub; then
  for arch in "${ARCHES[@]}"; do
    aihub_tar=$W/aihub/polyforge-aihub-$VERSION-$arch.tar.zst
    if [[ -e $aihub_tar ]] || dry; then   # a plan with the aihub step makes it: missing is a failure in every mode
      audit image-tar --label "AIHub 镜像 tar（aihub/$arch，发布的字节）" "$aihub_tar"
    else
      say "FAIL 缺 AIHub 镜像 tar $arch：$aihub_tar（$MODE 的 aihub 步产出它）" | tee -a "$out/report.txt"; rc=1
    fi
  done
fi
mac_zip=$W/delivery/Polyforge-$VERSION-arm64.zip
if need "$mac_zip" 'Mac 包'; then
  run_to "$out/mac-start.log" unzip -o -j "$mac_zip" Polyforge.app/Contents/Resources/kiri/start.mjs -d "$out/mac"
fi

note '3. 启动文件：安装包、Mac 的 start.mjs（docker run 参数）、镜像入口脚本'
installer_tgz=$W/installer/polyforge-host-installer-v$VERSION.tar.gz
if need "$installer_tgz" 'Linux 安装包'; then
  run tar -xzf "$installer_tgz" -C "$out/installer"
  pkg=$out/installer/polyforge-host-installer
  audit launch --label 'installer/compose.linux.yaml' "$pkg/compose.linux.yaml"
  audit launch --label 'installer/Caddyfile.linux' "$pkg/Caddyfile.linux"
  audit launch --label 'installer/install-workstation.sh' "$pkg/install-workstation.sh" --own workstation/install-workstation.sh
  audit launch --label 'installer/segfetch.sh' "$pkg/segfetch.sh" --own workstation/channel/segfetch.sh
fi
if need "$mac_zip" 'Mac 包'; then audit launch --label 'Mac 包 kiri/start.mjs' "$out/mac/start.mjs"; fi
audit launch --label "镜像 /opt/polyforge/bootstrap/enter-station.sh" "$P/workstation/kiri/enter-station.sh"

note '4. 发布的 JS：Bundle 的 pf（bin/pf）、web、station 组件（两个架构），Mac 应用的 out/'
for arch in "${ARCHES[@]}"; do
  c=$W/bundle/$arch/components
  if need "$c/web.zip" "Bundle $arch 组件"; then
    audit bundle --label "Bundle $arch pf+web+station" "$c/pf.zip" "$c/web.zip" "$c/station.zip"
  fi
done
if need "$W/mac-verify-asar/out" 'Mac 应用 app.asar 解包（mac 步骤的 verify-mac）'; then
  audit bundle --label 'Mac 应用 app.asar out/' "$W/mac-verify-asar/out"
fi

note "5. 发布 APK（ARTIFACTS/android/$VERSION/android.json 存在时）"
item=$(android_item "$VERSION") || die "android：$VERSION 的存档记录无效"
if [[ -n $item ]]; then
  audit apk "$(jq -r .file <<< "$item")"
else
  say "本版本没有 APK（$ARTIFACTS/android/$VERSION/android.json 不存在），跳过 APK 检查"
fi
say '本版本没有 iOS 制品（iPhone 原生 App 暂停）：iOS 开关只做清单检查'
if ! dry; then
  say "报告：$out/report.txt"
  (( rc == 0 )) || die '测试开关审计失败（见上面 FAIL 行）'
fi
