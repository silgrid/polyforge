#!/usr/bin/env bash
# ssh-e2e (image, full): the Mac main process's SSH installer (snapshot client's remote-install.ts) end to end, each under
# the heavy lock:
#  real            a DinD server (OpenSSH + its own dockerd) gets this release's installer and amd64 image (preloaded by
#                  ID; the package served over HTTPS with a throwaway CA, sha256 as the channel gives it): login, precheck,
#                  an HTTPS install with limits (dev.29: the add dialog's default; dev.31 HTTPS-HOST: a host on a
#                  non-loopback address is HTTPS only; the release's Caddy image loaded from W/caddy first): the front's
#                  internal CA read over SSH, the only CA its sign-in trusts, no SNI to the IP; cancel, list, connect
#                  (the CA read again). A seedless image's first boot downloads its Bundle from
#                  channel.json, and this must be THIS release's, never the live channel's (INTEG2, dev.27): the image
#                  is the amd64 image with a channel.json naming a local Caddy that serves V from smoke-local's test
#                  channel (`msmoke.py local-channel`, PFXsshchan:test, LOCAL_CHANNEL_SUBNET), and the package is the
#                  same package-installer.sh run over that image's docker save, completed into an OCI layout by the
#                  snapshot's oci-fixup.mjs (W/ssh-pkg/out: every file the release package's but
#                  image.json's base pin, checked); real.ts checks the installed host runs Bundle V (EXPECT_BUNDLE);
#  docker-install  「自动安装 Docker」 on a server without Docker: preview = script, get.docker.com, the precheck after.
# The DinD image (pf286-sshd-dind:e2e, FROM ss-lane-sshd:286) is built once from lib/smoke/ssh/dind when missing.
# Container and volume names start with PFX (removed by the scripts, and by docker-restore otherwise).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

archive=polyforge-host-installer-v$VERSION.tar.gz
node_ts=(node --disable-warning=ExperimentalWarning)   # Node 24 strips the types itself
msmoke=(python3 -I "$LIB/smoke/msmoke.py")
lchan=${PFX}sshchan
base=$W/ssh-pkg/polyforge-base-$VERSION-amd64.tar
caddy=$W/caddy/$(dryval '<caddy 文件>' jq -r .file "$W/caddy/caddy.json")
check "安装包已打好（$archive）" test -s "$W/installer/$archive"
check '本地测试频道已由 smoke-local 准备（W/testchan/testchan.json）' test -s "$W/testchan/testchan.json"
if dry || ! docker image inspect "$DIND_IMAGE" > /dev/null 2>&1; then
  note "$DIND_IMAGE 不在本机时才构建"
  run_to "$L/ssh-dind-build.log" flock "$HEAVY_LOCK" docker build -t "$DIND_IMAGE" "$LIB/smoke/ssh/dind"
fi
dry || cleanup_prefix "${PFX}sshd-"
run rm -rf "$W/ssh-pkg"
run mkdir -p "$W/ssh-pkg"
dry || trap '"${msmoke[@]}" local-channel-down --work "$W/testchan" --prefix "$lchan" > "$L/ssh-e2e-local-channel-down.log" 2>&1 || true' EXIT
run_to "$L/ssh-e2e-local-channel.log" "${msmoke[@]}" local-channel --work "$W/testchan" --prefix "$lchan" --subnet "$LOCAL_CHANNEL_SUBNET"
# package-installer.sh reads the archive's index.json, which Kiri's docker save leaves out (manifest.json and blobs only):
# the snapshot's oci-fixup.mjs (polyforge#323) completes it into an OCI layout, every member and the image ID unchanged
# (an archive that has index.json, Docker 25 or later, passes through).
run_to "$L/ssh-e2e-image-save.log" docker save -o "$base.save" "$lchan:test"
run_to "$L/ssh-e2e-image-fixup.log" node "$P/workstation/service/adapters/oci-fixup.mjs" "$base.save" "$base"
run rm -f "$base.save"
run_to "$L/ssh-e2e-image-zstd.log" zstd -q -T0 --rm "$base" -o "$base.zst"
run_in "$P/workstation" "$L/ssh-e2e-package.log" env SOURCE_DATE_EPOCH=0 bash ./package-installer.sh "v$VERSION" "$W/ssh-pkg/out" \
  --base "$base.zst" --caddy "$caddy" --caddy-source "$CADDY_SOURCE" --channel "$W/channel-config/channel.json"
note '核对：测试安装包与发布安装包只差 image.json 的 base（脚本、compose、channel.json、caddy 相同）'
if ! dry; then
  mkdir -p "$W/ssh-pkg/real" "$W/ssh-pkg/test"
  tar -xzf "$W/installer/$archive" -C "$W/ssh-pkg/real"
  tar -xzf "$W/ssh-pkg/out/$archive" -C "$W/ssh-pkg/test"
  diff -r --exclude image.json "$W/ssh-pkg/real" "$W/ssh-pkg/test" > "$L/ssh-e2e-package-diff.log" 2>&1 ||
    die "测试安装包与发布安装包不只差 image.json，见 $L/ssh-e2e-package-diff.log"
  cmp <(jq -cS .caddy "$W/ssh-pkg/real/polyforge-host-installer/image.json") <(jq -cS .caddy "$W/ssh-pkg/test/polyforge-host-installer/image.json") ||
    die '测试安装包的 caddy 与发布安装包不同'
  rm -rf "$W/ssh-pkg/real" "$W/ssh-pkg/test" "$base.zst"
fi
run_in "$W" "$L/ssh-e2e-real.log" flock "$HEAVY_LOCK" env SRC="$P/client" PKG="$W/ssh-pkg/out/$archive" \
  TAG="v$VERSION" IMAGE="$lchan:test" EXPECT_BUNDLE="$VERSION" PREFIX="${PFX}sshd" DIND_IMAGE="$DIND_IMAGE" CADDY_TAR="$caddy" \
  "${node_ts[@]}" "$LIB/smoke/ssh/real.ts"
run_to "$L/ssh-e2e-local-channel-down.log" "${msmoke[@]}" local-channel-down --work "$W/testchan" --prefix "$lchan"
run_in "$W" "$L/ssh-e2e-docker-install.log" flock "$HEAVY_LOCK" env SRC="$P/client" PREFIX="${PFX}sshd" \
  SSHD_IMAGE="$SSHD_IMAGE" "${node_ts[@]}" "$LIB/smoke/ssh/docker-install.ts"
dry || grep -h '^PASS' "$L/ssh-e2e-real.log" "$L/ssh-e2e-docker-install.log" || true
