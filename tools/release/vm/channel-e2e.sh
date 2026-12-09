#!/usr/bin/env bash
# channel-e2e.sh [WORK_DIR]: the S1 proof on the real VM, channel `test` only, dummy artifacts signed by a throwaway
# Ed25519 key made here (never the bundle key). Every step is a real release step (lib/steps/*.sh) or a forced
# command of the publishing account; nothing touches release/rc/dev, the site or Caddy.
#   v1 stage → rehearse → publish-vm → HTTPS download + sha256 → overwrite attempt refused (stage and VM) →
#   v2..v6 → prune-vm (5 kept) → revert --snapshot to the state before v6 (VM and mirror) → rc.1 published over the
#   dev builds (SemVer: dev.N < rc.N, the beta's version shape) → ledger only grew →
#   purge-test (VM and mirror; the ledger keeps every row) → final status.
# WORK_DIR (default scratch/sessions/<UTC>-d26A-channel-e2e-<hex>): keys/ (the private key is deleted at exit), w<N>/ (each release's W), e2e.log,
# summary.tsv (step, expected rc, rc), vm-final.json. Exit 0 = every step as expected.
# The bash -c snippets read their own $1.. at run time: single quotes are meant.
# shellcheck disable=SC2016
set -uo pipefail
# shellcheck source=../lib/common.sh
. "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")/../lib/common.sh"
[[ $- != *x* ]] || die '不要在 xtrace 下运行'
E=${1:-$SESSIONS/$(date -u +%Y%m%dT%H%M%SZ)-d26A-channel-e2e-$(od -An -N2 -tx1 /dev/urandom | tr -d ' \n')}
mkdir -p "$E/keys"
chmod 700 "$E/keys"
exec > >(tee -a "$E/e2e.log") 2>&1
printf '# step\twant\trc\n' > "$E/summary.tsv"
bad=0
step() {   # step NAME WANT CMD...: run CMD, record its rc, count a mismatch
  local name=$1 want=$2 rc
  shift 2
  say "== $name"
  "$@"
  rc=$?
  printf '%s\t%s\t%s\n' "$name" "$want" "$rc" >> "$E/summary.tsv"
  if [[ $rc != "$want" ]]; then say "!! $name：要 rc=$want 得 $rc"; bad=$((bad + 1)); return 1; fi
}
to_file() { local f=$1; shift; "$@" > "$f"; }   # to_file FILE CMD...: CMD's stdout into FILE
abort_if_bad() { (( bad == 0 )) || { say "e2e 中止（$bad 个步骤不符），见 $E/summary.tsv"; exit 1; }; }

trap 'rm -f "$E/keys/test-private.pem"' EXIT   # the throwaway private key does not outlive the run
openssl genpkey -algorithm ed25519 -out "$E/keys/test-private.pem" 2> /dev/null
openssl pkey -in "$E/keys/test-private.pem" -pubout -out "$E/keys/test-public.pem" 2> /dev/null
export DIST_CHANNEL=test DIST_KEY_NAME=test DIST_KEY=$E/keys/test-private.pem DIST_PUBKEY=$E/keys/test-public.pem
export ENVELOPE_MJS=$APPS/workstation/channel/envelope.mjs DRY=0
seed=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
base=0.0.$(date +%s)
say "work $E；版本 $base-dev.1..6、$base-rc.1；测试公钥 $(node "$ENVELOPE_MJS" key-id --name test --public-key "$DIST_PUBKEY")"

release() { release_as "$base-dev.$1" "w$1" "${@:2}"; }   # release N STEP...: version base-dev.N in W=E/wN
release_as() {   # release_as VERSION DIR STEP...: the given steps for VERSION in W=E/DIR
  local s
  export VERSION=$1 W=$E/$2 L=$E/$2/logs
  shift 2
  mkdir -p "$L"
  [[ -f $W/channel-input/items.json ]] || bash "$VM_KIT/lib/dummy-items.sh" "$W/channel-input" test "$VERSION" "$seed" || return 1
  for s in "$@"; do bash "$LIB/steps/$s.sh" || return $?; done
}
https_version() {   # https_version SERIES: the verified version DL_ORIGIN serves as channels/test/SERIES/manifest.json
  curl --http1.1 -fsS --max-time 30 -o "$E/m.json" "$DL_ORIGIN/channels/test/$1/manifest.json" &&
    node "$ENVELOPE_MJS" verify --public-key "$DIST_PUBKEY" --channel test "$E/m.json" | jq -r .version
}
https_download() {   # https_download N: the v<N> mac zip over HTTPS has the staged sha256
  local rel want got
  rel=$(jq -r '.files | keys[] | select(endswith(".zip"))' "$E/w$1/channel/plan.json")
  want=$(jq -r --arg r "$rel" '.files[$r].sha256' "$E/w$1/channel/plan.json")
  got=$(curl --http1.1 -fsS --max-time 60 "$DL_ORIGIN/${rel#dl/}" | sha256sum | cut -d ' ' -f1)
  say "GET $DL_ORIGIN/${rel#dl/} sha256 $got（应为 $want）"
  [[ $got == "$want" ]]
}

step 'VM 发布前状态' 0 to_file "$E/vm-initial.json" pub_ssh status --json --verify
pub_ssh ledger > "$E/ledger-0.tsv"
step 'v1：stage' 0 release 1 stage
step 'v1：rehearse' 0 release 1 rehearse
step 'v1：publish-vm' 0 release 1 publish-vm
abort_if_bad
step 'v1：经 https://dl 下载并核对 sha256' 0 https_download 1
step 'v1：https 上 mac 指针验签且是 v1' 0 test "$(https_version mac)" = "$base-dev.1"

# Overwrite attempts. stage refuses (the mirror knows the name); the VM refuses an upload that bypasses stage.
step '覆盖：stage 同号重发被拒' 1 bash -c 'export VERSION=$1 W=$2 L=$2/logs; mkdir -p "$L"; cp -a "$3" "$W/"; bash "$4"' _ \
  "$base-dev.1" "$E/w1-again" "$E/w1/channel-input" "$LIB/steps/stage.sh"
evil=$(date -u +%Y%m%dT%H%M%SZ)-test-overwrite
zip=$(jq -r '.files | keys[] | select(endswith(".zip"))' "$E/w1/channel/plan.json")
mkdir -p "$E/evil/files/$(dirname "$zip")"
printf 'other bytes under a published name' > "$E/evil/files/$zip"
jq -n --arg r "$evil" --arg v "$base-dev.2" --arg p "$zip" --arg s "$(sha256sum < "$E/evil/files/$zip" | cut -d ' ' -f1)" \
  --argjson n "$(stat -c %s "$E/evil/files/$zip")" '{schema:1, run:$r, channel:"test", version:$v, items:[{path:$p, sha256:$s, size:$n}]}' \
  > "$E/evil/PROMOTE.json"
step '覆盖：恶意上传 rsync 到 incoming' 0 pub_rsync "$E/evil" "$evil"
step '覆盖：VM promote --dry-run 拒绝' 1 pub_ssh promote "$evil" --dry-run
step '覆盖：VM promote --confirm 拒绝' 1 pub_ssh promote "$evil" --confirm "$base-dev.2"
step '覆盖：线上 zip 仍是原字节' 0 https_download 1
step '覆盖：drop-incoming' 0 pub_ssh drop-incoming "$evil"
abort_if_bad

for n in 2 3 4 5 6; do
  step "v$n：stage → rehearse → publish-vm" 0 release "$n" stage rehearse publish-vm
done
abort_if_bad
step 'v6：https 上 bundle/amd64 是 v6' 0 test "$(https_version bundle/amd64)" = "$base-dev.6"
step 'prune-vm：6 版保留 5' 0 release 6 prune-vm
pub_ssh status --json > "$E/vm-after-prune.json"
step 'prune 后 VM 上 mac 清单正好 5 个（v2..v6）' 0 test "$(jq -r '.channels.test.files | keys[] | select(test("/mac/manifest-"))' "$E/vm-after-prune.json" | wc -l)" = 5
step 'prune 后 v1 的 zip 在 https 上 404' 0 test "$(curl --http1.1 -s -o /dev/null -w '%{http_code}' "$DL_ORIGIN/${zip#dl/}")" = 404
step 'prune 后 v2 的 zip 仍可下载' 0 https_download 2
abort_if_bad

# Revert: back to the state before v6 (the snapshot publish-vm kept), on the VM and in the mirror.
snap=$MIRROR/snapshots/$(cat "$E/w6/channel/run").json
snap_sha=$(sha256sum < "$snap" | cut -d ' ' -f1)
step 'revert：VM 回到 v6 之前' 0 pub_ssh revert test --snapshot - --confirm "$snap_sha" < "$snap"
step 'revert：镜像目录同样回退' 0 pfc_at "$MIRROR_ROOT" revert test --snapshot - --confirm "$snap_sha" < "$snap"
step 'revert：https 上 mac 是 v5' 0 test "$(https_version mac)" = "$base-dev.5"
step 'revert：https 上 bundle/amd64 是 v5' 0 test "$(https_version bundle/amd64)" = "$base-dev.5"
pub_ssh status --json --verify > "$E/vm-after-revert.json"
pfc_at "$MIRROR_ROOT" status --json --verify > "$E/mirror-after-revert.json"
step 'revert：VM 与镜像目录一致' 0 test "$(channel_view "$E/vm-after-revert.json" test)" = "$(channel_view "$E/mirror-after-revert.json" test)"
abort_if_bad

# An rc after the dev builds (the rc milestones ship as X.Y.Z-rc.N): stage, the VM's pf-channel and the hosts take it as newer
# than every X.Y.Z-dev.N by SemVer precedence, so it goes live over v5 (and over v6, whose files are still there).
step 'rc.1：stage → rehearse → publish-vm（rc 排在全部 dev 之后）' 0 release_as "$base-rc.1" wrc1 stage rehearse publish-vm
step 'rc.1：https 上 mac 是 rc.1' 0 test "$(https_version mac)" = "$base-rc.1"
step 'rc.1：https 上 bundle/amd64 是 rc.1' 0 test "$(https_version bundle/amd64)" = "$base-rc.1"

pub_ssh ledger > "$E/ledger-1.tsv"
step 'ledger：发布前的内容原样是现在的前缀，且更长' 0 bash -c 'head -c "$(wc -c < "$1")" "$2" | cmp - "$1" && (( $(wc -c < "$2") > $(wc -c < "$1") ))' _ "$E/ledger-0.tsv" "$E/ledger-1.tsv"
step 'ledger：VM 上是 append-only（chattr +a）' 0 test "$(jq -r .ledger.append_only "$E/vm-after-revert.json")" = true
abort_if_bad

# Clean up channels/test (plan: content goes, the ledger stays).
step '清理：VM purge-test' 0 pub_ssh purge-test --confirm test
step '清理：镜像目录 purge-test' 0 pfc_at "$MIRROR_ROOT" purge-test --confirm test
rm -f "$MIRROR"/snapshots/*-test-*.json
pub_ssh ledger > "$E/ledger-final.tsv"
step '清理后：ledger 仍只增不改' 0 bash -c 'head -c "$(wc -c < "$1")" "$2" | cmp - "$1"' _ "$E/ledger-1.tsv" "$E/ledger-final.tsv"
step '清理后：channels/test/index.json 404' 0 test "$(curl --http1.1 -s -o /dev/null -w '%{http_code}' "$DL_ORIGIN/channels/test/index.json")" = 404
pub_ssh status --json --verify > "$E/vm-final.json"
step '清理后：VM 没有 test 频道、incoming 为空' 0 test "$(jq -c '[.channels.test, .incoming]' "$E/vm-final.json")" = '[null,[]]'
say "VM 最终：$(jq -c '{channels: (.channels | keys), site: (.site | keys), incoming, ledger, disk_used_pct, lock}' "$E/vm-final.json")"
say "结果：$(awk -F '\t' 'NR > 1 && $2 == $3' "$E/summary.tsv" | wc -l) 步符合，$bad 步不符；$E/summary.tsv"
(( bad == 0 ))
