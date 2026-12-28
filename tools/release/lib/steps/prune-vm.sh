#!/usr/bin/env bash
# prune-vm: `prune` on the VM and the mirror. The VM may list only what the mirror lists (less when an earlier attempt pruned it
# already). The mirror's list must not touch the retained set stage.mjs computes independently, and the VM must retain the same
# versions. Each confirms its own list's sha256. Afterwards every path of the mirror's list answers 404 and every live pointer 200.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_channel_context
ch=$DIST_CHANNEL
if dry; then
  run pub_ssh prune "$ch" --dry-run
  run pfc_at "$MIRROR_ROOT" prune "$ch" --dry-run
  run node "$STAGE_MJS" retain --root "$MIRROR_ROOT" --channel "$ch"
  note 'VM 的删除清单不超出镜像目录的、后者与保留集合不相交，才各按自己的清单执行：'
  run pub_ssh prune "$ch" --confirm '<清单 sha256>'
  run pfc_at "$MIRROR_ROOT" prune "$ch" --confirm '<清单 sha256>'
  exit 0
fi
mkdir -p "$CW"
pub_ssh prune "$ch" --dry-run > "$CW/vm-prune-dry.json" || die 'VM prune --dry-run 失败'
pfc_at "$MIRROR_ROOT" prune "$ch" --dry-run > "$CW/mirror-prune-dry.json"
node "$STAGE_MJS" retain --root "$MIRROR_ROOT" --channel "$ch" > "$CW/retain.json"
extra=$(jq -c --slurpfile m "$CW/mirror-prune-dry.json" '.delete - $m[0].delete' "$CW/vm-prune-dry.json")
[[ $extra == '[]' ]] || die "VM 要删镜像目录清单里没有的文件：$extra"
overlap=$(jq -n --slurpfile d "$CW/mirror-prune-dry.json" --slurpfile k "$CW/retain.json" '[$d[0].delete[] | select(. as $x | $k[0].keep | index($x))]')
[[ $overlap == '[]' ]] || die "删除清单碰到保留集合：$overlap"
[[ $(jq -S .retained "$CW/vm-prune-dry.json") == "$(jq -S .retained "$CW/retain.json")" ]] || die 'VM 与 stage.mjs 算出的保留版本不同'
sha=$(jq -r .sha256 "$CW/mirror-prune-dry.json")
count=$(jq '.delete | length' "$CW/mirror-prune-dry.json")
jq -r '.retained | to_entries[] | "保留 \(.key): \(.value | join(" "))"' "$CW/retain.json"
if (( count == 0 )); then say '没有要修剪的文件'; exit 0; fi
jq -r '.delete[] | "删除 \(.)"' "$CW/mirror-prune-dry.json"
if [[ $(jq '.delete | length' "$CW/vm-prune-dry.json") == 0 ]]; then say '续跑：VM 已修剪过，只修剪镜像目录'
else
  pub_ssh prune "$ch" --confirm "$(jq -r .sha256 "$CW/vm-prune-dry.json")" > "$CW/vm-prune.json" ||
    die 'VM prune 失败（见 vm-prune.json；可从 prune-vm 续跑）'
fi
pfc_at "$MIRROR_ROOT" prune "$ch" --confirm "$sha" > "$CW/mirror-prune.json" || die '镜像目录 prune 失败'
pub_ssh status --json --verify > "$CW/vm-after-prune.json"
pfc_at "$MIRROR_ROOT" status --json --verify > "$CW/mirror-after-prune.json"
[[ $(channel_view "$CW/vm-after-prune.json" "$ch") == "$(channel_view "$CW/mirror-after-prune.json" "$ch")" ]] || die '修剪后 VM 与镜像目录不一致'
for rel in $(jq -r '.delete[]' "$CW/mirror-prune-dry.json"); do
  code=$(curl --http1.1 -s -o /dev/null -w '%{http_code}' --max-time 30 "$DL_ORIGIN/${rel#dl/}")
  [[ $code == 404 ]] || die "$DL_ORIGIN/${rel#dl/} 修剪后返回 $code"
done
for rel in $(channel_view "$CW/vm-after-prune.json" "$ch" | jq -r '.pointers | keys[]'); do
  code=$(curl --http1.1 -s -o /dev/null -w '%{http_code}' --max-time 30 "$DL_ORIGIN/${rel#dl/}")
  [[ $code == 200 ]] || die "$DL_ORIGIN/${rel#dl/} 返回 $code"
done
say "已修剪 $count 个文件（清单 sha256 $sha）；VM 与镜像目录一致；已删路径 404、上线指针 200"
