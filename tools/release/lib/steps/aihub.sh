#!/usr/bin/env bash
# aihub (bundle, full; polyforge#302): the shared AIHub's channel files, which the Mac app's 「升级…」 downloads onto the
# AIHub's server (aihub/<arch>/ series; vm/lib/stage.mjs). Per arch, an image from the snapshot's deploy/Dockerfile
# (debian + git + curl, COPY aihub, entrypoint /aihub) with pf's own W/pf-artifact/<arch>/aihub as its aihub: the same
# bytes as the Bundle's built-in AIHub (station/aihub/aihub; gate ② checks that against the upload). Built by this
# run's docker-container builder, loaded into Docker as PFX aihub:<arch> and, from the same build, written by BuildKit
# as the image's archive W/aihub/image-<arch>.tar (`--output type=docker,dest=…`, layers uncompressed), as images.sh
# does: the channel file is made from that archive, never from `docker save`. Then, per arch:
#  - the loaded image is linux/<arch> and starts /aihub (Entrypoint[0], no Cmd; its inspect kept as
#    W/aihub/inspect-<arch>.json);
#  - the archive's index.json names one manifest (its digest is the payload's manifestDigest), manifest.json's Config is
#    the loaded image's ID;
#  - /aihub in the image has pf's sha256 (W/pf-artifact/SHA256SUMS), `/aihub --version` says v<version>;
#  - the image serves: started with no network and an empty /data, any HTTP answer on 127.0.0.1:8080 within 120 s
#    (deploy/docker-compose.yml's healthcheck; arm64 runs under QEMU, binfmt's qemu-aarch64).
#    The verdicts are common.sh's aihub_image_ok (tested without Docker); this step only gathers what it reads;
#  - W/aihub/polyforge-aihub-<v>-<arch>.tar.zst (zstd -19 of the archive) + .sha256, and
#    W/aihub/polyforge-aihub-<v>-<arch>.json {platform, imageId, manifestDigest, aihub {sha256}} (stage.sh's item).
# And once: W/aihub/polyforge-aihub-deploy-<v>.tar.gz, the deploy package (aihub_kit: deploy.sh, sql/<version>/ sealed
# by sql/SHA256SUMS, docker-compose.yml from the snapshot, released-versions; mtime the frozen commit's time) - cut
# only when the snapshot's deploy/sql dirs are those every shipped revision carries (sql_frozen).
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

builder=$(builder_name)
src=$W/source
out=$W/aihub
kit=polyforge-aihub-deploy-$VERSION.tar.gz
run rm -rf "$out"
run mkdir -p "$out"
note "W/aihub/$kit ← 快照的 $src/.polyforge/deploy.sh（deploy.sh）、$src/deploy/sql 的版本目录（sql/）、$src/deploy/docker-compose.yml；按名排序、属主 0、mtime 为发布提交的时间"
note "目录冻结：快照的 deploy/sql 与每个已发版本（v* tag、releases.tsv 记的发布）发出的同名目录逐字节相同；部署包带 sql/SHA256SUMS 与 released-versions"
if ! dry; then
  # shellcheck disable=SC2046 # one revision per word
  frozen=$(sql_frozen "$REPO" "$(cat "$W/source-commit.txt")" $(shipped_revs)) || die "目录冻结不成立，不打部署包：$frozen"
  epoch=$(git -C "$REPO" log -1 --format=%ct "$(cat "$W/source-commit.txt")") || die '读不到发布提交的时间'
  released_versions > "$W/aihub-released-versions" || die '读不到已发版本'
  aihub_kit "$src" "$out/$kit" "$epoch" "$W/aihub-released-versions" || die "打不出部署包 $kit"
  (cd "$out" && sha256sum "$kit" > "$kit.sha256")
  say "部署包 $kit $(stat -c %s "$out/$kit") B sha256 $(cut -d ' ' -f1 "$out/$kit.sha256")"
fi
created=0
if ! dry; then
  cleanup() {
    docker rm -f "${PFX}aihub-probe" > /dev/null 2>&1 || true
    if (( created )); then docker buildx rm "$builder" > /dev/null 2>&1 || true; fi
  }
  trap cleanup EXIT
  docker buildx rm "$builder" > /dev/null 2>&1 || true
  docker buildx create --name "$builder" --driver docker-container --bootstrap > "$L/aihub-builder.log" 2>&1 || die "建不了 builder $builder"
  created=1
else
  run docker buildx create --name "$builder" --driver docker-container --bootstrap
fi
for arch in "${ARCHES[@]}"; do
  tag=${PFX}aihub:$arch
  ctx=$out/ctx-$arch
  file=polyforge-aihub-$VERSION-$arch.tar.zst
  run mkdir -p "$ctx"
  # Modes set, not inherited: the Dockerfile's COPY keeps the context's, and a release shell's umask 077 built aihub 0700.
  run install -m 0755 "$W/pf-artifact/$arch/aihub" "$ctx/aihub"
  run install -m 0644 "$src/deploy/Dockerfile" "$ctx/Dockerfile"
  run_in "$ctx" "$L/aihub-image-$arch.log" flock "$HEAVY_LOCK" docker buildx build --builder "$builder" \
    --platform "linux/$arch" --provenance=false --progress plain \
    --output type=docker --output "type=docker,dest=$out/image-$arch.tar,compression=uncompressed,force-compression=true" \
    -t "$tag" . ||
    die "AIHub 镜像 $arch 构建失败（见 $L/aihub-image-$arch.log；arm64 在 QEMU 下构建，binfmt 丢了就 docker run --privileged --rm tonistiigi/binfmt --install arm64）"
  want=$(dryval '<pf 的 aihub sha256>' awk -v f="$arch/aihub" '$2 == f { print $1 }' "$W/pf-artifact/SHA256SUMS")
  note "核对 $tag（aihub_image_ok）：平台 linux/$arch，入口是 /aihub、没有 Cmd；存档 index.json 一个镜像、manifest.json 的 Config = 镜像 ID；镜像里 /aihub 的 sha256 = W/pf-artifact/SHA256SUMS 的 $arch/aihub；/aihub --version = v$VERSION；无网络、空 /data 起容器，120 秒内 127.0.0.1:8080 有 HTTP 应答"
  note "W/aihub/image-$arch.tar | zstd -19 -T0 → W/aihub/$file；W/aihub/${file%.tar.zst}.json ← platform、imageId、manifestDigest、aihub.sha256"
  dry && continue
  docker image inspect "$tag" > "$out/inspect-$arch.json" || die "读不到 $tag 的 inspect"
  got=$(docker run --rm --pull=never --platform "linux/$arch" --network none --entrypoint sha256sum "$tag" /aihub | cut -d ' ' -f1) || got=
  version=$(docker run --rm --pull=never --platform "linux/$arch" --network none --entrypoint /aihub "$tag" --version) || version=
  probe=${PFX}aihub-probe
  docker rm -f "$probe" > /dev/null 2>&1 || true
  docker run -d --rm --name "$probe" --pull=never --platform "linux/$arch" --network none "$tag" > /dev/null || die "$tag 起不来"
  answered=
  for _ in $(seq 60); do
    code=$(docker exec "$probe" curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/ 2> /dev/null || true)
    if [[ $code =~ ^[1-5][0-9][0-9]$ ]]; then answered=$code; break; fi
    sleep 2
  done
  docker logs "$probe" > "$L/aihub-probe-$arch.log" 2>&1 || true
  docker rm -f "$probe" > /dev/null 2>&1 || true
  digest=$(aihub_image_ok "$arch" "$VERSION" "$out/image-$arch.tar" "$out/inspect-$arch.json" "$want" "$got" "$version" "${answered:-000}") ||
    die "$tag 没通过核对（原因见上一行；探针日志 $L/aihub-probe-$arch.log）"
  id=$(jq -r '.[0].Id' "$out/inspect-$arch.json")
  zstd -q -19 -T0 -o "$out/$file" "$out/image-$arch.tar" || die "压缩 $file 失败"
  (cd "$out" && sha256sum "$file" > "$file.sha256")
  jq -n --arg p "linux/$arch" --arg i "$id" --arg d "$digest" --arg a "$want" \
    '{platform: $p, imageId: $i, manifestDigest: $d, aihub: {sha256: $a}}' > "$out/${file%.tar.zst}.json"
  say "aihub $tag $id（manifest $digest；/aihub = pf 的 $arch/aihub，$version，HTTP $answered）→ $file $(stat -c %s "$out/$file") B"
done
# the channel files hold the archives now (zstd): the uncompressed ones and the build contexts go
run rm -f "$out/image-amd64.tar" "$out/image-arm64.tar"
run rm -rf "$out/ctx-amd64" "$out/ctx-arm64"
run docker buildx rm "$builder"
created=0
