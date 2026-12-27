#!/usr/bin/env bash
# bundle-check: each platform's native tar against its inputs:
#  envelope    verifies with the public key (native-envelope.mjs verify: key id, channel, version, platform, minClient,
#              the tar's sha256 and its .release.json); published = PUBLISHED;
#  tar         unpacked into W/bundle-check/<platform>; .release.json = {version, platform, commit = the frozen commit,
#              minClient}; bin/pf.mjs = W/pf-artifact/<platform>/pf, station/aihub/aihub its aihub (executable),
#              darwin's bin/pf-pty its pf-pty; runtime/ = runtime_dir's bin/node and LICENSE; tailscale/ = tailscale_dir's
#              tailscale, tailscaled and LICENSE on Linux (tailscale.json pins), tailscale_source_dir's on darwin (that
#              version's source build); hostop/hostop.mjs = the
#              one package built; workflows/ = the artifact's file for file;
#              station/skills/{polyforge,output-format,lane-authoring,ticket-talk,polyforge-feedback,project-onboarding} = the artifact's; web/ = W/web, none of PAGE_FORBIDDEN in its JS
#              (common.sh page_text_scan; precheck.sh scans a fresh build:web the same way before the freeze).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
need_channel_context

note "每个平台：信封验签（native-envelope.mjs verify）→ tar 解包到 W/bundle-check/<platform> → 与 pf 制品、runtime、tailscale、hostop、web 逐字节比"
if dry; then exit 0; fi

same_tree() {   # same_tree EXTRACTED REFERENCE [SKIP]: every file under EXTRACTED but ./SKIP equals REFERENCE's file of that path
  local file count=0
  while IFS= read -r -d '' file; do
    [[ -n ${3:-} && $file == "./$3" ]] && continue
    cmp -s "$1/$file" "$2/$file" || { echo "不同或缺失：$1/$file" >&2; return 1; }
    count=$((count + 1))
  done < <(cd "$1" && find . -type f -print0)
  echo "$count"
}
commit=$(cat "$W/source-commit.txt")
rm -rf "$W/bundle-check"
for platform in "${PLATFORMS[@]}"; do
  os=${platform%-*} arch=${platform#*-}
  out=$W/bundle/$platform
  tar=$out/polyforge-host-$VERSION-$platform.tar
  art=$W/pf-artifact/$platform
  x=$W/bundle-check/$platform
  payload=$(node "$NATIVE_ENVELOPE" verify --tar "$tar" --channel "$DIST_CHANNEL" --version "$VERSION" --platform "$os/$arch" \
    --min-client "$MIN_CLIENT" --public-key "$DIST_PUBKEY" --envelope "$out/manifest-$VERSION.json") || die "$platform 信封验签失败"
  [[ $(jq -r .published <<< "$payload") == "$PUBLISHED" ]] || die "$platform 信封的 published 不是 $PUBLISHED"
  mkdir -p "$x"
  tar -xf "$tar" -C "$x" --no-same-owner || die "$platform 的 tar 解不开"
  jq -e --arg v "$VERSION" --arg p "$os/$arch" --arg c "$commit" --arg m "$MIN_CLIENT" \
    '. == {version: $v, platform: $p, commit: $c, minClient: $m}' "$x/.release.json" > /dev/null ||
    die "$platform 的 .release.json 不对：$(head -c 300 "$x/.release.json")"
  cmp "$x/bin/pf.mjs" "$art/pf" || die "$platform bin/pf.mjs 不是 pf 制品"
  cmp "$x/station/aihub/aihub" "$art/aihub" || die "$platform station/aihub/aihub 不是 pf 制品的 aihub"
  [[ -x $x/station/aihub/aihub ]] || die "$platform station/aihub/aihub 没有执行位"
  if [[ $os == darwin ]]; then
    cmp "$x/bin/pf-pty" "$art/pf-pty" || die "$platform bin/pf-pty 不是 pf 制品的 pf-pty"
  fi
  runtime=$(runtime_dir "$platform") || die "准备不了 $platform 的 Node"
  for f in bin/node LICENSE; do cmp -s "$x/runtime/$f" "$runtime/$f" || die "$platform runtime/$f 不是 runtime.json 钉住的 Node 的"; done
  if [[ $os == linux ]]; then
    ts=$(tailscale_dir "$platform") || die "准备不了 $platform 的 Tailscale"
  else
    ts=$(tailscale_source_dir "$platform") || die "构建不了 $platform 的 Tailscale（源码）"
  fi
  [[ -x $x/tailscale/tailscale && -x $x/tailscale/tailscaled ]] || die "$platform tailscale/ 的二进制没有执行位"
  for f in tailscale tailscaled LICENSE; do cmp -s "$x/tailscale/$f" "$ts/$f" || die "$platform tailscale/$f 与本次准备的 Tailscale 不同"; done
  cmp "$x/hostop/hostop.mjs" "$W/bundle/hostop.mjs" || die "$platform hostop/hostop.mjs 不是本次构建的"
  n_flow=$(same_tree "$x/workflows" "$art/workflows") || die "$platform workflows/ 与 pf 制品不同"
  [[ $n_flow == "$(cd "$art/workflows" && find . -type f | wc -l)" ]] || die "$platform workflows/ 的文件数与 pf 制品不同"
  for skill in polyforge output-format lane-authoring ticket-talk polyforge-feedback project-onboarding; do
    same_tree "$x/station/skills/$skill" "$art/skills/$skill" > /dev/null || die "$platform station/skills/$skill 与 pf 制品不同"
  done
  n_web=$(same_tree "$x/web" "$W/web") || die "$platform web/ 与 W/web 不同"
  why=$(page_text_scan "$x/web") || die "$platform：$why"
  say "$platform ok：信封 $(sha256sum "$out/manifest-$VERSION.json" | cut -c1-12)…，.release.json、pf、aihub、runtime、hostop 与输入相同，workflows $n_flow，web $n_web"
done
