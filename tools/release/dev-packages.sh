#!/usr/bin/env bash
# Builds everything a dev release ships from COMMIT, this checkout's clean HEAD, as the dev channel's next version of the day, into
# a new directory under the release config's raw/. The last line is OUT-READY VERSION DIR. Usage: dev-packages.sh COMMIT
set -uo pipefail
KIT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=lib/env-settings.sh
. "$KIT/lib/env-settings.sh"
# shellcheck source=lib/common.sh
. "$KIT/lib/common.sh"
unset TAR_OPTIONS
(( $# == 1 )) || { echo 'usage: dev-packages.sh COMMIT' >&2; exit 2; }
head=$(release_head) || exit 1
commit=$(verify_release_commit "$1" "$head") || exit 1
why=$(checkout_clean) || die "$why"
cd "$REPO" || exit 1
# A checkout made under another umask packs files with other modes.
while read -r mode _ _ f; do
  [[ $(stat -c 100%a "$f") == "$mode" ]] || die "$f 的权限不是提交里的 $mode"
done < <(git ls-files -s)

mkdir -p "$RAW" && run=$(mktemp -d "$RAW/$(date -u +%Y-%m-%d-%H%M%S)-dev-packages-XXXXXX") && mkdir "$run/logs" "$run/out" || exit 1
say "日志 $run/logs"
step() {   # step NAME CMD...: CMD with its output in logs/NAME.log; a failure ends the script
  local name=$1 began=$SECONDS
  shift
  "$@" > "$run/logs/$name.log" 2>&1 || { tail -n 15 "$run/logs/$name.log"; die "$name 失败：$run/logs/$name.log"; }
  say "$name $(( SECONDS - began ))s"
}
android_env() (android_env_source; exec "$@")

# The AIHub's deploy package lists every released version, from the tags.
step tags git fetch --tags origin
step npm-ci npm ci
version=$(node "$LIB/dev-channel-version.mjs" "$LINE" "$(date -u +%Y%m%d)") || exit 1
say "版本 $version"
P=$APPS
step node-darwin runtime_dir darwin-arm64
node=$(jq -r .version "$P/station/bundle/runtime.json")
step pf-pty env GOWORK=off CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags '-s -w -buildid=' -o "$run/pf-pty" ./cmd/pf-pty
# Without the Android tools: their Go is another one than the publish recomputes the AIHub's digest with.
step aihub tools/dev-build.sh aihub --version "$version"
for arch in amd64 arm64; do
  step "host-linux-$arch" android_env tools/dev-build.sh host --os linux --arch "$arch" --version "$version" --min-client "$version"
done
step host-darwin-arm64 android_env tools/dev-build.sh host --os darwin --arch arm64 --version "$version" --min-client "$version" \
  --runtime-tarball "$ARTIFACTS/node/$node/node-v$node-darwin-arm64.tar.gz" --pf-pty "$run/pf-pty"
step client-linux android_env tools/dev-build.sh client --os linux --app-release "$version"
step client-darwin android_env tools/dev-build.sh client --os darwin --app-release "$version" --rcodesign "$RCODESIGN" --dmg-tools "$DMG_TOOLS"
step android android_env tools/dev-build.sh android --version "$version"

find "$HOME/.polyforge/dev-builds" -type f -name "*$version*" -exec cp -p -t "$run/out" {} + || die "产物没有复制全：$run/out"
why=$(checkout_clean) || die "打包改动了仓库：$why"
say "提交 $commit"
say "OUT-READY $version $run/out"
