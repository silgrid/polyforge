#!/usr/bin/env bash
# seed-state.sh: record a release made by hand (before this kit, e.g. dev.22) as the kit's last release, so the first
# dev-release.sh run has its starting point. Later releases are recorded by the handoff step itself.
# Usage: seed-state.sh [--full] --version V --run DIR --pf-artifact DIR
#   --full           V was a full release: DIR has image-<arch>/image-id.txt
#   --run DIR        that release's run directory: source-files.sha256, release/dev2/<arch>/ (signed, version V)
#   --pf-artifact    the pf artifact that release shipped (SHA256SUMS checked)
# Reads files only (no Docker, no network). Writes STATE_DIR/last-release.env (and last-full.env with --full).
# The state variables are written by name (env_write).
# shellcheck disable=SC2034
set -euo pipefail
# shellcheck source=common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
full=0 version='' run='' pf=''
while (( $# )); do
  case $1 in
    --full) full=1; shift ;;
    --version) version=$2; shift 2 ;;
    --run) run=$2; shift 2 ;;
    --pf-artifact) pf=$2; shift 2 ;;
    *) sed -n '4,7p' "$0" >&2; exit 2 ;;
  esac
done
version_in_line "$version" || die "--version 必须是 $LINE-dev.N"
[[ -f $run/source-files.sha256 ]] || die "$run 没有 source-files.sha256"
(cd "$pf" && sha256sum --quiet -c SHA256SUMS) || die "$pf 的 SHA256SUMS 核对失败"
for arch in "${ARCHES[@]}"; do
  [[ $(manifest_version "$run/release/$CHANNEL/$arch") == "$version" ]] || die "$run/release/$CHANNEL/$arch 不是 $version"
  manifest_verified "$PUBKEY" "$run/release/$CHANNEL/$arch" || die "$run/release/$CHANNEL/$arch 验签失败"
  cur=$(manifest_version "$PUBLIC/bundle/$CHANNEL/$arch")
  [[ $cur == "$version" ]] || say "注意：/bundle/$CHANNEL/$arch 当前是 $cur，不是 $version"
done
LAST_VERSION=$version LAST_MODE=$( (( full )) && echo full || echo bundle ) LAST_RUN=$(cd "$run" && pwd -P) LAST_PF_DIR=$(cd "$pf" && pwd -P)
LAST_PF_SHA_arm64=$(grep ' arm64/pf$' "$pf/SHA256SUMS" | cut -d ' ' -f1)
LAST_PF_SHA_amd64=$(grep ' amd64/pf$' "$pf/SHA256SUMS" | cut -d ' ' -f1)
mkdir -p "$STATE_DIR"
env_write "$STATE_DIR/last-release.env" LAST_VERSION LAST_MODE LAST_RUN LAST_PF_DIR LAST_PF_SHA_arm64 LAST_PF_SHA_amd64
if (( full )); then
  FULL_VERSION=$version FULL_RUN=$LAST_RUN FULL_INSTALLER=polyforge-host-installer-v$version.tar.gz
  for arch in "${ARCHES[@]}"; do
    id=$(cut -d ' ' -f1 "$run/image-$arch/image-id.txt")
    [[ $id == sha256:* ]] || die "$run/image-$arch/image-id.txt 读不出镜像 ID"
    printf -v "FULL_IMAGE_$arch" '%s' "$KIRI_REPO:286-$(version_tag "$version")-$arch"
    printf -v "FULL_IMAGE_ID_$arch" '%s' "$id"
  done
  env_write "$STATE_DIR/last-full.env" FULL_VERSION FULL_RUN FULL_IMAGE_arm64 FULL_IMAGE_ID_arm64 FULL_IMAGE_amd64 \
    FULL_IMAGE_ID_amd64 FULL_INSTALLER
fi
printf '%s\t%s\t%s\t%s\t%s\n' "$version" "$LAST_MODE" "$(utc)" "$LAST_RUN" "seeded" >> "$STATE_DIR/releases.tsv"
say "已记录 $version（$LAST_MODE）为上次发布：$STATE_DIR"
cat "$STATE_DIR/last-release.env"
(( full == 0 )) || cat "$STATE_DIR/last-full.env"
