#!/usr/bin/env bash
# ABIS: comma list of gomobile targets, default "android/arm64,android/amd64". Needs tools/android-env.sh's toolchain.
# The sources are staged at the fixed path $STAGE: gomobile records the package's directory in the binary, and the AAR
# must be byte-identical wherever the checkout lives.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
: "${ANDROID_HOME:?source tools/android-env.sh}" "${ANDROID_NDK_HOME:?}"
targets=${ABIS:-android/arm64,android/amd64}
out=$here/build/tsbridge
STAGE=${STAGE:-/tmp/polyforge-tsbridge-build}
mkdir -p "$out"
exec 9>"$STAGE.lock"
flock 9
rm -rf "$STAGE"
mkdir -p "$STAGE"
cp "$here"/tsbridge/go.mod "$here"/tsbridge/go.sum "$STAGE"/
for f in "$here"/tsbridge/*.go; do [[ $f == *_test.go ]] || cp "$f" "$STAGE"/; done
cd "$STAGE"
go install tool
# -tags ts_omit_logtail: never upload logs to log.tailscale.com. max-page-size=16384: Android 15+ devices with 16 KB
# pages.
gomobile bind -target "$targets" -androidapi 26 -javapkg dev.polyforge -trimpath \
  -tags ts_omit_logtail \
  -ldflags "-s -w -buildid= -linkmode=external -extldflags=-Wl,-z,max-page-size=16384,--build-id=none" \
  -o "$out/tsbridge.aar" .
# Android needs every PT_LOAD segment of libgojni.so 16 KB aligned
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
unzip -q "$out/tsbridge.aar" 'jni/*' -d "$tmp"
readelf=$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-readelf
for so in "$tmp"/jni/*/libgojni.so; do
  bad=$("$readelf" -lW "$so" | awk '$1=="LOAD" && $NF!="0x4000"')
  if [[ -n $bad ]]; then echo "not 16 KB aligned: ${so#"$tmp"/}" >&2; echo "$bad" >&2; exit 1; fi
  echo "16 KB aligned: ${so#"$tmp"/} $(sha256sum "$so" | cut -c1-16)"
done
(cd "$here/tsbridge" && go run ./tools/golicenses -goos android -goarch arm64 -tags ts_omit_logtail . >"$out/licenses-go.json")
ls -l "$out/tsbridge.aar" "$out/licenses-go.json"
sha256sum "$out/tsbridge.aar"
