#!/usr/bin/env bash
# images (image, full): the seedless host image per arch from the snapshot's workstation/kiri/Containerfile (SEEDLESS,
# boot/CONTRACT.md 附录 B; README.md 「构建」 there): FROM base image B by manifest digest
# (--build-context base=oci-layout://ARTIFACTS/base/…/oci@digest), stage 0 (the Go bootloader W/pf-artifact/<arch>/bootloader,
# --build-context bootloader=…) + enter-station.sh + channel.json (the new format, the dev key) + base.json (level,
# version = this release, stage0), labels …base.level and ai.silgrid.polyforge.stage0, one COPY and an offline
# self-check RUN (the bootloader's own self-check). No Bundle: a new volume's first boot
# downloads the channel's. PF_CHANNEL_KEY_ID is passed only when the run's key is not the dev key (a rehearsal's test
# images): otherwise the Containerfile's default (DEV_KEY_ID) is asserted.
# Built by this run's own docker-container builder (the only kind that reads an OCI layout; removed at the end),
# loaded into Docker as KIRI_REPO:286-<tag>-<arch> and, from the same build, written by BuildKit as the image's archive
# W/image-<arch>/image.tar (`--output type=docker,dest=…`, layers uncompressed: manifest.json, index.json, oci-layout,
# blobs/). The channel's files are made from that archive, never from `docker save`: an engine's save need not carry
# index.json (Kiri's own CLI does not; a host's wrapper completes it, polyforge#323), and the manifest digest is
# read there. Then, per arch:
#  - workstation/kiri/base/test-in-image.sh IMAGE --host --bundle W/bundle/<arch>/components (no --key-id: the real dev
#    key): every gate must pass (IMAGE_GATES: the first boot from its own local test channel and the native smoke of
#    this run's Bundle among them; TMPDIR under W: the Docker daemon must see the bind mounts); on this host's arch
#    every in-image test group too, under emulation (arm64 through QEMU) the script runs none;
#  - the image's layers are B's plus two (COPY, RUN); labels base=1, level BASE_LEVEL, stage0 STAGE0; channel.json =
#    W/channel-config;
#  - Env = B's Env with NODE_ENV, XDG_CONFIG_HOME, POLYFORGE_DATA_DIR set (C risk 4: never against the last full image);
#  - User node, entrypoint enter-station.sh, cmd `bootloader boot`;
#  - W/image-<arch>/image-id.txt "<id> linux/<arch>".
# Both archives are compressed with `zstd -19 -T0` (level 19 on one core takes about ten times as long).
# amd64 is exported for Linux: its archive `| zstd -19` → W/host/polyforge-base-<v>-amd64.tar.zst (the channel's
# base/amd64/ file the installer pins; name as package-installer.sh requires). arm64 is exported for the Mac (MACSPLIT,
# dev.31: the app carries no image and downloads this one): kiri/export-base.mjs (its archive checked against the image
# ID, zstd -19, the expansion checked with Node's zstd as start.mjs reads it) → W/host/polyforge-base-<v>-arm64.tar.zst (the channel's
# base/arm64/ file) and W/host/polyforge-base-<v>-arm64.json (its base.json + manifestDigest from the archive's
# index.json: what stage.sh's base/arm64 envelope and mac.sh's W/mac-base.json read).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context
need_channel_context

builder=$(builder_name)
expected_env=(NODE_ENV=production XDG_CONFIG_HOME=/var/lib/polyforge/station/polyforge-config
  POLYFORGE_DATA_DIR=/var/lib/polyforge/station/polyforge-data)
host_file=polyforge-base-$VERSION-amd64.tar.zst
run rm -rf "$W/channel-config" "$W/host"
run mkdir -p "$W/channel-config" "$W/host"
note "W/channel-config/channel.json ← {channel: $DIST_CHANNEL, origins: [$DL_ORIGIN], root: /channels/$DIST_CHANNEL, keyId: $DIST_KEY_ID, publicKeyPem}"
dry || write_channel_json "$W/channel-config/channel.json" "$DIST_CHANNEL" "$DIST_PUBKEY" "$DL_ORIGIN"
check "channel.json 的 keyId 是 $DIST_KEY_ID" test "$(dryval "$DIST_KEY_ID" jq -r .keyId "$W/channel-config/channel.json")" = "$DIST_KEY_ID"
key_arg=() gate_key=()
[[ $DIST_KEY_ID == "$DEV_KEY_ID" ]] || { key_arg=(--build-arg "PF_CHANNEL_KEY_ID=$DIST_KEY_ID"); gate_key=(--key-id "$DIST_KEY_ID"); }
# What test-in-image.sh mounts into the image for its tests (node_modules, packages, workflows, test/fixtures/transcripts;
# apps/ as /v, of which the tests copy workstation/ and client/src/shared/), read there as node (1000:1000): readable by
# others, or the tests die on their first import. The kit runs under umask 022 (dev-release.sh); a node_modules a deps
# step left under a shell's umask 077 is 0700/0600. The run directory W itself may stay 0700: a bind mount needs no
# traversable parent.
unreadable=$(dry || find "$W/source/node_modules" "$W/source/packages" "$W/source/workflows" "$W/source/test/fixtures/transcripts" \
  "$P/workstation" "$P/client/src/shared" \( -type d ! -perm -o=rx -o ! -type d ! -type l ! -perm -o=r \) -print -quit) ||
  die "查不了镜像内测试挂载的目录（W/source 的 node_modules、packages、workflows、test/fixtures/transcripts，apps 的 workstation、client/src/shared）"
[[ -z $unreadable ]] || die "镜像内测试的 node（1000:1000）读不到 $unreadable（umask 077 下装的依赖？从 deps 重跑：--resume deps）"
created=0
if ! dry; then
  cleanup() { if (( created )); then docker buildx rm "$builder" > /dev/null 2>&1 || true; fi; }
  trap cleanup EXIT
  docker buildx rm "$builder" > /dev/null 2>&1 || true
  docker buildx create --name "$builder" --driver docker-container --bootstrap > "$L/images-builder.log" 2>&1 || die "建不了 builder $builder"
  created=1
else
  run docker buildx create --name "$builder" --driver docker-container --bootstrap
fi
for arch in "${ARCHES[@]}"; do
  tag=$(host_tag "$arch")
  image=$W/image-$arch
  bdir=$(base_dir "$arch")
  digest=$(dryval '<B 的 manifest digest>' jq -r .manifestDigest "$bdir/base.json")
  check "B $arch 存档的 digest 与 OCI 布局一致" test "$digest" = "$(dryval '<B 的 manifest digest>' oci_digest "$bdir/oci")"
  run mkdir -p "$image"
  run_in "$P" "$L/image-$arch.log" flock "$HEAVY_LOCK" docker buildx build --builder "$builder" \
    --platform "linux/$arch" --provenance=false --progress plain \
    --output type=docker --output "type=docker,dest=$image/image.tar,compression=uncompressed,force-compression=true" \
    --build-context "base=oci-layout://$bdir/oci@$digest" \
    --build-context "bootloader=$W/pf-artifact/$arch" --build-context "bundle-channel=$W/channel-config" --build-arg "PF_IMAGE_VERSION=$VERSION" \
    --build-arg "PF_BASE_LEVEL=$BASE_LEVEL" --build-arg "PF_REVISION=$TAG" "${key_arg[@]}" \
    -f workstation/kiri/Containerfile -t "$tag" . || die "主机镜像 $arch 构建失败（见 $L/image-$arch.log）"
  # The release gates, with the run's key id (none given: the dev key's), then the in-image test groups as node; a gate
  # that did not run is a failure as much as one that failed.
  run mkdir -p "$W/tmp"
  log=$L/image-gates-$arch.log
  run_to "$log" flock "$HEAVY_LOCK" env TMPDIR="$W/tmp" bash "$P/workstation/kiri/base/test-in-image.sh" "$tag" --host \
    "${gate_key[@]}" --bundle "$W/bundle/$arch/components" ||
    die "test-in-image.sh $tag --host 失败：$(grep -E '^(test-in-image: FAILED|gate .*: FAIL)' "$log" | tr '\n' ' ')（见 $log）"
  dry || [[ $(grep -c '^gate .*: ok$' "$log") == "$IMAGE_GATES" ]] ||
    die "test-in-image.sh $tag --host：通过的门禁 $(grep -c '^gate .*: ok$' "$log") 道，应为 $IMAGE_GATES 道（见 $log）"
  note "核对 $tag：层 = B 的层 + 2；label base=1、level=$BASE_LEVEL、stage0=$STAGE0；channel.json = W/channel-config；Env = B 的 Env + ${expected_env[*]}；User node、入口 enter-station.sh、CMD bootloader boot"
  dry && continue
  docker image inspect "$tag" > "$image/inspect.json"
  config=$bdir/oci/blobs/sha256/$(jq -r .config.digest "$bdir/oci/blobs/sha256/${digest#sha256:}" | cut -d : -f2)
  jq -r '.rootfs.diff_ids[]' "$config" > "$image/base-layers.txt"
  jq -r '.[0].RootFS.Layers[]' "$image/inspect.json" > "$image/layers.txt"
  [[ $(head -n "$(wc -l < "$image/base-layers.txt")" "$image/layers.txt") == "$(cat "$image/base-layers.txt")" ]] || die "$tag 的底层不是 B（$digest）"
  [[ $(wc -l < "$image/layers.txt") == $(( $(wc -l < "$image/base-layers.txt") + 2 )) ]] || die "$tag 不是 B 加两层（COPY、RUN）"
  [[ $(jq -r '.[0].Config.Labels | [.["ai.silgrid.polyforge.base"], .["ai.silgrid.polyforge.base.level"], .["ai.silgrid.polyforge.stage0"]] | join(" ")' "$image/inspect.json") == "1 $BASE_LEVEL $STAGE0" ]] ||
    die "$tag 的 label 不是 base=1 level=$BASE_LEVEL stage0=$STAGE0"
  docker run --rm --pull=never --platform "linux/$arch" --network none --entrypoint cat "$tag" /opt/polyforge/bootstrap/channel.json > "$image/channel.json"
  cmp "$image/channel.json" "$W/channel-config/channel.json" || die "$tag 的 channel.json 不是 W/channel-config 的"
  want=$( { jq -r '.env[]' "$bdir/base.json" | grep -v -E '^(NODE_ENV|XDG_CONFIG_HOME|POLYFORGE_DATA_DIR)='; printf '%s\n' "${expected_env[@]}"; } | LC_ALL=C sort)
  got=$(jq -r '.[0].Config.Env[]' "$image/inspect.json" | LC_ALL=C sort)
  [[ $got == "$want" ]] || { diff <(printf '%s\n' "$want") <(printf '%s\n' "$got") > "$image/env-diff.txt" || true; die "$tag 的 Env 不是 B 的 Env + 预期集合（$image/env-diff.txt）"; }
  [[ $(jq -c '[.[0].Config.User, .[0].Config.Entrypoint, .[0].Config.Cmd]' "$image/inspect.json") == \
     '["node",["/opt/polyforge/bootstrap/enter-station.sh"],["/opt/polyforge/bootstrap/bootloader","boot"]]' ]] ||
    die "$tag 的 User/Entrypoint/Cmd 不对"
  printf '%s %s\n' "$(jq -r '.[0].Id' "$image/inspect.json")" "linux/$arch" > "$image/image-id.txt"
  say "image $tag $(cat "$image/image-id.txt")（B $digest + 2 层；$IMAGE_GATES/$IMAGE_GATES 门禁通过；镜像内测试$(grep -q '^test-in-image: ok (gates only, emulated)$' "$log" && echo '在 QEMU 下不跑' || echo 通过)）"
done
# Linux: the amd64 host image as the channel's base/amd64 file (installer image.json pins it).
id=$(dryval '<amd64 镜像 ID>' cut -d ' ' -f1 "$W/image-amd64/image-id.txt")
note "W/image-amd64/image.tar（BuildKit 导出）| zstd -19 -T0 → W/host/$host_file；解压核对 index.json 一个镜像、config = $id"
if ! dry; then
  zstd -q -19 -T0 -o "$W/host/$host_file" "$W/image-amd64/image.tar" || die "导出 amd64 主机镜像失败"
  zstd -dcq "$W/host/$host_file" | tar -xOf - index.json > "$W/host/index.json"
  [[ $(jq '.manifests | length' "$W/host/index.json") == 1 ]] || die "$host_file 的 index.json 不是一个镜像"
  zstd -dcq "$W/host/$host_file" | tar -xOf - manifest.json | jq -e --arg c "blobs/sha256/${id#sha256:}" '.[0].Config == $c' > /dev/null ||
    die "$host_file 的 config 不是 $id"
  rm -f "$W/host/index.json"
  (cd "$W/host" && sha256sum "$host_file" > "$host_file.sha256")
  say "Linux 主机镜像 $host_file $(stat -c %s "$W/host/$host_file") B sha256 $(cut -d ' ' -f1 "$W/host/$host_file.sha256")"
fi
# Mac: the arm64 host image as the channel's base/arm64 file.
arm_file=polyforge-base-$VERSION-arm64.tar.zst
arm_id=$(dryval '<arm64 镜像 ID>' cut -d ' ' -f1 "$W/image-arm64/image-id.txt")
run rm -rf "$W/host-arm64"
run_in "$P" "$L/images-export-arm64.log" flock "$HEAVY_LOCK" node workstation/kiri/export-base.mjs "$arm_id" "$VERSION" "$W/image-arm64/image.tar" "$W/host-arm64"
note "W/host/$arm_file ← W/host-arm64/base.tar.zst（硬链接）；W/host/${arm_file%.tar.zst}.json ← base.json + manifestDigest（index.json 一个镜像）"
if ! dry; then
  ln "$W/host-arm64/base.tar.zst" "$W/host/$arm_file"
  digest=$(zstd -dcq "$W/host/$arm_file" | tar -xOf - index.json | jq -r 'if (.manifests | length) == 1 then .manifests[0].digest else "" end')
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || die "$arm_file 的 index.json 不是一个镜像"
  jq --arg d "$digest" '. + {manifestDigest: $d}' "$W/host-arm64/base.json" > "$W/host/${arm_file%.tar.zst}.json"
  [[ $(jq -r '[.platform, .version, .level, .stage0, .imageId] | map(tostring) | join(" ")' "$W/host/${arm_file%.tar.zst}.json") == \
     "linux/arm64 $VERSION $BASE_LEVEL $STAGE0 $arm_id" ]] || die "$arm_file 的 base.json 不是 linux/arm64 $VERSION L$BASE_LEVEL stage0 $STAGE0 $arm_id"
  (cd "$W/host" && sha256sum "$arm_file" > "$arm_file.sha256")
  say "Mac 主机镜像 $arm_file $(stat -c %s "$W/host/$arm_file") B sha256 $(cut -d ' ' -f1 "$W/host/$arm_file.sha256")"
fi
# the channel files hold the archives now (zstd): the uncompressed ones go
run rm -f "$W/image-amd64/image.tar" "$W/image-arm64/image.tar"
run docker buildx rm "$builder"
created=0
