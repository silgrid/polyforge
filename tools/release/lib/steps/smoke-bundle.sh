#!/usr/bin/env bash
# smoke-bundle (bundle, image, full): this release's real Bundle on the image hosts run, before publish. A local copy of
# the distribution channel (W/smoke-bundle/srv/real/channels/DIST_CHANNEL: W/bundle/amd64's signed manifest and ZIPs
# byte for byte, never re-signed) behind a Caddy on a private network; the image gets a channel.json of the channel's
# public key (DIST_PUBKEY: dev's, a rehearsal's throwaway one) naming it (mounted over its own), lib/smoke/msmoke.py
# channel-upgrade: the amd64 host image (in image/full runs this run's own, else the last image release's, FULL_*;
# its stage 0 must be STAGE0: an older one cannot run this layout) boots an empty volume, which downloads, verifies and
# runs this release directly.
# Logs L/smoke-bundle-seedless.log; names start with PFXsb- (removed by msmoke.py; docker-restore otherwise).
set -uo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
key_id=$(dist_key_id)

if builds_images "$MODE"; then image=$(host_tag amd64); else image=${FULL_IMAGE_amd64:-}; fi
check "amd64 信封用公钥验签" node "$P/workstation/channel/envelope.mjs" verify --public-key "$DIST_PUBKEY" --key-id "$key_id" \
  --channel "$DIST_CHANNEL" "$(dryval "$W/bundle/amd64/manifest-$VERSION.json" echo "$W/bundle/amd64/manifest-$VERSION.json")"
stage0=$(dryval "$STAGE0" docker image inspect --format '{{index .Config.Labels "ai.silgrid.polyforge.stage0"}}' "${image:-none}" 2> /dev/null || true)
[[ -n $image && $stage0 == "$STAGE0" ]] || die "没有 stage0 $STAGE0 的主机镜像（${image:-无}，stage0 ${stage0:-?}）：这一版要随新镜像发布（image 或 full）"
run rm -rf "$W/smoke-bundle"
run mkdir -p "$W/smoke-bundle"
if run_to "$L/smoke-bundle-seedless.log" flock "$HEAVY_LOCK" python3 -I "$LIB/smoke/msmoke.py" channel-upgrade \
    --work "$W/smoke-bundle/seedless" --prefix "${PFX}sb-seedless" --platform linux/amd64 --image "$image" \
    --release "$W/bundle/amd64" --public-key "$DIST_PUBKEY" --key-id "$key_id" --channel "$DIST_CHANNEL" --version "$VERSION"; then rc=0
else rc=$?; fi
dry || printf '%-9s %s %s %s\n' seedless "$image" "$rc" "$(grep -E '^RESULT ' "$L/smoke-bundle-seedless.log" || echo '（无 RESULT 行）')"
(( rc == 0 )) || die 'smoke-bundle 失败'
