#!/usr/bin/env bash
# seed-state.sh: record a release made by hand (before this kit, e.g. dev.22) as the kit's last release, so the first
# dev-release.sh run has its starting point. Later releases are recorded by the handoff step itself.
# Usage: seed-state.sh [--full] --channel CH --version V --run DIR [--commit SHA]
#   --full           V was a full release: DIR has image-<arch>/image-id.txt
#   --channel CH     the channel V went to (release, rc, dev): LAST_CHANNEL, and with --full the channel whose state it
#                    seeds
#   --run DIR        that release's run directory: source-files.sha256, release/dev2/<arch>/ (signed, version V; the
#                    hand-made releases' layout, read from DIR only: the old channel itself is retired, polyforge#337)
#   --commit SHA     the commit that release shipped (LAST_COMMIT: the next freeze diffs against it); none before dev.29
# Reads files only (no Docker, no network). Writes STATE_DIR/last-release.env (and last-full-<CH>.env with --full).
# The state variables are written by name (env_write).
# shellcheck disable=SC2034
set -euo pipefail
# shellcheck source=common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
full=0 version='' run='' commit='' channel=''
while (( $# )); do
  case $1 in
    --full) full=1; shift ;;
    --version) version=$2; shift 2 ;;
    --channel) channel=$2; shift 2 ;;
    --run) run=$2; shift 2 ;;
    --commit) commit=$2; shift 2 ;;
    *) sed -n '4,10p' "$0" >&2; exit 2 ;;
  esac
done
[[ " ${PUBLIC_CHANNELS[*]} " == *" $channel "* ]] || die "--channel 必须是 ${PUBLIC_CHANNELS[*]} 之一"
version_in_line "$version" || die "--version 必须是 $LINE 线的发布版本"
[[ -f $run/source-files.sha256 ]] || die "$run 没有 source-files.sha256"
[[ -z $commit ]] || commit=$(git -C "$REPO" rev-parse --verify --quiet "$commit^{commit}") || die "本 checkout 里没有提交 $commit"
for arch in "${ARCHES[@]}"; do
  [[ $(manifest_version "$run/release/dev2/$arch") == "$version" ]] || die "$run/release/dev2/$arch 不是 $version"
  manifest_verified "$PUBKEY" "$run/release/dev2/$arch" || die "$run/release/dev2/$arch 验签失败"
done
LAST_VERSION=$version LAST_MODE=$( (( full )) && echo full || echo bundle ) LAST_RUN=$(cd "$run" && pwd -P) LAST_COMMIT=$commit
LAST_CHANNEL=$channel
install -d -m 0700 "$STATE_DIR"
env_write "$STATE_DIR/last-release.env" LAST_VERSION LAST_MODE LAST_RUN LAST_COMMIT LAST_CHANNEL
if (( full )); then
  FULL_VERSION=$version FULL_RUN=$LAST_RUN FULL_INSTALLER=polyforge-host-installer-v$version.tar.gz
  for arch in "${ARCHES[@]}"; do
    id=$(cut -d ' ' -f1 "$run/image-$arch/image-id.txt")
    [[ $id == sha256:* ]] || die "$run/image-$arch/image-id.txt 读不出镜像 ID"
    printf -v "FULL_IMAGE_$arch" '%s' "$KIRI_REPO:286-$(version_tag "$version")-$arch"
    printf -v "FULL_IMAGE_ID_$arch" '%s' "$id"
  done
  env_write "$(last_full_file "$channel")" FULL_VERSION FULL_RUN FULL_IMAGE_arm64 FULL_IMAGE_ID_arm64 FULL_IMAGE_amd64 \
    FULL_IMAGE_ID_amd64 FULL_INSTALLER
fi
printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$version" "$LAST_MODE" "$(utc)" "$LAST_RUN" "seeded" "${commit:--}" >> "$STATE_DIR/releases.tsv"
say "已记录 $version（$LAST_MODE）为上次发布：$STATE_DIR"
cat "$STATE_DIR/last-release.env"
(( full == 0 )) || cat "$(last_full_file "$channel")"
