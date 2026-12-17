#!/usr/bin/env bash
# rehearse: the whole publish once more on a throwaway copy of the mirror (W/channel/rehearse/root), with the very
# pf-channel the VM runs (same file, sha256 checked by publish-vm) and the very upload: promote --dry-run and
# --confirm, the live pointers equal the stage's, every envelope verifies with DIST_PUBKEY and every reference resolves,
# prune --dry-run never touches the independently computed retained set, and a revert to the snapshot taken before
# restores every pointer. A local directory, not a container: what can differ on the VM (sshd, rrsync, Caddy, TLS) is
# checked by vm-check.sh and by publish-vm's own HTTPS post-check, while everything that decides what gets published
# runs here byte for byte.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_channel_context
ENVELOPE_MJS=${ENVELOPE_MJS:-$( [[ ${MODE:-} == dev-publish ]] && echo "$LIB/envelope.mjs" || echo "$W/source/tools/release/lib/envelope.mjs")}
RH=$CW/rehearse
root=$RH/root
run_name=$(dryval '<run>' cat "$CW/run")
note "镜像目录 $MIRROR_ROOT 的硬链接副本（探针链接不成——跨文件系统或跨挂载点——则完整复制；ledger.tsv 单独复制：它会被追加）→ $root"
if dry; then
  run pfc_at "$root" promote "$run_name" --confirm "$VERSION"
  run node "$STAGE_MJS" verify-tree --root "$root" --channel "$DIST_CHANNEL" --envelope "$ENVELOPE_MJS" --public-key "$DIST_PUBKEY"
  note '修剪 dry-run 与 stage.mjs retain 不相交；revert --snapshot 回到 promote 前的指针'
  exit 0
fi
rm -rf "$RH"
mkdir -p "$root"
if [[ -d $MIRROR_ROOT ]]; then
  # Hard links when a probe link from the mirror into the run directory works (can_hardlink); else (another
  # filesystem, or another mount of the same one: the release data under the home, the run directory on a bind mount)
  # a full copy. pf-channel never writes a file in place either way (ledger.tsv aside).
  if can_hardlink "$MIRROR_ROOT" "$root"; then say "rehearse：镜像目录硬链接到 $root"; cp -al "$MIRROR_ROOT/." "$root/"
  else say "rehearse：镜像目录链不过来（跨文件系统或跨挂载点），完整复制到 $root"; cp -a --reflink=auto "$MIRROR_ROOT/." "$root/"; fi
  rm -rf "$root/incoming"
  if [[ -f $MIRROR_ROOT/ledger.tsv ]]; then rm -f "$root/ledger.tsv"; cp "$MIRROR_ROOT/ledger.tsv" "$root/ledger.tsv"; fi
fi
mkdir -p "$root/incoming"
cp -a "$CW/upload" "$root/incoming/$run_name"
pfc_at "$root" status --json > "$RH/before.json"

pfc_at "$root" promote "$run_name" --dry-run > "$RH/promote-dry.json" || die "rehearse：promote --dry-run 被拒（见上）"
pfc_at "$root" promote "$run_name" --confirm "$VERSION" > "$RH/promote.json" || die 'rehearse：promote 失败'
jq -r '.actions[] | "\(.action)\t\(.path)"' "$RH/promote.json"
pfc_at "$root" status --json --verify > "$RH/after.json"
[[ -z $(status_problems "$RH/after.json" "$DIST_CHANNEL") ]] || die "rehearse：promote 后有不一致的文件：$(status_problems "$RH/after.json" "$DIST_CHANNEL")"
want=$(jq -S --arg c "dl/channels/$DIST_CHANNEL/" '.pointers | with_entries(select(.key | startswith($c)))' "$CW/plan.json")
got=$(jq -S --arg c "$DIST_CHANNEL" --argjson w "$want" '.channels[$c].pointers | map_values(.sha256) | with_entries(select(.key as $k | $w | has($k)))' "$RH/after.json")
[[ $want == "$got" ]] || die "rehearse：promote 后的指针与 stage 不同"
# Channel files are in .channels[c].files, public keys (dl/keys/*.pem) in .keys, home page files in .site.
for f in $(jq -r '.files | keys[]' "$CW/plan.json"); do
  [[ $(jq -r --arg f "$f" --arg c "$DIST_CHANNEL" 'if ($f | startswith("dl/keys/")) then .keys[$f] else .channels[$c].files[$f].sha256 end' "$RH/after.json") == "$(jq -r --arg f "$f" '.files[$f].sha256' "$CW/plan.json")" ]] ||
    die "rehearse：$f 不在或字节不同"
done
for f in $(jq -r '.pointers | keys[] | select(startswith("site/"))' "$CW/plan.json"); do
  [[ $(jq -r --arg f "$f" '.site[$f]' "$RH/after.json") == "$(jq -r --arg f "$f" '.pointers[$f]' "$CW/plan.json")" ]] ||
    die "rehearse：$f 不在或字节不同"
done
node "$STAGE_MJS" verify-tree --root "$root" --channel "$DIST_CHANNEL" --envelope "$ENVELOPE_MJS" --public-key "$DIST_PUBKEY" ||
  die 'rehearse：验签或引用失败'

pfc_at "$root" prune "$DIST_CHANNEL" --dry-run > "$RH/prune-dry.json"
node "$STAGE_MJS" retain --root "$root" --channel "$DIST_CHANNEL" > "$RH/retain.json"
overlap=$(jq -n --slurpfile d "$RH/prune-dry.json" --slurpfile k "$RH/retain.json" '[$d[0].delete[] | select(. as $x | $k[0].keep | index($x))]')
[[ $overlap == '[]' ]] || die "rehearse：修剪清单碰到保留集合：$overlap"
say "修剪 dry-run：删 $(jq '.delete | length' "$RH/prune-dry.json") 个，保留集合 $(jq '.keep | length' "$RH/retain.json") 个，不相交"

# The rollback path of this very run: back to the pointers before promote.
before_sha=$(sha256sum "$RH/before.json" | cut -d ' ' -f1)
pfc_at "$root" revert "$DIST_CHANNEL" --snapshot - --confirm "$before_sha" < "$RH/before.json" > "$RH/revert.json" ||
  die 'rehearse：revert 演练失败'
pfc_at "$root" status --json > "$RH/reverted.json"
[[ $(channel_view "$RH/reverted.json" "$DIST_CHANNEL" | jq -S .pointers) == "$(channel_view "$RH/before.json" "$DIST_CHANNEL" | jq -S .pointers)" ]] ||
  die 'rehearse：revert 后指针没有回到 promote 前'
say "revert 演练：$(jq '.changed | length' "$RH/revert.json") 个指针回到 promote 前"
rm -rf "$root"
say 'rehearse 通过'
