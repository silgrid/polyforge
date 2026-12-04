#!/usr/bin/env bash
# pf: this release's pf artifact in W/pf-artifact (<arch>/pf, <arch>/skills/polyforge, <arch>/skills/output-format,
# <arch>/workflows, SHA256SUMS, BUILD-INFO with version= and commit=), the one every later step uses, built from the
# frozen commit itself: the freeze's W/source.tar unpacked into W/pf-src (W/source stays the snapshot), then per arch
# `make dev-build VERSION=v<version> COMMIT=<commit>` (the Go pf until the TS pf replaces it; its built-in AIHub is
# inside it), workflows and the two skills from the same tar (package.mjs puts the skills under station/skills/).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

dest=$W/pf-artifact
commit=$(dryval "$(release_head 2> /dev/null || echo HEAD)" source_commit)   # a dry run: the HEAD the freeze would take
run rm -rf "$dest" "$W/pf-src"
run mkdir -p "$W/pf-src"
run tar -x -C "$W/pf-src" -f "$W/source.tar"
for arch in "${ARCHES[@]}"; do
  run mkdir -p "$dest/$arch"
  run_to "$L/pf-build-$arch.log" flock "$HEAVY_LOCK" env CGO_ENABLED=0 GOOS=linux GOARCH="$arch" \
    make -C "$W/pf-src" dev-build VERSION="v$VERSION" COMMIT="$commit" OUT="$dest/$arch/pf" || die "pf $arch 编译失败（见 $L/pf-build-$arch.log）"
  run tar -x -C "$dest/$arch" -f "$W/source.tar" workflows skills/polyforge skills/output-format
  check "$arch/skills/polyforge/SKILL.md 就位" test -s "$dest/$arch/skills/polyforge/SKILL.md"
  check "$arch/skills/output-format/SKILL.md 就位" test -s "$dest/$arch/skills/output-format/SKILL.md"
done
if dry; then
  note "写 W/pf-artifact/SHA256SUMS、BUILD-INFO（version=v$VERSION commit=$commit），amd64/pf --json version 核对"
  exit 0
fi
(cd "$dest" && sha256sum arm64/pf amd64/pf > SHA256SUMS)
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
"$dest/amd64/pf" --json version > "$dest/version-amd64.json"
[[ $(jq -r .version "$dest/version-amd64.json") == "v$VERSION" && $(jq -r .commit "$dest/version-amd64.json") == "$commit" ]] ||
  die "amd64/pf 的 version/commit 不是 v$VERSION/$commit"
run_in "$dest" "$L/pf-check.log" sha256sum -c SHA256SUMS
for arch in "${ARCHES[@]}"; do
  if [[ ! -s $dest/$arch/skills/polyforge/SKILL.md || ! -s $dest/$arch/skills/output-format/SKILL.md || ! -d $dest/$arch/workflows ]]; then
    die "$dest/$arch 缺 skills 或 workflows"
  fi
done
grep -E '^(version|commit)=' "$dest/BUILD-INFO"
cat "$dest/SHA256SUMS"
