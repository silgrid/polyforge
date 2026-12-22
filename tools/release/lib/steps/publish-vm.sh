#!/usr/bin/env bash
# publish-vm: W/channel/upload onto the VM (plan-distribution v1 §4.2, v2 §4.4).
#  1. VM `status --json --verify` → W/channel/vm-before.json (the verified restore point); the VM's helpers are the kit's
#     (sha256), no lock, ledger append-only, disk below DIST_MAX_DISK_PCT (85 %) and at least 2 × the upload + 1 GiB
#     free (common.sh vm_room); the VM's channel equals the mirror's (no out-of-band change).
#  2. rsync the upload into incoming/<run>/ (rrsync -wo).
#  3. promote --dry-run must cover the paths and bytes the rehearsal did (a resume skips some); promote --confirm VERSION.
#     exit 1 = refused, nothing changed → this step fails; any other failure → revert to vm-before.json, exit 10.
#  4. Over public HTTPS (DL_ORIGIN): every new pointer is byte-identical to the stage and verifies with DIST_PUBKEY;
#     every home page file (SITE_ORIGIN) is byte-identical to the stage, every one it removed (plan site.remove)
#     answers 404; every new file downloads with its sha256;
#     every new pointer of a series with a stable URL (LATEST: mac, android, linux-client/linux-amd64) has its
#     …/<series>/latest answering 302 to exactly the file that pointer's signed payload names (common.sh latest_alias).
#     A failure reverts to vm-before.json, exit 10 (as deploy.sh's rollback).
#  5. The mirror promotes the same upload; VM and mirror must then agree; vm-before.json is kept as
#     mirror/snapshots/<run>.json (a later `revert --snapshot` target); incoming/<run> is dropped on both;
#     a dev-publish that published the AIHub series creates the annotated tag vVERSION locally (never pushed);
#     W/channel/published (the run and plan.json's sha256) makes a rerun stop at once.
# Resuming is safe: identical bytes are skipped by pf-channel.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_channel_context
ENVELOPE_MJS=${ENVELOPE_MJS:-$( [[ ${MODE:-} == dev-publish ]] && echo "$LIB/envelope.mjs" || echo "$W/source/tools/release/lib/envelope.mjs")}
run_name=$(dryval '<run>' cat "$CW/run")
ch=$DIST_CHANNEL

if dry; then
  run pub_ssh status --json --verify
  note "核对 VM 的 pf-channel / pf-channel-ssh 与 $VM_KIT/files 的 sha256 相同、无锁、ledger 只追加、磁盘 < 85% 且剩余 ≥ 2×上传量＋1 GiB、VM 与镜像目录的 $ch 一致"
  run pub_rsync "$CW/upload" "$run_name"
  run pub_ssh promote "$run_name" --dry-run
  run pub_ssh promote "$run_name" --confirm "$VERSION"
  note "公网 HTTPS 后检查：$DL_ORIGIN 上每个新指针与 stage 逐字节相同并验签、mac/android/linux-client 的 …/latest 302 到该指针的文件、每个新文件 sha256 相符；失败即 revert --snapshot，exit 10"
  run pfc_at "$MIRROR_ROOT" promote "$run_name" --confirm "$VERSION"
  [[ ${MODE:-} != dev-publish ]] || note "dev-publish 含 AIHub 系列时，promote 成功后在 $REPO 本地创建 annotated tag v$VERSION（不推送）"
  exit 0
fi

tag_commit=''
if [[ ${MODE:-} == dev-publish && $ch == dev ]] && dev_publish_aihub "$CW/plan.json"; then
  tag_commit=$(release_head) || die '读不到发布提交'
  why=$(dev_tag_check "$REPO" "$tag_commit" "v$VERSION" 2>&1) || die "$why（拒绝发布）"
fi

published="$run_name $(sha256sum < "$CW/plan.json" | cut -d ' ' -f1)"
if [[ -f $CW/published && $(cat "$CW/published") == "$published" ]]; then
  [[ -z $tag_commit ]] || dev_release_tag "$REPO" "$tag_commit" "v$VERSION" || die "打 tag v$VERSION 失败"
  say "本次已发布（$CW/published）"
  exit 0
fi

revert_vm() {   # back to vm-before.json; exit 10 when the pointers are back, 1 when not
  local why=$1 snap_sha
  say "!! $why → 回退到 vm-before.json"
  snap_sha=$(sha256sum "$CW/vm-before.json" | cut -d ' ' -f1)
  pub_ssh revert "$ch" --snapshot - --confirm "$snap_sha" < "$CW/vm-before.json" > "$CW/vm-revert.json" || true
  pub_ssh status --json --verify > "$CW/vm-reverted.json" || die '回退后取不到 VM 状态：需要人工处理'
  [[ $(channel_view "$CW/vm-reverted.json" "$ch" | jq -S .pointers) == "$(channel_view "$CW/vm-before.json" "$ch" | jq -S .pointers)" ]] ||
    die '回退后指针仍与发布前不同：需要人工处理（vm-revert.json、vm-reverted.json）'
  # The mirror records the same history: the run's immutable files stay (as on the VM), the pointers go back.
  mkdir -p "$MIRROR_ROOT/incoming"
  rm -rf "$MIRROR_ROOT/incoming/$run_name"
  cp -a "$CW/upload" "$MIRROR_ROOT/incoming/$run_name"
  if pfc_at "$MIRROR_ROOT" promote "$run_name" --confirm "$VERSION" > "$CW/mirror-promote.json" &&
     pfc_at "$MIRROR_ROOT" revert "$ch" --snapshot - --confirm "$snap_sha" < "$CW/vm-before.json" > "$CW/mirror-revert.json"; then
    pfc_at "$MIRROR_ROOT" status --json --verify > "$CW/mirror-reverted.json"
    [[ $(channel_view "$CW/vm-reverted.json" "$ch") == "$(channel_view "$CW/mirror-reverted.json" "$ch")" ]] ||
      say '注意：VM 只放了本次的一部分文件（promote 中途失败）；从 publish-vm 续跑本次即可补齐'
  else
    say '注意：镜像目录没能同步本次的回退，从 publish-vm 续跑本次即可'
  fi
  pfc_at "$MIRROR_ROOT" drop-incoming "$run_name" > /dev/null || true
  say '已回退：VM 的指针回到发布前（新上传的不可变文件留在原处，续跑时字节相同即跳过）'
  exit 10
}

# 1. before
pub_ssh status --json --verify > "$CW/vm-before.json" || die '取不到 VM 状态'
pfc_at "$MIRROR_ROOT" status --json --verify > "$CW/mirror-before.json"
helpers=$(vm_helpers_current "$CW/vm-before.json" 2>&1) || die "$helpers"
[[ $(jq -r .lock "$CW/vm-before.json") == free ]] || die 'VM 上 pf-channel 锁被占用'
[[ $(jq -r .ledger.append_only "$CW/vm-before.json") == true ]] || die 'VM 的 ledger.tsv 不是 append-only（chattr +a）'
(( $(jq -r .disk_used_pct "$CW/vm-before.json") < DIST_MAX_DISK_PCT )) || die "VM 磁盘已用 ≥ $DIST_MAX_DISK_PCT%"
room=$(vm_room "$CW/vm-before.json" "$CW/upload" 2>&1) || die "VM 容量不够：$room"
[[ -z $(status_problems "$CW/vm-before.json" "$ch") ]] || die "VM 上有字节与 ledger 不符或未登记的文件：$(status_problems "$CW/vm-before.json" "$ch" | head -5)"
if [[ $(channel_view_resume "$CW/vm-before.json" "$ch" "$CW/plan.json") != "$(channel_view_resume "$CW/mirror-before.json" "$ch" "$CW/plan.json")" ]]; then
  diff <(channel_view_resume "$CW/mirror-before.json" "$ch" "$CW/plan.json") <(channel_view_resume "$CW/vm-before.json" "$ch" "$CW/plan.json") | head -20 || true
  die "VM 的 $ch 与镜像目录不一致（带外改动？）"
fi
say "发布前：VM 与镜像目录一致（$(channel_view "$CW/vm-before.json" "$ch" | jq '.pointers | length') 个指针，$(channel_view "$CW/vm-before.json" "$ch" | jq '.files | length') 个文件）"

# 2. upload
pub_rsync "$CW/upload" "$run_name" || die 'rsync 上传失败（可续跑）'

# 3. promote
pub_ssh promote "$run_name" --dry-run > "$CW/vm-promote-dry.json" || die 'VM promote --dry-run 被拒（什么都没改）'
if [[ -f $CW/rehearse/promote-dry.json ]]; then
  [[ $(jq -S '[.actions[] | [.path, .sha256]]' "$CW/vm-promote-dry.json") == "$(jq -S '[.actions[] | [.path, .sha256]]' "$CW/rehearse/promote-dry.json")" ]] ||
    die 'VM 的 promote 计划与 rehearse 不同'
fi
set +e
pub_ssh promote "$run_name" --confirm "$VERSION" > "$CW/vm-promote.json" 2> "$CW/vm-promote.err"
rc=$?
set -e
cat "$CW/vm-promote.err" >&2
case $rc in
  0) jq -r '.actions[] | "\(.action)\t\(.path)"' "$CW/vm-promote.json" ;;
  1) die 'VM promote 被拒（什么都没改）' ;;
  *) revert_vm "VM promote 失败 rc=$rc" ;;
esac

# 4. public HTTPS post-check
post=$CW/post
rm -rf "$post"
mkdir -p "$post"
post_check() {
  local rel url alias got n=0
  for rel in $(jq -r '.pointers | keys[]' "$CW/plan.json"); do
    [[ $rel == dl/* ]] || continue
    url=$DL_ORIGIN/${rel#dl/}
    curl --http1.1 -fsS --max-time 30 -o "$post/p$n" "$url" || { echo "取不到 $url"; return 1; }
    cmp -s "$post/p$n" "$CW/upload/files/$rel" || { echo "$url 与 stage 不同"; return 1; }
    node "$ENVELOPE_MJS" verify --public-key "$DIST_PUBKEY" --channel "$ch" "$post/p$n" > /dev/null || { echo "$url 验签失败"; return 1; }
    printf 'pointer ok  %s\n' "$url"
    # LATEST: pf-channel rewrote the alias at promote from this pointer; the public answer must follow it.
    alias=$(latest_alias "$rel" "$(jq -r .payload "$post/p$n" | base64 -d | jq -r .file)") || { echo "$rel 的 payload file 不合规"; return 1; }
    if [[ -n $alias ]]; then
      got=$(curl --http1.1 -sS --max-time 30 -o /dev/null -w '%{http_code} %{redirect_url}' "${alias%% *}") || { echo "取不到 ${alias%% *}"; return 1; }
      [[ $got == "302 ${alias#* }" ]] || { echo "${alias%% *} 答 '$got'，应为 302 ${alias#* }"; return 1; }
      printf 'latest ok   %s → %s\n' "${alias%% *}" "${alias#* }"
    fi
    n=$((n + 1))
  done
  # Home page files (replaced last, plan v2 §4.4) over SITE_ORIGIN, byte-identical to the stage.
  for rel in $(jq -r '.pointers | keys[] | select(startswith("site/"))' "$CW/plan.json"); do
    url=$SITE_ORIGIN/${rel#site/}
    curl --http1.1 -fsS --max-time 30 -o "$post/s" "$url" || { echo "取不到 $url"; return 1; }
    cmp -s "$post/s" "$CW/upload/files/$rel" || { echo "$url 与 stage 不同"; return 1; }
    printf 'site ok     %s %s\n' "$url" "$(jq -r --arg r "$rel" '.pointers[$r]' "$CW/plan.json")"
  done
  # Home page files this run removed (b8): gone over SITE_ORIGIN too.
  for rel in $(jq -r '.site.remove // [] | .[]' "$CW/plan.json"); do
    url=$SITE_ORIGIN/$rel
    code=$(curl --http1.1 -sS --max-time 30 -o /dev/null -w '%{http_code}' "$url") || { echo "取不到 $url"; return 1; }
    [[ $code == 404 ]] || { echo "$url 删除后答 $code，应为 404"; return 1; }
    printf 'site gone   %s\n' "$url"
  done
  for rel in $(jq -r '.files | keys[]' "$CW/plan.json"); do
    url=$DL_ORIGIN/${rel#dl/}
    curl --http1.1 -fsS --max-time 600 -o "$post/f" "$url" || { echo "取不到 $url"; return 1; }
    [[ $(sha256sum "$post/f" | cut -d ' ' -f1) == "$(jq -r --arg r "$rel" '.files[$r].sha256' "$CW/plan.json")" ]] || { echo "$url sha256 不符"; return 1; }
    printf 'file ok     %s %s\n' "$url" "$(jq -r --arg r "$rel" '.files[$r].sha256' "$CW/plan.json")"
  done
  rm -f "$post"/*
}
post_check > "$CW/post-check.txt" 2>&1 || { cat "$CW/post-check.txt"; revert_vm '公网后检查失败'; }
cat "$CW/post-check.txt"

# 5. mirror
rm -rf "$MIRROR_ROOT/incoming/$run_name"
mkdir -p "$MIRROR_ROOT/incoming" "$MIRROR/snapshots"
cp -a "$CW/upload" "$MIRROR_ROOT/incoming/$run_name"
pfc_at "$MIRROR_ROOT" promote "$run_name" --confirm "$VERSION" > "$CW/mirror-promote.json" ||
  die '镜像目录 promote 失败：VM 已发布；修好后从 publish-vm 续跑（VM 侧字节相同会跳过）'
cp "$CW/vm-before.json" "$MIRROR/snapshots/$run_name.json"
pub_ssh status --json --verify > "$CW/vm-after.json"
pfc_at "$MIRROR_ROOT" status --json --verify > "$CW/mirror-after.json"
[[ $(channel_view "$CW/vm-after.json" "$ch") == "$(channel_view "$CW/mirror-after.json" "$ch")" ]] || die '发布后 VM 与镜像目录不一致'
pub_ssh drop-incoming "$run_name" > /dev/null
pfc_at "$MIRROR_ROOT" drop-incoming "$run_name" > /dev/null
if [[ -n $tag_commit ]]; then
  dev_release_tag "$REPO" "$tag_commit" "v$VERSION" || die "打 tag v$VERSION 失败"
  say "已打 annotated tag v$VERSION（$tag_commit；本地创建，未推送）"
fi
say "已发布 $ch $VERSION（run $run_name）；VM 与镜像目录一致；快照 $MIRROR/snapshots/$run_name.json"
printf '%s\n' "$published" > "$CW/published"
