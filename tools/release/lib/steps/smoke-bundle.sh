#!/usr/bin/env bash
# smoke-bundle (bundle, image, full; SEEDLESS): this release's real Bundle on the images hosts run, before publish.
# A local copy of the distribution channel (W/smoke-bundle/srv/real/channels/DIST_CHANNEL: W/bundle/amd64's signed
# manifest and ZIPs byte for byte, never re-signed) behind a Caddy on a private network; each image gets a channel.json
# of the channel's public key (DIST_PUBKEY: dev's, a rehearsal's throwaway one) naming it (mounted over its own),
# lib/smoke/msmoke.py channel-upgrade:
#  m         the M image (common.sh M_*, dev.26: stage 0 version 1 and its seed): first boot runs the seed, `check` sees
#            this release, `upgrade` commits it (previous = the seed), the page reports it, data kept. A rehearsal's
#            channel is test with a throwaway key, which the seed (dev key, dev channel) cannot verify against: there
#            msmoke.py --resign-seed runs it on a derived image whose seed is re-signed with the run's key (DIST_KEY on
#            stdin); a release never does;
#  seedless  the last image release's amd64 image (FULL_* when its stage0 ≥ 2; in image/full runs this run's own):
#            the first boot of an empty volume downloads, verifies and runs this release directly.
# Logs L/smoke-bundle-<case>.log; names start with PFXsb- (removed by msmoke.py; docker-restore otherwise).
set -uo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
key_id=$(dist_key_id)

if builds_images "$MODE"; then seedless=$(host_tag amd64); else seedless=${FULL_IMAGE_amd64:-}; fi
check "M 起点镜像 $M_IMAGE_amd64 是记录的 $M_IMAGE_ID_amd64" test "$(dryval x docker image inspect --format '{{.Id}}' "$M_IMAGE_amd64")" = "$(dryval x echo "$M_IMAGE_ID_amd64")"
check "amd64 信封用公钥验签" node "$P/workstation/channel/envelope.mjs" verify --public-key "$DIST_PUBKEY" --key-id "$key_id" \
  --channel "$DIST_CHANNEL" "$(dryval "$W/bundle/amd64/manifest-$VERSION.json" echo "$W/bundle/amd64/manifest-$VERSION.json")"
cases=("m $M_IMAGE_amd64 $M_VERSION")
stage0=$(dryval 2 docker image inspect --format '{{index .Config.Labels "ai.silgrid.polyforge.stage0"}}' "${seedless:-none}" 2> /dev/null || true)
if [[ -n $seedless && ${stage0:-1} -ge 2 ]]; then cases+=("seedless $seedless -")
else say "注意：还没有无种子镜像（${seedless:-无}，stage0 ${stage0:-?}）：只冒烟 M 镜像"; fi
run rm -rf "$W/smoke-bundle"
run mkdir -p "$W/smoke-bundle"
failed=0
for c in "${cases[@]}"; do
  read -r name image seed <<< "$c"
  extra=() label=$name
  [[ $seed == - ]] || extra=(--seed-version "$seed")
  cmd=(flock "$HEAVY_LOCK" python3 -I "$LIB/smoke/msmoke.py" channel-upgrade \
      --work "$W/smoke-bundle/$name" --prefix "${PFX}sb-$name" --platform linux/amd64 --image "$image" \
      --release "$W/bundle/amd64" --public-key "$DIST_PUBKEY" --key-id "$key_id" --channel "$DIST_CHANNEL" \
      --version "$VERSION" "${extra[@]}")
  if [[ $seed != - && $REHEARSAL == 1 ]]; then
    label='m（演练：种子已用一次性钥重签）'
    if run_from "$DIST_KEY" "$L/smoke-bundle-$name.log" "${cmd[@]}" --resign-seed --source "$P"; then rc=0; else rc=$?; fi
  elif run_to "$L/smoke-bundle-$name.log" "${cmd[@]}"; then rc=0; else rc=$?; fi
  dry || printf '%-9s %s %s %s\n' "$label" "$image" "$rc" "$(grep -E '^RESULT ' "$L/smoke-bundle-$name.log" || echo '（无 RESULT 行）')"
  (( rc == 0 )) || failed=1
done
(( failed == 0 )) || die 'smoke-bundle 有失败项'
