# shellcheck shell=bash
# lib/aihub-build.sh: the shared AIHub's helpers, build loop and deploy package, sourced by lib/common.sh (the kit's
# steps) and by tools/dev-build.sh. Nothing here reads the release config: paths, versions and revisions are arguments,
# and only this file knows the image architectures (ARCHES). The dry-run-aware runners live here too so both callers
# print and run the same commands.

# shellcheck source=entry.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/entry.sh"

ARCHES=(arm64 amd64)                             # the shared AIHub's image architectures

# ---------------------------------------------------------------- dry-run aware runners
dry() { [[ ${DRY:-0} == 1 ]]; }
shq() { local out='' a; for a in "$@"; do out+="$(printf '%q' "$a") "; done; printf '%s' "${out% }"; }
note() { if dry; then printf '    # %s\n' "$*"; fi; }   # a dry-run explanation line
run() { if dry; then printf '    $ %s\n' "$(shq "$@")"; else "$@"; fi; }
run_to() {   # run_to LOG CMD...: CMD's stdout and stderr into LOG (never a pipe); CMD's exit code
  local log=$1
  shift
  if dry; then printf '    $ %s > %s 2>&1\n' "$(shq "$@")" "$log"; else "$@" > "$log" 2>&1; fi
}
run_in() {   # run_in DIR LOG CMD...: as run_to, in DIR
  local dir=$1 log=$2
  shift 2
  if dry; then printf '    $ (cd %s && %s) > %s 2>&1\n' "$dir" "$(shq "$@")" "$log"; else (cd "$dir" && "$@") > "$log" 2>&1; fi
}
dryval() {   # dryval PLACEHOLDER CMD...: CMD's output, or PLACEHOLDER in a dry run
  local placeholder=$1
  shift
  if dry; then printf '%s' "$placeholder"; else "$@"; fi
}

# aihub_deploy_ready DEPLOY_SH: the deploy package's deploy.sh has the server mode (--on-server) the Mac app's
# 「升级…」 runs it in on the AIHub's server; without it the release's aihub series could not be installed.
aihub_deploy_ready() {
  grep -q -e '--on-server' "$1" 2> /dev/null && return 0
  echo "$1 没有服务器模式（--on-server）：Mac 应用的「升级…」在 AIHub 的服务器上用它装部署包，没有它这一版的 aihub 系列装不上（deploy.sh 的服务器模式）" >&2
  return 1
}
# aihub_kit SRC OUT EPOCH VERSIONS: the shared AIHub's deploy package from the source tree SRC → OUT: deploy.sh
# (SRC/.polyforge/deploy.sh, mode 755), sql/<version>/ (SRC/deploy/sql's version directories, which deploy.sh's
# on-server mode applies; embed.go stays out; sealed by sql/SHA256SUMS, one line per file, which deploy.sh checks),
# docker-compose.yml (the production shape, for reference) and released-versions (the file VERSIONS: the versions a
# server may run, released_versions). A gzip'd tar of sorted names, owner 0, every mtime EPOCH and no gzip time: one
# snapshot and one VERSIONS, one set of bytes.
aihub_kit() {
  local src=$1 out=$2 epoch=$3 versions=$4 tmp d rc
  [[ -f $versions ]] || { echo "aihub_kit：没有版本清单 $versions" >&2; return 1; }
  if [[ ! -f $src/.polyforge/deploy.sh || ! -d $src/deploy/sql || ! -f $src/deploy/docker-compose.yml ]]; then
    echo "aihub_kit：$src 缺 .polyforge/deploy.sh、deploy/sql 或 deploy/docker-compose.yml" >&2
    return 1
  fi
  aihub_deploy_ready "$src/.polyforge/deploy.sh" || return 1
  tmp=$(mktemp -d) || return 1
  mkdir "$tmp/kit" "$tmp/kit/sql" && cp "$src/.polyforge/deploy.sh" "$tmp/kit/deploy.sh" &&
    cp "$src/deploy/docker-compose.yml" "$tmp/kit/docker-compose.yml" || { rm -rf "$tmp"; return 1; }
  for d in "$src"/deploy/sql/v*/; do
    [[ -d $d ]] || continue
    cp -R "$d" "$tmp/kit/sql/" || { rm -rf "$tmp"; return 1; }
  done
  # sql/SHA256SUMS seals the SQL tree (deploy.sh --on-server checks every file and refuses one it does not name);
  # released-versions: the versions a server may run (a running pre-release that is not one is refused there)
  (cd "$tmp/kit/sql" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | xargs -r sha256sum) > "$tmp/SHA256SUMS" &&
    mv "$tmp/SHA256SUMS" "$tmp/kit/sql/SHA256SUMS" && cp "$versions" "$tmp/kit/released-versions" || { rm -rf "$tmp"; return 1; }
  chmod -R u=rwX,go=rX "$tmp/kit" && chmod 755 "$tmp/kit/deploy.sh" &&
    tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$epoch" -C "$tmp/kit" -cf "$tmp/kit.tar" . &&
    gzip -n -9 -c "$tmp/kit.tar" > "$out"
  rc=$?
  rm -rf "$tmp"
  return "$rc"
}
# shipped_revs REPO STATE_DIR: the revisions whose deploy/sql a shared AIHub may run: every v* tag of REPO (the GHCR
# releases and the tagged ones), and the commit of every release this kit recorded (STATE_DIR/releases.tsv, column 6:
# a Bundle channel release has no tag). released_versions REPO STATE_DIR: their versions (v-prefixed), sorted, each once.
shipped_revs() {
  local repo=$1 state_dir=${2:-}
  git -C "$repo" tag -l 'v[0-9]*' || return
  [[ -z $state_dir || ! -f $state_dir/releases.tsv ]] ||
    awk -F '\t' 'NF >= 6 && $6 ~ /^[0-9a-f]{40}$/ { print $6 }' "$state_dir/releases.tsv"
}
released_versions() {
  local repo=$1 state_dir=${2:-}
  {
    git -C "$repo" tag -l 'v[0-9]*'
    [[ -z $state_dir || ! -f $state_dir/releases.tsv ]] ||
      awk -F '\t' '$1 ~ /^[0-9]+\.[0-9]+\.[0-9]+/ { print "v" $1 }' "$state_dir/releases.tsv"
  } | LC_ALL=C sort -u
}
# sql_frozen REPO COMMIT REV...: the frozen rule (AGENTS.md "Release and deploy") at release
# time: every deploy/sql/<v> of COMMIT's tree that a shipped revision REV also carries must be REV's, byte for byte
# (the same git tree) - the retired internal v2.4-v2.20 line excepted, as deploy.sh excepts it. A
# server that took the old upgrade.sql reads an edited one as applied (its probe is structural) and never runs the
# change; deploy.sh --on-server has no git to compare, so this check, when the package is cut, is the one there.
# Prints each dir that differs (and the revision), fails when any does or a revision cannot be read.
sql_frozen() {
  local repo=$1 c=$2 v want rev got bad=0 dirs
  shift 2
  git -C "$repo" rev-parse -q --verify "$c^{commit}" > /dev/null || { echo "读不到提交 $c"; return 1; }
  dirs=$(git -C "$repo" ls-tree --name-only "$c:deploy/sql" 2> /dev/null) || dirs=""
  for rev in "$@"; do
    git -C "$repo" rev-parse -q --verify "$rev^{commit}" > /dev/null || { echo "读不到已发版本 $rev（不能比对它发出的 deploy/sql）"; bad=1; continue; }
    for v in $dirs; do
      [[ $v =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && ! $v =~ ^v2\.([4-9]|1[0-9]|20)\.(0|[1-9][0-9]*)$ ]] || continue
      got=$(git -C "$repo" rev-parse -q --verify "$rev:deploy/sql/$v" 2> /dev/null) || continue
      want=$(git -C "$repo" rev-parse "$c:deploy/sql/$v") || return 1
      [[ $got == "$want" ]] || { echo "deploy/sql/$v 已由 $rev 发出，本次提交里的不同（已发出的目录冻结：改动写成新的版本目录）"; bad=1; }
    done
  done
  return "$bad"
}
# aihub_image_ok ARCH VERSION TAR INSPECT WANT_SHA GOT_SHA GOT_VERSION HTTP_CODE: checks of a built shared AIHub image,
# without Docker. INSPECT is the loaded image's docker image inspect, TAR the archive BuildKit wrote in the same build;
# the rest is what the build read from the image. Passes when the image is linux/ARCH, starts /aihub (Entrypoint[0], no
# Cmd), the archive's index.json names one manifest and its manifest.json's Config is the image's ID, /aihub's sha256 is
# WANT_SHA (64 hex), `/aihub --version` is exactly vVERSION and the probe got an HTTP status; prints that manifest's
# digest. A failed check says which, on stderr.
aihub_image_ok() {
  local arch=$1 v=$2 tar=$3 inspect=$4 want=$5 got=$6 version=$7 code=$8 id digest
  id=$(jq -r '.[0].Id // ""' "$inspect" 2> /dev/null)
  [[ $id =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "inspect 里没有镜像 ID（$inspect）" >&2; return 1; }
  jq -e --arg a "$arch" '.[0].Os == "linux" and .[0].Architecture == $a' "$inspect" > /dev/null 2>&1 ||
    { echo "镜像平台是 $(jq -r '"\(.[0].Os)/\(.[0].Architecture)"' "$inspect" 2> /dev/null)，应为 linux/$arch" >&2; return 1; }
  jq -e '(.[0].Config.Entrypoint // [])[0] == "/aihub" and ((.[0].Config.Cmd // []) | length) == 0' "$inspect" > /dev/null 2>&1 ||
    { echo "镜像入口是 $(jq -c '.[0].Config.Entrypoint' "$inspect")、Cmd $(jq -c '.[0].Config.Cmd' "$inspect")，应为 /aihub 启动、没有 Cmd" >&2; return 1; }
  digest=$(tar -xOf "$tar" index.json 2> /dev/null | jq -r 'if (.manifests | length) == 1 then .manifests[0].digest else "" end' 2> /dev/null)
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "存档 $tar 的 index.json 不是一个镜像" >&2; return 1; }
  tar -xOf "$tar" manifest.json 2> /dev/null | jq -e --arg c "blobs/sha256/${id#sha256:}" 'length == 1 and .[0].Config == $c' > /dev/null 2>&1 ||
    { echo "存档 $tar 的 config 不是镜像 $id" >&2; return 1; }
  [[ $want =~ ^[0-9a-f]{64}$ && $got == "$want" ]] || { echo "镜像里 /aihub 的 sha256 是「$got」，pf 的 $arch/aihub 是「$want」" >&2; return 1; }
  [[ $version == "v$v" ]] || { echo "/aihub --version 是「$version」，应为 v$v" >&2; return 1; }
  [[ $code =~ ^[1-5][0-9][0-9]$ ]] || { echo "无网络、空 /data 起容器，120 秒内 127.0.0.1:8080 没有 HTTP 应答（「$code」）" >&2; return 1; }
  printf '%s\n' "$digest"
}
# aihub_items W VERSION: stage.sh's aihub items (vm/lib/stage.mjs's shape), one JSON line per arch from
# W/aihub/polyforge-aihub-<v>-<arch>.json: its archive beside it, the deploy package, imageId, manifestDigest and the
# image's aihub sha256. Fails for a description that is not that arch's.
# Optional DIR holds the files directly instead of W/aihub.
aihub_items() {
  local v=$2 dir=${3:-$1/aihub} arch f
  for arch in "${ARCHES[@]}"; do
    f=$dir/polyforge-aihub-$v-$arch
    jq -ce --arg a "$arch" --arg f "$f.tar.zst" --arg d "$dir/polyforge-aihub-deploy-$v.tar.gz" \
      'if .platform == "linux/\($a)" then {kind: "aihub", arch: $a, file: $f, deploy: $d,
         payload: {imageId: .imageId, manifestDigest: .manifestDigest, aihub: {sha256: .aihub.sha256}}} else error("platform") end' \
      "$f.json" 2> /dev/null || { echo "aihub_items：$f.json 不是 linux/$arch 的 AIHub 描述" >&2; return 1; }
  done
}

# ---------------------------------------------------------------- build and deploy package
# aihub_deploy_package SRC OUT VERSION REPO COMMIT STATE_DIR VERSIONS_FILE: cut OUT/polyforge-aihub-deploy-VERSION.tar.gz
# from SRC only when SRC's deploy/sql directories are those every shipped revision carries (sql_frozen against REPO's
# tags and STATE_DIR/releases.tsv); VERSIONS_FILE receives released_versions (REPO, STATE_DIR). Writes the package's
# .sha256 and prints its line; dry-run prints the notes instead. No deploy package when the frozen rule fails.
aihub_deploy_package() {
  local src=$1 out=$2 version=$3 repo=$4 commit=$5 state_dir=$6 versions_file=$7
  local kit=polyforge-aihub-deploy-$version.tar.gz frozen epoch
  note "W/aihub/$kit ← 快照的 $src/.polyforge/deploy.sh（deploy.sh）、$src/deploy/sql 的版本目录（sql/）、$src/deploy/docker-compose.yml；按名排序、属主 0、mtime 为发布提交的时间"
  note "目录冻结：快照的 deploy/sql 与每个已发版本（v* tag、releases.tsv 记的发布）发出的同名目录逐字节相同；部署包带 sql/SHA256SUMS 与 released-versions"
  dry && return 0
  # shellcheck disable=SC2046 # one revision per word
  frozen=$(sql_frozen "$repo" "$commit" $(shipped_revs "$repo" "$state_dir")) || die "目录冻结不成立，不打部署包：$frozen"
  epoch=$(git -C "$repo" log -1 --format=%ct "$commit") || die '读不到发布提交的时间'
  released_versions "$repo" "$state_dir" > "$versions_file" || die '读不到已发版本'
  aihub_kit "$src" "$out/$kit" "$epoch" "$versions_file" || die "打不出部署包 $kit"
  (cd "$out" && sha256sum "$kit" > "$kit.sha256")
  printf '%s\n' "部署包 $kit $(stat -c %s "$out/$kit") B sha256 $(cut -d ' ' -f1 "$out/$kit.sha256")"
}

# aihub_build_images SRC OUT VERSION ARTIFACTS LOGS PREFIX BUILDER LOCK: per ARCHES arch, build the image from
# SRC/deploy/Dockerfile with ARTIFACTS/linux-<arch>/aihub (checked against ARTIFACTS/SHA256SUMS), load it as
# PREFIXaihub:<arch> and write the archive BuildKit emits in the same build, check it with aihub_image_ok, then write
# OUT/polyforge-aihub-VERSION-<arch>.tar.zst (+ .sha256) and its .json description. BUILDER is created and removed here
# (its docker-container driver runs the arm64 build under QEMU and probes the image); LOCK serializes heavy builds.
# The uncompressed archives and build contexts are removed; loaded images are left for the caller to clean up.
aihub_build_images() (
  local src=$1 out=$2 version=$3 artifacts=$4 logs=$5 prefix=$6 builder=$7 lock=$8
  local arch tag ctx file want got version_out probe answered code digest id created=0
  cleanup() {
    dry && return 0
    docker rm -f "${prefix}aihub-probe" > /dev/null 2>&1 || true
    if (( created )); then docker buildx rm "$builder" > /dev/null 2>&1 || true; fi
  }
  trap cleanup EXIT
  if ! dry; then
    docker buildx rm "$builder" > /dev/null 2>&1 || true
    docker buildx create --name "$builder" --driver docker-container --bootstrap > "$logs/aihub-builder.log" 2>&1 || die "建不了 builder $builder"
    created=1
  else
    run docker buildx create --name "$builder" --driver docker-container --bootstrap
  fi
  for arch in "${ARCHES[@]}"; do
    tag=${prefix}aihub:$arch
    ctx=$out/ctx-$arch
    file=polyforge-aihub-$version-$arch.tar.zst
    run mkdir -p "$ctx"
    # Modes set, not inherited: the Dockerfile's COPY keeps the context's, and a release shell's umask 077 built aihub 0700.
    run install -m 0755 "$artifacts/linux-$arch/aihub" "$ctx/aihub"
    run install -m 0644 "$src/deploy/Dockerfile" "$ctx/Dockerfile"
    run_in "$ctx" "$logs/aihub-image-$arch.log" flock "$lock" docker buildx build --builder "$builder" \
      --platform "linux/$arch" --provenance=false --progress plain \
      --output type=docker --output "type=docker,dest=$out/image-$arch.tar,compression=uncompressed,force-compression=true" \
      -t "$tag" . ||
      die "AIHub 镜像 $arch 构建失败（见 $logs/aihub-image-$arch.log；arm64 在 QEMU 下构建，binfmt 丢了就 docker run --privileged --rm tonistiigi/binfmt --install arm64）"
    want=$(dryval '<pf 的 aihub sha256>' awk -v f="linux-$arch/aihub" '$2 == f { print $1 }' "$artifacts/SHA256SUMS")
    note "核对 $tag（aihub_image_ok）：平台 linux/$arch，入口是 /aihub、没有 Cmd；存档 index.json 一个镜像、manifest.json 的 Config = 镜像 ID；镜像里 /aihub 的 sha256 = W/pf-artifact/SHA256SUMS 的 linux-$arch/aihub；/aihub --version = v$version；无网络、空 /data 起容器，120 秒内 127.0.0.1:8080 有 HTTP 应答"
    note "W/aihub/image-$arch.tar | zstd -19 -T0 → W/aihub/$file；W/aihub/${file%.tar.zst}.json ← platform、imageId、manifestDigest、aihub.sha256"
    dry && continue
    docker image inspect "$tag" > "$out/inspect-$arch.json" || die "读不到 $tag 的 inspect"
    got=$(docker run --rm --pull=never --platform "linux/$arch" --network none --entrypoint sha256sum "$tag" /aihub | cut -d ' ' -f1) || got=
    version_out=$(docker run --rm --pull=never --platform "linux/$arch" --network none --entrypoint /aihub "$tag" --version) || version_out=
    probe=${prefix}aihub-probe
    docker rm -f "$probe" > /dev/null 2>&1 || true
    docker run -d --rm --name "$probe" --pull=never --platform "linux/$arch" --network none "$tag" > /dev/null || die "$tag 起不来"
    answered=
    for _ in $(seq 60); do
      code=$(docker exec "$probe" curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/ 2> /dev/null || true)
      if [[ $code =~ ^[1-5][0-9][0-9]$ ]]; then answered=$code; break; fi
      sleep 2
    done
    docker logs "$probe" > "$logs/aihub-probe-$arch.log" 2>&1 || true
    docker rm -f "$probe" > /dev/null 2>&1 || true
    digest=$(aihub_image_ok "$arch" "$version" "$out/image-$arch.tar" "$out/inspect-$arch.json" "$want" "$got" "$version_out" "${answered:-000}") ||
      die "$tag 没通过核对（原因见上一行；探针日志 $logs/aihub-probe-$arch.log）"
    id=$(jq -r '.[0].Id' "$out/inspect-$arch.json")
    zstd -q -19 -T0 -o "$out/$file" "$out/image-$arch.tar" || die "压缩 $file 失败"
    (cd "$out" && sha256sum "$file" > "$file.sha256")
    jq -n --arg p "linux/$arch" --arg i "$id" --arg d "$digest" --arg a "$want" \
      '{platform: $p, imageId: $i, manifestDigest: $d, aihub: {sha256: $a}}' > "$out/${file%.tar.zst}.json"
    printf '%s\n' "aihub $tag $id（manifest $digest；/aihub = pf 的 linux-$arch/aihub，$version_out，HTTP $answered）→ $file $(stat -c %s "$out/$file") B"
  done
  # the channel files hold the archives now (zstd): the uncompressed ones and the build contexts go
  run rm -f "$out/image-amd64.tar" "$out/image-arm64.tar"
  run rm -rf "$out/ctx-amd64" "$out/ctx-arm64"
  run docker buildx rm "$builder"
  created=0
)
