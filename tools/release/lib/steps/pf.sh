#!/usr/bin/env bash
# pf: this release's pf artifact in W/pf-artifact, the one every later step uses, built from the frozen commit itself
# (boot/CONTRACT.md 附录 D):
#   <arch>/pf      the TS pf, one JavaScript file (the Bundle's bin/pf.mjs, run by bin/pf on the release's own Node),
#                  the same bytes for both architectures: packages/pf-cli/scripts/build.mjs of the snapshot W/source
#                  (its dependencies are the deps step's npm ci), stamped v<version> and the commit;
#   <arch>/aihub   the built-in AIHub (station/aihub/aihub in the Bundle; `pf aihub` hands over to it): the freeze's
#                  W/source.tar unpacked into W/pf-src (W/source stays the snapshot), then per arch
#                  `make dev-build VERSION=v<version> COMMIT=<commit>` — the Go executable of cmd/aihub (GS);
#   <arch>/bootloader  the host image's stage 0 (images.sh builds it in): `make bootloader-build` per arch in W/pf-src,
#                  a static Linux ELF for the arch (no program interpreter);
#   <arch>/workflows, <arch>/skills/polyforge, <arch>/skills/output-format   from the same tar (package.mjs puts the
#                  skills under station/skills/);
#   SHA256SUMS (pf, aihub and bootloader per arch: package.mjs pins the AIHub's), BUILD-INFO (version=, commit=).
# package.mjs builds the station itself from the snapshot and stamps it with pf's own version.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

dest=$W/pf-artifact
commit=$(dryval "$(release_head 2> /dev/null || echo HEAD)" source_commit)   # a dry run: the HEAD the freeze would take
run rm -rf "$dest" "$W/pf-src"
run mkdir -p "$W/pf-src" "$dest"
run tar -x -C "$W/pf-src" -f "$W/source.tar"
run_to "$L/pf-build-ts.log" flock "$HEAVY_LOCK" node "$W/source/packages/pf-cli/scripts/build.mjs" --outfile "$dest/pf.js" \
  --version "v$VERSION" --commit "$commit" || die "TS pf 打包失败（见 $L/pf-build-ts.log）"
for arch in "${ARCHES[@]}"; do
  run mkdir -p "$dest/$arch"
  run cp "$dest/pf.js" "$dest/$arch/pf"
  run_to "$L/aihub-build-$arch.log" flock "$HEAVY_LOCK" env CGO_ENABLED=0 GOOS=linux GOARCH="$arch" \
    make -C "$W/pf-src" dev-build VERSION="v$VERSION" COMMIT="$commit" OUT="$dest/$arch/aihub" || die "aihub $arch 编译失败（见 $L/aihub-build-$arch.log）"
  run_to "$L/bootloader-build-$arch.log" flock "$HEAVY_LOCK" env GOARCH="$arch" \
    make -C "$W/pf-src" bootloader-build OUT="$dest/$arch/bootloader" || die "bootloader $arch 编译失败（见 $L/bootloader-build-$arch.log）"
  check "$arch/bootloader 是 $arch 的静态 ELF（没有程序解释器）" static_elf "$dest/$arch/bootloader" "$arch"
  run tar -x -C "$dest/$arch" -f "$W/source.tar" workflows skills/polyforge skills/output-format
  check "$arch/skills/polyforge/SKILL.md 就位" test -s "$dest/$arch/skills/polyforge/SKILL.md"
  check "$arch/skills/output-format/SKILL.md 就位" test -s "$dest/$arch/skills/output-format/SKILL.md"
done
run rm -f "$dest/pf.js"
if dry; then
  note "写 W/pf-artifact/SHA256SUMS（两种架构的 pf、aihub、bootloader）、BUILD-INFO（version=v$VERSION commit=$commit），node amd64/pf --json version 核对，amd64/aihub --version 能答"
  exit 0
fi
(cd "$dest" && sha256sum arm64/pf amd64/pf arm64/aihub amd64/aihub arm64/bootloader amd64/bootloader > SHA256SUMS)
{
  echo "version=v$VERSION"
  echo "commit=$commit"
  echo "repo=$REPO"
  echo "tree.workflows=$(git -C "$REPO" rev-parse "$commit:workflows")"
  echo "tree.skills/polyforge=$(git -C "$REPO" rev-parse "$commit:skills/polyforge")"
  echo "tree.skills/output-format=$(git -C "$REPO" rev-parse "$commit:skills/output-format")"
  echo "go=$(cd "$W/pf-src" && go version)"
  echo "node=$(node --version)"
  echo "source-fingerprint=$(cat "$W/source-fingerprint.txt")"
  echo "built=$(utc)"
} > "$dest/BUILD-INFO"
node "$dest/amd64/pf" --json version > "$dest/version-amd64.json"
[[ $(jq -r .version "$dest/version-amd64.json") == "v$VERSION" && $(jq -r .commit "$dest/version-amd64.json") == "$commit" ]] ||
  die "amd64/pf 的 version/commit 不是 v$VERSION/$commit"
cmp -s "$dest/amd64/pf" "$dest/arm64/pf" || die '两种架构的 pf 不是同一份字节'
# The AIHub entry answers --version (argv = what followed `pf aihub`); the Go pf of dev.28 does not: no cmd/aihub yet.
"$dest/amd64/aihub" --version > "$L/aihub-version-amd64.txt" 2>&1 || die "amd64/aihub 不是 AIHub 入口（--version 失败，见 $L/aihub-version-amd64.txt；cmd/aihub 合入了吗）"
run_in "$dest" "$L/pf-check.log" sha256sum -c SHA256SUMS
for arch in "${ARCHES[@]}"; do
  if [[ ! -s $dest/$arch/skills/polyforge/SKILL.md || ! -s $dest/$arch/skills/output-format/SKILL.md || ! -d $dest/$arch/workflows ]]; then
    die "$dest/$arch 缺 skills 或 workflows"
  fi
done
grep -E '^(version|commit)=' "$dest/BUILD-INFO"
cat "$dest/SHA256SUMS"
