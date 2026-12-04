#!/usr/bin/env bash
# prune-vm: plan-distribution v2 §4.3 on the VM and the mirror.
#  1. VM and mirror `prune <ch> --dry-run`: the same deletion list (same sha256).
#  2. stage.mjs retain on the mirror (an independent implementation of the retained set): the deletion list must not
#     intersect it.
#  3. VM `prune <ch> --confirm <sha256>`, then the mirror with the same sha256; VM and mirror agree afterwards; every
#     deleted path answers 404 over HTTPS and every live pointer 200.
# An empty deletion list changes nothing.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_channel_context
ch=$DIST_CHANNEL
if dry; then
  run pub_ssh prune "$ch" --dry-run
  run pfc_at "$MIRROR/root" prune "$ch" --dry-run
  run node "$STAGE_MJS" retain --root "$MIRROR/root" --channel "$ch"
  note '两份删除清单相同、与保留集合不相交，才执行：'
  run pub_ssh prune "$ch" --confirm '<清单 sha256>'
  run pfc_at "$MIRROR/root" prune "$ch" --confirm '<清单 sha256>'
  exit 0
fi
mkdir -p "$CW"
pub_ssh prune "$ch" --dry-run > "$CW/vm-prune-dry.json" || die 'VM prune --dry-run 失败'
pfc_at "$MIRROR/root" prune "$ch" --dry-run > "$CW/mirror-prune-dry.json"
node "$STAGE_MJS" retain --root "$MIRROR/root" --channel "$ch" > "$CW/retain.json"
[[ $(jq -c '[.delete, .sha256]' "$CW/vm-prune-dry.json") == "$(jq -c '[.delete, .sha256]' "$CW/mirror-prune-dry.json")" ]] ||
  die 'VM 与镜像目录的删除清单不同'
overlap=$(jq -n --slurpfile d "$CW/vm-prune-dry.json" --slurpfile k "$CW/retain.json" '[$d[0].delete[] | select(. as $x | $k[0].keep | index($x))]')
[[ $overlap == '[]' ]] || die "删除清单碰到保留集合：$overlap"
[[ $(jq -S .retained "$CW/vm-prune-dry.json") == "$(jq -S .retained "$CW/retain.json")" ]] || die 'pf-channel 与 stage.mjs 算出的保留版本不同'
sha=$(jq -r .sha256 "$CW/vm-prune-dry.json")
count=$(jq '.delete | length' "$CW/vm-prune-dry.json")
jq -r '.retained | to_entries[] | "保留 \(.key): \(.value | join(" "))"' "$CW/retain.json"
if (( count == 0 )); then say '没有要修剪的文件'; exit 0; fi
jq -r '.delete[] | "删除 \(.)"' "$CW/vm-prune-dry.json"
pub_ssh prune "$ch" --confirm "$sha" > "$CW/vm-prune.json" || die 'VM prune 失败（见 vm-prune.json；可从 prune-vm 续跑）'
pfc_at "$MIRROR/root" prune "$ch" --confirm "$sha" > "$CW/mirror-prune.json" || die '镜像目录 prune 失败'
pub_ssh status --json --verify > "$CW/vm-after-prune.json"
pfc_at "$MIRROR/root" status --json --verify > "$CW/mirror-after-prune.json"
[[ $(channel_view "$CW/vm-after-prune.json" "$ch") == "$(channel_view "$CW/mirror-after-prune.json" "$ch")" ]] || die '修剪后 VM 与镜像目录不一致'
for rel in $(jq -r '.delete[]' "$CW/vm-prune-dry.json"); do
  code=$(curl --http1.1 -s -o /dev/null -w '%{http_code}' --max-time 30 "$DL_ORIGIN/${rel#dl/}")
  [[ $code == 404 ]] || die "$DL_ORIGIN/${rel#dl/} 修剪后返回 $code"
done
for rel in $(channel_view "$CW/vm-after-prune.json" "$ch" | jq -r '.pointers | keys[]'); do
  code=$(curl --http1.1 -s -o /dev/null -w '%{http_code}' --max-time 30 "$DL_ORIGIN/${rel#dl/}")
  [[ $code == 200 ]] || die "$DL_ORIGIN/${rel#dl/} 返回 $code"
done
say "已修剪 $count 个文件（清单 sha256 $sha）；VM 与镜像目录一致；已删路径 404、上线指针 200"
