#!/usr/bin/env bash
# Refresh the distribution site's developer list: export the key hashes of the developer project's members from the
# public AIHub (GET /api/v1/projects/<project>/key-hashes, admin only) and write them to the VM through its forced
# command pf-dev-hashes (root's developer-list key, PROVISION.md). publish-vm runs it once after every publish to a
# public channel; run it by hand after adding or removing a member or revoking a key. Exit 0 = the VM's list is now
# exactly the export; any failure leaves the VM's list as it was.
# Usage: vm/refresh-dev-list.sh [--dry-run]
# Settings, from the release config (lib/config.sh; values never printed): PF_RELEASE_AIHUB_ORIGIN, PF_RELEASE_AIHUB_ADMIN_KEY
# (the path of a 0600/0400 file holding an admin's api key, sent only as the Authorization header on curl's stdin),
# PF_RELEASE_VM_DEVLIST_KEY (the developer-list ssh key), PF_RELEASE_VM_HOST; DEVLIST_PROJECT (default polyforge).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../lib/config.sh
. "$here/../lib/config.sh"
release_config_load || exit 1
dry=0
case ${1:-} in --dry-run) dry=1 ;; '') ;; *) echo "usage: $0 [--dry-run]" >&2; exit 2 ;; esac
die() { printf '开发者名单刷新失败：%s（VM 上的名单没有变）\n' "$*" >&2; exit 1; }
hub=${PF_RELEASE_AIHUB_ORIGIN:-}
key_file=${PF_RELEASE_AIHUB_ADMIN_KEY:-}
ssh_key=${PF_RELEASE_VM_DEVLIST_KEY:-}
project=${DEVLIST_PROJECT:-polyforge}
[[ -n $hub ]] || die '发布配置缺 PF_RELEASE_AIHUB_ORIGIN（公开 AIHub 的地址）'
[[ -n $key_file ]] || die '发布配置缺 PF_RELEASE_AIHUB_ADMIN_KEY（admin api key 所在文件的路径）'
[[ -n $ssh_key ]] || die '发布配置缺 PF_RELEASE_VM_DEVLIST_KEY（开发者名单 ssh 私钥的路径；vm/provision.sh 生成并装到 VM）'
[[ $project =~ ^[A-Za-z0-9._-]+$ ]] || die "DEVLIST_PROJECT 不是项目名：'$project'"
url=$hub/api/v1/projects/$project/key-hashes
if (( dry )); then
  printf '    $ curl -H @- %s   # Authorization: Bearer <PF_RELEASE_AIHUB_ADMIN_KEY 文件的内容>，经 stdin\n' "$url"
  printf '    $ ssh -i <PF_RELEASE_VM_DEVLIST_KEY> root@%s write < 导出的名单   # 强制命令 pf-dev-hashes\n' "$PF_RELEASE_VM_HOST"
  exit 0
fi
[[ -f $key_file && -r $key_file ]] || die "读不了 PF_RELEASE_AIHUB_ADMIN_KEY 指向的文件"
[[ -z $(find "$key_file" -maxdepth 0 -perm /077) ]] || die "PF_RELEASE_AIHUB_ADMIN_KEY 指向的文件组或其他用户可读写：chmod 600"
[[ -f $ssh_key ]] || die "没有 PF_RELEASE_VM_DEVLIST_KEY 指向的私钥（vm/provision.sh 生成它并把公钥装到 VM）"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
IFS= read -r admin_key < "$key_file" || [[ -n ${admin_key:-} ]] || die 'admin api key 文件是空的'
# The key reaches curl on stdin only: never argv, the environment or a file of this run.
code=$(printf 'Authorization: Bearer %s\n' "$admin_key" |
  curl -sS --max-time 30 -o "$tmp/list" -w '%{http_code}' -H @- "$url") || die "取不到 $url"
unset admin_key
[[ $code == 200 ]] || die "$url 答 HTTP $code：$(head -c 300 "$tmp/list" 2> /dev/null)"
want_sha=$(sha256sum < "$tmp/list" | cut -d ' ' -f1)
want_n=$(wc -l < "$tmp/list" | tr -d ' ')
got=$(ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -i "$ssh_key" \
  "root@$PF_RELEASE_VM_HOST" write < "$tmp/list") || die 'VM 的 pf-dev-hashes 拒绝或失败（上面是它的原因）'
[[ $got == "ok $want_n $want_sha" ]] ||
  { printf '开发者名单刷新失败：VM 答 %q，应为 ok %s %s；用 vm-check 或再跑一次核对\n' "$got" "$want_n" "$want_sha" >&2; exit 1; }
printf '开发者名单已刷新：项目 %s 的 %s 个 key 摘要 → VM /etc/polyforge/site/dev-channel-hashes（sha256 %s）\n' \
  "$project" "$want_n" "${want_sha:0:12}"
