#!/usr/bin/env bash
# pf: this release's pf artifact in W/pf-artifact, the one every later step uses, built from the frozen commit itself:
#   <platform>/pf      the TS pf, one JavaScript file (the Bundle's bin/pf.mjs, run by bin/pf on the release's own
#                      Node), the same bytes for every platform: apps/pf/scripts/build.mjs of the snapshot
#                      W/source (its dependencies are the deps step's npm ci), stamped <version> (no v: the native
#                      packer compares it with the Bundle's version) and the commit;
#   <platform>/aihub   the built-in AIHub (station/aihub/aihub in the Bundle; `pf aihub` hands over to it): the freeze's
#                      W/source.tar unpacked into W/pf-src (W/source stays the snapshot), then per platform
#                      `make dev-build VERSION=v<version> COMMIT=<commit>` with GOOS/GOARCH — the Go executable of
#                      cmd/aihub; linux-amd64 and linux-arm64 are also the shared AIHub's (aihub step);
#   darwin-arm64/pf-pty  the station's terminal helper on a Mac (cmd/pf-pty, bin/pf-pty in the darwin Bundle);
#   <platform>/workflows, <platform>/skills/{polyforge,output-format,lane-authoring,ticket-talk,polyforge-feedback,project-onboarding}   from the same tar;
#   SHA256SUMS (pf, aihub and pf-pty), BUILD-INFO (version=, commit=).
# Platforms: PLATFORMS (common.sh). package builds the station itself from the snapshot and stamps it with pf's version.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

dest=$W/pf-artifact
commit=$(dryval "$(release_head 2> /dev/null || echo HEAD)" source_commit)   # a dry run: the HEAD the freeze would take
run rm -rf "$dest" "$W/pf-src"
run mkdir -p "$W/pf-src" "$dest"
run tar -x -C "$W/pf-src" -f "$W/source.tar"
run_to "$L/pf-build-ts.log" flock "$HEAVY_LOCK" node "$W/source/apps/pf/scripts/build.mjs" --outfile "$dest/pf.js" \
  --version "$VERSION" --commit "$commit" || die "TS pf 打包失败（见 $L/pf-build-ts.log）"
sums=()
for platform in "${PLATFORMS[@]}"; do
  os=${platform%-*} arch=${platform#*-}
  run mkdir -p "$dest/$platform"
  run cp "$dest/pf.js" "$dest/$platform/pf"
  run_to "$L/aihub-build-$platform.log" flock "$HEAVY_LOCK" env CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" \
    make -C "$W/pf-src" dev-build VERSION="v$VERSION" COMMIT="$commit" OUT="$dest/$platform/aihub" ||
    die "aihub $platform 编译失败（见 $L/aihub-build-$platform.log）"
  sums+=("$platform/pf" "$platform/aihub")
  if [[ $os == darwin ]]; then
    run_in "$W/pf-src" "$L/pf-pty-build.log" flock "$HEAVY_LOCK" env GOWORK=off CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" \
      go build -trimpath -ldflags '-s -w -buildid=' -o "$dest/$platform/pf-pty" ./cmd/pf-pty || die "pf-pty 编译失败（见 $L/pf-pty-build.log）"
    sums+=("$platform/pf-pty")
  fi
  run tar -x -C "$dest/$platform" -f "$W/source.tar" workflows skills/polyforge skills/output-format skills/lane-authoring skills/ticket-talk skills/polyforge-feedback skills/project-onboarding
  check "$platform/skills/polyforge/SKILL.md 就位" test -s "$dest/$platform/skills/polyforge/SKILL.md"
  check "$platform/skills/output-format/SKILL.md 就位" test -s "$dest/$platform/skills/output-format/SKILL.md"
  check "$platform/skills/lane-authoring/SKILL.md 就位" test -s "$dest/$platform/skills/lane-authoring/SKILL.md"
  check "$platform/skills/ticket-talk/SKILL.md 就位" test -s "$dest/$platform/skills/ticket-talk/SKILL.md"
  check "$platform/skills/polyforge-feedback/SKILL.md 就位" test -s "$dest/$platform/skills/polyforge-feedback/SKILL.md"
  check "$platform/skills/project-onboarding/SKILL.md 就位" test -s "$dest/$platform/skills/project-onboarding/SKILL.md"
done
run rm -f "$dest/pf.js"
if dry; then
  note "写 W/pf-artifact/SHA256SUMS（${sums[*]}）、BUILD-INFO（version=$VERSION commit=$commit），node linux-amd64/pf --json version 核对，linux-amd64/aihub --version 能答"
  exit 0
fi
(cd "$dest" && sha256sum "${sums[@]}" > SHA256SUMS)
{
  echo "version=$VERSION"
  echo "commit=$commit"
  echo "repo=$REPO"
  echo "tree.workflows=$(git -C "$REPO" rev-parse "$commit:workflows")"
  echo "tree.skills/polyforge=$(git -C "$REPO" rev-parse "$commit:skills/polyforge")"
  echo "tree.skills/output-format=$(git -C "$REPO" rev-parse "$commit:skills/output-format")"
  echo "tree.skills/lane-authoring=$(git -C "$REPO" rev-parse "$commit:skills/lane-authoring")"
  echo "tree.skills/ticket-talk=$(git -C "$REPO" rev-parse "$commit:skills/ticket-talk")"
  echo "tree.skills/polyforge-feedback=$(git -C "$REPO" rev-parse "$commit:skills/polyforge-feedback")"
  echo "tree.skills/project-onboarding=$(git -C "$REPO" rev-parse "$commit:skills/project-onboarding")"
  echo "go=$(cd "$W/pf-src" && go version)"
  echo "node=$(node --version)"
  echo "source-fingerprint=$(cat "$W/source-fingerprint.txt")"
  echo "built=$(utc)"
} > "$dest/BUILD-INFO"
node "$dest/linux-amd64/pf" --json version > "$dest/version.json"
[[ $(jq -r .version "$dest/version.json") == "$VERSION" && $(jq -r .commit "$dest/version.json") == "$commit" ]] ||
  die "pf 的 version/commit 不是 $VERSION/$commit"
for platform in "${PLATFORMS[@]}"; do
  cmp -s "$dest/linux-amd64/pf" "$dest/$platform/pf" || die "$platform 的 pf 与 linux-amd64 的不是同一份字节"
done
"$dest/linux-amd64/aihub" --version > "$L/aihub-version.txt" 2>&1 || die "linux-amd64/aihub 不是 AIHub 入口（--version 失败，见 $L/aihub-version.txt）"
run_in "$dest" "$L/pf-check.log" sha256sum -c SHA256SUMS
grep -E '^(version|commit)=' "$dest/BUILD-INFO"
cat "$dest/SHA256SUMS"
