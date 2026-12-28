#!/usr/bin/env bash
# aihub (host, full): the shared AIHub's image archives and deploy package, which the Mac app's 「升级…」 downloads onto the AIHub's
# server. The image's aihub is the Bundle's built-in one, byte for byte (gate 2 checks it against the upload). The channel file is
# made from the archive BuildKit writes in the same build, never from `docker save`. The work is lib/aihub-build.sh's, shared
# with tools/dev-build.sh. arm64 runs under QEMU (binfmt's qemu-aarch64).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

builder=$(builder_name)
src=$W/source
out=$W/aihub
run rm -rf "$out"
run mkdir -p "$out"
commit=$(dryval '<source commit>' cat "$W/source-commit.txt")
aihub_deploy_package "$src" "$out" "$VERSION" "$REPO" "$commit" "$STATE_DIR" "$W/aihub-released-versions"
aihub_build_images "$src" "$out" "$VERSION" "$W/pf-artifact" "$L" "$PFX" "$builder" "$HEAVY_LOCK"
