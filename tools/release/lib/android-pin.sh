#!/usr/bin/env bash
# android-pin.sh APK VERSION SHA256: archive the Android APK that release VERSION publishes on the channel's android
# series (stage.sh, android_item in common.sh): ARTIFACTS/android/VERSION/polyforge-android-VERSION+<versionCode>-arm64.apk
# (a copy, read-only) and android.json {file, sha256, size, versionCode, versionName, minSdk, abi, signing, certSha256,
# source}. The fields come from the APK itself: aapt2 dump badging (versionCode, versionName, minSdk, native-code) and
# apksigner verify --print-certs (the signing certificate's SHA-256; "Android Debug" → signing debug). SHA256 is the
# value the APK's builder handed over; the copy must have it. Only arm64-v8a APKs. An existing record is kept when it
# is the same APK and refused otherwise.
# SRC_DIR (optional, the V/android tree the APK was built from): archived as android-src.tar.gz next to the APK
# (android_snapshot: no build outputs, with the tsbridge AAR), sourceSha256 in android.json; android-smoke rebuilds the
# APK from it (it must come out byte-identical) and runs the x86_64 build of it on Redroid (lane TESTA). Without it
# android-smoke takes V/android as it is at the step, which works only while V/android is still the APK's source.
# With SRC_DIR, android.json also gets minHost (the oldest host Bundle the APK pairs with: android_min_host, the single
# `val minHost = "…"` line of SRC_DIR/app/build.gradle.kts); the envelope carries it and the home page shows
# 「主机需 <minHost> 或更新」. Without SRC_DIR there is no minHost and the page shows no host line.
# Env: ANDROID_BUILD_TOOLS (default the newest ~/Android/Sdk/build-tools/*), JAVA_HOME (default ~/.local/jdk-21).
set -euo pipefail
# shellcheck source=common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
(( $# == 3 || $# == 4 )) || die '用法：android-pin.sh APK VERSION SHA256 [SRC_DIR]'
src=$1 version=$2 want=$3 tree=${4:-}
version_valid "$version" || die "版本无效：$version"
[[ -f $src && ! -L $src ]] || die "不是普通文件：$src"
bt=${ANDROID_BUILD_TOOLS:-$(find "$HOME/Android/Sdk/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)}
export JAVA_HOME=${JAVA_HOME:-$HOME/.local/jdk-21}
export PATH=$JAVA_HOME/bin:$PATH
[[ -x $bt/aapt2 && -x $bt/apksigner ]] || die "找不到 aapt2/apksigner（$bt）"
[[ $(sha256sum "$src" | cut -d ' ' -f1) == "$want" ]] || die "$src 的 sha256 不是 $want"
min_host=
if [[ -n $tree ]]; then min_host=$(android_min_host "$tree") || die "读不出 minHost：$tree"; fi
badging=$("$bt/aapt2" dump badging "$src")
code=$(sed -n "s/^package: .* versionCode='\([0-9]*\)'.*/\1/p" <<< "$badging")
name=$(sed -n "s/^package: .* versionName='\([^']*\)'.*/\1/p" <<< "$badging")
min=$(sed -n "s/^minSdkVersion:'\([0-9]*\)'.*/\1/p" <<< "$badging")
abi=$(sed -n "s/^native-code: '\([^']*\)'\$/\1/p" <<< "$badging")
[[ $code =~ ^[1-9][0-9]*$ && -n $name && $min =~ ^[0-9]+$ ]] || die "aapt2 读不出 versionCode/versionName/minSdk"
[[ $abi == arm64-v8a ]] || die "只发 arm64-v8a 的 APK（native-code: ${abi:-无}）"
certs=$("$bt/apksigner" verify --print-certs "$src")
cert=$(sed -n 's/^Signer #1 certificate SHA-256 digest: \([0-9a-f]\{64\}\)$/\1/p' <<< "$certs")
[[ -n $cert ]] || die 'apksigner 没有给出签名证书'
signing=release
grep -q '^Signer #1 certificate DN: .*CN=Android Debug' <<< "$certs" && signing=debug
dir=$ARTIFACTS/android/$version
file=polyforge-android-$version+$code-arm64.apk
record=$(jq -n --arg f "$file" --arg s "$want" --argjson n "$(stat -c %s "$src")" --argjson c "$code" --arg v "$name" \
  --argjson m "$min" --arg a "$abi" --arg g "$signing" --arg cert "$cert" --arg src "$src" \
  '{file:$f, sha256:$s, size:$n, versionCode:$c, versionName:$v, minSdk:$m, abi:$a, signing:$g, certSha256:$cert, source:$src}')
if [[ -e $dir/android.json ]]; then
  [[ $(jq -c 'del(.source, .sourceSha256, .sourceTree, .minHost)' "$dir/android.json") == "$(jq -c 'del(.source)' <<< "$record")" ]] || die "$dir 已有另一个 APK 的记录"
  say "已存档（同一 APK）：$dir"
else
  mkdir -p "$dir"
  install -m 0444 "$src" "$dir/$file"
  [[ $(sha256sum "$dir/$file" | cut -d ' ' -f1) == "$want" ]] || die '复制后的 sha256 不同'
  printf '%s\n' "$record" > "$dir/android.json"
  say "已存档：$dir/$file"
fi
if [[ -n $tree ]]; then
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  android_snapshot "$tree" "$tmp/android" || die "源码快照失败：$tree"
  tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -C "$tmp" -cf - android | gzip -n > "$tmp/android-src.tar.gz"
  new_sha=$(sha256sum "$tmp/android-src.tar.gz" | cut -d ' ' -f1)
  if [[ -e $dir/android-src.tar.gz ]]; then
    [[ $(sha256sum "$dir/android-src.tar.gz" | cut -d ' ' -f1) == "$new_sha" ]] || die "$dir 已有另一个源码存档（不覆盖）"
  else
    install -m 0444 "$tmp/android-src.tar.gz" "$dir/android-src.tar.gz"
  fi
  jq --arg s "$new_sha" --arg t "$tree" --arg m "$min_host" '.sourceSha256 = $s | .sourceTree = $t | .minHost = $m' \
    "$dir/android.json" > "$tmp/a.json" && install -m 0644 "$tmp/a.json" "$dir/android.json"
  say "源码已存档：$dir/android-src.tar.gz（android-smoke 用它重建并核对发布 APK）"
fi
jq . "$dir/android.json"
