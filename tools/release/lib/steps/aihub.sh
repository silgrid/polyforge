#!/usr/bin/env bash
# aihub (host, full): the shared AIHub's channel files, which the Mac app's 「升级…」 downloads onto the
# AIHub's server (aihub/<arch>/ series; vm/lib/stage.mjs). Per arch, an image from the snapshot's deploy/Dockerfile
# (debian + git + curl, COPY aihub, entrypoint /aihub) with pf's own W/pf-artifact/linux-<arch>/aihub as its aihub: the same
# bytes as the Bundle's built-in AIHub (station/aihub/aihub; gate ② checks that against the upload). Built by this
# run's docker-container builder, loaded into Docker as PFX aihub:<arch> and, from the same build, written by BuildKit
# as the image's archive W/aihub/image-<arch>.tar (`--output type=docker,dest=…`, layers uncompressed): the channel
# file is made from that archive, never from `docker save`. Then, per arch:
#  - the loaded image is linux/<arch> and starts /aihub (Entrypoint[0], no Cmd; its inspect kept as
#    W/aihub/inspect-<arch>.json);
#  - the archive's index.json names one manifest (its digest is the payload's manifestDigest), manifest.json's Config is
#    the loaded image's ID;
#  - /aihub in the image has pf's sha256 (W/pf-artifact/SHA256SUMS), `/aihub --version` says v<version>;
#  - the image serves: started with no network and an empty /data, any HTTP answer on 127.0.0.1:8080 within 120 s
#    (deploy/docker-compose.yml's healthcheck; arm64 runs under QEMU, binfmt's qemu-aarch64).
#    The verdicts are aihub_image_ok in lib/aihub-build.sh (tested without Docker); aihub_build_images gathers what it
#    reads;
#  - W/aihub/polyforge-aihub-<v>-<arch>.tar.zst (zstd -19 of the archive) + .sha256, and
#    W/aihub/polyforge-aihub-<v>-<arch>.json {platform, imageId, manifestDigest, aihub {sha256}} (stage.sh's item).
# And once: W/aihub/polyforge-aihub-deploy-<v>.tar.gz, the deploy package (aihub_kit: deploy.sh, sql/<version>/ sealed
# by sql/SHA256SUMS, docker-compose.yml from the snapshot, released-versions; mtime the frozen commit's time) - cut
# only when the snapshot's deploy/sql dirs are those every shipped revision carries (sql_frozen). Both functions live
# in lib/aihub-build.sh, which reads no release config and serves tools/dev-build.sh too.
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
