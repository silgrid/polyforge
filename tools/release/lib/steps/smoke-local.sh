#!/usr/bin/env bash
# smoke-local (image, full): this release's amd64 seedless host image on the local Docker engine, each mode under the heavy lock,
# logs L/smoke-local-<mode>.log, exit codes L/smoke-local-exit-codes.tsv. TMPDIR under W: this shell's /tmp is not the
# Docker daemon's. Every mode runs; the step fails when any did.
#  prepare    `msmoke.py prepare` builds the local test channel first in W/testchan with a throwaway key (the dev key
#      never signs a test package): V there has this release's four component ZIPs byte for byte;
#  http, https, http-remote  the snapshot's workstation/smoke-local.sh run from the built installer package (W/smoke-pkg
#      = the package unpacked, the script copied next to its install-workstation.sh: the HTTPS front needs the package's
#      image.json, MLNX), --offline --image <the local-channel image>: http as root over the installer's new directory,
#      https as root over a directory of 1000:1000 (SMOKE_WORKSPACE_OWNER), http-remote as from 1001:1001 through sudo
#      (SMOKE_SUDO_USER: the host is root all the same, polyforge#321). The image is the amd64 image with a channel.json naming a local Caddy that serves V
#      (`msmoke.py local-channel`, PFXlchan, LOCAL_CHANNEL_SUBNET; stopped after these modes): a seedless image's first
#      boot downloads its Bundle, and these modes must run THIS release's, never the live channel's (INTEG2). Each mode's
#      Bundle status line must say running.version = V;
#  aihub      http with SMOKE_AIHUB=1: the installer's line before the last must be `AIHub: running` (failed fails here);
#  upgrade, rollback-broken, legacy-adopt, revert   lib/smoke/msmoke.py (M-design §7.3) on the same test channel:
#      a new volume's first boot installs V from the channel, then V → V+1 upgraded; a broken V+2 rolled back with the
#      AIHub store unchanged; a dev.22–25 volume (the last one, common.sh LEGACY_*: BANNER) adopted through the
#      channel's candidate, and a candidate that cannot run rejected; online and offline revert, then the dev.25 image
#      on that volume;
#  tailscale  对外访问's Headscale e2e (lib/smoke/tailscale-e2e.py) on the test-key image, upgrading over the tailnet
#      from the same test channel; its work directory W/tse2e.
# Docker names start with PFX (docker-restore removes PFX* anyway); the test image is PFXtchan-testkey (docker-restore
# removes images whose repository starts with PFX). The throwaway private key
# (W/testchan/secrets) is deleted at the end of the step.
set -uo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

image=$(host_tag amd64)
codes=$L/smoke-local-exit-codes.tsv
pkg=$W/smoke-pkg/polyforge-host-installer
run mkdir -p "$W/tmp"
run rm -rf "$W/smoke-pkg" "$W/testchan" "$W/tse2e"
run mkdir -p "$W/smoke-pkg"
run tar -xzf "$W/installer/polyforge-host-installer-v$VERSION.tar.gz" -C "$W/smoke-pkg"
run install -m 0755 "$P/workstation/smoke-local.sh" "$pkg/smoke-local.sh"
dry || : > "$codes"
failed=0
record() {   # record MODE RC NOTE
  if ! dry; then
    printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$codes"
    printf '%-16s %s %s\n' "$1" "$2" "$3"
    (( $2 == 0 )) || failed=1
  fi
}
msmoke=(python3 -I "$LIB/smoke/msmoke.py")
# The package step packaged against the channel's live workflows table when it had one (W/official-history-<arch>.json).
official_history=()
[[ ! -f $W/official-history-amd64.json ]] || official_history=(--official-history "$W/official-history-amd64.json")
if run_to "$L/smoke-local-prepare.log" flock "$HEAVY_LOCK" "${msmoke[@]}" prepare --work "$W/testchan" --source "$P" \
    --bundle "$W/bundle/amd64" --pf-artifact "$W/pf-artifact/amd64" --web "$W/web" --image "$image" --version "$VERSION" \
    --arch amd64 --tag "${PFX}tchan" ${official_history[@]+"${official_history[@]}"}; then prepared=0; else prepared=$?; fi
record prepare "$prepared" '本地测试频道（一次性密钥）与测试镜像'
lchan=${PFX}lchan
if (( prepared == 0 )); then
  if run_to "$L/smoke-local-local-channel.log" "${msmoke[@]}" local-channel --work "$W/testchan" --prefix "$lchan" \
      --subnet "$LOCAL_CHANNEL_SUBNET"; then rc=0; else rc=$?; fi
  record local-channel "$rc" "本地频道（$lchan，提供 $VERSION）与它的镜像"
  for mode in http https http-remote aihub; do
    case $mode in
      http) flag=() env_=() ;;
      https) flag=(--https) env_=(SMOKE_WORKSPACE_OWNER=1000:1000) ;;
      http-remote) flag=(--http-remote) env_=(SMOKE_SUDO_USER=1001:1001) ;;
      aihub) flag=() env_=(SMOKE_AIHUB=1) ;;
    esac
    if (( rc != 0 )) && ! dry; then record "$mode" 1 '本地频道没有起来，未运行'; continue; fi
    if run_in "$pkg" "$L/smoke-local-$mode.log" flock "$HEAVY_LOCK" env TMPDIR="$W/tmp" "${env_[@]}" \
        bash ./smoke-local.sh "${flag[@]}" "$lchan:test"; then mrc=0; else mrc=$?; fi
    if [[ $mode == aihub ]] && ! dry && (( mrc == 0 )) && ! grep -qx 'PASS: --aihub install succeeded with AIHub: running' "$L/smoke-local-$mode.log"; then
      mrc=1
      say "aihub：安装器没有报告 AIHub: running（$(grep -m1 '^PASS: --aihub' "$L/smoke-local-$mode.log" || echo 无)）"
    fi
    # The Bundle the station runs: smoke-local.sh's `PASS: HOME 0700, …, Bundle status <JSON>` line, running.version.
    note "核对 Bundle 版本 = $VERSION（$mode）：smoke-local.sh 的 Bundle status 行的 running.version"
    if ! dry && (( mrc == 0 )); then
      ran=$(sed -n 's/^PASS: HOME 0700.*Bundle status //p' "$L/smoke-local-$mode.log" | jq -r '.running.version // empty' 2> /dev/null || true)
      if [[ $ran != "$VERSION" ]]; then
        mrc=1
        say "$mode：主机跑的 Bundle 是「${ran:-（读不到）}」，不是本版本 $VERSION"
      fi
    fi
    record "$mode" "$mrc" "${env_[*]:-（安装器新建目录）}"
  done
  run_to "$L/smoke-local-local-channel-down.log" "${msmoke[@]}" local-channel-down --work "$W/testchan" --prefix "$lchan" || true
  for mode in upgrade rollback-broken legacy-adopt revert; do
    if run_to "$L/smoke-local-$mode.log" flock "$HEAVY_LOCK" "${msmoke[@]}" "$mode" --work "$W/testchan" --prefix "${PFX}m-$mode" \
        --platform linux/amd64 --image "$image" --old-image "$LEGACY_IMAGE_amd64" \
        --old-version "$LEGACY_VERSION"; then rc=0; else rc=$?; fi
    record "$mode" "$rc" "$(dry || grep -E '^RESULT ' "$L/smoke-local-$mode.log" || echo '（无 RESULT 行）')"
  done
  if run_to "$L/smoke-local-tailscale.log" flock "$HEAVY_LOCK" python3 -I "$LIB/smoke/tailscale-e2e.py" \
      --image "$(dryval "${PFX}tchan-testkey" jq -r .testkeyImage "$W/testchan/testchan.json")" --testchan "$W/testchan" \
      --mirror "$TS_E2E_MIRROR" --headscale "$TS_E2E_HEADSCALE" --work "$W/tse2e" --prefix "${PFX}tse2e" \
      --platform linux/amd64; then rc=0; else rc=$?; fi
  record tailscale "$rc" "$(dry || grep -E '^RESULT ' "$L/smoke-local-tailscale.log" || echo '（无 RESULT 行）')"
else
  for mode in http https http-remote aihub; do record "$mode" 1 '测试频道没有准备好，未运行'; done
fi
dry || rm -rf "$W/testchan/secrets"
(( failed == 0 )) || die "smoke-local 有失败模式，见 $codes"
