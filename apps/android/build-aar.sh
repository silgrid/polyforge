#!/usr/bin/env bash
# Builds tsbridge.aar (gomobile bind of ./tsbridge) into build/tsbridge/ for the Gradle app, byte-identical for the same
# sources and toolchain wherever the checkout lives: the sources are staged at the fixed path $STAGE, because gomobile's
# generated main module records the package's directory in the binary's build info.
#   ABIS: comma list of gomobile targets, default "android/arm64,android/amd64" (phone + Redroid).
# Needs the toolchain from tools/android-env.sh (Go 1.27, NDK r28c, JDK 21); gomobile/gobind come from the tool directives
# in tsbridge/go.mod (the pinned x/mobile with a current x/tools).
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
# the package sources only: no tests, no test tooling
cp "$here"/tsbridge/go.mod "$here"/tsbridge/go.sum "$STAGE"/
for f in "$here"/tsbridge/*.go; do [[ $f == *_test.go ]] || cp "$f" "$STAGE"/; done
cd "$STAGE"
go install tool
# -tags ts_omit_logtail: never upload logs to log.tailscale.com.
# max-page-size=16384: Android 15+ devices with 16 KB pages.
gomobile bind -target "$targets" -androidapi 26 -javapkg dev.polyforge -trimpath \
  -tags ts_omit_logtail \
  -ldflags "-s -w -buildid= -linkmode=external -extldflags=-Wl,-z,max-page-size=16384,--build-id=none" \
  -o "$out/tsbridge.aar" .
# every PT_LOAD segment of every libgojni.so must be 16 KB aligned
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
unzip -q "$out/tsbridge.aar" 'jni/*' -d "$tmp"
readelf=$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-readelf
for so in "$tmp"/jni/*/libgojni.so; do
  bad=$("$readelf" -lW "$so" | awk '$1=="LOAD" && $NF!="0x4000"')
  if [[ -n $bad ]]; then echo "not 16 KB aligned: ${so#"$tmp"/}" >&2; echo "$bad" >&2; exit 1; fi
  echo "16 KB aligned: ${so#"$tmp"/} $(sha256sum "$so" | cut -c1-16)"
done
# the license list of the linked Go modules (the app's 设置 → 开源许可); GOOS and tags as the build's
(cd "$here/tsbridge" && go run ./tools/golicenses -goos android -goarch arm64 -tags ts_omit_logtail . >"$out/licenses-go.json")
ls -l "$out/tsbridge.aar" "$out/licenses-go.json"
sha256sum "$out/tsbridge.aar"
