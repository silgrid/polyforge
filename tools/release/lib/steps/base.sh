#!/usr/bin/env bash
# base (full only): base image B (the snapshot's workstation/kiri/base/Containerfile), built once per level and reused
# (M-design §6 R row; MIMG risk 3: B is not reproducible, so it is archived, never rebuilt per release).
#   ARTIFACTS/base/L<BASE_LEVEL>/<arch>/oci/       OCI layout (tar=false): B by manifest digest; the host image's
#                                                  Dockerfile is built FROM it as --build-context base=oci-layout://…@digest
#   ARTIFACTS/base/L<BASE_LEVEL>/<arch>/base.json  {level, platform, manifestDigest, imageId (config digest), env,
#                                                  labels, built, source (sha256 of the Containerfile, selfcheck.sh)}
# Archived: every blob's bytes equal its name, the record equals the layout (manifest → config: platform, labels with
# base=1 and level=BASE_LEVEL, imageId) and the snapshot's B sources equal the recorded ones; a changed source stops
# the run (rebuilding B is a decision: a level bump or a security update, then remove the directory and rerun).
# Missing: built with this run's own docker-container builder (BuildKit's oci exporter; removed at the end), checked
# the same way, then moved into place atomically. The builder's container is buildx_buildkit_<builder>0 (not PFX*).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

src=$W/source/workstation/kiri/base
builder=$(builder_name)
source_sum() { (cd "$src" && sha256sum Containerfile selfcheck.sh Containerfile.dockerignore) | sha256sum | cut -d ' ' -f1; }
# record_of DIR ARCH: base.json for the OCI layout DIR (stdout).
record_of() {
  local dir=$1 arch=$2 manifest config digest
  digest=$(oci_digest "$dir") || { echo "$dir：index.json 不是一个镜像" >&2; return 1; }
  manifest=$dir/blobs/sha256/${digest#sha256:}
  config=$dir/blobs/sha256/$(jq -r '.config.digest' "$manifest" | cut -d : -f2)
  jq -n --argjson level "$BASE_LEVEL" --arg platform "linux/$arch" --arg digest "$digest" \
    --arg id "sha256:${config##*/}" --arg source "$(source_sum)" --arg built "${3:-}" --slurpfile c "$config" '
    if ($c[0].os + "/" + $c[0].architecture) != $platform then error("platform " + $c[0].os + "/" + $c[0].architecture)
    elif ($c[0].config.Labels["ai.silgrid.polyforge.base"] != "1") then error("no label ai.silgrid.polyforge.base=1")
    elif ($c[0].config.Labels["ai.silgrid.polyforge.base.level"] != ($level | tostring)) then error("label level")
    else {level: $level, platform: $platform, manifestDigest: $digest, imageId: $id, env: $c[0].config.Env,
          labels: $c[0].config.Labels, built: $built, source: $source} end'
}
check_archive() {   # check_archive ARCH: the archived B is intact and from the snapshot's sources
  local arch=$1 dir
  dir=$(base_dir "$arch")
  oci_blobs_ok "$dir/oci" || return 1
  [[ $(jq -c 'del(.built)' "$dir/base.json") == "$(record_of "$dir/oci" "$arch" | jq -c 'del(.built)')" ]] ||
    { echo "$dir/base.json 与 oci 或快照的 B 源码不符（源码变了就是要重建 B：先确认是升 level 或安全更新，再删掉 $dir 重跑）" >&2; return 1; }
}
note "每架构：$(base_dir '<arch>') 已有 → 核对 blobs、记录、快照的 B 源码 sha；没有 → 自己的 builder $builder 构建 OCI 布局，核对后原子放入"
if dry; then
  run docker buildx create --name "$builder" --driver docker-container --bootstrap
  for arch in "${ARCHES[@]}"; do
    run_in "$W/source" "$L/base-build-$arch.log" flock "$HEAVY_LOCK" docker buildx build --builder "$builder" \
      --platform "linux/$arch" --provenance=false --output "type=oci,dest=$(base_dir "$arch").new/oci,tar=false" \
      -f workstation/kiri/base/Containerfile .
  done
  run docker buildx rm "$builder"
  exit 0
fi
created=0
cleanup() { if (( created )); then docker buildx rm "$builder" > /dev/null 2>&1 || true; fi; }
trap cleanup EXIT
for arch in "${ARCHES[@]}"; do
  dir=$(base_dir "$arch")
  if [[ -d $dir ]]; then
    check_archive "$arch" || die "B $arch 的存档不可用"
    say "B $arch：复用存档 $(jq -r '.manifestDigest + " imageId " + .imageId + "（" + .built + "）"' "$dir/base.json")"
    continue
  fi
  if (( ! created )); then
    docker buildx rm "$builder" > /dev/null 2>&1 || true
    docker buildx create --name "$builder" --driver docker-container --bootstrap > "$L/base-builder.log" 2>&1 || die "建不了 builder $builder"
    created=1
  fi
  new=$dir.new
  rm -rf "$new"
  mkdir -p "$new"
  run_in "$W/source" "$L/base-build-$arch.log" flock "$HEAVY_LOCK" docker buildx build --builder "$builder" \
    --platform "linux/$arch" --provenance=false --output "type=oci,dest=$new/oci,tar=false" \
    -f workstation/kiri/base/Containerfile . || die "B $arch 构建失败（见 $L/base-build-$arch.log）"
  oci_blobs_ok "$new/oci" || die "B $arch 的 OCI 布局有坏 blob"
  record_of "$new/oci" "$arch" "$(utc)" > "$new/base.json" || die "B $arch 的配置不对"
  mv -T "$new" "$dir"
  check_archive "$arch" || die "B $arch 放入后核对失败"
  say "B $arch：新构建 $(jq -r '.manifestDigest + " imageId " + .imageId' "$dir/base.json")，存档 $dir"
done
for arch in "${ARCHES[@]}"; do jq -c '{platform, manifestDigest, imageId, built, level}' "$(base_dir "$arch")/base.json"; done
