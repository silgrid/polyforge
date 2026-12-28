#!/usr/bin/env bash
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
