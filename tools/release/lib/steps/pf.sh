#!/usr/bin/env bash
# pf: this release's pf artifact in W/pf-artifact (<arch>/pf, <arch>/skills/polyforge, <arch>/workflows, SHA256SUMS,
# BUILD-INFO with version= and commit=), the one every later step uses.
#  artifact  --pf-artifact DIR copied, its SHA256SUMS checked before and after the copy;
#  last      the last release's artifact, its sha also equal to the recorded one;
#  git       REF of PF_REPO exported with git archive (the repo is only read), then per arch
#            `make dev-build VERSION=v<version> COMMIT=<commit>` in that export, workflows and skills/polyforge from the
#            same commit (as dev.14's build-pf.sh).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

dest=$W/pf-artifact
run rm -rf "$dest"
case $PF_KIND in
  artifact|last)
    src=$PF_ARG
    [[ $PF_KIND == artifact ]] || src=$LAST_PF_DIR
    run_in "$src" "$L/pf-check-source.log" sha256sum -c SHA256SUMS
    run cp -a "$src" "$dest"
    if [[ $PF_KIND == last ]]; then
      for arch in "${ARCHES[@]}"; do
        want=LAST_PF_SHA_$arch
        check "$arch/pf 等于上次发布记录的 ${!want:-?}" test "$(dryval x pf_digest "$src" "$arch")" = "${!want:-}"
      done
    fi
    ;;
  git)
    commit=$(dryval '<commit>' git -C "$PF_REPO" rev-parse --verify "$PF_ARG^{commit}")
    run rm -rf "$W/pf-src" "$W/pf-src.tar"
    run git -C "$PF_REPO" archive --format=tar -o "$W/pf-src.tar" "$commit"
    run mkdir -p "$W/pf-src"
    run tar -x -C "$W/pf-src" -f "$W/pf-src.tar"
    for arch in "${ARCHES[@]}"; do
      run mkdir -p "$dest/$arch"
      run_to "$L/pf-build-$arch.log" flock "$HEAVY_LOCK" env CGO_ENABLED=0 GOOS=linux GOARCH="$arch" \
        make -C "$W/pf-src" dev-build VERSION="v$VERSION" COMMIT="$commit" OUT="$dest/$arch/pf"
      run tar -x -C "$dest/$arch" -f "$W/pf-src.tar" workflows skills/polyforge
      check "$arch/skills/polyforge/SKILL.md 就位" test -s "$dest/$arch/skills/polyforge/SKILL.md"
    done
    if ! dry; then
      (cd "$dest" && sha256sum arm64/pf amd64/pf > SHA256SUMS)
      {
        echo "version=v$VERSION"
        echo "commit=$commit"
        echo "ref=$PF_ARG"
        echo "repo=$PF_REPO"
        echo "tree.workflows=$(git -C "$PF_REPO" rev-parse "$commit:workflows")"
        echo "tree.skills/polyforge=$(git -C "$PF_REPO" rev-parse "$commit:skills/polyforge")"
        echo "go=$(cd "$W/pf-src" && go version)"
        echo "node=$(node --version)"
        echo "source-fingerprint=$(cat "$W/source-fingerprint.txt")"
        echo "built=$(utc)"
      } > "$dest/BUILD-INFO"
      "$dest/amd64/pf" --json version > "$dest/version-amd64.json"
      [[ $(jq -r .version "$dest/version-amd64.json") == "v$VERSION" && $(jq -r .commit "$dest/version-amd64.json") == "$commit" ]] ||
        die "amd64/pf 的 version/commit 不是 v$VERSION/$commit"
    else
      note "写 W/pf-artifact/SHA256SUMS、BUILD-INFO（version=v$VERSION commit=<commit> ref=$PF_ARG），amd64/pf --json version 核对"
    fi
    ;;
  *) die "未知 pf 输入 $PF_KIND" ;;
esac
run_in "$dest" "$L/pf-check.log" sha256sum -c SHA256SUMS
if ! dry; then
  for arch in "${ARCHES[@]}"; do
    if [[ ! -s $dest/$arch/skills/polyforge/SKILL.md || ! -d $dest/$arch/workflows ]]; then die "$dest/$arch 缺 skills 或 workflows"; fi
  done
  grep -E '^(version|commit)=' "$dest/BUILD-INFO"
  cat "$dest/SHA256SUMS"
fi
