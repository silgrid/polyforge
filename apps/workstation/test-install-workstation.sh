#!/usr/bin/env bash
# Installer tests in three modes.
#
# (default) Offline contract tests. All Docker commands go to a recording mock
# whose images, containers, networks and volumes live in a fixture directory. The
# installer runs from a fixture package (image.json and channel.json pinning two
# fixture images; segfetch.sh replaced by a recording stand-in, the real one has
# channel/test/run-tests.sh). The mock runs the installer's root helpers (the
# owner of station/, the volume migration, stage 0's offline revert) itself on the
# host paths their mounts name, a volume's content being a fixture directory, so
# as root the migration copies, verifies and renames real files. The kernel modules the container engine needs are read
# from a stand-in root (PF_INSTALL_TEST_KMOD_ROOT: proc/modules, lib/modules, etc/modules-load.d) and loaded by a
# recording modprobe stand-in, never this machine's. The host and the installer run as root only (README: 主机用户), so
# the tests run as root too and fail at once as another user; one case runs the installer as nobody and sees it
# refuse. WORKSTATION_TEST_REAL_COMPOSE=1 also renders each configuration
# with the local Docker Compose CLI (no Docker engine resources are created).
#
# --real: the scenario below on this machine's Docker (root; inside unshare -n with lo up, for the local HTTPS
# channel). --dind VERSIONS (e.g. 23,24,27): the same scenario inside throwaway Docker-in-Docker engines of those
# versions, from an offline package (the image files next to the installer) with the engine cut off the network.
# See the real-Docker section at the end of this header block.
set -euo pipefail
umask 077
export LC_ALL=C
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# The installer runs as root only, so do its tests (the header).
[[ $(id -u) == 0 ]] || { printf 'FAIL: test-install-workstation.sh runs as root: the installer runs as root only\n' >&2; exit 1; }

# ---------------------------------------------------------------------------------------------------------------
# Real Docker (--real, --dind VERSIONS; --scenario DIR MODE is the part both run, also inside a DinD engine).
# Fixture images built on this machine from busybox:1.37 stand in for the host image: a stage 0 stand-in whose
# `boot` adopts the image's release into selection.json and then serves /api/web-auth (good) or reports hold
# (broken), whose `status` and `revert` follow boot/CONTRACT.md I1.18, and a Caddy stand-in. They are saved as
# zstd files (the host images over 12 MiB, so segfetch.sh uses 10 connections) and packed by package-installer.sh into three packages: v1 (good, release 1), v2 (good, release 2),
# v3 (broken, release 3). Every name starts with pf286-d26-lnx-, or PF_INSTALL_TEST_REAL_PREFIX when set (a test run
# that shares this Docker with others names its own; PF_INSTALL_TEST_NAME_PREFIX hands it to the installer); the
# fixtures, the test's projects, volumes, images and DinD engines are removed at the end. TMPDIR must be a directory
# the Docker daemon sees at the same path (a bind source).
# The proxy variables of the shell running the tests never reach an installer (it passes them into the host); the
# proxy cases set their own.
unset http_proxy HTTP_PROXY https_proxy HTTPS_PROXY no_proxy NO_PROXY
# kmod_root DIR STATE STATE [persisted]: a stand-in root for the kernel modules the container engine needs (nft_masq,
# nft_nat), each STATE one of loaded, builtin, shipped (in modules.dep, not loaded) or absent, in that order of the
# modules; persisted: etc/modules-load.d/polyforge-kiri.conf already names the loaded ones.
kmod_root() {
  local dir=$1 module state release persisted=${4:-}
  release=$(uname -r)
  shift
  mkdir -p "$dir/proc" "$dir/etc" "$dir/lib/modules/$release"
  : > "$dir/proc/modules"
  : > "$dir/lib/modules/$release/modules.dep"
  : > "$dir/lib/modules/$release/modules.builtin"
  for module in nft_masq nft_nat; do
    state=$1
    shift
    case $state in
      loaded) printf '%s 12288 1 - Live 0x0000000000000000
' "$module" >> "$dir/proc/modules"
        printf 'kernel/net/netfilter/%s.ko.zst: kernel/net/netfilter/nf_tables.ko.zst
' "$module" >> "$dir/lib/modules/$release/modules.dep" ;;
      builtin) printf 'kernel/net/netfilter/%s.ko
' "$module" >> "$dir/lib/modules/$release/modules.builtin" ;;
      shipped) printf 'kernel/net/netfilter/%s.ko.zst: kernel/net/netfilter/nf_tables.ko.zst
' "$module" >> "$dir/lib/modules/$release/modules.dep" ;;
      absent) ;;
      *) return 1 ;;
    esac
  done
  if [[ $persisted == persisted ]]; then
    mkdir -p "$dir/etc/modules-load.d"
    { printf '# written before\n'; sed -n 's/^\([a-z_]*\) .*/\1/p' "$dir/proc/modules"; } > "$dir/etc/modules-load.d/polyforge-kiri.conf"
  fi
}
lnx=${PF_INSTALL_TEST_REAL_PREFIX:-pf286-d26-lnx-}
[[ $lnx =~ ^[a-z0-9][a-z0-9-]{0,30}-$ ]] || { printf 'FAIL: invalid PF_INSTALL_TEST_REAL_PREFIX\n' >&2; exit 1; }
real_fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
# real_fixtures DIR: images, their zstd files (DIR/files) and three unpacked packages (DIR/pkg1..3), a channel.json
# whose origin is https://127.0.0.1:PORT (DIR/port).
real_fixtures() {
  local dir=$1 ctx=$1/ctx n release behaviour key_id
  mkdir -p "$ctx/bootstrap" "$dir/files" "$dir/out"
  cat > "$ctx/bootstrap/enter-station.sh" <<'SH'
#!/bin/sh
# Stand-in entrypoint: the real one starts the engine gate and gives root the passwd home HOME; these tests run as root.
exec "$@"
SH
  cat > "$ctx/bootstrap/bootloader" <<'SH'
#!/bin/sh
# Stand-in stage 0. `boot`: this image's release becomes current (the one before previous), then the Bundle serves
# (good) or ends in hold (hold). `status`, `revert`, `aihub`: its subcommands.
. /opt/polyforge/bootstrap/fake.env
c=/var/lib/polyforge/station/components
refuse() { printf '{"status":"refused","mode":"offline","reason":"%s","current":null}\n' "$1"; echo "$1" >&2; exit 3; }
if [ "$1" = boot ]; then
mkdir -p "$c"
cur=$(sed -n 's/.*"current":\({[^}]*}\).*/\1/p' "$c/selection.json" 2>/dev/null)
case $cur in
  *"\"id\":\"$RELEASE_ID\""*) ;;
  *) printf '{"current":{"version":"%s","id":"%s"},"previous":%s,"pending":null}\n' "$RELEASE_VERSION" "$RELEASE_ID" "${cur:-null}" \
       > "$c/.selection-new" && mv "$c/.selection-new" "$c/selection.json" ;;
esac
echo starting > "$c/fake-state"
trap 'exit 0' TERM INT
if [ "$BEHAVIOUR" = good ]; then
  sleep 2
  mkdir -p /tmp/www/api && echo '{"enabled":true}' > /tmp/www/api/web-auth
  httpd -p 127.0.0.1:30141 -h /tmp/www
  echo running > "$c/fake-state"
else
  sleep 1
  echo hold > "$c/fake-state"
fi
while :; do sleep 1; done
fi
case $1 in
  status)
    state=$(cat "$c/fake-state" 2>/dev/null || echo stopped)
    ready=false
    [ "$state" != running ] || ready=true
    printf '{"abi":1,"image":{"version":"%s","level":1,"seed":"%s"},"live":true,"state":"%s","running":{"id":"%s","version":"%s","mode":"normal","foster":false,"pid":7,"since":"2026-12-03T00:00:00.000Z","ready":%s,"readyAt":null,"transition":null},"selection":%s,"transition":null,"lastOutcome":null,"seedRejected":[],"legacy":[],"crash":null,"error":null}\n' \
      "$RELEASE_VERSION" "$RELEASE_VERSION" "$state" "$RELEASE_ID" "$RELEASE_VERSION" "$ready" "$(cat "$c/selection.json" 2>/dev/null || echo null)"
    ;;
  revert)
    [ "$2" = --expect-current ] && [ "$4" = --to ] || { echo usage >&2; exit 2; }
    sel=$(cat "$c/selection.json")
    case $sel in *"\"current\":{\"version\":\"$RELEASE_VERSION\",\"id\":\"$3\"}"*) ;; *) refuse revert-expect-mismatch ;; esac
    prev=$(printf '%s' "$sel" | sed -n 's/.*"previous":\({[^}]*}\).*/\1/p')
    case $prev in *"\"id\":\"$5\""*) ;; *) refuse revert-target-invalid ;; esac
    printf '{"current":%s,"previous":null,"pending":null}\n' "$prev" > "$c/selection.json"
    printf 'reverted by %s: %s -> %s as %s\n' "$RELEASE_VERSION" "$3" "$5" "$(id -u):$(id -g)" >> "$c/fake-reverts"
    printf '{"status":"reverted","mode":"offline","reason":null,"current":%s}\n' "$prev"
    ;;
  aihub) printf '{"enabled":true,"state":"running"}\n' ;;
  *) echo unknown-command >&2; exit 2 ;;
esac
SH
  cat > "$ctx/node" <<'SH'
#!/bin/sh
# Stand-in node: `node -e …` is Compose's health check (GET /api/web-auth).
case $1 in -e) exec wget -q -O /dev/null http://127.0.0.1:30141/api/web-auth ;; esac
exit 2
SH
  cat > "$ctx/Dockerfile" <<'DOCKERFILE'
FROM busybox:1.37
ARG RELEASE_ID
ARG RELEASE_VERSION
ARG BEHAVIOUR
ARG TEST_LABEL
LABEL ai.silgrid.polyforge.base=1 ai.silgrid.polyforge.base.level=1 ai.silgrid.polyforge.test=$TEST_LABEL
COPY bootstrap/ /opt/polyforge/bootstrap/
COPY node /usr/local/bin/node
RUN printf 'RELEASE_ID=%s\nRELEASE_VERSION=%s\nBEHAVIOUR=%s\n' "$RELEASE_ID" "$RELEASE_VERSION" "$BEHAVIOUR" > /opt/polyforge/bootstrap/fake.env && \
    chmod 755 /opt/polyforge/bootstrap/enter-station.sh /opt/polyforge/bootstrap/bootloader /usr/local/bin/node && \
    head -c 12582912 /dev/urandom > /opt/polyforge/filler
ENTRYPOINT ["/opt/polyforge/bootstrap/enter-station.sh"]
CMD ["/opt/polyforge/bootstrap/bootloader", "boot"]
DOCKERFILE
  for n in 1 2 3; do
    release=$(printf '%08d-0000-4000-8000-%012d' "$n" "$n") behaviour=good
    [[ $n != 3 ]] || behaviour=hold
    printf '%s\n' "$release" > "$dir/release$n"
    docker build -q --build-arg "RELEASE_ID=$release" --build-arg "RELEASE_VERSION=0.3.0-test.$n" --build-arg "BEHAVIOUR=$behaviour" \
      --build-arg "TEST_LABEL=${lnx%-}" \
      -t "${lnx}fx-base:$n" "$ctx" > /dev/null || real_fail "fixture image $n"
    docker save "${lnx}fx-base:$n" | zstd -q -3 -o "$dir/files/polyforge-base-0.3.0-test.$n-amd64.tar.zst" || real_fail "save $n"
  done
  mkdir "$ctx/caddy"
  printf 'FROM busybox:1.37\nLABEL ai.silgrid.polyforge.test=%s-caddy\nCMD ["sh", "-c", "trap \\"exit 0\\" TERM; while :; do sleep 1; done"]\n' \
    "${lnx%-}" > "$ctx/caddy/Dockerfile"
  docker build -q -t "${lnx}fx-caddy:1" "$ctx/caddy" > /dev/null || real_fail 'fixture Caddy image'
  docker save "${lnx}fx-caddy:1" | zstd -q -3 -o "$dir/files/caddy-2.10.2-alpine-fixture-amd64.tar.zst" || real_fail 'save Caddy'
  docker rmi "${lnx}fx-base:1" "${lnx}fx-base:2" "${lnx}fx-base:3" "${lnx}fx-caddy:1" > /dev/null || real_fail 'remove fixture tags'
  openssl genpkey -algorithm ed25519 -out "$dir/key.pem" 2> /dev/null || real_fail 'test key'
  openssl pkey -in "$dir/key.pem" -pubout -out "$dir/pub.pem" || real_fail 'test key'
  key_id=$(node "$here/channel/envelope.mjs" key-id --name test --public-key "$dir/pub.pem") || real_fail 'key id'
  # shellcheck disable=SC2016 # JavaScript
  node -e 'const fs = require("fs"); const [port, id, pem, out] = process.argv.slice(1);
    fs.writeFileSync(out, JSON.stringify({ channel: "test", origins: [`https://127.0.0.1:${port}`], root: "/-/ch", keyId: id,
      publicKeyPem: fs.readFileSync(pem, "utf8") }) + "\n");' "$(< "$dir/port")" "$key_id" "$dir/pub.pem" "$dir/channel.json"
  for n in 1 2 3; do
    SOURCE_DATE_EPOCH=0 bash "$here/package-installer.sh" "v0.3.0-dev.90$n" "$dir/out" \
      --base "$dir/files/polyforge-base-0.3.0-test.$n-amd64.tar.zst" --caddy "$dir/files/caddy-2.10.2-alpine-fixture-amd64.tar.zst" \
      --caddy-source docker.io/library/caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d \
      --channel "$dir/channel.json" > /dev/null || real_fail "package $n"
    mkdir "$dir/pkg$n"
    tar -xzf "$dir/out/polyforge-host-installer-v0.3.0-dev.90$n.tar.gz" -C "$dir/pkg$n"
  done
  # package-installer.sh: the same inputs give the same bytes; the manifest describes the archive and repeats
  # image.json; unusable inputs are refused.
  package() { # OUT BASE [CHANNEL]
    SOURCE_DATE_EPOCH=0 bash "$here/package-installer.sh" v0.3.0-dev.901 "$1" --base "$2" \
      --caddy "$dir/files/caddy-2.10.2-alpine-fixture-amd64.tar.zst" \
      --caddy-source docker.io/library/caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d \
      --channel "${3:-$dir/channel.json}"
  }
  package "$dir/again" "$dir/files/polyforge-base-0.3.0-test.1-amd64.tar.zst" > /dev/null || real_fail 'package again'
  for file in polyforge-host-installer-v0.3.0-dev.901.tar.gz polyforge-host-installer-v0.3.0-dev.901.manifest.json; do
    cmp -s "$dir/out/$file" "$dir/again/$file" || real_fail "package-installer.sh is not reproducible: $file"
  done
  # A development build and a bridge version package like any other; a misspelled one is refused.
  for v in v0.3.0-rc.4.dev.1 v0.3.0-rc.3.1; do
    SOURCE_DATE_EPOCH=0 bash "$here/package-installer.sh" "$v" "$dir/spell-$v" --base "$dir/files/polyforge-base-0.3.0-test.1-amd64.tar.zst" \
      --caddy "$dir/files/caddy-2.10.2-alpine-fixture-amd64.tar.zst" \
      --caddy-source docker.io/library/caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d \
      --channel "$dir/channel.json" > /dev/null || real_fail "package $v"
    [[ $(node -p 'require(process.argv[1]).version' "$dir/spell-$v/polyforge-host-installer-$v.manifest.json") == "${v#v}" ]] ||
      real_fail "installer manifest version for $v"
  done
  ! SOURCE_DATE_EPOCH=0 bash "$here/package-installer.sh" v0.3.0-rc.4.dev "$dir/spell-bad" --base "$dir/files/polyforge-base-0.3.0-test.1-amd64.tar.zst" \
    --caddy "$dir/files/caddy-2.10.2-alpine-fixture-amd64.tar.zst" \
    --caddy-source docker.io/library/caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d \
    --channel "$dir/channel.json" > /dev/null 2>&1 || real_fail 'package-installer.sh took v0.3.0-rc.4.dev'
  # shellcheck disable=SC2016 # JavaScript
  node -e 'const fs = require("fs"), crypto = require("crypto"); const [m, a, i] = process.argv.slice(1);
    const manifest = JSON.parse(fs.readFileSync(m)), image = JSON.parse(fs.readFileSync(i)), bytes = fs.readFileSync(a);
    const ok = manifest.schema === 2 && manifest.kind === "installer" && manifest.version === "0.3.0-dev.901" &&
      manifest.file === "polyforge-host-installer-v0.3.0-dev.901.tar.gz" && manifest.size === bytes.length &&
      manifest.sha256 === crypto.createHash("sha256").update(bytes).digest("hex") &&
      JSON.stringify({ base: manifest.base, caddy: manifest.caddy }) === JSON.stringify(image) &&
      image.base.version === "0.3.0-test.1" && image.base.level === 1 && /^sha256:[0-9a-f]{64}$/.test(image.base.manifestDigest);
    process.exit(ok ? 0 : 1);' "$dir/out/polyforge-host-installer-v0.3.0-dev.901.manifest.json" \
    "$dir/out/polyforge-host-installer-v0.3.0-dev.901.tar.gz" "$dir/pkg1/polyforge-host-installer/image.json" ||
    real_fail 'the installer manifest does not match its archive and image.json'
  [[ $(tar -tzf "$dir/out/polyforge-host-installer-v0.3.0-dev.901.tar.gz" | sort | tr '\n' ' ') == \
     'polyforge-host-installer/ polyforge-host-installer/Caddyfile.linux polyforge-host-installer/README.md polyforge-host-installer/channel.json polyforge-host-installer/compose.linux.yaml polyforge-host-installer/image.json polyforge-host-installer/install-workstation.sh polyforge-host-installer/segfetch.sh ' ]] ||
    real_fail "package contents: $(tar -tzf "$dir/out/polyforge-host-installer-v0.3.0-dev.901.tar.gz" | tr '\n' ' ')"
  cp "$dir/files/caddy-2.10.2-alpine-fixture-amd64.tar.zst" "$dir/files/polyforge-base-9.9.9-amd64.tar.zst"
  if package "$dir/bad1" "$dir/files/polyforge-base-9.9.9-amd64.tar.zst" 2> "$dir/bad.log" || ! grep -q 'the entrypoint is null' "$dir/bad.log"; then
    real_fail 'package-installer.sh took a host image without the entrypoint'
  fi
  rm "$dir/files/polyforge-base-9.9.9-amd64.tar.zst"
  sed 's|"https://127|"http://127|' "$dir/channel.json" > "$dir/channel-http.json"
  if package "$dir/bad2" "$dir/files/polyforge-base-0.3.0-test.1-amd64.tar.zst" "$dir/channel-http.json" 2> "$dir/bad.log" ||
     ! grep -q 'is not an https origin' "$dir/bad.log"; then
    real_fail 'package-installer.sh took an http origin'
  fi
  printf 'PASS: package-installer.sh: reproducible, manifest = archive + image.json, contents, refuses a host image without the entrypoint and http origins\n'
  mkdir -p "$dir/srv/ch/base/amd64" "$dir/srv/ch/deps/amd64"
  cp "$dir"/files/polyforge-base-* "$dir/srv/ch/base/amd64/"
  cp "$dir"/files/caddy-* "$dir/srv/ch/deps/amd64/"
}
# real_scenario DIR MODE: the installs, on the Docker at /var/run/docker.sock. MODE download: the images come from
# the HTTPS channel; offline: the files lie next to each installer, the engine has no network.
real_scenario() {
  local dir=$1 mode=$2 data=$1/data ws=$1/ws port out rc project station before g1 g2 g3 k1 n
  export PF_INSTALL_TEST_NAME_PREFIX=$lnx PF_INSTALL_TEST_GATE='90 180 1'
  # The kernel modules: a stand-in root with both loaded, so the installer never runs modprobe on this kernel.
  kmod_root "$dir/kmod" loaded loaded persisted
  export PF_INSTALL_TEST_KMOD_ROOT=$dir/kmod
  port=$((20000 + RANDOM % 20000))
  out=$dir/output
  if [[ $mode == offline ]]; then for n in 1 2 3; do cp "$dir"/files/*-test.$n-amd64.tar.zst "$dir"/files/caddy-* "$dir/pkg$n/polyforge-host-installer/"; done; fi
  run_real() { # RC PACKAGE ARGS...
    local expected=$1 package=$2
    shift 2
    rc=0
    printf 'real-test-key\n' | "$dir/pkg$package/polyforge-host-installer/install-workstation.sh" "$@" --key-stdin > "$out" 2>&1 || rc=$?
    printf -- '--- install-workstation.sh %s (package %s): exit %s\n' "$*" "$package" "$rc"
    cat "$out"
    ((rc == expected)) || real_fail "exit $rc, expected $expected"
  }
  has() { grep -Fq -- "$1" "$out" || real_fail "missing in the output: $1"; }
  image_of() { docker container inspect --format '{{.Image}}' "$1"; }
  id_of() { docker image inspect --format '{{.Id}}' "$1"; }
  service() { docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$1"; }
  current() { sed -n 's/.*"current":{[^}]*"id":"\([0-9a-f-]*\)".*/\1/p' "$data/station/components/selection.json"; }
  project=${lnx}pf-station-$(printf '%s' "$data" | sha256sum | cut -c1-24)
  printf '== Docker %s, %s\n' "$(docker version --format '{{.Server.Version}}')" "$(docker info --format '{{.Driver}}')"
  # S1 a fresh HTTPS install with the built-in AIHub.
  run_real 0 1 --scheme https --host localhost --port "$port" --bind 127.0.0.1 --data-dir "$data" --workspace-dir "$ws" --aihub
  if [[ $mode == download ]]; then has 'Downloading the host image polyforge-base-0.3.0-test.1-amd64.tar.zst'; has 'Downloading the HTTPS front image (Caddy)'
  else has 'Checking the host image polyforge-base-0.3.0-test.1-amd64.tar.zst next to the installer...'; fi
  has 'Loading the host image into Docker...'
  has 'Bundle: 0.3.0-test.1'
  has 'AIHub: running'
  g1=$(id_of "${lnx}polyforge-base:0.3.0-test.1") k1=$(id_of "${lnx}polyforge-caddy:2.10.2-alpine")
  station=$(service station)
  [[ $(image_of "$station") == "$g1" && $(image_of "$(service caddy)") == "$k1" ]] || real_fail 'S1 runs the pinned images by ID'
  grep -Fxq "    image: $k1" "$data/.pf-station/install.override.yaml" || real_fail 'S1 override names the Caddy image by ID'
  [[ $(current) == "$(< "$dir/release1")" && ! -e $data/.pf-station/downloads ]] || real_fail 'S1 release 1, downloads gone'
  # S2 the same package again: nothing loaded, the station container kept.
  run_real 0 1 --scheme https --host localhost --port "$port" --bind 127.0.0.1 --data-dir "$data" --workspace-dir "$ws"
  if grep -Eq 'Downloading|Loading|Checking the' "$out"; then real_fail 'S2 loaded again'; fi
  [[ $(service station) == "$station" ]] || real_fail 'S2 recreated the station'
  # S3 upgrade to v2.
  run_real 0 2 --upgrade --data-dir "$data"
  has 'Bundle: 0.3.0-test.2'
  g2=$(id_of "${lnx}polyforge-base:0.3.0-test.2")
  [[ $(image_of "$(service station)") == "$g2" && $(current) == "$(< "$dir/release2")" ]] || real_fail 'S3 runs v2, release 2'
  [[ $(< "$data/.pf-station/host-image.json") == "{\"schema\":1,\"base\":{\"current\":\"$g2\",\"previous\":\"$g1\"},\"caddy\":{\"current\":\"$k1\",\"previous\":null}}" ]] ||
    real_fail "S3 host-image.json: $(< "$data/.pf-station/host-image.json")"
  # S4 upgrade to v3, which ends in hold: offline revert with v3, v2 again, exit 10; v1 goes.
  run_real 10 3 --upgrade --data-dir "$data"
  has 'The host did not become healthy on the new image (bundle-hold); going back to the previous image'
  has 'Bundle revert: reverted'
  g3=$(id_of "${lnx}polyforge-base:0.3.0-test.3")
  grep -Fxq "reverted by 0.3.0-test.3: $(< "$dir/release3") -> $(< "$dir/release2") as 0:0" "$data/station/components/fake-reverts" ||
    real_fail 'S4 the revert ran in v3'
  station=$(service station)
  [[ -n $station && $(image_of "$station") == "$g2" && $(current) == "$(< "$dir/release2")" ]] || real_fail 'S4 back on v2, release 2'
  [[ $(docker container inspect --format '{{.State.Health.Status}}' "$station") == healthy ]] || real_fail 'S4 v2 healthy'
  # The previous image runs without HOME=/root and the /root bind (it may be dev.31's), still as root.
  ! grep -Eq '^      HOME: |^        target: /root$' "$data/.pf-station/install.override.yaml" || real_fail 'S4 kept HOME=/root for v2'
  [[ $(docker container inspect --format '{{range .Mounts}}{{if eq .Destination "/root"}}bound{{end}}{{end}}' "$station") != bound ]] ||
    real_fail 'S4 v2 has the /root bind'
  [[ $(< "$data/.pf-station/host-image.json") == "{\"schema\":1,\"base\":{\"current\":\"$g2\",\"previous\":\"$g3\"},\"caddy\":{\"current\":\"$k1\",\"previous\":null}}" ]] ||
    real_fail "S4 host-image.json: $(< "$data/.pf-station/host-image.json")"
  ! docker image inspect "$g1" > /dev/null 2>&1 || real_fail 'S4 v1 kept'
  [[ $(docker image ls --no-trunc --format '{{.ID}}' "${lnx}polyforge-base" | sort -u) == "$(printf '%s\n' "$g2" "$g3" | sort)" ]] ||
    real_fail "S4 base images: $(docker image ls "${lnx}polyforge-base")"
  # S5 v2 again: nothing to load, the previous image stays v3.
  run_real 0 2 --upgrade --data-dir "$data"
  [[ $(< "$data/.pf-station/host-image.json") == "{\"schema\":1,\"base\":{\"current\":\"$g2\",\"previous\":\"$g3\"},\"caddy\":{\"current\":\"$k1\",\"previous\":null}}" ]] ||
    real_fail 'S5 host-image.json'
  # S6 an IPv6 --host: the origin in brackets; the front published on [::1] by this server's Docker (a DinD engine has
  # no IPv6 loopback: 127.0.0.1 there). Nothing listens beyond this server.
  local v6=$dir/v6 v6_port=$((port + 1)) v6_bind=::1 v6_published
  [[ $mode == download ]] || v6_bind=127.0.0.1
  run_real 0 2 --scheme https --host 2001:DB8:0::1 --port "$v6_port" --bind "$v6_bind" --data-dir "$v6/data" --workspace-dir "$v6/ws"
  has "Workstation available at https://[2001:db8::1]:$v6_port/app/"
  project=${lnx}pf-station-$(printf '%s' "$v6/data" | sha256sum | cut -c1-24)
  v6_published=$v6_bind:$v6_port
  [[ $v6_bind != ::1 ]] || v6_published="[::1]:$v6_port"
  [[ $(docker port "$(service caddy)" 443/tcp) == "$v6_published" ]] || real_fail "S6 front published on $(docker port "$(service caddy)")"
  docker container inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$(service station)" |
    grep -Fxq "PF_STATION_ORIGIN=https://[2001:db8::1]:$v6_port" || real_fail 'S6 the station origin'
  docker container inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$(service caddy)" |
    grep -Fxq 'WORKSTATION_HTTPS_HOST=2001:db8::1' || real_fail 'S6 the front signs the bare address'
  # S7 an HTTP install published on a non-loopback address, as installers before dev.31 made it (here the bridge's
  # gateway, which only this server reaches): --upgrade moves it to HTTPS on the same host and port, data kept.
  local mv=$dir/mv mv_port=$((port + 2)) gateway
  gateway=$(docker network inspect bridge --format '{{range .IPAM.Config}}{{.Gateway}}{{end}}')
  [[ $gateway =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || real_fail "S7 bridge gateway: $gateway"
  run_real 0 1 --scheme http --host office.example.com --port "$mv_port" --bind 127.0.0.1 --data-dir "$mv/data" --workspace-dir "$mv/ws"
  project=${lnx}pf-station-$(printf '%s' "$mv/data" | sha256sum | cut -c1-24)
  [[ $(docker port "$(service station)" 30141/tcp) == "127.0.0.1:$mv_port" ]] || real_fail 'S7 HTTP on loopback publishes the station'
  printf 'station content\n' > "$mv/data/station/kept"
  printf 'workspace content\n' > "$mv/ws/kept"
  sed -i "s|^      - \"127.0.0.1:$mv_port:30141\"\$|      - \"$gateway:$mv_port:30141\"|" "$mv/data/.pf-station/install.override.yaml"
  grep -Fxq "      - \"$gateway:$mv_port:30141\"" "$mv/data/.pf-station/install.override.yaml" || real_fail 'S7 fixture override'
  run_real 0 2 --upgrade --data-dir "$mv/data"
  has "Moving the host from http://office.example.com:$mv_port to https://office.example.com:$mv_port: a host published on $gateway is HTTPS only (Caddy in front)."
  has "Workstation available at https://office.example.com:$mv_port/app/"
  [[ $(docker port "$(service caddy)" 443/tcp) == "$gateway:$mv_port" && -z $(docker port "$(service station)") ]] ||
    real_fail 'S7 the front publishes the port, the station nothing'
  docker container inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$(service station)" |
    grep -Fxq "PF_STATION_ORIGIN=https://office.example.com:$mv_port" || real_fail 'S7 the station origin'
  [[ $(< "$mv/data/station/kept") == 'station content' && $(< "$mv/ws/kept") == 'workspace content' ]] || real_fail 'S7 data kept'
  grep -q "\"current\":{[^}]*\"id\":\"$(< "$dir/release2")\"" "$mv/data/station/components/selection.json" || real_fail 'S7 release 2'
  # S8 several hosts on one server (README: 同一台服务器上的多台主机): a second host on the first one's port is refused
  # before anything changes; on its own port it runs beside the first; a stopped host's port is refused too.
  local first second two=$dir/two three=$dir/three two_port=$((port + 3))
  first=${lnx}pf-station-$(printf '%s' "$data" | sha256sum | cut -c1-24)
  second=${lnx}pf-station-$(printf '%s' "$two/data" | sha256sum | cut -c1-24)
  # nothing_of PROJECT: Docker has no container, network or volume of it.
  nothing_of() {
    [[ -z $(docker ps -aq --filter "label=com.docker.compose.project=$1")$(docker network ls -q --filter "label=com.docker.compose.project=$1")$(docker volume ls -q --filter "label=com.docker.compose.project=$1") ]]
  }
  run_real 1 2 --scheme https --host localhost --port "$port" --bind 127.0.0.1 --data-dir "$two/data" --workspace-dir "$two/ws"
  has "端口 $port 已被 Compose 项目 $first 的容器"
  if [[ -e $two ]] || ! nothing_of "$second"; then real_fail 'S8 a refused port changed something'; fi
  run_real 0 2 --scheme https --host localhost --port "$two_port" --bind 127.0.0.1 --data-dir "$two/data" --workspace-dir "$two/ws"
  project=$second
  [[ $(docker port "$(service caddy)" 443/tcp) == "127.0.0.1:$two_port" ]] || real_fail 'S8 the second host publishes its own port'
  project=$first
  [[ -n $(service station) && $(docker port "$(service caddy)" 443/tcp) == "127.0.0.1:$port" ]] || real_fail 'S8 the first host runs on'
  # shellcheck disable=SC2046 # container IDs
  docker stop --time 5 $(docker ps -q --filter "label=com.docker.compose.project=$first") > /dev/null
  run_real 1 2 --scheme https --host localhost --port "$port" --bind 127.0.0.1 --data-dir "$three/data" --workspace-dir "$three/ws"
  has "端口 $port 已被 Compose 项目 $first 的容器"
  if [[ -e $three ]] || ! nothing_of "${lnx}pf-station-$(printf '%s' "$three/data" | sha256sum | cut -c1-24)"; then
    real_fail 'S8 a stopped host'"'"'s refused port changed something'
  fi
  # S9 (--real only) a new host whose front cannot start: its port is taken after the check, by a listener in the
  # network namespace this server's Docker publishes in (the installer's own, under unshare -n, shows nothing). The new
  # host is removed (no container of it), both directories and no configuration stay; with the port free again the
  # same command installs it.
  local nine=$dir/nine nine_port=$((port + 4)) nine_project holder
  if [[ $mode == download && $(readlink /proc/1/ns/net) != "$(readlink /proc/self/ns/net)" ]]; then
    nine_project=${lnx}pf-station-$(printf '%s' "$nine/data" | sha256sum | cut -c1-24)
    # shellcheck disable=SC2016 # JavaScript
    nsenter --net=/proc/1/ns/net node -e 'require("net").createServer().listen(+process.argv[1], "127.0.0.1")' "$nine_port" &
    holder=$!
    for _ in $(seq 50); do
      [[ -n $(nsenter --net=/proc/1/ns/net ss -tln "sport = :$nine_port" | tail -n +2) ]] && break
      sleep 0.1
    done
    run_real 1 2 --scheme https --host localhost --port "$nine_port" --bind 127.0.0.1 --data-dir "$nine/data" --workspace-dir "$nine/ws"
    kill "$holder"
    wait "$holder" 2> /dev/null || true
    has 'The new host did not start (front-start-failed); removing its containers...'
    has 'the new host was removed (nothing of it runs) and both directories were retained'
    [[ -z $(docker ps -aq --filter "label=com.docker.compose.project=$nine_project") ]] || real_fail 'S9 a container of the new host is left'
    [[ -d $nine/data/station && -d $nine/ws ]] || real_fail 'S9 the directories are gone'
    for n in compose.linux.yaml Caddyfile.linux install.override.yaml origin host-image.json new-host; do
      [[ ! -e $nine/data/.pf-station/$n ]] || real_fail "S9 $n is left"
    done
    run_real 0 2 --scheme https --host localhost --port "$nine_port" --bind 127.0.0.1 --data-dir "$nine/data" --workspace-dir "$nine/ws"
    project=$nine_project
    [[ $(docker port "$(service caddy)" 443/tcp) == "127.0.0.1:$nine_port" && ! -e $nine/data/.pf-station/new-host ]] ||
      real_fail 'S9 the rerun installs the host'
    printf 'PASS: real Docker: a new host whose front cannot start is removed, the rerun installs it\n'
  fi
  printf 'PASS: real Docker %s (%s): download/offline package, zstd load, IDs in the override, rerun, --upgrade, offline revert and exit 10, two images kept, IPv6 host, HTTP moved to HTTPS, two hosts on one server and a taken port refused\n' \
    "$(docker version --format '{{.Server.Version}}')" "$mode"
}
# real_cleanup DIR: every Docker object of the test (DinD engines included), then DIR.
real_cleanup() {
  local ids
  ids=$(docker ps -aq --filter "name=^${lnx}dind")
  # shellcheck disable=SC2086 # IDs
  [[ -z $ids ]] || docker rm -f -v $ids > /dev/null
  ids=$(docker ps -a --filter "label=com.docker.compose.project" --format '{{.ID}} {{.Label "com.docker.compose.project"}}' 2>/dev/null |
    awk -v p="$lnx" 'index($2, p) == 1 { print $1 }')
  # shellcheck disable=SC2086 # IDs
  [[ -z $ids ]] || docker rm -f $ids > /dev/null
  for kind in volume network; do
    ids=$(docker "$kind" ls --filter "label=com.docker.compose.project" --format '{{.Name}}' | grep "^$lnx" || true)
    # shellcheck disable=SC2086 # names
    [[ -z $ids ]] || docker "$kind" rm $ids > /dev/null
  done
  ids=$(docker image ls --format '{{.Repository}}:{{.Tag}} {{.ID}}' | awk -v p="$lnx" 'index($1, p) == 1 { print $2 }' | sort -u)
  # shellcheck disable=SC2086 # IDs
  [[ -z $ids ]] || docker rmi -f $ids > /dev/null 2>&1 || true
  ids=$(docker image ls -q --filter "label=ai.silgrid.polyforge.test=${lnx%-}"; docker image ls -q --filter "label=ai.silgrid.polyforge.test=${lnx%-}-caddy")
  # shellcheck disable=SC2086 # IDs
  [[ -z $ids ]] || docker rmi -f $ids > /dev/null 2>&1 || true
  rm -rf -- "$1"
}
case ${1:-} in
  --scenario)
    real_scenario "$2" "$3"
    exit 0
    ;;
  --real|--dind)
    (($(id -u) == 0)) || real_fail 'the real-Docker tests need root'
    for tool in docker node openssl zstd; do command -v "$tool" > /dev/null || real_fail "$tool is required"; done
    real=$(mktemp -d -- "${TMPDIR:-/tmp}/${lnx}real.XXXXXX")
    trap 'real_cleanup "$real"' EXIT
    if [[ $1 == --real ]]; then
      [[ -z $(ip route show default 2>/dev/null) ]] || real_fail 'run --real inside unshare -n with lo up (the local HTTPS channel)'
      openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout "$real/tls.key" -out "$real/tls.crt" \
        -days 1 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 2> /dev/null || real_fail 'TLS certificate'
      mkdir -p "$real/srv"
      node "$here/channel/test/test-server.mjs" --dir "$real/srv" --cert "$real/tls.crt" --key "$real/tls.key" --log "$real/requests.log" \
        > "$real/port" &
      server=$!
      trap 'kill "$server" 2> /dev/null; real_cleanup "$real"' EXIT
      for _ in $(seq 50); do [[ -s $real/port ]] && break; sleep 0.1; done
      real_fixtures "$real"
      export CURL_CA_BUNDLE=$real/tls.crt
      real_scenario "$real" download
      [[ $(grep -c '"range":"bytes=0-0"' "$real/requests.log") -ge 2 ]] || real_fail 'segfetch did not probe Range'
      printf 'PASS: segfetch.sh fetched %s requests over HTTP/1.1\n' "$(grep -c '"http":"1.1"' "$real/requests.log")"
      exit 0
    fi
    printf '0\n' > "$real/port"
    real_fixtures "$real"
    IFS=, read -r -a versions <<< "${2:?--dind VERSIONS, e.g. 23,24,27}"
    failed=0
    for version in "${versions[@]}"; do
      engine=${lnx}dind$version
      docker rm -f -v "$engine" > /dev/null 2>&1 || true
      # The legacy iptables of the older images cannot run on this host; the scenario needs no NAT.
      docker run -d --privileged --name "$engine" -e DOCKER_TLS_CERTDIR= "docker:$version-dind" --iptables=false > /dev/null ||
        real_fail "cannot start docker:$version-dind"
      for _ in $(seq 90); do docker exec "$engine" docker version > /dev/null 2>&1 && break; sleep 1; done
      for attempt in 1 2 3 4; do
        if docker exec "$engine" apk add --no-cache bash coreutils findutils util-linux > "$real/apk.log" 2>&1; then break; fi
        ((attempt < 4)) || { cat "$real/apk.log" >&2; real_fail "apk in $engine"; }
        sleep 5
      done
      docker exec "$engine" mkdir -p /work/case
      tar -C "$real" -cf - pkg1 pkg2 pkg3 files release1 release2 release3 | docker exec -i "$engine" tar -xf - -C /work/case
      docker cp "$here/test-install-workstation.sh" "$engine:/work/test-install-workstation.sh" > /dev/null
      # From here on the engine has no network: nothing can come from Docker Hub.
      docker network disconnect bridge "$engine"
      if docker exec -e "PF_INSTALL_TEST_REAL_PREFIX=$lnx" "$engine" bash /work/test-install-workstation.sh --scenario /work/case offline; then
        printf 'DIND %s: exit 0\n' "$version"
      else
        printf 'DIND %s: FAILED\n' "$version"
        failed=1
      fi
      docker rm -f -v "$engine" > /dev/null
    done
    exit "$failed"
    ;;
esac

work=$(mktemp -d -- "${TMPDIR:-/tmp}/pf-install-test.XXXXXXXX")
work=$(cd -- "$work" && pwd -P)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/bin" "$work/world" "$work/world/images" "$work/world/containers" "$work/world/networks" "$work/world/volumes" \
  "$work/world/volume-data"
export MOCK_WORLD=$work/world MOCK_STATE=$work/mock-state MOCK_TRACE=$work/trace MOCK_REAL_COMPOSE=''
if [[ ${WORKSTATION_TEST_REAL_COMPOSE:-0} == 1 ]]; then
  MOCK_REAL_COMPOSE=$(command -v docker)
fi
export MOCK_ID=sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
# An exact byte value with Compose interpolation and shell metacharacters.
# shellcheck disable=SC2016 # Literal interpolation syntax is part of the fixture.
export MOCK_KEY='fixture:${UNSET_VAR}$ !`"'"'"' key'
export PATH="$work/bin:$PATH"
# Settings that must not leak into the install: contexts, Compose files and
# profiles, and the variables the installer hands to Compose.
export DOCKER_CONTEXT=wrong COMPOSE_PROFILES=https COMPOSE_FILE=wrong PF_STATION_PASSWORD=wrong
# The host user is this user unless a test sets these (sudo).
unset SUDO_UID SUDO_GID SUDO_USER SUDO_COMMAND
export PF_STATION_ORIGIN=https://wrong.example WORKSTATION_IMAGE=wrong WORKSTATION_HTTPS_HOST=wrong.example

cat > "$work/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
[[ $1 == --host && $2 == unix:///var/run/docker.sock && -z ${DOCKER_CONTEXT+x} ]] || exit 99
shift 2
printf '%s\n' "$*" >> "$MOCK_TRACE"
if [[ $* == *"$MOCK_KEY"* || -n ${COMPOSE_FILE+x} || -n ${COMPOSE_PROFILES+x} ]]; then exit 99; fi
fail() { if [[ ${MOCK_FAIL:-} == "$1" ]]; then printf 'mock Docker diagnostic: %s\n' "$MOCK_KEY" >&2; exit 23; fi; }
field() { sed -n "s/^$1=//p" "$2"; }
# Objects of one kind whose `project=` line matches a label filter.
labelled() {
  local kind=$1 project=${2#label=com.docker.compose.project=} item
  for item in "$MOCK_WORLD/$kind"/*; do
    [[ -e $item && $(field project "$item") == "$project" ]] && printf '%s\n' "${item##*/}"
  done
  return 0
}
# An image is a file images/<name> with id= (its local ID), platform=, entrypoint= and tag= lines.
image_file() {
  local item
  for item in "$MOCK_WORLD/images"/*; do
    [[ -e $item ]] || continue
    if [[ $(field id "$item") == "$1" ]] || grep -Fxq "tag=$1" "$item"; then printf '%s\n' "$item"; return 0; fi
  done
  return 1
}
# The selection.json of a station directory: current release UUID, previous release UUID or empty.
write_selection() {
  mkdir -p "$1/components"
  if [[ -n $3 ]]; then
    printf '{"current":{"version":"0.3.0-dev.26","id":"%s"},"previous":{"version":"0.3.0-dev.25","id":"%s"},"pending":null}\n' "$2" "$3"
  else
    printf '{"current":{"version":"0.3.0-dev.25","id":"%s"},"previous":null,"pending":null}\n' "$2"
  fi > "$1/components/selection.json"
}
case $1 in
  info)
    [[ $2 == --format && $3 == '{{.OSType}}/{{.Architecture}} {{.NCPU}} {{.MemTotal}} {{.ServerVersion}}' ]]
    # The engine's CPUs, MemTotal (bytes) and version; default 8 CPUs, 16 GiB, Docker 27.
    printf 'linux/x86_64 %s %s %s\n' "${MOCK_NCPU:-8}" "${MOCK_MEMTOTAL:-17179869184}" "${MOCK_DOCKER_VERSION-27.5.1}"
    ;;
  image)
    [[ -z ${PF_STATION_PASSWORD+x} ]]
    case $2 in
      inspect)
        [[ $3 == --format ]]
        item=$(image_file "$5") || exit 1
        case $4 in
          '{{.Id}} {{.Os}}/{{.Architecture}}') printf '%s %s\n' "$(field id "$item")" "${MOCK_PLATFORM:-$(field platform "$item")}" ;;
          '{{json .Config.Entrypoint}}')
            # Docker 29 fails this template for an image without an entrypoint.
            entrypoint=${MOCK_ENTRYPOINT:-$(field entrypoint "$item")}
            [[ $entrypoint != null ]] || exit 1
            printf '%s\n' "$entrypoint"
            ;;
          *) exit 99 ;;
        esac
        ;;
      load)
        # The archive's lines are the image (id= its config digest, manifest=, platform=, entrypoint=); the
        # containerd store (MOCK_STORE=containerd) reports the manifest digest as its ID.
        [[ $3 == --input && -f $4 ]]
        fail load
        id=$(field id "$4")
        [[ ${MOCK_STORE:-classic} == classic ]] || id=$(field manifest "$4")
        { printf 'id=%s\n' "$id"; grep -E '^(platform|entrypoint)=' "$4"; } > "$MOCK_WORLD/images/loaded-${id:7:12}"
        ;;
      tag)
        fail tag
        item=$(image_file "$3") || exit 1
        for other in "$MOCK_WORLD/images"/*; do sed -i "\\|^tag=$4\$|d" "$other"; done
        printf 'tag=%s\n' "$4" >> "$item"
        ;;
      ls)
        [[ $3 == --no-trunc && $4 == --format && $5 == '{{.ID}}' ]]
        for item in "$MOCK_WORLD/images"/*; do
          [[ -e $item ]] && grep -q "^tag=$6:" "$item" && field id "$item"
        done
        exit 0
        ;;
      rm)
        [[ $3 == --force ]]
        item=$(image_file "$4") || exit 1
        rm -- "$item"
        ;;
      *) exit 99 ;;
    esac
    ;;
  ps)
    # ps-all: the unfiltered listing (the port check, the image clean-up); ps: a filtered one.
    if (($# == 2)); then fail ps-all; else fail ps; fi
    # -aq lists every container, -q the running ones (`running=yes`).
    [[ $2 == -aq || $2 == -q ]]
    all=0
    [[ $2 == -q ]] || all=1
    shift 2
    filters=()
    while (($#)); do [[ $1 == --filter ]]; filters+=("$2"); shift 2; done
    for item in "$MOCK_WORLD/containers"/*; do
      [[ -e $item ]] || continue
      ok=$all
      [[ $(field running "$item") != yes ]] || ok=1
      for filter in "${filters[@]}"; do
        case $filter in
          # Like Docker: a bind source or any mount destination matches.
          volume=*)
            fail ps-volume
            grep -Fxq -e "bind=${filter#volume=}" -e "dest=${filter#volume=}" "$item" || ok=0
            ;;
          label=com.docker.compose.project=*) [[ $(field project "$item") == "${filter#*project=}" ]] || ok=0 ;;
          label=com.docker.compose.service=*) [[ $(field service "$item") == "${filter#*service=}" ]] || ok=0 ;;
          *) exit 99 ;;
        esac
      done
      if ((ok)); then printf '%s\n' "${item##*/}"; fi
    done
    ;;
  container)
    [[ $2 == inspect && $3 == --format ]]
    case $4 in
      '{{.State.Status}}') [[ -f $MOCK_WORLD/containers/$5 ]] || exit 1; printf 'running\n' ;;
      '{{.State.Status}} {{.RestartCount}}')
        [[ -f $MOCK_WORLD/containers/$5 ]] || exit 1
        printf '%s\n' "${MOCK_CONTAINER_STATE:-running 0}"
        ;;
      '{{.Image}}')
        # The image ID of each container (an old station's from the fixture, a Compose one's from the mock up).
        shift 4
        for id; do field image "$MOCK_WORLD/containers/$id"; done
        ;;
      *'com.docker.compose.project.working_dir'*)
        # Each container's Compose project and directory (`workdir=`; a mock up's project is in its own state file).
        shift 4
        for id; do
          project=$(field project "$MOCK_WORLD/containers/$id")
          workdir=$(field workdir "$MOCK_WORLD/containers/$id")
          [[ -n $workdir || ! -f $MOCK_STATE.$project ]] || workdir=$(< "$MOCK_STATE.$project")
          printf '%s\t%s\n' "$project" "$workdir"
        done
        ;;
      '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}}')
        # Limits as Docker reports them: 0 when unset.
        fail limits
        nano=$(field nano "$MOCK_WORLD/containers/$5") memory=$(field memory "$MOCK_WORLD/containers/$5")
        printf '%s %s\n' "${nano:-0}" "${memory:-0}"
        ;;
      *'"PF_STATION_ORIGIN"'*)
        # Only PF_STATION_ORIGIN of the container's environment (an install before .pf-station/origin).
        origin=$(field origin "$MOCK_WORLD/containers/$5")
        if [[ -n $origin ]]; then printf 'PF_STATION_ORIGIN=%s\n' "$origin"; else printf '\n'; fi
        ;;
      *'{{.Destination}}'*)
        # The workspace binds of an old station, one `wsbind=TARGET<TAB>SOURCE` line each.
        sed -n 's/^wsbind=//p' "$MOCK_WORLD/containers/$5"
        ;;
      *'{{.Source}}'*)
        # Docker prints the label, then a newline and the source of each bind.
        printf '%s' "$(field project "$MOCK_WORLD/containers/$5")"
        while IFS= read -r source; do printf '\n%s' "$source"; done < <(sed -n 's/^bind=//p' "$MOCK_WORLD/containers/$5")
        printf '\n'
        ;;
      *'.HostConfig.PortBindings'*)
        # The port check: each container's project, name and published host ports (`ports=`, stopped ones too).
        shift 4
        for id; do
          printf '%s|/%s|' "$(field project "$MOCK_WORLD/containers/$id")" "$id"
          for published in $(field ports "$MOCK_WORLD/containers/$id"); do printf ' %s' "$published"; done
          printf ' \n'
        done
        ;;
      *) exit 99 ;;
    esac
    ;;
  stop) [[ $2 == --time && $3 == 90 ]]; fail stop ;;
  wait) [[ -f $MOCK_WORLD/containers/$2 ]] ;;
  rm)
    shift
    fail rm
    [[ $1 != --force ]] || shift
    for id; do rm -- "$MOCK_WORLD/containers/$id"; done
    ;;
  network)
    case $2 in
      ls) [[ $3 == -q && $4 == --filter ]]; labelled networks "$5" ;;
      rm) shift 2; for name; do rm -- "$MOCK_WORLD/networks/$name"; done ;;
      *) exit 99 ;;
    esac
    ;;
  volume)
    case $2 in
      ls) [[ $3 == -q && $4 == --filter ]]; labelled volumes "$5" ;;
      inspect)
        if [[ $3 == --format ]]; then field role "$MOCK_WORLD/volumes/$5"; else [[ -f $MOCK_WORLD/volumes/$3 ]]; fi
        ;;
      rm) fail volume-rm; rm -- "$MOCK_WORLD/volumes/$3" ;;
      *) exit 99 ;;
    esac
    ;;
  run)
    [[ -z ${PF_STATION_PASSWORD+x} && $2 == --rm && $3 == --pull=never && $4 == --network && $5 == none &&
       $6 == --user && $7 == 0:0 ]]
    if [[ $8 == --entrypoint && $9 == find ]]; then
      # The read-only emptiness probe of a pre-v0.3.0 volume.
      [[ ${10} == --mount && ${12} == "$MOCK_ID" ]]
      [[ ${11} =~ ^type=volume,src=([^,]+),dst=/old,readonly,volume-nocopy$ ]]
      if [[ $(field empty "$MOCK_WORLD/volumes/${BASH_REMATCH[1]}") == no ]]; then printf '/old/projects\n'; fi
      exit 0
    fi
    # A root helper: options, the image, then its arguments.
    [[ $8 == --init && $9 == -e && ${10} == TINI_KILL_PROCESS_GROUP=1 ]]
    shift 10
    name='' entry='' maps=() envs=()
    while [[ $1 == --* || $1 == -v || $1 == -e ]]; do
      case $1 in
        --name) name=$2 ;;
        --entrypoint) entry=$2 ;;
        -v) maps+=("$2") ;;
        -e) envs+=("$2") ;;
        *) exit 99 ;;
      esac
      shift 2
    done
    [[ $1 =~ ^sha256:[0-9a-f]{64}$ ]] && image_file "$1" >/dev/null
    printf '%s\n' "$1" > "$MOCK_STATE.helper-image"
    shift
    # Container paths become the host paths (a volume: its fixture directory).
    args=()
    for arg; do
      for map in "${maps[@]}"; do
        IFS=: read -r source target _ <<< "$map"
        [[ $source == /* ]] || source=$MOCK_WORLD/volume-data/$source
        if [[ $arg == "$target" || $arg == "$target"/* ]]; then arg=$source${arg#"$target"}; break; fi
      done
      args+=("$arg")
    done
    case $entry in
      sh)
        # shellcheck disable=SC2016 # The helper's program text.
        [[ -z $name && ${args[0]} == -c && ${args[1]} == 'find "$2" \( -path "$2/containers/home" -o -path "$2/containers/lib" \) -prune -o -exec chown -h "$1" {} + && chmod 0700 "$2"' && ${args[2]} == hand ]]
        fail hand
        printf '%s %s\n' "${args[3]}" "${args[4]}" >> "$MOCK_STATE.owned"
        if [[ $(id -u) == 0 ]]; then bash "${args[@]}"; fi
        ;;
      bash)
        [[ $name == pf-station-*-migrate && ${args[0]} == -c && ${args[2]} == migrate ]]
        # The helper's messages reach the user; it never sees the key.
        if [[ ${MOCK_FAIL:-} == "migrate-${args[3]}" ]]; then printf 'mock helper failure\n' >&2; exit 23; fi
        bash "${args[@]}"
        ;;
      /opt/polyforge/bootstrap/enter-station.sh)
        # The offline revert of stage 0 in the new image, as the host user, on station/ (CONTRACT.md I1.18.3).
        [[ ${#maps[@]} == 1 && ${maps[0]} == *:/var/lib/polyforge/station && ${envs[0]} =~ ^PF_STATION_USER=[0-9]+:[0-9]+$ &&
           ${args[0]} == /opt/polyforge/bootstrap/bootloader && ${args[1]} == revert &&
           ${args[2]} == --expect-current && ${args[4]} == --to && ${#args[@]} == 6 ]]
        printf '%s %s %s\n' "${envs[0]}" "${args[3]}" "${args[5]}" >> "$MOCK_STATE.reverted"
        station=${maps[0]%:/var/lib/polyforge/station}
        case ${MOCK_REVERT:-reverted} in
          reverted)
            write_selection "$station" "${args[5]}" ''
            printf '{"status":"reverted","mode":"offline","reason":null,"current":{"version":"0.3.0-dev.25","id":"%s"}}\n' "${args[5]}"
            ;;
          *)
            printf '{"status":"%s","mode":"offline","reason":"%s","current":null}\n' "${MOCK_REVERT%% *}" "${MOCK_REVERT#* }"
            printf 'mock stage 0 diagnostic\n%s\n' "${MOCK_REVERT#* }" >&2
            exit 5
            ;;
        esac
        ;;
      *) exit 99 ;;
    esac
    ;;
  compose)
    [[ $2 != version ]] || exit 0
    project='' dir='' https=0
    shift
    compose_args=("$@")
    global_count=0
    while (($#)); do
      case $1 in
        --project-name) project=$2; shift 2 ;;
        --project-directory) dir=$2; shift 2 ;;
        --env-file) [[ $2 == /dev/null ]]; shift 2 ;;
        -f) [[ -f $2 ]]; shift 2 ;;
        --profile) [[ $2 == https ]]; https=1; shift 2 ;;
        *) break ;;
      esac
      ((global_count += 2))
    done
    [[ $project == *pf-station-* && -d $dir && $WORKSTATION_IMAGE =~ ^sha256:[0-9a-f]{64}$ && $PF_STATION_ORIGIN != *wrong* &&
       $WORKSTATION_HTTPS_HOST != *wrong* ]]
    case $1 in
      config)
        [[ $* == 'config --quiet' && $PF_STATION_PASSWORD == config-check-only && $WORKSTATION_IMAGE == "${MOCK_EXPECT_IMAGE:-$MOCK_ID}" ]]
        fail config
        printf '%s %s\n' "$PF_STATION_ORIGIN" "$WORKSTATION_HTTPS_HOST" > "$MOCK_STATE.env"
        if [[ -n $MOCK_REAL_COMPOSE ]]; then
          "$MOCK_REAL_COMPOSE" --host unix:///var/run/docker.sock compose \
            "${compose_args[@]:0:global_count}" config --format json > "$MOCK_STATE.compose.json"
        fi
        ;;
      rm) [[ $* == 'rm --stop --force caddy' && $https == 1 && $PF_STATION_PASSWORD == config-check-only ]]; fail rm ;;
      # A new host that did not start: its containers go (its network and volumes are not modelled).
      down)
        [[ $* == 'down --remove-orphans --timeout 90' && $PF_STATION_PASSWORD == config-check-only ]]
        fail down
        rm -f -- "$MOCK_WORLD/containers/station-$project" "$MOCK_WORLD/containers/caddy-$project"
        ;;
      up)
        # The new image: `up -d … station`, then for HTTPS `up -d … --wait … station caddy`; going back to the
        # previous image: `up -d … --wait …` with every service.
        [[ $PF_STATION_PASSWORD == "$MOCK_KEY" ]]
        services='station'
        ((https == 0)) || services='station caddy'
        [[ $* == 'up -d --no-build --pull never station' || $* == "up -d --no-build --pull never --wait --wait-timeout 180 $services" ]]
        fail up
        if [[ $WORKSTATION_IMAGE == "${MOCK_FAIL_UP_IMAGE:-none}" ]]; then printf 'mock up failure\n' >&2; exit 23; fi
        if [[ $* == *' caddy' && $WORKSTATION_IMAGE == "${MOCK_FAIL_FRONT_IMAGE:-none}" ]]; then printf 'mock front failure\n' >&2; exit 23; fi
        printf '%s\n' "$dir" > "$MOCK_STATE.$project"
        # A recreated container keeps the limits and origin the fixture gave the one before.
        kept=$(grep -E '^(nano|memory|origin)=' "$MOCK_WORLD/containers/station-$project" 2>/dev/null) || kept=''
        printf '%s\n' "project=$project" service=station "image=$WORKSTATION_IMAGE" running=yes ${kept:+"$kept"} \
          > "$MOCK_WORLD/containers/station-$project"
        if [[ $* == *' caddy' ]]; then
          caddy_image=$(sed -n '/^  caddy:$/,$ s/^    image: //p' "$dir/install.override.yaml")
          printf '%s\n' "project=$project" service=caddy "image=$caddy_image" running=yes > "$MOCK_WORLD/containers/caddy-$project"
        fi
        # MOCK_UP_SELECTION="IMAGE UUID STATION_DIR": that image's stage 0 adopts its seed UUID (current), the
        # release before becoming previous.
        if [[ -n ${MOCK_UP_SELECTION:-} ]]; then
          read -r up_image up_uuid up_station <<< "$MOCK_UP_SELECTION"
          if [[ $WORKSTATION_IMAGE == "$up_image" ]]; then
            before=$(sed -n 's/.*"current":{[^}]*"id":"\([0-9a-f-]*\)".*/\1/p' "$up_station/components/selection.json")
            write_selection "$up_station" "$up_uuid" "$before"
          fi
        fi
        ;;
      # The station container of a project that is up (the health gate's and --aihub's docker exec).
      ps)
        [[ $* == 'ps -q station' && $PF_STATION_PASSWORD == config-check-only ]]
        fail station-ps
        if [[ -f $MOCK_WORLD/containers/station-$project ]]; then printf 'station-%s\n' "$project"; fi
        ;;
      *) exit 99 ;;
    esac
    ;;
  exec)
    [[ -z ${PF_STATION_PASSWORD+x} && $2 == --user && $3 =~ ^[0-9]+:[0-9]+$ && $4 == station-*pf-station-* ]]
    if [[ ${*:5} == '/opt/polyforge/bootstrap/bootloader status' ]]; then
      # stage 0 `status` (CONTRACT.md I1.18.1). MOCK_STATUS: one state per call (the last one repeats): running,
      # trial, starting, hold, installing (the seedless first boot downloads the channel's Bundle, 附录 B2), offline
      # (backoff with no selection and install.reason download-network: that download keeps failing), proxyrefused
      # (the same with download-proxy-refused: the proxy answered 407), or down
      # (exec fails: no stage 0 yet, or no status command).
      count=$(($(cat "$MOCK_STATE.status-calls" 2>/dev/null || echo 0) + 1))
      printf '%s\n' "$count" > "$MOCK_STATE.status-calls"
      read -r -a states <<< "${MOCK_STATUS:-running}"
      state=${states[$((count <= ${#states[@]} ? count - 1 : ${#states[@]} - 1))]}
      [[ $state != down ]] || exit 1
      ready=false
      [[ $state != running ]] || ready=true
      if [[ $state == installing || $state == offline || $state == proxyrefused ]]; then
        install=null reason=download-network
        [[ $state != proxyrefused ]] || reason=download-proxy-refused
        [[ $state == installing ]] || { state=backoff install='{"reason":"'$reason'","attempts":3,"at":"2026-12-03T01:00:09.000Z"}'; }
        printf '{"abi":1,"stage0":3,"image":{"version":"0.3.0-dev.27","level":5},"live":true,"state":"%s","running":null,"selection":null,"transition":null,"lastOutcome":null,"crash":null,"install":%s,"error":null}\n' \
          "$state" "$install"
        exit 0
      fi
      printf '{"abi":1,"stage0":3,"image":{"version":"0.3.0-dev.27","level":5},"live":true,"state":"%s","running":{"id":"5f0c6a2e-1b7d-4c3e-9a51-0d8e2f4b6c71","version":"%s","mode":"normal","foster":false,"pid":31,"since":"2026-12-03T01:00:01.000Z","ready":%s,"readyAt":null,"transition":null},"selection":null,"transition":null,"lastOutcome":null,"crash":null,"install":null,"error":null}\n' \
        "$state" "${MOCK_BUNDLE:-0.3.0-dev.26}" "$ready"
      exit 0
    fi
    # --aihub: the Bundle supervisor's CLI, as the host user, without the key.
    # MOCK_AIHUB is its failure: the last stderr line, exit 1.
    [[ ${*:5} == '/opt/polyforge/bootstrap/bootloader aihub start' ]]
    case ${MOCK_AIHUB:-running} in
      running) printf '{"enabled":true,"state":"running"}\n' ;;
      *) printf 'mock supervisor diagnostic\n%s\n' "$MOCK_AIHUB" >&2; exit 1 ;;
    esac
    ;;
  *) exit 99 ;;
esac
MOCK
chmod 700 "$work/bin/docker"
# The built-in AIHub's administrator (PF_STATION_OWNER_LOGIN): root, the host user.
me_login=root
# The server's name for 对外访问's default machine name (PF_STATION_MACHINE_NAME): `uname -n` answers MOCK_UNAME_N
# (default Office_Box.example.com, so polyforge-office-box); every other uname call is the real one.
real_uname=$(PATH=${PATH#"$work/bin:"} command -v uname)
cat > "$work/bin/uname" <<UNAME
#!/usr/bin/env bash
if [[ \$* == -n ]]; then printf '%s\n' "\${MOCK_UNAME_N-Office_Box.example.com}"; exit 0; fi
exec '$real_uname' "\$@"
UNAME
chmod 700 "$work/bin/uname"
# ss for the port check: a listener on each port of MOCK_LISTEN (none by default), never this machine's own.
cat > "$work/bin/ss" <<'SS'
#!/usr/bin/env bash
[[ $1 == -tln && $2 =~ ^sport\ =\ :([0-9]+)$ ]] || exit 99
printf 'State Recv-Q Send-Q Local Address:Port Peer Address:Port\n'
if [[ " ${MOCK_LISTEN:-} " == *" ${BASH_REMATCH[1]} "* ]]; then printf 'LISTEN 0 4096 0.0.0.0:%s 0.0.0.0:*\n' "${BASH_REMATCH[1]}"; fi
SS
chmod 700 "$work/bin/ss"
# modprobe: records its arguments into MOCK_STATE.modprobe; MOCK_MODPROBE=fail fails it (no root), else the module
# shows in the stand-in root's proc/modules. Without that root it refuses: the tests never load this kernel's modules.
cat > "$work/bin/modprobe" <<'MODPROBE'
#!/usr/bin/env bash
[[ -n ${MOCK_KMOD:-} && -d $MOCK_KMOD/proc && $# == 2 && $1 == -- ]] || exit 99
printf '%s\n' "$2" >> "$MOCK_STATE.modprobe"
if [[ ${MOCK_MODPROBE:-ok} == fail ]]; then printf 'modprobe: ERROR: could not insert %s: Operation not permitted\n' "$2" >&2; exit 1; fi
printf '%s 12288 0 - Live 0x0000000000000000\n' "$2" >> "$MOCK_KMOD/proc/modules"
MODPROBE
chmod 700 "$work/bin/modprobe"
# Every run reads the kernel modules from a stand-in root; by default both are loaded and named in modules-load.d
# (nothing to do).
kmod_root "$work/kmod" loaded loaded persisted
export PF_INSTALL_TEST_KMOD_ROOT=$work/kmod MOCK_KMOD=$work/kmod

# The installer package: the installer and its two Compose files from this directory, segfetch.sh replaced by a
# recording stand-in that copies artifacts/<file>, and the pins of two fixture images as package-installer.sh
# writes them. An artifact's lines are what the mock's `docker load` makes of it; Docker starts with both images.
pkg=$work/pkg
mkdir "$pkg" "$work/artifacts"
cp -- "$here/install-workstation.sh" "$here/compose.linux.yaml" "$here/Caddyfile.linux" "$pkg/"
installer=$pkg/install-workstation.sh
export MOCK_ARTIFACTS=$work/artifacts
export MOCK_MANIFEST=sha256:1111111111111111111111111111111111111111111111111111111111111111
export MOCK_CADDY_ID=sha256:aac61abc4024c323602ccb9ee38bd68b147601f518626b2a055e06944e01c510
export MOCK_CADDY_MANIFEST=sha256:2222222222222222222222222222222222222222222222222222222222222222
base_file=polyforge-base-0.3.0-dev.26-amd64.tar.zst
caddy_file=caddy-2.10.2-alpine-aac61abc4024-amd64.tar.zst
caddy_source=docker.io/library/caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d
entry='["/opt/polyforge/bootstrap/enter-station.sh"]'
# artifact FILE ID MANIFEST ENTRYPOINT: a fixture image file.
artifact() { printf 'id=%s\nmanifest=%s\nplatform=linux/amd64\nentrypoint=%s\n' "$2" "$3" "$4" > "$work/artifacts/$1"; }
artifact "$base_file" "$MOCK_ID" "$MOCK_MANIFEST" "$entry"
artifact "$caddy_file" "$MOCK_CADDY_ID" "$MOCK_CADDY_MANIFEST" null
# pins BASE_FILE BASE_ID BASE_MANIFEST VERSION: image.json of a package with that host image and the fixture Caddy.
pins() {
  local base_sum caddy_sum
  base_sum=$(sha256sum < "$work/artifacts/$1") caddy_sum=$(sha256sum < "$work/artifacts/$caddy_file")
  printf '{"base":{"version":"%s","level":1,"file":"%s","size":%s,"sha256":"%s","rawSize":%s,"imageId":"%s","manifestDigest":"%s"},' \
    "$4" "$1" "$(stat -c %s "$work/artifacts/$1")" "${base_sum%% *}" 99000000 "$2" "$3"
  printf '"caddy":{"file":"%s","size":%s,"sha256":"%s","rawSize":%s,"imageId":"%s","manifestDigest":"%s","source":"%s"}}\n' \
    "$caddy_file" "$(stat -c %s "$work/artifacts/$caddy_file")" "${caddy_sum%% *}" 58700000 "$MOCK_CADDY_ID" "$MOCK_CADDY_MANIFEST" "$caddy_source"
}
pins "$base_file" "$MOCK_ID" "$MOCK_MANIFEST" 0.3.0-dev.26 > "$pkg/image.json"
pem='-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAMeU+v9J1JDrrLaf8wxqYqyK61NycOcQ6MymhNv8KeHo=\n-----END PUBLIC KEY-----\n'
printf '{"channel":"dev","origins":["https://dl.example","https://mirror.example:8443"],"root":"/channels/dev","keyId":"dev-1a312310322d2bf5","publicKeyPem":"%s"}\n' \
  "$pem" > "$pkg/channel.json"
cat > "$pkg/segfetch.sh" <<'SEGFETCH'
#!/bin/sh
# Stand-in for segfetch.sh: records its arguments, copies the artifact; MOCK_SEGFETCH_FAIL is a reason code.
printf '%s\n' "$*" >> "$MOCK_STATE.segfetch"
if [ -n "${MOCK_SEGFETCH_FAIL:-}" ]; then printf 'segfetch: failed ({})\n%s\n' "$MOCK_SEGFETCH_FAIL" >&2; exit 6; fi
[ "$1" = --max-size ] || exit 99
cp "$MOCK_ARTIFACTS/${5##*/}" "$5"
printf 'segfetch: ok %s\n' "$5" >&2
printf '{"mode":"segmented"}\n'
SEGFETCH
chmod 755 "$pkg/segfetch.sh"
# world_images: Docker has the host image (also as the --image test's reference) and the Caddy image, nothing else.
world_images() {
  rm -f -- "$work/world/images"/*
  printf 'id=%s\nplatform=linux/amd64\nentrypoint=%s\ntag=registry.example:5000/ws@sha256:%s\n' "$MOCK_ID" "$entry" "${MOCK_ID#sha256:}" \
    > "$work/world/images/base"
  printf 'id=%s\nplatform=linux/amd64\nentrypoint=null\n' "$MOCK_CADDY_ID" > "$work/world/images/caddy"
}
world_images

fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
# field_of KEY FILE: a fixture object's KEY= value.
field_of() { sed -n "s/^$1=//p" "$2"; }
assert_line() { grep -Fq -- "$1" "$2" || fail "missing assertion: $1 in ${2##*/}"; }
refute_line() { if grep -Fq -- "$1" "$2"; then fail "unexpected: $1 in ${2##*/}"; fi; }
assert_no_secret() {
  if grep -Fq -- "$MOCK_KEY" "$work/output" "$MOCK_TRACE"; then fail 'credential leaked into logs'; fi
}
run_ok() {
  "$installer" "$@" --key "$MOCK_KEY" > "$work/output" 2>&1 || { assert_no_secret; cat "$work/output" >&2; fail 'install failed'; }
  assert_no_secret
}
run_bad() {
  local expected=$1
  shift
  if "$installer" "$@" --key "$MOCK_KEY" > "$work/output" 2>&1; then fail "unexpected install success ($expected)"; fi
  assert_no_secret
  assert_line "$expected" "$work/output"
}
hash_of() { local sum; sum=$(printf '%s' "$1" | sha256sum); printf '%s' "${sum:0:24}"; }
# world KIND NAME LINE...: a fixture object with key=value lines.
world() { local kind=$1 name=$2; shift 2; printf '%s\n' "$@" > "$MOCK_WORLD/$kind/$name"; }
# owner_mode PATH: uid:gid and mode.
owner_mode() { stat -c '%u:%g %a' -- "$1"; }
# The host user, root (the tests run as root: see the header).
me=0:0
# env_lines: the override's lines for the host user (root, IS_SANDBOX for Claude Code) and its HOME.
env_lines() { printf '%s\n' '      PF_STATION_USER: "0:0"' '      IS_SANDBOX: "1"' '      HOME: /root'; }
# home_bind DATA: the override's bind of station/home to /root.
home_bind() { printf '%s\n' '      - type: bind' "        source: '$1/station/home'" '        target: /root' '        bind:' '          create_host_path: false'; }
# yaml TEXT: TEXT as the override quotes it (Compose's $$, YAML's '').
yaml() { local value=${1//\$/\$\$}; printf "'%s'" "${value//\'/\'\'}"; }
# owner_lines DATA LOGIN [NAME]: the override's built-in AIHub lines (NAME defaults to LOGIN).
owner_lines() {
  printf '      PF_STATION_STATE_HOST: %s\n' "$(yaml "$1/station")"
  printf '      PF_STATION_OWNER_LOGIN: %s\n' "$(yaml "$2")"
  printf '      PF_STATION_OWNER_NAME: %s\n' "$(yaml "${3:-$2}")"
}
# The override's 对外访问 machine name line for the default MOCK_UNAME_N.
machine_line="      PF_STATION_MACHINE_NAME: 'office-box'"
machine_lines() { grep -E '^      PF_STATION_MACHINE_NAME: ' "$1"; }
# The override's built-in AIHub lines of OVERRIDE.
aihub_lines() { grep -E '^      PF_STATION_(STATE_HOST|OWNER_LOGIN|OWNER_NAME|AIHUB_DEFAULT): ' "$1"; }

: > "$MOCK_TRACE"
# Both paths carry YAML quotes and Compose interpolation.
data="$work/office data"
ws="$work/work 'space' \$HOME"
base=(--scheme http --host 127.0.0.1 --port 03027 --data-dir "$data" --workspace-dir "$ws" --offline)

# HTTP install: exact override, origin, project name, directories and private files.
run_ok "${base[@]}"
hash=$(hash_of "$data")
project=pf-station-$hash
assert_line "Workstation available at http://127.0.0.1:3027/app/ (Compose project $project)" "$work/output"
assert_line "Data directory: $data" "$work/output"
assert_line "Workspace directory: $ws" "$work/output"
assert_line 'Starting the host (waiting up to 300 s for it to report healthy, up to 2000 s while a new Bundle is on trial)...' "$work/output"
assert_line 'Bundle: 0.3.0-dev.26' "$work/output"
[[ $(tail -n1 "$work/output") == 'Resources: cpus=5 memory=11468m' ]] || fail 'the last line reports the resource limits'
refute_line 'Pulling' "$work/output"
refute_line 'Downloading' "$work/output"
assert_line 'Host image: 0.3.0-dev.26 (base level 1, image 0123456789ab)' "$work/output"
assert_line "image inspect --format {{.Id}} {{.Os}}/{{.Architecture}} $MOCK_ID" "$MOCK_TRACE"
assert_line "image tag $MOCK_ID polyforge-base:0.3.0-dev.26" "$MOCK_TRACE"
refute_line 'image load' "$MOCK_TRACE"
refute_line "image tag $MOCK_CADDY_ID" "$MOCK_TRACE"
[[ ! -e $MOCK_STATE.segfetch ]] || fail 'downloaded an image Docker has'
assert_line "exec --user $(id -u):$(id -g) station-$project /opt/polyforge/bootstrap/bootloader status" "$MOCK_TRACE"
[[ $(< "$MOCK_STATE.env") == 'http://127.0.0.1:3027 127.0.0.1' ]] || fail 'origin and HTTPS host passed to Compose'
config=$(< "$MOCK_STATE.$project")
[[ $config == "$data/.pf-station" ]] || fail "unexpected config directory $config"
expected=$work/expected.yaml
ws_yaml="'$work/work ''space'' \$\$HOME'"
# Default limits: 70 % of the mock engine's 8 CPUs and 16384 MiB, rounded down.
limits=('    cpus: 5' '    mem_limit: 11468m' '    memswap_limit: 11468m')
{ printf '%s\n' 'services:' '  station:' '    platform: linux/amd64' '    user: "0:0"' "${limits[@]}" '    environment:' "      PF_STATION_WORKSPACE_HOST: $ws_yaml"
  owner_lines "$data" "$me_login"; printf '%s\n' "$machine_line"; env_lines
  printf '%s\n' "      PF_STATION_PREVIEW_ORIGIN: 'http://127.0.0.1:3028'"; } > "$expected"
# The preview port (--port + 1 by default) is published to the same container port, after the host's.
{ printf '%s\n' '    ports:' '      - "127.0.0.1:3027:30141"' '      - "127.0.0.1:3028:30141"' '    volumes:' \
  '      - type: bind' "        source: '$data/station'" '        target: /var/lib/polyforge/station' \
  '        bind:' '          create_host_path: false'
  home_bind "$data"
  printf '%s\n' '      - type: bind' "        source: $ws_yaml" '        target: /workspace' '        bind:' '          create_host_path: false'; } >> "$expected"
cmp -s "$expected" "$config/install.override.yaml" || { diff "$expected" "$config/install.override.yaml" >&2 || true; fail 'HTTP override'; }
cmp -s "$here/compose.linux.yaml" "$config/compose.linux.yaml" || fail 'compose file copy'
# The host container runs privileged (dev.31): the image's entrypoint starts the container engine's gate as root.
[[ $(awk '/^  station:/ { s = 1; next } /^  [a-z]/ { s = 0 } s && /^    privileged: true$/ { n++ } END { print n + 0 }' \
  "$config/compose.linux.yaml") == 1 ]] || fail 'the station service is not privileged'
cmp -s "$here/Caddyfile.linux" "$config/Caddyfile.linux" || fail 'Caddyfile copy'
for file in "$config"/*; do refute_line 'PI_WEB' "$file"; refute_line 'AIHUB' "$file"; refute_line '/root/.local/share/polyforge' "$file"; done
refute_line 'aihub' "$MOCK_TRACE"
refute_line 'migrate' "$MOCK_TRACE"
[[ ! -e $config/migrated.json ]] || fail 'migrated a fresh install'
[[ $(stat -c %a "$data" "$config" "$config/install.override.yaml" "$config/compose.linux.yaml" "$config/origin" "$config/host-image.json") == \
   $'700\n700\n600\n600\n600\n600' ]] || fail 'permissions'
[[ $(stat -c %a "$data/station" "$ws") == $'700\n750' ]] || fail 'modes of the two host directories'
# HOME: station/home, made before Compose binds it to /root.
[[ -d $data/station/home && ! -L $data/station/home && $(owner_mode "$data/station/home") == '0:0 700' ]] || fail 'station/home'
[[ $(< "$config/origin") == 'http://127.0.0.1:3027' ]] || fail "origin file: $(< "$config/origin")"
[[ $(< "$config/host-image.json") == "{\"schema\":1,\"base\":{\"current\":\"$MOCK_ID\",\"previous\":null},\"caddy\":{\"current\":null,\"previous\":null}}" ]] ||
  fail "host-image.json: $(< "$config/host-image.json")"
# The installer (root) made both directories, so station/ needs no helper.
[[ $(owner_mode "$data/station") == "$me 700" && $(owner_mode "$ws") == "$me 750" ]] || fail 'owners of the two host directories'
[[ ! -e $MOCK_STATE.owned ]] || fail "a root helper ran for directories this user owns: $(< "$MOCK_STATE.owned")"
assert_line "The host runs as root, its HOME /root ($data/station/home); the workspace directory belongs to root." "$work/output"
refute_line 'Handed' "$work/output"
# Both kernel modules of the container engine loaded and named in modules-load.d already: no modprobe, the file as it
# was, no line about them.
[[ ! -e $MOCK_STATE.modprobe && $(head -n1 "$work/kmod/etc/modules-load.d/polyforge-kiri.conf") == '# written before' ]] ||
  fail 'touched kernel modules that were loaded and persisted'
refute_line '内核' "$work/output"
# No proxy variable in the shell: none in the override, no line about it.
refute_line 'proxy' "$work/output"
refute_line 'proxy' "$config/install.override.yaml"
refute_line 'PROXY' "$config/install.override.yaml"
if grep -rFq -- "$MOCK_KEY" "$data" "$ws"; then fail 'credential stored in installer files'; fi
[[ -z $(find "$config" -maxdepth 1 -name 'stage.*' -print -quit) ]] || fail 'staging directory leaked'
assert_line "compose --project-name $project --project-directory $config --env-file /dev/null -f $config/compose.linux.yaml -f $config/install.override.yaml --profile https rm --stop --force caddy" "$MOCK_TRACE"
if [[ -n $MOCK_REAL_COMPOSE ]]; then
  python3 - "$MOCK_STATE.compose.json" "$data" "$work/work 'space' \$HOME" "$me" "$me_login" <<'PY'
import json
import sys

rendered = json.load(open(sys.argv[1]))
station = rendered['services']['station']
# `config` prints a reusable file: a literal dollar sign stays escaped as $$.
data, ws = sys.argv[2], sys.argv[3].replace('$', '$$')
assert station['environment']['PF_STATION_WORKSPACE_HOST'] == ws, station['environment']
assert station['environment']['PF_STATION_USER'] == sys.argv[4], station['environment']
assert station['environment']['HOME'] == '/root', station['environment']
assert station['environment']['PF_STATION_STATE_HOST'] == data + '/station', station['environment']
assert station['environment']['PF_STATION_OWNER_LOGIN'] == sys.argv[5], station['environment']
assert station['environment']['PF_STATION_OWNER_NAME'] == sys.argv[5], station['environment']
assert 'PF_STATION_AIHUB_DEFAULT' not in station['environment'], station['environment']
assert station['environment']['IS_SANDBOX'] == '1', station['environment']
# compose.linux.yaml's Caddy CA address rides every install; over plain HTTP nothing answers it (no caddy service)
assert station['environment']['PF_STATION_HTTPS_CA_URL'] == 'http://caddy:8079/', station['environment']
assert 'caddy' not in rendered['services'], rendered['services']
# entered as root, privileged: the image's entrypoint starts the container engine's gate and stays root
assert station['user'] == '0:0', station
assert station['privileged'] is True, station
# Compose 2.40 leaves a false create_host_path out of its rendered config.
assert [(v['type'], v['source'], v['target'], v['bind'].get('create_host_path', False)) for v in station['volumes']] == [
    ('bind', data + '/station', '/var/lib/polyforge/station', False), ('bind', data + '/station/home', '/root', False),
    ('bind', ws, '/workspace', False)], station['volumes']
assert [(port['host_ip'], str(port['published']), port['target']) for port in station['ports']] == [
    ('127.0.0.1', '3027', 30141), ('127.0.0.1', '3028', 30141)], station['ports']
assert station['environment']['PF_STATION_PREVIEW_ORIGIN'] == 'http://127.0.0.1:3028', station['environment']
assert (station['cpus'], station['mem_limit'], station['memswap_limit']) == (5, str(11468 << 20), str(11468 << 20)), station
assert not {'state', 'workspace'} & set(rendered.get('volumes', {})), rendered.get('volumes')
PY
  printf 'PASS: HTTP configuration rendered by the local Compose CLI\n'
fi

# An older host (dev.31: its override has no HOME and no /root bind, its station/ no home yet): --upgrade writes both
# and makes station/home, and Compose recreates the station with them (README: 主机用户).
python3 - "$config/install.override.yaml" <<'PY'
import sys
path = sys.argv[1]
lines = open(path).read().split('\n')
at = lines.index("        target: /root")
del lines[at - 2:at + 3]
lines.remove('      HOME: /root')
open(path, 'w').write('\n'.join(lines))
PY
rmdir "$data/station/home"
! grep -q '/root' "$config/install.override.yaml" || fail 'the older override fixture'
: > "$MOCK_TRACE"
run_ok --upgrade --data-dir "$data" --offline
cmp -s "$expected" "$config/install.override.yaml" || { diff "$expected" "$config/install.override.yaml" >&2 || true; fail 'upgrade of an older override'; }
[[ $(owner_mode "$data/station/home") == '0:0 700' ]] || fail 'upgrade did not make station/home'
grep -q ' up -d ' "$MOCK_TRACE" || fail 'upgrade did not start the station'
printf 'PASS: an older host'"'"'s override gains HOME=/root and the station/home bind on --upgrade\n'

# A rerun through a symlinked data directory reuses the project, the files and the owners.
first_inode=$(stat -c %i "$config/install.override.yaml")
ln -s -- "$data" "$work/data-link"
: > "$MOCK_TRACE"
run_ok --scheme http --host 127.0.0.1 --port 3027 --data-dir "$work/data-link" --workspace-dir "$ws" --offline
assert_line "$project" "$work/output"
[[ $(stat -c %i "$config/install.override.yaml") == "$first_inode" ]] || fail 'rerun rewrote an unchanged override'
if grep -q '^run ' "$MOCK_TRACE"; then fail 'rerun ran a root helper for directories root already owns'; fi
printf 'workspace content\n' > "$ws/kept"
printf 'station content\n' > "$data/station/kept"
run_ok --scheme http --host LOCALHOST. --port 3028 --data-dir "$data" --workspace-dir "$ws" --offline
assert_line 'Workstation available at http://localhost:3028/app/' "$work/output"
assert_line '"127.0.0.1:3028:30141"' "$config/install.override.yaml"
# HTTP omits its default port in the origin, as HTTPS omits 443: the browser's Origin and Host carry no port.
run_ok --scheme http --host 127.0.0.1 --port 80 --data-dir "$data" --workspace-dir "$ws" --offline
assert_line 'Workstation available at http://127.0.0.1/app/' "$work/output"
[[ $(< "$MOCK_STATE.env") == 'http://127.0.0.1 127.0.0.1' ]] || fail 'HTTP origin on port 80'
assert_line '"127.0.0.1:80:30141"' "$config/install.override.yaml"
# HTTP only on a loopback bind, any host name (an outer proxy on this server terminates TLS); IPv6 ::1 too.
run_ok --scheme http --host Office.Example.com --port 8080 --bind 127.0.0.1 --data-dir "$data" --workspace-dir "$ws" --offline
assert_line 'Workstation available at http://office.example.com:8080/app/' "$work/output"
assert_line '"127.0.0.1:8080:30141"' "$config/install.override.yaml"
run_ok --scheme http --host 127.0.0.2 --port 8080 --data-dir "$data" --workspace-dir "$ws" --offline
assert_line '"127.0.0.2:8080:30141"' "$config/install.override.yaml"
run_ok --scheme http --host '[::1]' --port 8080 --data-dir "$data" --workspace-dir "$ws" --offline
assert_line 'Workstation available at http://[::1]:8080/app/' "$work/output"
[[ $(< "$MOCK_STATE.env") == 'http://[::1]:8080 ::1' ]] || fail "IPv6 loopback origin and host passed to Compose: $(< "$MOCK_STATE.env")"
assert_line '"[::1]:8080:30141"' "$config/install.override.yaml"
[[ $(< "$config/origin") == 'http://[::1]:8080' ]] || fail "IPv6 origin file: $(< "$config/origin")"
run_ok --scheme http --host office.example.com --port 8080 --bind 0:0:0:0:0:0:0:1 --data-dir "$data" --workspace-dir "$ws" --offline
assert_line '"[::1]:8080:30141"' "$config/install.override.yaml"
[[ $(< "$ws/kept") == 'workspace content' && $(< "$data/station/kept") == 'station content' ]] || fail 'reinstall lost directory content'

# HTTPS install: only Caddy publishes, the Caddyfile digest labels the front.
https_data=$work/https
https_ws=$work/https-workspace
https=(--scheme https --host Office.Example.com --port 9443 --data-dir "$https_data" --workspace-dir "$https_ws"
  --image "registry.example:5000/ws@sha256:${MOCK_ID#sha256:}")
: > "$MOCK_TRACE"
printf '%s\n' "$MOCK_KEY" | bash -x "$installer" "${https[@]}" --key-stdin > "$work/output" 2>&1
assert_no_secret
https_project=pf-station-$(hash_of "$https_data")
assert_line "Workstation available at https://office.example.com:9443/app/ (Compose project $https_project)" "$work/output"
[[ $(< "$MOCK_STATE.env") == 'https://office.example.com:9443 office.example.com' ]] || fail 'HTTPS origin passed to Compose'
https_config=$(< "$MOCK_STATE.$https_project")
caddy_sum=$(sha256sum < "$here/Caddyfile.linux")
{ printf '%s\n' 'services:' '  station:' '    platform: linux/amd64' '    user: "0:0"' "${limits[@]}" '    environment:' "      PF_STATION_WORKSPACE_HOST: '$https_ws'"
  owner_lines "$https_data" "$me_login"; printf '%s\n' "$machine_line"; env_lines
  printf '%s\n' "      PF_STATION_PREVIEW_ORIGIN: 'https://office.example.com:9444'"; } > "$expected"
{ printf '%s\n' '    volumes:' '      - type: bind' "        source: '$https_data/station'" '        target: /var/lib/polyforge/station' \
  '        bind:' '          create_host_path: false'
  home_bind "$https_data"
  printf '%s\n' '      - type: bind' "        source: '$https_ws'" '        target: /workspace' '        bind:' '          create_host_path: false' \
    '  caddy:' "    image: $MOCK_CADDY_ID" '    platform: linux/amd64' '    labels:' \
  "      io.polyforge.station.caddyfile-sha256: \"${caddy_sum%% *}\"" '    ports:' '      - "0.0.0.0:9443:443"' '      - "0.0.0.0:9444:8443"'; } >> "$expected"
cmp -s "$expected" "$https_config/install.override.yaml" || { diff "$expected" "$https_config/install.override.yaml" >&2 || true; fail 'HTTPS override'; }
# The front's Caddyfile serves the internal CA's root to the station on the compose network (PF_STATION_HTTPS_CA_URL).
assert_line 'http://:8079 {' "$https_config/Caddyfile.linux"
assert_line '	rewrite * /root.crt' "$https_config/Caddyfile.linux"
refute_line 'image pull' "$MOCK_TRACE"
refute_line 'pull --policy' "$MOCK_TRACE"
refute_line 'Host image:' "$work/output"
assert_line "image inspect --format {{.Id}} {{.Os}}/{{.Architecture}} $MOCK_CADDY_ID" "$MOCK_TRACE"
assert_line "image tag $MOCK_CADDY_ID polyforge-caddy:2.10.2-alpine" "$MOCK_TRACE"
refute_line 'image tag sha256:0123' "$MOCK_TRACE"
assert_line 'up -d --no-build --pull never station' "$MOCK_TRACE"
assert_line 'up -d --no-build --pull never --wait --wait-timeout 180 station caddy' "$MOCK_TRACE"
[[ $(grep -c ' up -d ' "$MOCK_TRACE") == 2 ]] || fail 'HTTPS starts the station, then both'
[[ $(field_of image "$MOCK_WORLD/containers/caddy-$https_project") == "$MOCK_CADDY_ID" ]] ||
  fail 'the front runs the pinned Caddy image by ID'
[[ $(< "$https_config/host-image.json") == "{\"schema\":1,\"base\":{\"current\":\"$MOCK_ID\",\"previous\":null},\"caddy\":{\"current\":\"$MOCK_CADDY_ID\",\"previous\":null}}" ]] ||
  fail "HTTPS host-image.json: $(< "$https_config/host-image.json")"
if [[ -n $MOCK_REAL_COMPOSE ]]; then
  python3 - "$MOCK_STATE.compose.json" "$https_data" "$https_ws" "$me" "$me_login" <<'PY'
import json
import sys

rendered = json.load(open(sys.argv[1]))
services = rendered['services']
station, caddy = services['station'], services['caddy']
assert not station.get('ports'), station.get('ports')
assert station['environment'] == {'PF_STATION_ORIGIN': 'https://office.example.com:9443',
                                  'PF_STATION_PASSWORD': 'config-check-only',
                                  'PF_STATION_WORKSPACE_HOST': sys.argv[3], 'PF_STATION_USER': sys.argv[4],
                                  'PF_STATION_STATE_HOST': sys.argv[2] + '/station',
                                  'PF_STATION_OWNER_LOGIN': sys.argv[5], 'PF_STATION_OWNER_NAME': sys.argv[5],
                                  'PF_STATION_MACHINE_NAME': 'office-box',
                                  'PF_STATION_HTTPS_CA_URL': 'http://caddy:8079/', 'IS_SANDBOX': '1',
                                  'HOME': '/root', 'PF_STATION_PREVIEW_ORIGIN': 'https://office.example.com:9444'}, station['environment']
assert station['init'] is True and station['stop_grace_period'] == '1m30s', station
assert station['privileged'] is True and station['user'] == '0:0', station
assert station['healthcheck']['test'][:3] == ['CMD', 'node', '-e'], station['healthcheck']
assert {(v['type'], v['source'], v['target']) for v in station['volumes']} == {
    ('bind', sys.argv[2] + '/station', '/var/lib/polyforge/station'), ('bind', sys.argv[2] + '/station/home', '/root'),
    ('bind', sys.argv[3], '/workspace')}, station['volumes']
assert set(rendered['volumes']) == {'caddy-data', 'caddy-config'}, rendered['volumes']
assert [(port['host_ip'], str(port['published']), port['target']) for port in caddy['ports']] == [
    ('0.0.0.0', '9443', 443), ('0.0.0.0', '9444', 8443)], caddy['ports']
# the CA listener (Caddyfile.linux http://:8079) stays inside the compose network: published nowhere, exposed by nothing
assert not caddy.get('expose') and not station.get('expose'), (caddy.get('expose'), station.get('expose'))
assert caddy['environment'] == {'WORKSTATION_HTTPS_HOST': 'office.example.com',
                               'WORKSTATION_PREVIEW_SITE': 'office.example.com:8443'}, caddy['environment']
assert caddy['depends_on']['station']['condition'] == 'service_healthy'
assert caddy['image'] == 'sha256:aac61abc4024c323602ccb9ee38bd68b147601f518626b2a055e06944e01c510' and caddy['pull_policy'] == 'never', caddy
assert any(v['target'] == '/etc/caddy/Caddyfile' and v.get('read_only') for v in caddy['volumes']), caddy['volumes']
PY
  printf 'PASS: HTTPS configuration rendered by the local Compose CLI\n'
fi
https_base=(--data-dir "$https_data" --workspace-dir "$https_ws" --offline)
run_ok --scheme https --host office.example.com --port 443 --bind 127.0.0.1 "${https_base[@]}"
assert_line 'Workstation available at https://office.example.com/app/' "$work/output"
assert_line '"127.0.0.1:443:443"' "$https_config/install.override.yaml"
mark=$(wc -l < "$MOCK_TRACE")
run_ok --scheme https --host 127.0.0.2 --port 8443 "${https_base[@]}"
assert_line '"127.0.0.2:8443:443"' "$https_config/install.override.yaml"
if tail -n "+$((mark + 1))" "$MOCK_TRACE" | grep -Eq 'image pull|pull --policy|image load'; then fail '--offline loaded an image'; fi
# An IPv6 --host (brackets optional, any spelling): the origin in brackets, as a browser writes it; the front signs and
# answers the bare address (Caddyfile.linux) and listens on every IPv6 interface unless --bind says otherwise.
v6_data=$work/v6-data
v6_project=pf-station-$(hash_of "$v6_data")
run_ok --scheme https --host '[2001:DB8:0:0::1]' --port 9443 --data-dir "$v6_data" --workspace-dir "$work/v6-ws" --offline
assert_line "Workstation available at https://[2001:db8::1]:9443/app/ (Compose project $v6_project)" "$work/output"
[[ $(< "$MOCK_STATE.env") == 'https://[2001:db8::1]:9443 2001:db8::1' ]] || fail "IPv6 origin and host passed to Compose: $(< "$MOCK_STATE.env")"
[[ $(< "$v6_data/.pf-station/origin") == 'https://[2001:db8::1]:9443' ]] || fail "IPv6 origin file: $(< "$v6_data/.pf-station/origin")"
assert_line '      - "[::]:9443:443"' "$v6_data/.pf-station/install.override.yaml"
if [[ -n $MOCK_REAL_COMPOSE ]]; then
  python3 - "$MOCK_STATE.compose.json" <<'PY2'
import json
import sys

services = json.load(open(sys.argv[1]))['services']
assert [(port['host_ip'], str(port['published']), port['target']) for port in services['caddy']['ports']] == [
    ('::', '9443', 443), ('::', '9444', 8443)], services['caddy']['ports']
assert services['caddy']['environment'] == {'WORKSTATION_HTTPS_HOST': '2001:db8::1',
                                            'WORKSTATION_PREVIEW_SITE': '[2001:db8::1]:8443'}, services['caddy']['environment']
assert services['station']['environment']['PF_STATION_PREVIEW_ORIGIN'] == 'https://[2001:db8::1]:9444', services['station']['environment']
assert services['station']['environment']['PF_STATION_ORIGIN'] == 'https://[2001:db8::1]:9443', services['station']['environment']
PY2
  printf 'PASS: IPv6 configuration rendered by the local Compose CLI\n'
fi
cp "$v6_data/.pf-station/install.override.yaml" "$work/v6-override"
run_ok --upgrade --data-dir "$v6_data" --offline
assert_line "Upgrading the host of $v6_data (https://[2001:db8::1]:9443, workspace $work/v6-ws)." "$work/output"
refute_line 'Moving the host' "$work/output"
cmp -s "$work/v6-override" "$v6_data/.pf-station/install.override.yaml" || fail '--upgrade changed the IPv6 settings'
run_ok --scheme https --host 2001:db8::1 --port 443 --bind '[::1]' --data-dir "$v6_data" --workspace-dir "$work/v6-ws" --offline
assert_line 'Workstation available at https://[2001:db8::1]/app/' "$work/output"
assert_line '      - "[::1]:443:443"' "$v6_data/.pf-station/install.override.yaml"
run_ok --scheme https --host office.example.com --port 9443 --bind ::ffff:a00:5 --data-dir "$v6_data" --workspace-dir "$work/v6-ws" --offline
assert_line '      - "[::ffff:a00:5]:9443:443"' "$v6_data/.pf-station/install.override.yaml"

# Rejections never contact Docker.
before=$(wc -l < "$MOCK_TRACE")
dirs=(--data-dir "$data" --workspace-dir "$ws")
for bad_port in 0 65536 nope '12+1'; do
  run_bad 'between 1 and 65535' --scheme http --host localhost --port "$bad_port" "${dirs[@]}"
done
run_bad 'must be http or https' --scheme ssh --host localhost --port 80 "${dirs[@]}"
run_bad 'must be a DNS hostname' --scheme http --host 'user:pass@localhost' --port 80 "${dirs[@]}"
run_bad 'must be a DNS hostname' --scheme http --host 'office_example.com' --port 80 "${dirs[@]}"
run_bad 'invalid IPv4' --scheme https --host 127.0.0.999 --port 80 "${dirs[@]}"
run_bad '--bind must be an IPv4 or IPv6 literal' --scheme https --host office.example.com --port 443 "${dirs[@]}" --bind 127.0.0.999
run_bad '--bind must be an IPv4 or IPv6 literal' "${base[@]}" --bind localhost
run_bad '--bind must be an IPv4 or IPv6 literal' --scheme https --host office.example.com --port 443 "${dirs[@]}" --bind 1::2::3
# IPv6: hex groups, brackets optional; no zone, no embedded IPv4, no port, not the unspecified address.
for bad_host in 1::2::3 2001:db8::12345 '[2001:db8::1' :: ::ffff:192.0.2.1 '[2001:db8::1]:9443'; do
  run_bad 'invalid IPv6 address' --scheme https --host "$bad_host" --port 443 "${dirs[@]}"
done
run_bad 'must be a DNS hostname, an IPv4 literal or an IPv6 literal' --scheme https --host 'fe80::1%eth0' --port 443 "${dirs[@]}"
# HTTP only on a loopback bind: a host published on any other address is HTTPS only.
for http_remote in 'office.example.com' '10.0.0.5 --bind 10.0.0.5' 'localhost --bind 0.0.0.0' '2001:db8::1' '::1 --bind ::'; do
  read -r -a remote_args <<< "$http_remote"
  run_bad 'install-workstation: HTTP is only for a loopback --bind (127.0.0.0/8, ::1) behind an outer proxy; a host published on ' \
    --scheme http --host "${remote_args[@]}" --port 8080 "${dirs[@]}"
done
run_bad 'unknown argument' "${base[@]}" --app-dir "$work"
run_bad 'repeated option' "${base[@]}" --port 30
run_bad 'repeated option' "${base[@]}" --workspace-dir "$ws"
# Deleted with the volume migration (install-workstation.sh).
run_bad 'install-workstation: --mount was removed: put each directory under --workspace-dir (README: 迁移)' \
  --scheme http --host localhost --port 80 --data-dir "$data" --mount "$ws:/workspace/a:rw"
run_bad '--data-dir is required' --scheme http --host localhost --port 80 --workspace-dir "$ws"
run_bad '--workspace-dir is required' --scheme http --host localhost --port 80 --data-dir "$data"
run_bad '--data-dir must be a non-root absolute' --scheme http --host localhost --port 80 --data-dir "$work/../outside" --workspace-dir "$ws"
run_bad '--data-dir must be a non-root absolute' --scheme http --host localhost --port 80 --data-dir / --workspace-dir "$ws"
run_bad '--workspace-dir must be a non-root absolute' --scheme http --host localhost --port 80 --data-dir "$data" --workspace-dir relative
run_bad '--workspace-dir must be a non-root absolute' --scheme http --host localhost --port 80 --data-dir "$data" --workspace-dir "$work/a:b"
run_bad '--data-dir overlaps a protected host directory' --scheme http --host localhost --port 80 --data-dir /run/polyforge --workspace-dir "$ws"
run_bad '--workspace-dir overlaps a protected host directory' --scheme http --host localhost --port 80 --data-dir "$data" --workspace-dir /dev/shm/ws
for pair in "$data:$data" "$data:$data/workspace" "$ws/data:$ws" "$work/data-link:$data/station"; do
  run_bad 'must be two directories, neither inside the other' --scheme http --host localhost --port 80 \
    --data-dir "${pair%%:*}" --workspace-dir "${pair#*:}"
done
printf 'a file\n' > "$work/a-file"
run_bad '--workspace-dir must be a directory' --scheme http --host localhost --port 80 --data-dir "$data" --workspace-dir "$work/a-file"
run_bad 'requires an explicit' "${base[@]}" --image workstation:latest
# --version went with ghcr: the package's image.json names the image.
run_bad 'unknown argument' "${base[@]}" --version v0.3.0
# --upgrade reads the settings it would otherwise be given; it needs an earlier install.
for option in --scheme --host --port --bind --workspace-dir --image; do
  run_bad "--upgrade takes $option from the earlier install; leave it out" --upgrade --data-dir "$data" "$option" x
done
run_bad '--upgrade needs an earlier install in this data directory' --upgrade --data-dir "$work/never-installed"
run_bad 'repeated option: --upgrade' --upgrade --upgrade --data-dir "$data"
for bad_cpus in 0 00 -1 1.5 '' ' 2' 2c 1234567890; do
  run_bad 'install-workstation: CPU 上限须为正整数。' "${base[@]}" --cpus "$bad_cpus"
done
for bad_memory in 0 2047 1g 1.5g 6144k 6144mb 2048MiB '' -4096 1234567890; do
  run_bad 'install-workstation: 内存上限须为不小于 2048 的整数（MiB' "${base[@]}" --memory "$bad_memory"
done
run_bad 'missing value for --cpus' "${base[@]}" --cpus
run_bad 'missing value for --memory' "${base[@]}" --memory --cpus 2
run_bad 'repeated option: --cpus' "${base[@]}" --cpus 2 --cpus 3
# --aihub takes no value; --aihub-owner a nonblank name without control characters, at most 256 bytes.
run_bad 'repeated option: --aihub' "${base[@]}" --aihub --aihub
run_bad 'unknown argument' "${base[@]}" --aihub yes
run_bad 'missing value for --aihub-owner' "${base[@]}" --aihub-owner
run_bad 'missing value for --aihub-owner' "${base[@]}" --aihub-owner --aihub
run_bad 'repeated option: --aihub-owner' "${base[@]}" --aihub-owner a --aihub-owner b
long_owner=$(printf 'x%.0s' {1..257})
for bad_owner in '' '   ' $'Ann\tLee' $'Ann\nLee' $'Ann\x7f' "$long_owner"; do
  run_bad 'install-workstation: --aihub-owner must be a nonblank name without control characters, at most 256 bytes' \
    "${base[@]}" --aihub-owner "$bad_owner"
done
[[ $(wc -l < "$MOCK_TRACE") == "$before" ]] || fail 'invalid inputs contacted Docker'
[[ ! -e $work/outside && ! -e $ws/data && ! -e $data/workspace ]] || fail 'a rejected run created a directory'

# An existing workspace directory keeps its owner and mode; a new one gets its parents.
empty_ws=$work/empty-workspace
mkdir -m 0755 "$empty_ws"
run_ok --scheme http --host localhost --port 3030 --data-dir "$work/empty-data" --workspace-dir "$empty_ws" --offline
[[ $(owner_mode "$empty_ws") == "$me 755" ]] || fail 'an existing workspace directory changed'
run_ok --scheme http --host localhost --port 3031 --data-dir "$work/nested-data" --workspace-dir "$work/new/parents/ws" --offline
[[ -d $work/new/parents/ws && $(owner_mode "$work/new/parents/ws") == "$me 750" ]] || fail 'new nested workspace directory'

# Environment and engine failures.
mode_dir=$work/mode
mkdir "$mode_dir"
chmod 755 "$mode_dir"
run_bad 'mode 0700' --scheme http --host localhost --port 80 --data-dir "$mode_dir" --workspace-dir "$ws" --offline
(
  flock -n 8
  run_bad 'directory lock' "${base[@]}"
) 8< "$data"
# station/ is a directory, never a symbolic link; an empty one of this user is made 0700.
odd=$work/odd-station
mkdir -m 0700 "$odd"
ln -s "$ws" "$odd/station"
run_bad 'must be a directory, not a symbolic link' --scheme http --host localhost --port 80 --data-dir "$odd" --workspace-dir "$ws" --offline
rm "$odd/station"
mkdir -m 0755 "$odd/station"
run_ok --scheme http --host localhost --port 3032 --data-dir "$odd" --workspace-dir "$work/odd-ws" --offline
[[ $(owner_mode "$odd/station") == "$me 700" ]] || fail 'empty station/ not made 0700'
# A station/ of another owner goes to root with the helper.
mkdir -m 0700 "$work/own-data" "$work/own-data/station"
chown 1001:1001 "$work/own-data/station"
MOCK_FAIL=hand run_bad "cannot hand $work/own-data/station to root" \
  --scheme http --host localhost --port 80 --data-dir "$work/own-data" --workspace-dir "$work/own-ws" --offline
# station/home is HOME, bound to /root: a symbolic link there is refused.
mkdir -m 0700 "$work/home-link" "$work/home-link/station"
ln -s "$work" "$work/home-link/station/home"
run_bad "$work/home-link/station/home must be a directory" \
  --scheme http --host localhost --port 3033 --data-dir "$work/home-link" --workspace-dir "$work/home-link-ws" --offline
# The installer runs as root only (README: 主机用户): as another user it stops before anything else, sudo or not.
for sudo in no yes; do
  sudo_env=()
  [[ $sudo == no ]] || sudo_env=(SUDO_UID=0 SUDO_GID=0)
  if (cd / && env "${sudo_env[@]}" setpriv --reuid 65534 --regid 65534 --clear-groups bash -s -- --scheme http --host localhost \
      --port 3034 --data-dir "$work/nobody-data" --workspace-dir "$work/nobody-ws" --offline --key "$MOCK_KEY" \
      < "$installer") > "$work/output" 2>&1; then
    fail 'the installer ran as another user than root'
  fi
  assert_line 'install-workstation: 主机只用 root 运行：请用 root 或 sudo 运行安装器。这次没有改动任何东西。' "$work/output"
done
MOCK_ENTRYPOINT='["docker-entrypoint.sh"]' run_bad 'the workstation image has no enter-station.sh entrypoint' "${base[@]}"
MOCK_ENTRYPOINT=null run_bad 'the workstation image has no enter-station.sh entrypoint' "${base[@]}"
MOCK_PLATFORM=linux/arm64 run_bad 'must be Linux amd64' "${base[@]}"
rm "$MOCK_WORLD/images/base"
run_bad "the host image is neither in Docker nor next to the installer (--offline): $base_file" "${base[@]}"
run_bad 'the --image image is not in Docker: --image runs a local image and never pulls' "${base[@]}" --image "registry.example:5000/ws@sha256:${MOCK_ID#sha256:}"
world_images
for phase in config rm up; do
  case $phase in
    config) message='Compose configuration rejected' ;;
    rm) message='cannot remove the previous HTTPS front' ;;
    up) message="workstation startup failed (compose-up-failed) in project $project; both directories were retained" ;;
  esac
  MOCK_FAIL=$phase run_bad "$message" "${base[@]}"
  [[ $(< "$ws/kept") == 'workspace content' && $(< "$data/station/kept") == 'station content' ]] || fail 'data lost after Docker failure'
done

# Old installs (before v0.3.0, pf-ws-<hash>): the project of this data
# directory, a pf-ws project named after another path that binds it, an
# unrelated container binding it, an unrelated project, and the project of a
# directory renamed to this one since (it still binds its old path, which
# Docker keeps, so it is left alone). The data directory keeps the old
# installer's files and daemon data. Deleted with the retirement (transition
# code until v0.3.0 is formally released).
legacy=$work/legacy
legacy_ws=$work/legacy-workspace
mkdir -m 0700 "$legacy"
mkdir -p "$legacy/.workstation-install/abc" "$legacy/workstation" "$legacy_ws/project"
printf 'old compose\n' > "$legacy/.workstation-install/abc/compose.yaml"
printf '{}\n' > "$legacy/workstation/first-boot.json"
printf 'source file\n' > "$legacy_ws/project/kept"
chown 1000:1000 "$legacy_ws"
old=pf-ws-$(hash_of "$legacy")
aliased=pf-ws-$(hash_of "$work/another-path")
renamed=pf-ws-$(hash_of "$work/legacy-before-rename")
world containers c-old-ws project="$old" "bind=$legacy" "bind=$legacy_ws/project"
world containers c-old-front project="$old"
world containers c-aliased project="$aliased" "bind=$legacy"
world containers c-renamed project="$renamed" "bind=$work/legacy-before-rename"
world volumes "${renamed}_pf-home" project="$renamed" role=pf-home
world containers c-other project=other "bind=$legacy"
world containers c-unrelated project=pf-ws-unrelated "bind=$work/elsewhere"
# Mounts something at a container path equal to the data directory's host path.
world containers c-destination project=pf-ws-destination "dest=$legacy" "bind=$work/elsewhere"
world volumes pf-ws-destination_pf-home project=pf-ws-destination role=pf-home
world networks "${old}_default" project="$old"
for role in aihub caddy-data components pf-home podman-storage; do world volumes "${old}_$role" project="$old" role="$role"; done
world volumes "${old}_workspace" project="$old" role=workspace empty=no
world volumes "${aliased}_workspace" project="$aliased" role=workspace empty=yes
world volumes "${aliased}_pf-home" project="$aliased" role=pf-home
world volumes pf-ws-unrelated_workspace project=pf-ws-unrelated role=workspace empty=no
legacy_args=(--scheme http --host localhost --port 3029 --data-dir "$legacy" --workspace-dir "$legacy_ws" --offline)

: > "$MOCK_TRACE"
MOCK_FAIL=volume-rm run_bad "cannot remove the old volume ${old}_aihub" "${legacy_args[@]}"
if grep -q ' up -d ' "$MOCK_TRACE"; then fail 'started after a failed retirement'; fi
assert_line "stop --time 90 c-old-front c-old-ws" "$MOCK_TRACE"
assert_line "rm c-old-front c-old-ws" "$MOCK_TRACE"
assert_line "network rm ${old}_default" "$MOCK_TRACE"
: > "$MOCK_TRACE"
run_ok "${legacy_args[@]}"
assert_line "Kept the old volume ${old}_workspace: it is not empty" "$work/output"
assert_line "Copy what you need into --workspace-dir, then remove it: docker volume rm ${old}_workspace" "$work/output"
assert_line "Removed the old installation $old; its host directories were left in place." "$work/output"
assert_line "Removed the old installation $aliased;" "$work/output"
refute_line 'other' "$work/output"
assert_line "ps -aq --filter volume=$legacy" "$MOCK_TRACE"
assert_line 'c-destination' "$MOCK_TRACE"
# The failed run above already stopped and removed the containers of $old.
assert_line "stop --time 90 c-aliased" "$MOCK_TRACE"
assert_line "rm c-aliased" "$MOCK_TRACE"
assert_line "run --rm --pull=never --network none --user 0:0 --entrypoint find --mount type=volume,src=${old}_workspace,dst=/old,readonly,volume-nocopy $MOCK_ID /old -mindepth 1 -maxdepth 1 -print -quit" "$MOCK_TRACE"
for volume in "${old}_aihub" "${old}_caddy-data" "${old}_components" "${old}_pf-home" "${old}_podman-storage" "${aliased}_workspace" "${aliased}_pf-home"; do
  assert_line "volume rm $volume" "$MOCK_TRACE"
done
refute_line "volume rm ${old}_workspace" "$MOCK_TRACE"
refute_line 'pf-ws-unrelated' "$MOCK_TRACE"
refute_line 'pf-ws-destination' "$MOCK_TRACE"
refute_line "$renamed" "$MOCK_TRACE"
# (The image clean-up only reads which image each container uses, and its Compose project and directory.)
if grep -v -e '^container inspect --format {{.Image}} ' -e '^container inspect --format {{index .Config.Labels "com.docker.compose.project"}}' \
  "$MOCK_TRACE" | grep -Fq c-renamed; then fail 'touched c-renamed'; fi
# ${old} hashes a temporary path: sort the expected names the same way instead of assuming where it falls.
kept_objects=$(printf '%s\n' ./containers/c-destination ./containers/c-other ./containers/c-renamed ./containers/c-unrelated \
  "./volumes/${old}_workspace" ./volumes/pf-ws-destination_pf-home "./volumes/${renamed}_pf-home" ./volumes/pf-ws-unrelated_workspace |
  sort | tr '\n' ' ')
# (Besides the images and this test's own Compose containers.)
objects() { (cd "$MOCK_WORLD" && find ./containers ./networks ./volumes -type f ! -name 'station-pf-station-*' ! -name 'caddy-pf-station-*' | sort | tr '\n' ' '); }
[[ $(objects) == "$kept_objects" ]] || fail "unexpected Docker objects left: $(objects)"
# Retiring happens after the configuration check and before the new project starts.
config_line=$(grep -n ' config --quiet$' "$MOCK_TRACE" | head -1 | cut -d: -f1)
retire_line=$(grep -n '^volume rm ' "$MOCK_TRACE" | head -1 | cut -d: -f1)
up_line=$(grep -n ' up -d ' "$MOCK_TRACE" | cut -d: -f1)
((config_line < retire_line && retire_line < up_line)) || fail 'old installation retired out of order'
# Host paths are never removed.
[[ -f $legacy/.workstation-install/abc/compose.yaml && -f $legacy/workstation/first-boot.json ]] || fail 'old data directory content removed'
[[ -f $legacy_ws/project/kept ]] || fail 'workspace content removed'
[[ -f $(< "$MOCK_STATE.pf-station-$(hash_of "$legacy")")/install.override.yaml ]] || fail 'new installation not configured'
# A rerun only reminds about the kept volume.
: > "$MOCK_TRACE"
run_ok "${legacy_args[@]}"
assert_line "Kept the old volume ${old}_workspace" "$work/output"
refute_line 'Removed the old installation' "$work/output"
if grep -Eq '^(stop|rm|network rm|volume rm) ' "$MOCK_TRACE"; then fail 'rerun removed Docker objects'; fi
MOCK_FAIL=ps-volume run_bad 'cannot list Docker resources for the old installation check' "${legacy_args[@]}"
printf 'PASS: offline Docker mock: overrides, origins, rejections, directories, rerun, failures, old-install retirement, host paths kept, credentials\n'

# Resource limits (README: 资源上限): 70 % of the engine's totals, given
# values, the station container's current limits kept, rejections.
lim_data=$work/lim-data
lim_project=pf-station-$(hash_of "$lim_data")
lim=(--scheme http --host localhost --port 3050 --data-dir "$lim_data" --workspace-dir "$work/lim-ws" --offline)
# limits_ok EXPECTED ARGS...: install; the last line and the override carry `cpus=C memory=Mm`.
limits_ok() {
  local expected=$1 cpus memory
  shift
  run_ok "${lim[@]}" "$@"
  [[ $(tail -n1 "$work/output") == "Resources: $expected" ]] || fail "limits: expected $expected, got $(tail -n1 "$work/output")"
  cpus=${expected#cpus=} cpus=${cpus%% *} memory=${expected##*memory=}
  [[ $(grep -E '^    (cpus|mem_limit|memswap_limit): ' "$lim_data/.pf-station/install.override.yaml") == \
     "    cpus: $cpus"$'\n'"    mem_limit: $memory"$'\n'"    memswap_limit: $memory" ]] || fail "limits override for $expected"
  if [[ -n $MOCK_REAL_COMPOSE ]]; then
    python3 - "$MOCK_STATE.compose.json" "$cpus" "${memory%m}" <<'PY'
import json
import sys

station = json.load(open(sys.argv[1]))['services']['station']
cpus, mib = float(sys.argv[2]), int(sys.argv[3])
assert (station['cpus'], station['mem_limit'], station['memswap_limit']) == (cpus, str(mib << 20), str(mib << 20)), station
PY
  fi
}
limits_ok 'cpus=5 memory=11468m'
# Memory is whole MiB before 70 %, as defaultResources in the client: 16387 MiB
# and 1023 KiB give 11470 (not the 11471 of 70 % of the bytes); one CPU stays one.
MOCK_NCPU=1 MOCK_MEMTOTAL=$(((16387 * 1024 + 1023) * 1024)) limits_ok 'cpus=1 memory=11470m'
MOCK_NCPU=3 MOCK_MEMTOTAL=$((2500 << 20)) limits_ok 'cpus=2 memory=2048m'
# Below 2048 MiB in all the default is the 2048 MiB floor; a given limit cannot fit.
MOCK_MEMTOTAL=$((1024 << 20)) limits_ok 'cpus=5 memory=2048m'
MOCK_MEMTOTAL=$((1024 << 20)) run_bad 'install-workstation: 内存只有 1024 MiB，不够设置上限（至少 2048 MiB）。' "${lim[@]}" --memory 2048
limits_ok 'cpus=3 memory=6144m' --cpus 3 --memory 6g
limits_ok 'cpus=8 memory=4096m' --cpus 08 --memory 004096
limits_ok 'cpus=5 memory=6144m' --memory 6144M
limits_ok 'cpus=5 memory=16384m' --memory 16G
# Above the engine's totals: refused before anything is written.
: > "$MOCK_TRACE"
cp -p "$lim_data/.pf-station/install.override.yaml" "$work/lim-before"
run_bad 'install-workstation: CPU 上限须为 1 到 8 之间的整数。' "${lim[@]}" --cpus 9
run_bad 'install-workstation: 内存上限须为 2048 到 16384 之间的整数（MiB）。' "${lim[@]}" --memory 16385
run_bad 'install-workstation: 内存上限须为 2048 到 16384 之间的整数（MiB）。' "${lim[@]}" --memory 17g
cmp -s "$work/lim-before" "$lim_data/.pf-station/install.override.yaml" || fail 'a refused limit changed the override'
if grep -Eqv '^info ' "$MOCK_TRACE"; then fail "a refused limit went past docker info: $(grep -Ev '^info ' "$MOCK_TRACE")"; fi
MOCK_NCPU=x run_bad 'install-workstation: 无法从 Docker 读取服务器的 CPU 核数和内存总量。' "${lim[@]}"
MOCK_MEMTOTAL=0 run_bad 'install-workstation: 无法从 Docker 读取服务器的 CPU 核数和内存总量。' "${lim[@]}"
# The station container's limits (say, from docker update) are kept where no value is given.
world containers c-lim project="$lim_project" service=station nano=2500000000 memory=$((3072 << 20))
: > "$MOCK_TRACE"
limits_ok 'cpus=2.5 memory=3072m'
assert_line "ps -aq --filter label=com.docker.compose.project=$lim_project --filter label=com.docker.compose.service=station" "$MOCK_TRACE"
assert_line 'container inspect --format {{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} c-lim' "$MOCK_TRACE"
limits_ok 'cpus=4 memory=3072m' --cpus 4
limits_ok 'cpus=2.5 memory=8192m' --memory 8g
: > "$MOCK_TRACE"
limits_ok 'cpus=2 memory=2048m' --cpus 2 --memory 2048
refute_line 'NanoCpus' "$MOCK_TRACE"
# More CPUs than the engine has now are capped; memory is taken in whole MiB.
world containers c-lim project="$lim_project" service=station nano=12000000000 memory=$(((3072 << 20) + 5))
limits_ok 'cpus=8 memory=3072m'
world containers c-lim project="$lim_project" service=station nano=1250000000 memory=0
limits_ok 'cpus=1.25 memory=11468m'
# Kept in hundredths of a CPU: Compose turns `cpus: 22` into 22000001024 (float32).
world containers c-lim project="$lim_project" service=station nano=22000001024 memory=$((3072 << 20))
MOCK_NCPU=32 limits_ok 'cpus=22 memory=3072m'
world containers c-lim project="$lim_project" service=station nano=1000 memory=$((3072 << 20))
limits_ok 'cpus=0.01 memory=3072m'
# A station container without limits (installed before them) gets the default.
world containers c-lim project="$lim_project" service=station
limits_ok 'cpus=5 memory=11468m'
MOCK_FAIL='ps' run_bad 'install-workstation: 无法列出现有的主机容器，读不到它的资源上限。' "${lim[@]}"
MOCK_FAIL=limits run_bad 'install-workstation: 无法读取现有主机容器的资源上限。' "${lim[@]}"
MOCK_FAIL=limits limits_ok 'cpus=6 memory=4096m' --cpus 6 --memory 4096
rm "$MOCK_WORLD/containers/c-lim"
printf 'PASS: resource limits: 70 %% defaults and rounding, given values, units, rejections, current limits kept and capped\n'

# The built-in AIHub (README: 内置 AIHub): the override names its data and
# administrator; --aihub starts it once the host is healthy, and a failure to
# start leaves the install a success.
ai_data=$work/ai-data
ai_project=pf-station-$(hash_of "$ai_data")
ai_override=$ai_data/.pf-station/install.override.yaml
ai=(--scheme http --host localhost --port 3070 --data-dir "$ai_data" --workspace-dir "$work/ai-ws" --offline)
# last_lines: the output's last two lines.
last_lines() { tail -n2 "$work/output"; }
: > "$MOCK_TRACE"
run_ok "${ai[@]}"
[[ $(aihub_lines "$ai_override") == "$(owner_lines "$ai_data" "$me_login")" ]] || fail "AIHub lines without --aihub-owner: $(aihub_lines "$ai_override")"
refute_line 'AIHub' "$work/output"
refute_line 'aihub' "$MOCK_TRACE"
: > "$MOCK_TRACE"
run_ok "${ai[@]}" --aihub
[[ $(last_lines) == $'AIHub: running\nResources: cpus=5 memory=11468m' ]] || fail "--aihub result lines: $(last_lines)"
assert_line 'Starting the built-in AIHub...' "$work/output"
assert_line "compose --project-name $ai_project --project-directory $ai_data/.pf-station --env-file /dev/null -f $ai_data/.pf-station/compose.linux.yaml -f $ai_override ps -q station" "$MOCK_TRACE"
assert_line "exec --user $me station-$ai_project /opt/polyforge/bootstrap/bootloader aihub start" "$MOCK_TRACE"
up_line=$(grep -n ' up -d ' "$MOCK_TRACE" | cut -d: -f1)
exec_line=$(grep -n '^exec .* aihub start$' "$MOCK_TRACE" | cut -d: -f1)
((up_line < exec_line)) || fail 'started the AIHub before the host was up'
# --aihub only starts: the override does not record it.
[[ $(aihub_lines "$ai_override") == "$(owner_lines "$ai_data" "$me_login")" ]] || fail '--aihub changed the override'
# --aihub-owner: any text, quoted for YAML and Compose; HTTPS finds the station the same way.
# shellcheck disable=SC2016 # Literal interpolation syntax is part of the fixture.
owner='Zoë O'"'"'Brien ${HOME} $x "q" \ 名'
run_ok "${ai[@]}" --aihub-owner "$owner"
[[ $(aihub_lines "$ai_override") == "$(owner_lines "$ai_data" "$me_login" "$owner")" ]] || fail "AIHub lines with --aihub-owner: $(aihub_lines "$ai_override")"
refute_line 'AIHub' "$work/output"
if [[ -n $MOCK_REAL_COMPOSE ]]; then
  python3 - "$MOCK_STATE.compose.json" "$owner" "$me_login" <<'PY'
import json
import sys

environment = json.load(open(sys.argv[1]))['services']['station']['environment']
# `config` prints a reusable file: a literal dollar sign stays escaped as $$.
assert environment['PF_STATION_OWNER_NAME'] == sys.argv[2].replace('$', '$$'), environment
assert environment['PF_STATION_OWNER_LOGIN'] == sys.argv[3], environment
PY
fi
# A rerun without --aihub-owner keeps the name an earlier run was given: the override stays byte for byte, so
# Compose keeps the station container (and its sessions).
cp "$ai_override" "$work/override-before"
run_ok "${ai[@]}"
cmp -s "$work/override-before" "$ai_override" ||
  fail "a rerun without --aihub-owner changed the override: $(aihub_lines "$ai_override")"
long_owner=$(printf '名%.0s' {1..85})x
run_ok --scheme https --host localhost --port 3071 --data-dir "$ai_data" --workspace-dir "$work/ai-ws" --offline \
  --aihub --aihub-owner "$long_owner"
[[ $(last_lines) == $'AIHub: running\nResources: cpus=5 memory=11468m' ]] || fail "HTTPS --aihub result lines: $(last_lines)"
assert_line "--profile https ps -q station" "$MOCK_TRACE"
assert_line "      PF_STATION_OWNER_NAME: '$long_owner'" "$ai_override"
# Failures: the supervisor's code or anything else; each still a successful install.
MOCK_AIHUB=aihub-default-cell-taken run_ok "${ai[@]}" --aihub
[[ $(last_lines) == $'AIHub: failed aihub-default-cell-taken\nResources: cpus=5 memory=11468m' ]] || fail "failed code: $(last_lines)"
MOCK_AIHUB='Error: Not A Code' run_ok "${ai[@]}" --aihub
[[ $(last_lines) == $'AIHub: failed aihub-start-failed\nResources: cpus=5 memory=11468m' ]] || fail "failed text: $(last_lines)"
refute_line 'Not A Code' "$work/output"
# The seedless first boot (boot/CONTRACT.md 附录 B2): while stage 0 downloads the channel's Bundle (installing) the
# gate waits as for a trial; a download that keeps failing (offline) fails the install with the network hint.
# The gate counts whole seconds (SECONDS), so a 2 s one could end after the first poll (#304 B12): 4 s. It must stay
# below the sleeps before the last installing poll (8 installing polls: 8 sleeps), or a gate that installing no longer
# extends would pass unnoticed; 4 leaves room both ways.
rm -f "$MOCK_STATE.status-calls"
PF_INSTALL_TEST_GATE='4 30 1' MOCK_STATUS='down installing installing installing installing installing installing installing installing running' run_ok "${ai[@]}"
[[ $(< "$MOCK_STATE.status-calls") == 10 ]] || fail "the gate polled $(< "$MOCK_STATE.status-calls") times, not through the download"
assert_line 'Bundle: 0.3.0-dev.26' "$work/output"
rm -f "$MOCK_STATE.status-calls"
PF_INSTALL_TEST_GATE='2 4 1' MOCK_STATUS=offline run_bad "workstation startup failed (first-start-needs-network) in project $ai_project" "${ai[@]}"
assert_line "The host's first start downloads the latest Bundle from the distribution channel, and this server could not (stage 0: download-network). Check its network and run the installer again." "$work/output"
# The health gate finds no station: a failed install (it never reaches the AIHub).
: > "$MOCK_TRACE"
PF_INSTALL_TEST_GATE='2 4 1' MOCK_FAIL=station-ps run_bad "workstation startup failed (health-timeout) in project $ai_project" "${ai[@]}" --aihub
refute_line 'exec ' "$MOCK_TRACE"
refute_line 'AIHub' "$work/output"
# A failed install never starts the AIHub.
: > "$MOCK_TRACE"
MOCK_FAIL=up run_bad 'workstation startup failed' "${ai[@]}" --aihub
refute_line 'AIHub' "$work/output"
refute_line 'exec ' "$MOCK_TRACE"
printf 'PASS: built-in AIHub: override lines, --aihub after the health check, --aihub-owner quoting, failures keep the install\n'

# --dev (README: 开发版主机): a new host's container gets PF_STATION_DEV=1, which the station reads on its first start
# only; without it there is no such line, and --upgrade refuses it (an installed host changes it in its settings).
dev_data=$work/dev-data
dev=(--scheme http --host localhost --port 3071 --data-dir "$dev_data" --workspace-dir "$work/dev-ws" --offline)
run_ok "${dev[@]}"
refute_line 'PF_STATION_DEV' "$dev_data/.pf-station/install.override.yaml"
run_ok "${dev[@]}" --dev
assert_line '      PF_STATION_DEV: "1"' "$dev_data/.pf-station/install.override.yaml"
run_bad 'repeated option: --dev' "${dev[@]}" --dev --dev
run_bad 'install-workstation: --dev is for a new host only' --upgrade --data-dir "$dev_data" --offline --dev
printf 'PASS: --dev: PF_STATION_DEV=1 in a new host'"'"'s environment only with it, refused with --upgrade\n'

# 对外访问's default machine name (README: 对外访问): the server name's first label made a tailnet name, or no line.
MOCK_UNAME_N='-- My_Server --.corp.example' run_ok "${ai[@]}"
[[ $(machine_lines "$ai_override") == "      PF_STATION_MACHINE_NAME: 'my-server'" ]] || fail "machine name: $(machine_lines "$ai_override")"
MOCK_UNAME_N="$(printf 'a%.0s' {1..52})-xyz" run_ok "${ai[@]}"
[[ $(machine_lines "$ai_override") == "      PF_STATION_MACHINE_NAME: '$(printf 'a%.0s' {1..52})'" ]] || fail "long machine name: $(machine_lines "$ai_override")"
for name in '' '...' '___.lan'; do
  MOCK_UNAME_N=$name run_ok "${ai[@]}"
  [[ -z $(machine_lines "$ai_override") ]] || fail "machine name from '$name': $(machine_lines "$ai_override")"
done
printf 'PASS: 对外访问 machine name: sanitised from uname -n, truncated, omitted when empty\n'

# Docker Engine 23 or later (README: 主机镜像): an older engine cannot load the zstd images; refused before any image
# is looked at.
dv=(--scheme http --host localhost --port 3090 --data-dir "$work/dv-data" --workspace-dir "$work/dv-ws" --offline)
for old_docker in 20.10.24 22.06.0-beta.0 ''; do
  : > "$MOCK_TRACE"
  shown=$old_docker
  [[ -n $shown ]] || shown=unknown
  MOCK_DOCKER_VERSION=$old_docker run_bad "install-workstation: 需要 Docker Engine 23 或更新版本（这台服务器是 $shown）：主机镜像以 zstd 压缩，更早的 Docker 无法载入。" "${dv[@]}"
  [[ $(grep -cv '^info ' "$MOCK_TRACE") == 0 ]] || fail "an old Docker went past docker info: $(grep -v '^info ' "$MOCK_TRACE")"
done
MOCK_DOCKER_VERSION=23.0.6 run_ok "${dv[@]}"
printf 'PASS: Docker Engine 23 or later required, with a Chinese reason, before anything else\n'

# Getting the pinned images (README: 主机镜像): Docker lacks both; they come from the channel through segfetch.sh
# (every origin, the channel's directory, the size cap), are loaded, checked by their pin and tagged; the downloads
# go. A rerun finds them in Docker.
rm -f -- "$MOCK_WORLD/images"/*
dl_data=$work/dl-data
dl=(--scheme https --host localhost --port 3091 --data-dir "$dl_data" --workspace-dir "$work/dl-ws")
: > "$MOCK_TRACE"
rm -f "$MOCK_STATE.segfetch"
MOCK_SEGFETCH_FAIL=download-http-status run_bad 'install-workstation: downloading the host image failed (download-http-status); rerun the same command to resume' "${dl[@]}"
assert_line 'download-http-status' "$work/output"
if grep -Eq ' up -d |image load' "$MOCK_TRACE"; then fail 'started or loaded after a failed download'; fi
rm -f "$MOCK_STATE.segfetch"
run_ok "${dl[@]}"
base_sum=$(sha256sum < "$work/artifacts/$base_file") caddy_sum=$(sha256sum < "$work/artifacts/$caddy_file")
[[ $(< "$MOCK_STATE.segfetch") == "--max-size 2147483648 $(stat -c %s "$work/artifacts/$base_file") ${base_sum%% *} $dl_data/.pf-station/downloads/$base_file https://dl.example/channels/dev/base/amd64/$base_file https://mirror.example:8443/channels/dev/base/amd64/$base_file
--max-size 268435456 $(stat -c %s "$work/artifacts/$caddy_file") ${caddy_sum%% *} $dl_data/.pf-station/downloads/$caddy_file https://dl.example/channels/dev/deps/amd64/$caddy_file https://mirror.example:8443/channels/dev/deps/amd64/$caddy_file" ]] ||
  fail "segfetch arguments: $(< "$MOCK_STATE.segfetch")"
assert_line "Downloading the host image $base_file (0 MB, 10 connections)..." "$work/output"
assert_line 'Loading the host image into Docker...' "$work/output"
assert_line "Downloading the HTTPS front image (Caddy) $caddy_file" "$work/output"
assert_line "segfetch: ok $dl_data/.pf-station/downloads/$base_file" "$work/output"
assert_line "image load --input $dl_data/.pf-station/downloads/$base_file" "$MOCK_TRACE"
assert_line "image tag $MOCK_ID polyforge-base:0.3.0-dev.26" "$MOCK_TRACE"
assert_line "image tag $MOCK_CADDY_ID polyforge-caddy:2.10.2-alpine" "$MOCK_TRACE"
[[ ! -e $dl_data/.pf-station/downloads ]] || fail 'downloads left behind'
load_line=$(grep -n '^image load ' "$MOCK_TRACE" | tail -1 | cut -d: -f1)
up_line=$(grep -n ' up -d ' "$MOCK_TRACE" | head -1 | cut -d: -f1)
((load_line < up_line)) || fail 'started before loading'
rm "$MOCK_STATE.segfetch"
run_ok "${dl[@]}"
[[ ! -e $MOCK_STATE.segfetch ]] || fail 'a rerun downloaded again'
# The containerd image store reports a loaded image by its manifest digest: the other pin finds it, and the host
# runs that ID.
rm -f -- "$MOCK_WORLD/images"/*
cs=(--scheme http --host localhost --port 3092 --data-dir "$work/cs-data" --workspace-dir "$work/cs-ws")
MOCK_STORE=containerd MOCK_EXPECT_IMAGE=$MOCK_MANIFEST run_ok "${cs[@]}"
[[ $(field_of image "$MOCK_WORLD/containers/station-pf-station-$(hash_of "$work/cs-data")") == "$MOCK_MANIFEST" ]] ||
  fail 'the containerd store: the station runs the manifest digest'
assert_line "Host image: 0.3.0-dev.26 (base level 1, image ${MOCK_MANIFEST:7:12})" "$work/output"
rm -f "$MOCK_STATE.segfetch"
MOCK_STORE=containerd MOCK_EXPECT_IMAGE=$MOCK_MANIFEST run_ok "${cs[@]}"
[[ ! -e $MOCK_STATE.segfetch ]] || fail 'the containerd store: a rerun downloaded the image it has'
# An offline package: the image file next to the installer, checked by size and sha256 here, never downloaded.
rm -f -- "$MOCK_WORLD/images"/* "$MOCK_STATE.segfetch"
cp "$work/artifacts/$base_file" "$pkg/$base_file"
off=(--scheme http --host localhost --port 3093 --data-dir "$work/off-data" --workspace-dir "$work/off-ws" --offline)
printf 'x' >> "$pkg/$base_file"
run_bad "$base_file next to the installer is not the pinned host image (its size or sha256 differs); remove it to download" "${off[@]}"
# Same size, one byte different.
sed 's/^platform=linux/platform=Linux/' "$work/artifacts/$base_file" > "$pkg/$base_file"
run_bad "$base_file next to the installer is not the pinned host image (its size or sha256 differs); remove it to download" "${off[@]}"
cp "$work/artifacts/$base_file" "$pkg/$base_file"
run_ok "${off[@]}"
assert_line "Checking the host image $base_file next to the installer..." "$work/output"
[[ ! -e $MOCK_STATE.segfetch && -f $pkg/$base_file ]] || fail 'an offline package downloaded, or lost its file'
rm "$pkg/$base_file"
# A loaded image that is not the pinned one; broken package files.
rm -f -- "$MOCK_WORLD/images"/*
cp "$work/artifacts/$base_file" "$work/base.keep"
artifact "$base_file" sha256:3333333333333333333333333333333333333333333333333333333333333333 "$MOCK_MANIFEST" "$entry"
run_bad "the loaded host image is not the pinned image $MOCK_ID" --scheme http --host localhost --port 3093 \
  --data-dir "$work/mismatch-data" --workspace-dir "$work/mismatch-ws"
mv "$work/base.keep" "$work/artifacts/$base_file"
cp "$pkg/channel.json" "$work/channel.keep"
sed -i 's|https://mirror.example:8443|http://mirror.example|' "$pkg/channel.json"
run_bad 'channel.json origins must be https origins' --scheme http --host localhost --port 3094 --data-dir "$work/bad-data" --workspace-dir "$work/bad-ws"
rm "$pkg/channel.json"
run_bad 'channel.json must be next to the installer (use the installer package)' --scheme http --host localhost --port 3094 --data-dir "$work/bad-data" --workspace-dir "$work/bad-ws"
mv "$work/channel.keep" "$pkg/channel.json"
cp "$pkg/image.json" "$work/image.keep"
sed -i 's|"level":1|"level":0|' "$pkg/image.json"
: > "$MOCK_TRACE"
run_bad 'image.json is not the one package-installer.sh writes' --scheme http --host localhost --port 3094 --data-dir "$work/bad-data" --workspace-dir "$work/bad-ws"
[[ ! -s $MOCK_TRACE ]] || fail 'a broken image.json contacted Docker'
mv "$work/image.keep" "$pkg/image.json"
world_images
printf 'PASS: pinned images: download through segfetch.sh from every origin, load, pin check, tags, resume message, rerun, containerd store, offline package, broken package files\n'

# --upgrade and going back (README: 升级与回退). Packages of three host images: A (the first install, used by no other
# project), B (good) and C (its Bundle never becomes healthy). C0, C1, C2: the Bundle releases selection.json names before, after B's seed, after C's seed.
A_ID=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
B_ID=sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
C_ID=sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
C0=0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d C1=5f0c6a2e-1b7d-4c3e-9a51-0d8e2f4b6c71 C2=7e6d5c4b-3a29-4810-9f8e-7d6c5b4a3928
# make_pkg NAME VERSION ID: a package whose image.json pins a host image with ID (manifest digest: ID with 9s).
make_pkg() {
  local dir=$work/$1 file=polyforge-base-$2-amd64.tar.zst
  mkdir "$dir"
  cp -- "$pkg/install-workstation.sh" "$pkg/compose.linux.yaml" "$pkg/Caddyfile.linux" "$pkg/segfetch.sh" "$pkg/channel.json" "$dir/"
  artifact "$file" "$3" "sha256:9${3:8}" "$entry"
  pins "$file" "$3" "sha256:9${3:8}" "$2" > "$dir/image.json"
}
make_pkg pkg-a 0.3.0-dev.26 "$A_ID"
make_pkg pkg-b 0.3.0-dev.27 "$B_ID"
make_pkg pkg-c 0.3.0-dev.28 "$C_ID"
up_data=$work/up-data
up_ws=$work/up-ws
up_project=pf-station-$(hash_of "$up_data")
station_file=$MOCK_WORLD/containers/station-$up_project
selection_of() { sed -n 's/.*"current":{[^}]*"id":"\([0-9a-f-]*\)".*/\1/p' "$up_data/station/components/selection.json"; }
# run_rc RC ARGS...: the installer exits RC.
run_rc() {
  local expected=$1 rc=0
  shift
  "$installer" "$@" --key "$MOCK_KEY" > "$work/output" 2>&1 || rc=$?
  assert_no_secret
  ((rc == expected)) || { cat "$work/output" >&2; fail "exit $rc, expected $expected"; }
}
installer=$work/pkg-a/install-workstation.sh
MOCK_EXPECT_IMAGE=$A_ID run_ok --scheme http --host localhost --port 3080 --bind 127.0.0.1 --data-dir "$up_data" --workspace-dir "$up_ws" \
  --cpus 3 --memory 4g
mkdir -p "$up_data/station/components"
printf '{"current":{"version":"0.3.0-dev.25","id":"%s"},"previous":null,"pending":null}\n' "$C0" > "$up_data/station/components/selection.json"
cp "$up_data/.pf-station/install.override.yaml" "$work/up-override"
printf 'nano=3000000000\nmemory=%s\n' $((4096 << 20)) >> "$station_file"
# A stray image of this installer's repository (no container) goes; one a container of another project uses stays.
printf 'id=sha256:%s\nplatform=linux/amd64\nentrypoint=null\ntag=polyforge-base:0.3.0-dev.20\n' "$(printf 'd%.0s' {1..64})" > "$MOCK_WORLD/images/stray"
printf 'id=sha256:%s\nplatform=linux/amd64\nentrypoint=null\ntag=polyforge-base:0.3.0-dev.21\n' "$(printf 'e%.0s' {1..64})" > "$MOCK_WORLD/images/used"
world containers c-other-host project=other "image=sha256:$(printf 'e%.0s' {1..64})"
# Upgrade to B: settings from the earlier install, B downloaded; a seed trial extends the gate (5 s) until the
# release is ready. The gate counts whole seconds (SECONDS): it is checked after the second poll (starting), before the
# trial extends it, so a 2 s gate could end there (#304 B12). It must stay below the sleeps before the last trial poll
# (starting and 8 trials: 9 sleeps), or a gate that a trial no longer extends would pass unnoticed; 5 leaves room both
# ways.
installer=$work/pkg-b/install-workstation.sh
rm -f "$MOCK_STATE.segfetch" "$MOCK_STATE.status-calls"
: > "$MOCK_TRACE"
PF_INSTALL_TEST_GATE='5 30 1' MOCK_STATUS='down starting trial trial trial trial trial trial trial trial running' MOCK_EXPECT_IMAGE=$B_ID \
  MOCK_UP_SELECTION="$B_ID $C1 $up_data/station" MOCK_BUNDLE=0.3.0-dev.27 run_rc 0 --upgrade --data-dir "$up_data"
assert_line "Upgrading the host of $up_data (http://localhost:3080, workspace $up_ws)." "$work/output"
assert_line 'Bundle: 0.3.0-dev.27' "$work/output"
assert_line 'Removed 1 older image(s) this host no longer keeps: dddddddddddd' "$work/output"
[[ $(< "$MOCK_STATE.status-calls") == 11 ]] || fail "the gate polled $(< "$MOCK_STATE.status-calls") times, not through the trial"
cmp -s "$work/up-override" "$up_data/.pf-station/install.override.yaml" || { diff "$work/up-override" "$up_data/.pf-station/install.override.yaml" >&2; fail "--upgrade changed the settings"; }
[[ $(field_of image "$station_file") == "$B_ID" && $(selection_of) == "$C1" ]] || fail 'the host runs B and its seed'
[[ $(< "$up_data/.pf-station/host-image.json") == "{\"schema\":1,\"base\":{\"current\":\"$B_ID\",\"previous\":\"$A_ID\"},\"caddy\":{\"current\":null,\"previous\":null}}" ]] ||
  fail "host-image.json after B: $(< "$up_data/.pf-station/host-image.json")"
[[ -f $MOCK_WORLD/images/used && ! -f $MOCK_WORLD/images/stray && -f $MOCK_WORLD/images/loaded-aaaaaaaaaaaa ]] || fail 'image clean-up after B'
[[ $(tail -n1 "$work/output") == 'Resources: cpus=3 memory=4096m' ]] || fail '--upgrade keeps the limits'
# strip_home OVERRIDE: the override without HOME=/root and the station/home:/root bind, as roll_back writes it for the
# previous image (which may be dev.31's: it runs with the image's HOME, the same directory).
strip_home() {
  awk '
    $0 == "      HOME: /root" { next }
    $0 == "      - type: bind" { buf = $0; n = 1; next }
    n { buf = buf "\n" $0; if (++n == 5) { if (buf !~ /\n        target: \/root\n/) print buf; n = 0 }; next }
    { print }' "$1"
}
# assert_previous_override BEFORE AFTER: AFTER (going back) is BEFORE without HOME=/root and the /root bind, still root.
assert_previous_override() {
  { grep -Fxq '      HOME: /root' "$1" && grep -Fxq '        target: /root' "$1"; } || fail "$1 has no HOME=/root to drop"
  ! grep -Eq '^      HOME: |^        target: /root$' "$2" || fail 'going back kept HOME=/root or the /root bind for the previous image'
  { grep -Fxq '      PF_STATION_USER: "0:0"' "$2" && grep -Fxq '      IS_SANDBOX: "1"' "$2"; } || fail 'going back dropped the root host'
  cmp -s <(strip_home "$1") "$2" || { diff <(strip_home "$1") "$2" >&2; fail 'going back changed other settings'; }
}
# Upgrade to C, whose Bundle ends in hold: stop C, revert the Bundle to C1 with C's stage 0 as the host user,
# start B again, keep B and C, drop A (exit 10).
installer=$work/pkg-c/install-workstation.sh
rm -f "$MOCK_STATE.reverted" "$MOCK_STATE.status-calls"
: > "$MOCK_TRACE"
MOCK_STATUS='starting hold' MOCK_EXPECT_IMAGE=$C_ID MOCK_UP_SELECTION="$C_ID $C2 $up_data/station" run_rc 10 --upgrade --data-dir "$up_data"
assert_line "The host did not become healthy on the new image (bundle-hold); going back to the previous image ${B_ID:7:12}..." "$work/output"
assert_line "Reverting the Bundle to the release before ($C1) with the new image, offline..." "$work/output"
assert_line 'Bundle revert: reverted' "$work/output"
[[ $(tail -n1 "$work/output") == "install-workstation: the new host image ${C_ID:7:12} did not start (bundle-hold); the host runs the previous image ${B_ID:7:12} again. The new image stays for a retry." ]] ||
  fail "last line: $(tail -n1 "$work/output")"
[[ $(< "$MOCK_STATE.reverted") == "PF_STATION_USER=$me $C2 $C1" && $(< "$MOCK_STATE.helper-image") == "$C_ID" ]] || fail 'the revert ran with C as the host user'
[[ $(selection_of) == "$C1" && $(field_of image "$station_file") == "$B_ID" ]] || fail 'back on B with release C1'
stop_line=$(grep -n "^stop --time 90 station-$up_project$" "$MOCK_TRACE" | cut -d: -f1)
revert_line=$(grep -n -- '--entrypoint /opt/polyforge/bootstrap/enter-station.sh' "$MOCK_TRACE" | cut -d: -f1)
back_line=$(grep -n ' up -d --no-build --pull never --wait --wait-timeout 180 station$' "$MOCK_TRACE" | cut -d: -f1)
((stop_line < revert_line && revert_line < back_line)) || fail 'going back out of order'
[[ $(< "$up_data/.pf-station/host-image.json") == "{\"schema\":1,\"base\":{\"current\":\"$B_ID\",\"previous\":\"$C_ID\"},\"caddy\":{\"current\":null,\"previous\":null}}" ]] ||
  fail "host-image.json after going back: $(< "$up_data/.pf-station/host-image.json")"
if [[ -f $MOCK_WORLD/images/loaded-aaaaaaaaaaaa ]] || ! grep -q "^id=$C_ID" "$MOCK_WORLD/images"/* || ! grep -q "^id=$B_ID" "$MOCK_WORLD/images"/*; then
  fail "keep exactly B and C: $(head -n1 "$MOCK_WORLD/images"/*)"
fi
assert_line "image rm --force $A_ID" "$MOCK_TRACE"
assert_previous_override "$work/up-override" "$up_data/.pf-station/install.override.yaml"
# A rerun of C finds it in Docker; the revert refused (still back on B), an unchanged Bundle (no revert), a health
# timeout, a stopped container, Compose failing to start C: each goes back to B with exit 10.
write_c1() { printf '{"current":{"version":"0.3.0-dev.27","id":"%s"},"previous":null,"pending":null}\n' "$C1" > "$up_data/station/components/selection.json"; }
rm -f "$MOCK_STATE.segfetch" "$MOCK_STATE.reverted"
MOCK_STATUS=hold MOCK_EXPECT_IMAGE=$C_ID MOCK_UP_SELECTION="$C_ID $C2 $up_data/station" MOCK_REVERT='refused revert-expect-mismatch' \
  run_rc 10 --upgrade --data-dir "$up_data"
[[ ! -e $MOCK_STATE.segfetch ]] || fail 'C was downloaded again'
assert_line 'Bundle revert: refused revert-expect-mismatch' "$work/output"
assert_previous_override "$work/up-override" "$up_data/.pf-station/install.override.yaml"
write_c1
rm -f "$MOCK_STATE.reverted"
MOCK_STATUS=hold MOCK_EXPECT_IMAGE=$C_ID run_rc 10 --upgrade --data-dir "$up_data"
[[ ! -e $MOCK_STATE.reverted ]] || fail 'reverted a Bundle that did not change'
refute_line 'Bundle revert' "$work/output"
assert_previous_override "$work/up-override" "$up_data/.pf-station/install.override.yaml"
PF_INSTALL_TEST_GATE='2 4 1' MOCK_STATUS=starting MOCK_EXPECT_IMAGE=$C_ID run_rc 10 --upgrade --data-dir "$up_data"
assert_line 'new image (health-timeout)' "$work/output"
assert_previous_override "$work/up-override" "$up_data/.pf-station/install.override.yaml"
MOCK_STATUS=down MOCK_CONTAINER_STATE='restarting 3' MOCK_EXPECT_IMAGE=$C_ID run_rc 10 --upgrade --data-dir "$up_data"
assert_line 'new image (container-stopped)' "$work/output"
assert_previous_override "$work/up-override" "$up_data/.pf-station/install.override.yaml"
MOCK_FAIL_UP_IMAGE=$C_ID MOCK_EXPECT_IMAGE=$C_ID run_rc 10 --upgrade --data-dir "$up_data"
assert_line 'new image (compose-up-failed)' "$work/output"
assert_previous_override "$work/up-override" "$up_data/.pf-station/install.override.yaml"
# The previous image does not start either: a plain failure.
MOCK_STATUS=hold MOCK_FAIL_UP_IMAGE=$B_ID MOCK_EXPECT_IMAGE=$C_ID run_rc 1 --upgrade --data-dir "$up_data"
assert_line "install-workstation: the new host image did not start (bundle-hold), nor did the previous image ${B_ID:7:12} in project $up_project; both directories were retained" "$work/output"
# B again: same image, previous stays C.
installer=$work/pkg-b/install-workstation.sh
MOCK_EXPECT_IMAGE=$B_ID run_rc 0 --upgrade --data-dir "$up_data"
[[ $(< "$up_data/.pf-station/host-image.json") == "{\"schema\":1,\"base\":{\"current\":\"$B_ID\",\"previous\":\"$C_ID\"},\"caddy\":{\"current\":null,\"previous\":null}}" ]] ||
  fail "host-image.json after B again: $(< "$up_data/.pf-station/host-image.json")"
cmp -s "$work/up-override" "$up_data/.pf-station/install.override.yaml" || fail 'a successful upgrade did not write HOME=/root back'
# Another host on this server (its own data directory and Compose project): the images its host-image.json records
# stay, though no container uses its previous one; an image nobody records goes. A record that cannot be read keeps
# every image this time.
oh_config=$work/other-host-data/.pf-station
mkdir -p "$oh_config"
OH_CUR=sha256:$(printf 'e%.0s' {1..64}) OH_PREV=sha256:$(printf 'f%.0s' {1..64}) STRAY=sha256:$(printf '7%.0s' {1..64})
printf '{"schema":1,"base":{"current":"%s","previous":"%s"},"caddy":{"current":null,"previous":null}}\n' "$OH_CUR" "$OH_PREV" > "$oh_config/host-image.json"
world containers station-pf-station-otherhost project=pf-station-otherhost service=station "image=$OH_CUR" "workdir=$oh_config"
printf 'id=%s\nplatform=linux/amd64\nentrypoint=null\ntag=polyforge-base:0.3.0-dev.19\n' "$OH_PREV" > "$MOCK_WORLD/images/other-previous"
printf 'id=%s\nplatform=linux/amd64\nentrypoint=null\ntag=polyforge-base:0.3.0-dev.18\n' "$STRAY" > "$MOCK_WORLD/images/stray-2"
MOCK_EXPECT_IMAGE=$B_ID run_rc 0 --upgrade --data-dir "$up_data"
[[ -f $MOCK_WORLD/images/other-previous && ! -f $MOCK_WORLD/images/stray-2 ]] || fail 'image clean-up beside another host'
assert_line "Removed 1 older image(s) this host no longer keeps: ${STRAY:7:12}" "$work/output"
printf 'id=%s\nplatform=linux/amd64\nentrypoint=null\ntag=polyforge-base:0.3.0-dev.18\n' "$STRAY" > "$MOCK_WORLD/images/stray-2"
mv "$oh_config/host-image.json" "$oh_config/host-image.real"
ln -s host-image.real "$oh_config/host-image.json"
MOCK_EXPECT_IMAGE=$B_ID run_rc 0 --upgrade --data-dir "$up_data"
[[ -f $MOCK_WORLD/images/other-previous && -f $MOCK_WORLD/images/stray-2 ]] || fail 'an unreadable record of another host removed images'
assert_line "Kept every older image: cannot read the host-image.json of another host on this server ($oh_config)." "$work/output"
rm -r "$MOCK_WORLD/containers/station-pf-station-otherhost" "$MOCK_WORLD/images/other-previous" "$MOCK_WORLD/images/stray-2" "$work/other-host-data"
# An install from before .pf-station/origin: the origin comes from the station container's PF_STATION_ORIGIN alone.
rm "$up_data/.pf-station/origin"
printf 'origin=http://localhost:3080\n' >> "$station_file"
: > "$MOCK_TRACE"
MOCK_EXPECT_IMAGE=$B_ID run_rc 0 --upgrade --data-dir "$up_data"
assert_line "container inspect --format {{range .Config.Env}}{{if eq (index (split . \"=\") 0) \"PF_STATION_ORIGIN\"}}{{.}}{{end}}{{end}} station-$up_project" "$MOCK_TRACE"
[[ $(< "$up_data/.pf-station/origin") == http://localhost:3080 ]] || fail 'the origin file was not written'
rm "$up_data/.pf-station/origin" "$station_file"
run_bad '--upgrade cannot tell the origin of the earlier install; run the full install command' --upgrade --data-dir "$up_data"
# HTTPS: the front's image by ID; a front that does not start goes back too (both on their previous IDs).
installer=$pkg/install-workstation.sh
hs_data=$work/hs-data
run_ok --scheme https --host office.example.com --port 9443 --bind 127.0.0.1 --data-dir "$hs_data" --workspace-dir "$work/hs-ws"
cp "$hs_data/.pf-station/install.override.yaml" "$work/hs-override"
installer=$work/pkg-c/install-workstation.sh
MOCK_FAIL_FRONT_IMAGE=$C_ID MOCK_EXPECT_IMAGE=$C_ID run_rc 10 --upgrade --data-dir "$hs_data"
assert_line 'new image (front-start-failed)' "$work/output"
[[ $(field_of image "$MOCK_WORLD/containers/station-pf-station-$(hash_of "$hs_data")") == "$MOCK_ID" ]] || fail 'HTTPS went back to A'
assert_previous_override "$work/hs-override" "$hs_data/.pf-station/install.override.yaml"
[[ $(< "$hs_data/.pf-station/host-image.json") == "{\"schema\":1,\"base\":{\"current\":\"$MOCK_ID\",\"previous\":\"$C_ID\"},\"caddy\":{\"current\":\"$MOCK_CADDY_ID\",\"previous\":null}}" ]] ||
  fail "HTTPS host-image.json after going back: $(< "$hs_data/.pf-station/host-image.json")"
# An HTTP install published on a non-loopback address (made before dev.31, when HTTP took any address): --upgrade
# moves it to HTTPS on the same host and port, Caddy in front, both directories as they were.
mv_data=$work/mv-data mv_ws=$work/mv-ws
mv_project=pf-station-$(hash_of "$mv_data")
installer=$work/pkg-a/install-workstation.sh
MOCK_EXPECT_IMAGE=$A_ID run_ok --scheme http --host office.example.com --port 8080 --bind 127.0.0.1 --data-dir "$mv_data" --workspace-dir "$mv_ws"
sed -i 's|^      - "127.0.0.1:8080:30141"$|      - "0.0.0.0:8080:30141"|' "$mv_data/.pf-station/install.override.yaml"
assert_line '      - "0.0.0.0:8080:30141"' "$mv_data/.pf-station/install.override.yaml"
printf 'station content\n' > "$mv_data/station/kept"
printf 'workspace content\n' > "$mv_ws/kept"
installer=$work/pkg-b/install-workstation.sh
: > "$MOCK_TRACE"
MOCK_EXPECT_IMAGE=$B_ID run_rc 0 --upgrade --data-dir "$mv_data"
assert_line "Upgrading the host of $mv_data (http://office.example.com:8080, workspace $mv_ws)." "$work/output"
assert_line 'Moving the host from http://office.example.com:8080 to https://office.example.com:8080: a host published on 0.0.0.0 is HTTPS only (Caddy in front).' "$work/output"
assert_line "Workstation available at https://office.example.com:8080/app/ (Compose project $mv_project)" "$work/output"
[[ $(< "$mv_data/.pf-station/origin") == https://office.example.com:8080 ]] || fail "moved origin file: $(< "$mv_data/.pf-station/origin")"
[[ $(< "$MOCK_STATE.env") == 'https://office.example.com:8080 office.example.com' ]] || fail 'moved origin passed to Compose'
refute_line '30141"' "$mv_data/.pf-station/install.override.yaml"
assert_line '      - "0.0.0.0:8080:443"' "$mv_data/.pf-station/install.override.yaml"
assert_line "    image: $MOCK_CADDY_ID" "$mv_data/.pf-station/install.override.yaml"
assert_line 'up -d --no-build --pull never --wait --wait-timeout 180 station caddy' "$MOCK_TRACE"
refute_line 'rm --stop --force caddy' "$MOCK_TRACE"
[[ $(field_of image "$MOCK_WORLD/containers/caddy-$mv_project") == "$MOCK_CADDY_ID" ]] || fail 'the moved host runs the pinned Caddy front'
[[ $(< "$mv_data/station/kept") == 'station content' && $(< "$mv_ws/kept") == 'workspace content' ]] || fail 'the move lost directory content'
[[ $(< "$mv_data/.pf-station/host-image.json") == "{\"schema\":1,\"base\":{\"current\":\"$B_ID\",\"previous\":\"$A_ID\"},\"caddy\":{\"current\":\"$MOCK_CADDY_ID\",\"previous\":null}}" ]] ||
  fail "moved host-image.json: $(< "$mv_data/.pf-station/host-image.json")"
cp "$mv_data/.pf-station/install.override.yaml" "$work/mv-override"
MOCK_EXPECT_IMAGE=$B_ID run_rc 0 --upgrade --data-dir "$mv_data"
assert_line "Upgrading the host of $mv_data (https://office.example.com:8080, workspace $mv_ws)." "$work/output"
refute_line 'Moving the host' "$work/output"
cmp -s "$work/mv-override" "$mv_data/.pf-station/install.override.yaml" || fail 'a second --upgrade changed the moved settings'
# Port 80 keeps its number in the HTTPS origin; a new image that ends in hold goes back to the previous image (exit
# 10), the host staying on HTTPS.
mv80_data=$work/mv80-data
installer=$work/pkg-a/install-workstation.sh
MOCK_EXPECT_IMAGE=$A_ID run_ok --scheme http --host 10.0.0.5 --port 80 --bind 127.0.0.1 --data-dir "$mv80_data" --workspace-dir "$work/mv80-ws"
sed -i 's|^      - "127.0.0.1:80:30141"$|      - "10.0.0.5:80:30141"|' "$mv80_data/.pf-station/install.override.yaml"
installer=$work/pkg-c/install-workstation.sh
MOCK_STATUS=hold MOCK_EXPECT_IMAGE=$C_ID run_rc 10 --upgrade --data-dir "$mv80_data"
assert_line 'Moving the host from http://10.0.0.5 to https://10.0.0.5:80: a host published on 10.0.0.5 is HTTPS only (Caddy in front).' "$work/output"
[[ $(< "$mv80_data/.pf-station/origin") == https://10.0.0.5:80 ]] || fail "port 80 moved origin: $(< "$mv80_data/.pf-station/origin")"
assert_line '      - "10.0.0.5:80:443"' "$mv80_data/.pf-station/install.override.yaml"
[[ $(field_of image "$MOCK_WORLD/containers/station-pf-station-$(hash_of "$mv80_data")") == "$A_ID" &&
   -f $MOCK_WORLD/containers/caddy-pf-station-$(hash_of "$mv80_data") ]] || fail 'back on the previous image, behind the front'
installer=$pkg/install-workstation.sh
rm "$MOCK_WORLD/containers/c-other-host"
world_images
printf 'PASS: --upgrade and going back: settings kept, trial extends the gate, offline revert as the host user, previous image again (exit 10), two images kept, origin from an old container, HTTPS front, HTTP on a non-loopback address moved to HTTPS\n'

# The container engine's kernel modules (README: 容器引擎, 内核模块): loaded or built in, nothing happens (the first
# HTTP install above); shipped but not loaded, modprobe loads each and modules-load.d names them for the next boot;
# absent, or modprobe failing (no root), a line says the engine's networking is out and the install goes on. Each case
# reads its own stand-in root; modprobe is the recording stand-in.
installer=$pkg/install-workstation.sh
world_images
km_data=$work/km-data km_ws=$work/km-ws
km_run=(--scheme http --host localhost --port 3090 --data-dir "$km_data" --workspace-dir "$km_ws" --offline)
km_conf=etc/modules-load.d/polyforge-kiri.conf
# km CASE STATE STATE: a fresh stand-in root $work/km-CASE with the two modules' states, in MOCK_KMOD.
km() { rm -rf -- "$work/km-$1" "$MOCK_STATE.modprobe"; kmod_root "$work/km-$1" "$2" "$3" "${4:-}"; MOCK_KMOD=$work/km-$1; }
km builtin builtin builtin
PF_INSTALL_TEST_KMOD_ROOT=$MOCK_KMOD run_ok "${km_run[@]}"
[[ ! -e $MOCK_STATE.modprobe && ! -e $MOCK_KMOD/etc/modules-load.d ]] || fail 'touched kernel modules that are built in'
refute_line '内核' "$work/output"
# Both loaded by hand but not named in modules-load.d (owner ruling 12-06, Q24): no modprobe; the file is written so
# the next boot loads them too, and a line says so.
km handloaded loaded loaded
PF_INSTALL_TEST_KMOD_ROOT=$MOCK_KMOD run_ok "${km_run[@]}"
[[ ! -e $MOCK_STATE.modprobe ]] || fail 'modprobe for modules already loaded'
[[ $(< "$MOCK_KMOD/$km_conf") == $'# The Polyforge host\'s container engine (Kiri): its bridge networks and published ports.\nnft_masq\nnft_nat' ]] ||
  fail "modules-load.d file (loaded by hand): $(cat "$MOCK_KMOD/$km_conf" 2>&1)"
assert_line '容器引擎需要的内核模块 nft_masq nft_nat 已载入，但没写进 /etc/modules-load.d：已补写 /etc/modules-load.d/polyforge-kiri.conf（用 systemd 的服务器重启后据此自动载入）。' "$work/output"
# One built in, the other loaded and named in the file already: nothing.
km persisted builtin loaded persisted
PF_INSTALL_TEST_KMOD_ROOT=$MOCK_KMOD run_ok "${km_run[@]}"
[[ ! -e $MOCK_STATE.modprobe && $(head -n1 "$MOCK_KMOD/$km_conf") == '# written before' ]] || fail 'rewrote a modules-load.d file that names the loaded module'
refute_line '内核' "$work/output"
km shipped shipped shipped
PF_INSTALL_TEST_KMOD_ROOT=$MOCK_KMOD run_ok "${km_run[@]}"
[[ $(< "$MOCK_STATE.modprobe") == $'nft_masq\nnft_nat' ]] || fail "modprobe calls: $(cat "$MOCK_STATE.modprobe" 2>&1)"
[[ $(< "$MOCK_KMOD/$km_conf") == $'# The Polyforge host\'s container engine (Kiri): its bridge networks and published ports.\nnft_masq\nnft_nat' ]] ||
  fail "modules-load.d file: $(cat "$MOCK_KMOD/$km_conf" 2>&1)"
[[ $(stat -c %a "$MOCK_KMOD/etc/modules-load.d" "$MOCK_KMOD/$km_conf") == $'755\n644' ]] || fail 'modes of modules-load.d and its file'
assert_line '已加载容器引擎需要的内核模块 nft_masq nft_nat，并写入 /etc/modules-load.d/polyforge-kiri.conf（用 systemd 的服务器重启后据此自动载入）。' "$work/output"
assert_line 'Workstation available at http://localhost:3090/app/' "$work/output"
# A rerun finds them loaded: nothing more.
rm -f "$MOCK_STATE.modprobe"
PF_INSTALL_TEST_KMOD_ROOT=$MOCK_KMOD run_ok "${km_run[@]}"
[[ ! -e $MOCK_STATE.modprobe ]] || fail 'modprobe on a rerun with the modules loaded'
refute_line '内核' "$work/output"
# One loaded by hand, the other shipped: modprobe loads the other; the file names both, so both load at boot.
km mixed loaded shipped
PF_INSTALL_TEST_KMOD_ROOT=$MOCK_KMOD run_ok "${km_run[@]}"
[[ $(< "$MOCK_STATE.modprobe") == nft_nat ]] || fail "modprobe calls (mixed): $(cat "$MOCK_STATE.modprobe" 2>&1)"
[[ $(tail -n2 "$MOCK_KMOD/$km_conf") == $'nft_masq\nnft_nat' ]] || fail "modules-load.d file (mixed): $(cat "$MOCK_KMOD/$km_conf" 2>&1)"
assert_line '已加载容器引擎需要的内核模块 nft_nat，并写入 /etc/modules-load.d/polyforge-kiri.conf（用 systemd 的服务器重启后据此自动载入）。' "$work/output"
# modules-load.d cannot be written: loaded all the same, and the line says the next boot needs them again.
km readonly shipped shipped
printf 'not a directory\n' > "$MOCK_KMOD/etc/modules-load.d"
PF_INSTALL_TEST_KMOD_ROOT=$MOCK_KMOD run_ok "${km_run[@]}"
[[ $(< "$MOCK_STATE.modprobe") == $'nft_masq\nnft_nat' ]] || fail 'modprobe calls (unwritable modules-load.d)'
assert_line '已加载容器引擎需要的内核模块 nft_masq nft_nat，但写不了 /etc/modules-load.d/polyforge-kiri.conf：服务器重启后要再加载一次（重跑安装器即可）。' "$work/output"
# modprobe fails (a kernel that refuses the module): the engine's networking is out, the install goes on.
km denied shipped shipped
MOCK_MODPROBE=fail PF_INSTALL_TEST_KMOD_ROOT=$MOCK_KMOD run_ok "${km_run[@]}"
[[ $(< "$MOCK_STATE.modprobe") == $'nft_masq\nnft_nat' && ! -e $MOCK_KMOD/etc/modules-load.d ]] || fail 'modprobe failing wrote modules-load.d'
assert_line '内核模块 nft_masq nft_nat 没能加载（以 root 运行 modprobe 也失败了，可能是内核锁定或模块签名不符，见 dmesg）：容器引擎的网络用不了（容器的 bridge 网络和端口映射）。安装照常继续。' "$work/output"
refute_line 'modprobe 要 root' "$work/output"
assert_line 'Workstation available at http://localhost:3090/app/' "$work/output"
refute_line 'Operation not permitted' "$work/output"
# The kernel ships neither (nor has /lib/modules for it): no modprobe, a line, the install goes on.
km absent absent absent
rm -r "${MOCK_KMOD:?}/lib"
PF_INSTALL_TEST_KMOD_ROOT=$MOCK_KMOD run_ok "${km_run[@]}"
[[ ! -e $MOCK_STATE.modprobe && ! -e $MOCK_KMOD/etc/modules-load.d ]] || fail 'an absent module reached modprobe or modules-load.d'
assert_line '这台服务器的内核没有模块 nft_masq nft_nat：容器引擎的网络用不了（容器的 bridge 网络和端口映射）。安装照常继续。' "$work/output"
assert_line 'Workstation available at http://localhost:3090/app/' "$work/output"
MOCK_KMOD=$work/kmod
PF_INSTALL_TEST_KMOD_ROOT=relative/root run_bad 'invalid PF_INSTALL_TEST_KMOD_ROOT' "${km_run[@]}"
rm -f "$MOCK_STATE.modprobe"
printf 'PASS: container engine kernel modules: loaded or built in left alone, shipped ones loaded and named in modules-load.d, an unwritable modules-load.d, modprobe failing and absent modules reported, the install going on\n'

# The host runs as root (README: 主机用户), whoever owns the workspace directory: an install over a workspace of
# another user (ubuntu, 1000) with content keeps the workspace and its content as they are, sudo or not (SUDO_UID is
# ignored); --aihub runs the supervisor's CLI as root.
uws=$work/user-ws
mkdir -p "$uws/repo"
printf 'code\n' > "$uws/repo/file"
chown -R 1000:1000 "$uws"
chmod 0755 "$uws"
for sudo in no yes; do
  sudo_env=()
  [[ $sudo == no ]] || sudo_env=(SUDO_UID=1000 SUDO_GID=1000)
  udata=$work/user-$sudo
  rm -f "$MOCK_STATE.owned"
  env "${sudo_env[@]}" "$installer" --scheme http --host localhost --port 3060 --data-dir "$udata" --workspace-dir "$uws" --offline \
    --key "$MOCK_KEY" > "$work/output" 2>&1 || { cat "$work/output" >&2; fail "install over another user's workspace (sudo $sudo)"; }
  assert_line "The host runs as root, its HOME /root ($udata/station/home); the workspace directory belongs to uid 1000 gid 1000." "$work/output"
  [[ $(grep -E '^      (PF_STATION_USER|IS_SANDBOX|HOME): ' "$udata/.pf-station/install.override.yaml") == "$(env_lines)" ]] ||
    fail "override user lines (sudo $sudo)"
  [[ $(aihub_lines "$udata/.pf-station/install.override.yaml") == "$(owner_lines "$udata" root)" ]] ||
    fail "AIHub lines (sudo $sudo): $(aihub_lines "$udata/.pf-station/install.override.yaml")"
  [[ $(owner_mode "$udata/station") == '0:0 700' && ! -e $MOCK_STATE.owned ]] || fail "station/ (sudo $sudo)"
  [[ $(owner_mode "$uws") == '1000:1000 755' && $(stat -c %u:%g "$uws/repo/file") == 1000:1000 ]] || fail 'the workspace changed'
  : > "$MOCK_TRACE"
  run_ok --scheme http --host localhost --port 3060 --data-dir "$udata" --workspace-dir "$uws" --offline --aihub
  assert_line "exec --user 0:0 station-pf-station-$(hash_of "$udata") /opt/polyforge/bootstrap/bootloader aihub start" "$MOCK_TRACE"
  [[ $(tail -n2 "$work/output" | head -n1) == 'AIHub: running' ]] || fail '--aihub as root'
done
# station/ of another owner (the copy of old volumes) goes to root with all its content (a link itself, not what it
# points to), once, and the output says so; the container engine's data stays as it is.
cdata=$work/user-change
cws=$work/user-change-ws
mkdir -m 0700 "$cws" "$cdata"
mkdir -p "$cdata/station/home/.ssh"
printf 'key\n' > "$cdata/station/home/.ssh/id_ed25519"
printf 'outside\n' > "$work/outside-file"
ln -s "$work/outside-file" "$cdata/station/home/link"
mkdir -p "$cdata/station/containers/home" "$cdata/station/containers/lib/layer"
chmod 0700 "$cdata/station/containers/home" "$cdata/station/containers/lib"
printf 'blob\n' > "$cdata/station/containers/home/blob"
chown -R 1000:1000 "$cdata/station"
chown -R 0:0 "$cdata/station/containers"
chown 4242:4242 "$cdata/station/containers/lib/layer"
engine_owners() { stat -c %u:%g "$cdata/station/containers/home" "$cdata/station/containers/home/blob" \
  "$cdata/station/containers/lib" "$cdata/station/containers/lib/layer" | tr '\n' ' '; }
run_ok --scheme http --host localhost --port 3060 --data-dir "$cdata" --workspace-dir "$cws" --offline
assert_line "Handed $cdata/station and its content to root (it belonged to uid 1000 gid 1000)." "$work/output"
[[ -z $(find "$cdata/station" \( -path "$cdata/station/containers/home" -o -path "$cdata/station/containers/lib" \) -prune \
  -o \( ! -user 0 -o ! -group 0 \) -print -quit) ]] || fail 'station/ content not handed to root'
[[ $(engine_owners) == '0:0 0:0 0:0 4242:4242 ' ]] || fail "the container engine's data changed owner: $(engine_owners)"
[[ $(stat -c %u:%g "$work/outside-file") == 0:0 && $(< "$cdata/station/home/.ssh/id_ed25519") == key ]] || fail 'a link target or HOME changed'
run_ok --scheme http --host localhost --port 3060 --data-dir "$cdata" --workspace-dir "$cws" --offline
refute_line 'Handed' "$work/output"
printf 'PASS: host user root over a workspace of 1000 (SUDO_UID ignored), the installer refusing another user, station/ of another owner handed to root once, the container engine'"'"'s data left as it was\n'

# Migration from a v0.3.0-dev install with the Compose volumes `state` and
# `workspace`: the old station binds two workspaces with --mount; the
# workspace volume holds one more workspace, an attachments directory and the
# empty mount points of the two binds. The old host ran as node (1000); the
# copy becomes root's, the host user's.
mdata=$work/m-data
mws=$work/m-binds
mkdir -m 0700 "$mdata"
mkdir -p "$mws/proj" "$mws/docs"
printf 'bound project\n' > "$mws/proj/README"
chown -R 1000:1000 "$mws"
mproject=pf-station-$(hash_of "$mdata")
state=$MOCK_WORLD/volume-data/${mproject}_state
volume=$MOCK_WORLD/volume-data/${mproject}_workspace
mkdir -p "$state/home/.claude" "$state/sessions/s1" "$state/polyforge-config/polyforge" "$state/polyforge-data" "$state/components" \
  "$volume/scratch-ws/notes" "$volume/.polyforge-attachments" "$volume/proj" "$volume/docs"
printf '{"token":"fixture"}\n' > "$state/home/.claude.json"
printf '{"cwd":"/workspace/proj"}\n' > "$state/sessions/s1/meta.json"
printf '[workspace."/workspace/proj"]\nproject = "p"\n' > "$state/polyforge-config/polyforge/cli.toml"
printf '1234\n' > "$state/polyforge-data/daemon.lock"
ln -s ../sessions "$state/home/sessions-link"
(cd "$state/components" && python3 -c 'import socket; socket.socket(socket.AF_UNIX).bind("control.sock")')
printf 'only in the volume\n' > "$volume/scratch-ws/notes/a.md"
printf 'upload\n' > "$volume/.polyforge-attachments/u.png"
chmod 0600 "$state/home/.claude.json"
chown -R 1000:1000 "$state" "$volume"
chmod 0700 "$state"
world volumes "${mproject}_state" project="$mproject" role=state
world volumes "${mproject}_workspace" project="$mproject" role=workspace
world volumes "${mproject}_caddy-data" project="$mproject" role=caddy-data
world containers c-station project="$mproject" service=station running=yes \
  "wsbind=/workspace/proj"$'\t'"$mws/proj" "wsbind=/workspace/docs"$'\t'"$mws/docs"
# listing PATH: what the migration verifies, without sockets.
listing() { (cd -- "$1" && find . ! -type s -printf '%P %y %m %U:%G %l\n' | sort && find . -type f -print0 | sort -z | xargs -0r sha256sum); }
listing "$state" > "$work/state-before"
# The copy is the state volume as it was, its owner (node) turned into root, the host user.
sed 's/ 1000:1000 / 0:0 /' "$work/state-before" > "$work/state-copied"
listing "$volume" > "$work/volume-before"
migration=(--scheme http --host localhost --port 3040 --data-dir "$mdata" --offline)

# The binds are outside --workspace-dir: stop, print the moves and their common parent.
: > "$MOCK_TRACE"
run_bad 'the old install binds these workspaces from outside --workspace-dir; move them and rerun:' "${migration[@]}" --workspace-dir "$work/m-ws"
assert_line "  mv -T -- $mws/proj $work/m-ws/proj" "$work/output"
assert_line "  mv -T -- $mws/docs $work/m-ws/docs" "$work/output"
assert_line "or keep them in place with --workspace-dir $mws" "$work/output"
# A conflict between the volume and --workspace-dir: stop before stopping the station.
mkdir "$mws/scratch-ws"
printf 'host copy\n' > "$mws/scratch-ws/other.md"
run_bad 'the old workspace volume and --workspace-dir both have these names' "${migration[@]}" --workspace-dir "$mws"
assert_line '  scratch-ws' "$work/output"
refute_line '  proj' "$work/output"
if grep -Eq '^stop ' "$MOCK_TRACE"; then fail 'stopped the station before the migration checks passed'; fi
[[ ! -e $mdata/station && ! -e $mdata/.pf-station/migrated.json && ! -e $mws/.polyforge-migrating ]] || fail 'a refused migration wrote'
rm -r "$mws/scratch-ws"
# Not enough free space: stop before stopping the station.
mkdir "$work/fakebin"
cat > "$work/fakebin/df" <<'DF'
#!/bin/sh
echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'
echo 'fake 100 99 1 99% /'
DF
chmod 755 "$work/fakebin/df"
PATH="$work/fakebin:$PATH" run_bad 'not enough free space' "${migration[@]}" --workspace-dir "$mws"
if grep -Eq '^stop ' "$MOCK_TRACE"; then fail 'stopped the station without free space'; fi
# The copy fails: the station is stopped, the volumes unchanged; the rerun completes.
: > "$MOCK_TRACE"
MOCK_FAIL=migrate-copy run_bad 'the migration stopped with the old station stopped' "${migration[@]}" --workspace-dir "$mws"
assert_line 'stop --time 90 c-station' "$MOCK_TRACE"
: > "$MOCK_TRACE"
run_ok "${migration[@]}" --workspace-dir "$mws"
assert_line "Copying the old volumes into $mdata/station and $mws (the old host stops meanwhile)..." "$work/output"
assert_line "Copied the old volumes into $mdata/station and $mws." "$work/output"
assert_line "The old volumes were kept. Once the host works, remove them: docker volume rm ${mproject}_state ${mproject}_workspace" "$work/output"
check_line=$(grep -n -- '-migrate --entrypoint bash' "$MOCK_TRACE" | head -1 | cut -d: -f1)
stop_line=$(grep -n '^stop --time 90 c-station$' "$MOCK_TRACE" | cut -d: -f1)
copy_line=$(grep -n -- '-migrate --entrypoint bash' "$MOCK_TRACE" | tail -1 | cut -d: -f1)
up_line=$(grep -n ' up -d ' "$MOCK_TRACE" | cut -d: -f1)
((check_line < stop_line && stop_line < copy_line && copy_line < up_line)) || fail 'migration steps out of order'
assert_line "-v ${mproject}_state:/old/state:ro,nocopy -v ${mproject}_workspace:/old/workspace:ro,nocopy -v $mdata:/data:ro -v $mws:/workspace:ro" "$MOCK_TRACE"
# The data directory is the state volume as it was, without its socket; the
# workspaces of the volume moved next to the bound ones; the volumes stay.
listing "$mdata/station" > "$work/state-after"
cmp -s "$work/state-copied" "$work/state-after" || { diff "$work/state-copied" "$work/state-after" >&2 || true; fail 'state copy'; }
[[ ! -e $mdata/station/components/control.sock ]] || fail 'copied a socket'
[[ $(owner_mode "$mdata/station") == '0:0 700' && $(stat -c %a "$mdata/station/home/.claude.json") == 600 ]] || fail 'state owner or modes'
[[ $(< "$mws/scratch-ws/notes/a.md") == 'only in the volume' && -f $mws/.polyforge-attachments/u.png ]] || fail 'workspace volume entries'
[[ $(stat -c %u:%g "$mws/scratch-ws/notes/a.md") == 0:0 ]] || fail 'workspace entry owner'
[[ $(< "$mws/proj/README") == 'bound project' && -z $(ls -A "$mws/docs") ]] || fail 'bound workspaces changed'
[[ ! -e $mws/.polyforge-migrating && ! -e $mdata/station.migrating ]] || fail 'staging left behind'
[[ $(< "$mdata/.pf-station/migrated.json") == "{\"schema\":1,\"volumes\":[\"${mproject}_state\",\"${mproject}_workspace\"]}" ]] || fail 'migration record'
[[ $(stat -c '%u %a' "$mdata/.pf-station/migrated.json") == "$(id -u) 600" ]] || fail 'migration record owner'
listing "$volume" > "$work/volume-after"
cmp -s "$work/volume-before" "$work/volume-after" || fail 'the old workspace volume changed'
[[ -S $state/components/control.sock && -f $MOCK_WORLD/volumes/${mproject}_state ]] || fail 'the old state volume changed'
assert_line "source: '$mdata/station'" "$mdata/.pf-station/install.override.yaml"
# A rerun is a plain reinstall that repeats the reminder. A helper still
# running from a killed installer (and Docker client) is waited for first.
printf 'after migration\n' > "$mdata/station/home/new"
world containers "${mproject}-migrate" project=none
: > "$MOCK_TRACE"
run_ok "${migration[@]}" --workspace-dir "$mws"
assert_line 'Waiting for the migration helper of an interrupted run to finish...' "$work/output"
assert_line "wait ${mproject}-migrate" "$MOCK_TRACE"
assert_line "rm --force ${mproject}-migrate" "$MOCK_TRACE"
[[ ! -e $MOCK_WORLD/containers/${mproject}-migrate ]] || fail 'leftover helper not removed'
if grep -Eq -- '-migrate --entrypoint|^stop ' "$MOCK_TRACE"; then fail 'rerun migrated again'; fi
assert_line "docker volume rm ${mproject}_state ${mproject}_workspace" "$work/output"
[[ $(< "$mdata/station/home/new") == 'after migration' ]] || fail 'rerun touched the data directory'
rm "$MOCK_WORLD/volumes/${mproject}_state" "$MOCK_WORLD/volumes/${mproject}_workspace"
run_ok "${migration[@]}" --workspace-dir "$mws"
refute_line 'docker volume rm' "$work/output"

# Interrupted runs. (1) During both copies: the partial copies are redone.
rdata=$work/r-data
rws=$work/r-ws
mkdir -m 0700 "$rdata"
mkdir -p "$rws/.polyforge-migrating/copy/partial" "$rdata/station.migrating/junk"
chown -R 1000:1000 "$rws"
rproject=pf-station-$(hash_of "$rdata")
cp -a "$state" "$MOCK_WORLD/volume-data/${rproject}_state"
mkdir -p "$MOCK_WORLD/volume-data/${rproject}_workspace/ws-a" "$MOCK_WORLD/volume-data/${rproject}_workspace/ws-b"
printf 'a\n' > "$MOCK_WORLD/volume-data/${rproject}_workspace/ws-a/f"
printf 'b\n' > "$MOCK_WORLD/volume-data/${rproject}_workspace/ws-b/f"
world volumes "${rproject}_state" project="$rproject" role=state
world volumes "${rproject}_workspace" project="$rproject" role=workspace
resume=(--scheme http --host localhost --port 3041 --data-dir "$rdata" --workspace-dir "$rws" --offline)
run_ok "${resume[@]}"
[[ ! -e $rdata/station/junk && ! -e $rdata/station.migrating && ! -e $rws/.polyforge-migrating && ! -e $rws/partial ]] ||
  fail 'partial copies were not redone'
[[ $(< "$rws/ws-a/f") == a && $(< "$rws/ws-b/f") == b ]] || fail 'resumed workspace copy'
listing "$rdata/station" > "$work/state-after"
cmp -s "$work/state-copied" "$work/state-after" || fail 'resumed state copy'
# (2) After the state rename and between two workspace renames: the rest is renamed.
rm "$rdata/.pf-station/migrated.json"
mkdir -p "$rws/.polyforge-migrating/ready"
mv "$rws/ws-b" "$rws/.polyforge-migrating/ready/ws-b"
printf 'changed after the copy\n' > "$rdata/station/home/marker"
: > "$MOCK_TRACE"
run_ok "${resume[@]}"
[[ $(< "$rws/ws-b/f") == b && $(< "$rws/ws-a/f") == a && ! -e $rws/.polyforge-migrating ]] || fail 'resumed renames'
[[ $(< "$rdata/station/home/marker") == 'changed after the copy' ]] || fail 'a finished state copy was redone'
assert_line 'docker volume rm' "$work/output"
# The old volumes' owner (node, 1000) is not the host user: the old station still exists, so the bind check reads
# its mounts first. The copy and station/ become root's, the output says so, and --aihub runs as root.
hdata=$work/h-data-root
hws=$work/h-ws-root
mkdir -m 0700 "$hdata"
mkdir -m 0755 "$hws"
hproject=pf-station-$(hash_of "$hdata")
mkdir -p "$MOCK_WORLD/volume-data/${hproject}_state/home" "$MOCK_WORLD/volume-data/${hproject}_workspace/ws-a"
printf 'state\n' > "$MOCK_WORLD/volume-data/${hproject}_state/home/file"
printf 'a\n' > "$MOCK_WORLD/volume-data/${hproject}_workspace/ws-a/f"
chown -R 1000:1000 "$MOCK_WORLD/volume-data/${hproject}_state" "$MOCK_WORLD/volume-data/${hproject}_workspace"
world volumes "${hproject}_state" project="$hproject" role=state
world volumes "${hproject}_workspace" project="$hproject" role=workspace
world containers "c-station-root" project="$hproject" service=station running=yes
: > "$MOCK_TRACE"
run_ok --scheme http --host localhost --port 3042 --data-dir "$hdata" --workspace-dir "$hws" --offline --aihub
[[ $(owner_mode "$hdata/station") == "0:0 700" ]] || fail "migrated station/ for root: $(owner_mode "$hdata/station")"
[[ -z $(find "$hdata/station" "$hws/ws-a" \( ! -user 0 -o ! -group 0 \) -print -quit) ]] ||
  fail "migrated content is not root's"
assert_line "Handed $hdata/station and its content to root (it belonged to uid 1000 gid 1000)." "$work/output"
assert_line "exec --user 0:0 station-$hproject /opt/polyforge/bootstrap/bootloader aihub start" "$MOCK_TRACE"
printf 'PASS: volume migration: bind checks, conflicts, free space, copy, verification, resume, idempotent rerun, volumes kept, copies made root'"'"'s\n'

# The published port (README: 同一台服务器上的多台主机): before anything changes, a --port another container publishes is refused — a
# Polyforge host's, running or stopped, or any container's — and one ss reports a listener on. This project's own
# container (a rerun) and a pre-v0.3.0 pf-ws-* one (retired with its data directory) are not.
pdata=$work/port-data
pws=$work/port-ws
pproject=pf-station-$(hash_of "$pdata")
other=pf-station-0123456789abcdef01234567
world containers c-other-caddy project=$other service=caddy running=yes 'ports=8443 9443'
world containers c-other-stopped project=$other service=station 'ports=9444'
world containers c-plain 'ports=9445'
world containers c-old-ws project=pf-ws-0123456789abcdef01234567 service=ws running=yes 'ports=9446'
port_run() { local port=$1; shift; printf '%s\n' --scheme https --host office.example.com --port "$port" --data-dir "$pdata" --workspace-dir "$pws" --offline "$@"; }
: > "$MOCK_TRACE"
readarray -t args < <(port_run 9443)
run_bad "install-workstation: 端口 9443 已被 Compose 项目 $other 的容器 c-other-caddy 占用（不论它是否在运行），请换一个 --port。这次没有改动任何东西。" "${args[@]}"
readarray -t args < <(port_run 9444)
run_bad "端口 9444 已被 Compose 项目 $other 的容器 c-other-stopped 占用（不论它是否在运行）" "${args[@]}"
readarray -t args < <(port_run 9445)
run_bad '端口 9445 已被容器 c-plain 占用（不论它是否在运行），请换一个 --port。这次没有改动任何东西。' "${args[@]}"
readarray -t args < <(port_run 9448)
MOCK_LISTEN='9448' run_bad "install-workstation: 端口 9448 已有程序在监听（用 ss -tlnp 'sport = :9448' 查看），请换一个 --port。这次没有改动任何东西。" "${args[@]}"
MOCK_FAIL=ps-all run_bad 'install-workstation: 无法列出现有的容器，检查不了端口是否被占用。' "${args[@]}"
[[ ! -e $pdata && ! -e $pws ]] || fail 'a refused port created a directory'
if grep -Eq 'compose --project-name|image (load|tag)|^run ' "$MOCK_TRACE"; then fail 'a refused port reached Compose, the images or a helper'; fi
readarray -t args < <(port_run 9446)
run_ok "${args[@]}"
refute_line '端口' "$work/output"
# A rerun on this project's own port, even with its front listening.
readarray -t args < <(port_run 9447)
run_ok "${args[@]}"
printf 'ports=9447\n' >> "$MOCK_WORLD/containers/caddy-$pproject"
MOCK_LISTEN='9447' run_ok "${args[@]}"
assert_line 'Workstation available at https://office.example.com:9447/app/' "$work/output"
rm -f -- "$MOCK_WORLD/containers"/c-other-caddy "$MOCK_WORLD/containers"/c-other-stopped "$MOCK_WORLD/containers"/c-plain "$MOCK_WORLD/containers"/c-old-ws
printf 'PASS: published port: another project'"'"'s container (running or stopped) or any listener refused before anything changes; this project'"'"'s own port and a pre-v0.3.0 project'"'"'s are not\n'

# The preview port (README: 网页标签与预览端口): 8443 beside 443, --port + 1 otherwise, or --preview-port; published on
# the same address beside the host's port (the host's first: an older installer's --upgrade reads the first one) and
# named in PF_STATION_PREVIEW_ORIGIN. Taken by another, it refuses an install; an --upgrade without --preview-port goes
# on without one and says so. --upgrade keeps the earlier one and gives an install from before it the default.
vdata=$work/preview-data vws=$work/preview-ws
voverride=$vdata/.pf-station/install.override.yaml
vrun=(--data-dir "$vdata" --workspace-dir "$vws" --offline)
for bad in 0 65536 nope; do run_bad '--preview-port must be between 1 and 65535' --scheme https --host office.example.com --port 9460 --preview-port "$bad" "${vrun[@]}"; done
run_bad '--preview-port must differ from --port' --scheme https --host office.example.com --port 9460 --preview-port 9460 "${vrun[@]}"
run_bad "--preview-port must not be 443, the scheme's default port" --scheme https --host office.example.com --port 9460 --preview-port 443 "${vrun[@]}"
world containers c-preview-other project=pf-station-fedcba9876543210fedcba98 service=caddy running=no 'ports=9461 9471'
run_bad '预览端口 9461 已被 Compose 项目 pf-station-fedcba9876543210fedcba98 的容器 c-preview-other 占用（不论它是否在运行），请用 --preview-port 换一个（或换一个 --port）。这次没有改动任何东西。' \
  --scheme https --host office.example.com --port 9460 "${vrun[@]}"
MOCK_LISTEN='9462' run_bad "预览端口 9462 已有程序在监听（用 ss -tlnp 'sport = :9462' 查看），请用 --preview-port 换一个（或换一个 --port）。" \
  --scheme https --host office.example.com --port 9460 --preview-port 9462 "${vrun[@]}"
[[ ! -e $vdata && ! -e $vws ]] || fail 'a refused preview port created a directory'
run_ok --scheme https --host office.example.com --port 9460 --preview-port 9470 "${vrun[@]}"
assert_line 'Preview origin (网页 tab): https://office.example.com:9470' "$work/output"
assert_line "      PF_STATION_PREVIEW_ORIGIN: 'https://office.example.com:9470'" "$voverride"
[[ $(grep -A2 '^    ports:$' "$voverride" | tail -n2 | tr '\n' ' ') == '      - "0.0.0.0:9460:443"       - "0.0.0.0:9470:8443" ' ]] ||
  fail "HTTPS ports: $(grep -A2 '^    ports:$' "$voverride")"
# An older installer's --upgrade (its pattern, below) reads the host's port from the first published line.
[[ $(grep -m1 -E '^      - "([0-9.]+|\[[0-9a-f:]+\]):[0-9]+:(30141|443)"$' -- "$voverride") == '      - "0.0.0.0:9460:443"' ]] ||
  fail 'an older installer reads another port first'
# --upgrade keeps the earlier preview port.
run_ok --upgrade --data-dir "$vdata" --offline
assert_line "      PF_STATION_PREVIEW_ORIGIN: 'https://office.example.com:9470'" "$voverride"
assert_line '      - "0.0.0.0:9470:8443"' "$voverride"
# An install from before the preview port (its override names none): --upgrade gives it the default (--port + 1)...
sed -i -e '/PF_STATION_PREVIEW_ORIGIN/d' -e '/:9470:8443"$/d' "$voverride"
run_ok --upgrade --data-dir "$vdata" --offline
# ...which c-preview-other holds: the upgrade goes on without one, says why, and publishes none.
assert_line '预览端口 9461 已被 Compose 项目 pf-station-fedcba9876543210fedcba98 的容器 c-preview-other 占用（不论它是否在运行）：这次升级不发布预览端口，网页标签改为在新页面打开开发页；要用网页标签，换一个空闲端口重跑 --upgrade --preview-port <端口>。' "$work/output"
refute_line 'PF_STATION_PREVIEW_ORIGIN' "$voverride"
refute_line ':8443"' "$voverride"
refute_line 'Preview origin' "$work/output"
assert_line 'Workstation available at https://office.example.com:9460/app/' "$work/output"
# An --upgrade with --preview-port: that port, refused when taken.
run_bad '预览端口 9471 已被' --upgrade --data-dir "$vdata" --offline --preview-port 9471
run_ok --upgrade --data-dir "$vdata" --offline --preview-port 9472
assert_line "      PF_STATION_PREVIEW_ORIGIN: 'https://office.example.com:9472'" "$voverride"
rm -f -- "$MOCK_WORLD/containers/c-preview-other"
# HTTP on loopback: the next port, to the station's container port too; 443 gets 8443.
hdata=$work/preview-http
run_ok --scheme http --host 127.0.0.1 --port 9480 --data-dir "$hdata" --workspace-dir "$vws" --offline
assert_line "      PF_STATION_PREVIEW_ORIGIN: 'http://127.0.0.1:9481'" "$hdata/.pf-station/install.override.yaml"
[[ $(grep -A2 '^    ports:$' "$hdata/.pf-station/install.override.yaml" | tail -n2 | tr '\n' ' ') == '      - "127.0.0.1:9480:30141"       - "127.0.0.1:9481:30141" ' ]] ||
  fail "HTTP ports: $(grep -A2 '^    ports:$' "$hdata/.pf-station/install.override.yaml")"
[[ $(grep -m1 -E '^      - "([0-9.]+|\[[0-9a-f:]+\]):[0-9]+:(30141|443)"$' -- "$hdata/.pf-station/install.override.yaml") == '      - "127.0.0.1:9480:30141"' ]] ||
  fail 'an older installer reads another HTTP port first'
run_ok --scheme https --host office.example.com --port 443 --bind 127.0.0.1 --data-dir "$hdata" --workspace-dir "$vws" --offline
assert_line "      PF_STATION_PREVIEW_ORIGIN: 'https://office.example.com:8443'" "$hdata/.pf-station/install.override.yaml"
assert_line '      - "127.0.0.1:8443:8443"' "$hdata/.pf-station/install.override.yaml"
printf 'PASS: preview port: 8443 beside 443, else the next one, or --preview-port; published after the host'"'"'s port; taken, it refuses an install and an --upgrade goes on without one; --upgrade keeps it and gives an older install the default\n'

# The proxy (README: 代理): the proxy variables of the installer's shell (both cases, as they are) go into the
# host's environment through the override, quoted like every value; the output names them, never their values (a
# user:pass in them stays out of it); a control character is refused before anything changes; a rerun without them
# drops them.
px_data=$work/px-data px_ws=$work/px-ws
px_run=(--scheme http --host localhost --port 3091 --data-dir "$px_data" --workspace-dir "$px_ws" --offline)
# shellcheck disable=SC2016 # a literal dollar sign in the password
px_secret='pa$s'\''w0rd'
HTTPS_PROXY="http://user:$px_secret@proxy.example:3128" no_proxy='localhost,127.0.0.1,.corp.example' run_ok "${px_run[@]}"
px_override=$px_data/.pf-station/install.override.yaml
assert_line "      HTTPS_PROXY: $(yaml "http://user:$px_secret@proxy.example:3128")" "$px_override"
assert_line "      no_proxy: 'localhost,127.0.0.1,.corp.example'" "$px_override"
[[ $(grep -cE '^      (https?|no)_proxy: |^      (HTTPS?|NO)_PROXY: ' "$px_override") == 2 ]] || fail "proxy lines: $(grep -i proxy "$px_override")"
assert_line 'The host gets the proxy settings of this shell: HTTPS_PROXY no_proxy (values not shown).' "$work/output"
refute_line "$px_secret" "$work/output"
refute_line 'proxy.example' "$work/output"
if [[ -n $MOCK_REAL_COMPOSE ]]; then
  python3 - "$MOCK_STATE.compose.json" "http://user:$px_secret@proxy.example:3128" <<'PY'
import json, sys
environment = json.load(open(sys.argv[1]))['services']['station']['environment']
# `config` prints a reusable file: a literal dollar sign stays escaped as $$.
assert environment['HTTPS_PROXY'] == sys.argv[2].replace('$', '$$'), environment
assert environment['no_proxy'] == 'localhost,127.0.0.1,.corp.example', environment
assert 'HTTP_PROXY' not in environment and 'http_proxy' not in environment, environment
PY
fi
# A rerun without them: the override has none (Compose recreates the station without them), and a line names the
# ones dropped.
run_ok "${px_run[@]}"
refute_line 'proxy' "$px_override"
refute_line 'PROXY' "$px_override"
refute_line 'The host gets the proxy settings' "$work/output"
assert_line 'Dropping the proxy settings this shell does not set: HTTPS_PROXY no_proxy (Compose recreates the station without them).' "$work/output"
refute_line 'proxy.example' "$work/output"
# The next rerun has none to drop: no line.
run_ok "${px_run[@]}"
refute_line 'proxy settings' "$work/output"
cp "$px_override" "$work/px-before"
http_proxy=$'http://proxy.example:3128\nX' run_bad 'install-workstation: http_proxy contains a control character; fix it in this shell and rerun' "${px_run[@]}"
refute_line 'proxy.example' "$work/output"
cmp -s "$work/px-before" "$px_override" || fail 'a refused proxy variable changed the override'
printf 'PASS: proxy variables passed into the host by name, values quoted and never printed, control characters refused, dropped on a rerun without them\n'

# A new host whose front does not start after the port check (README: 同一台服务器上的多台主机, 检查之后仍失败): nothing
# of this project ran before this run (no container, no host-image.json, no installer configuration), or the
# new-host marker of an earlier run that never finished says so; there is nothing to go back to. Its containers and
# network go (compose down; the Caddy CA volumes and the loaded images stay), so do the configuration this run wrote
# and the marker; both directories stay and a rerun is a new install again. Any other failure of a new host leaves it
# to stage 0's own backoff, as before. An existing host is never removed.
nh_data=$work/nh-data nh_ws=$work/nh-ws
nh_project=pf-station-$(hash_of "$nh_data")
nh_run=(--scheme https --host office.example.com --port 9450 --bind 127.0.0.1 --data-dir "$nh_data" --workspace-dir "$nh_ws")
: > "$MOCK_TRACE"
MOCK_FAIL_FRONT_IMAGE=$MOCK_ID run_bad "install-workstation: workstation startup failed (front-start-failed) in project $nh_project; the new host was removed (nothing of it runs) and both directories were retained. Fix the cause (a port: ss -tlnp 'sport = :9450') and run the same command again." "${nh_run[@]}"
assert_line "The new host did not start (front-start-failed); removing its containers..." "$work/output"
assert_line "compose --project-name $nh_project --project-directory $nh_data/.pf-station --env-file /dev/null -f $nh_data/.pf-station/compose.linux.yaml -f $nh_data/.pf-station/install.override.yaml --profile https down --remove-orphans --timeout 90" "$MOCK_TRACE"
[[ ! -e $MOCK_WORLD/containers/station-$nh_project && ! -e $MOCK_WORLD/containers/caddy-$nh_project ]] || fail 'the new host left containers'
[[ -d $nh_data/station && -d $nh_ws && -d $nh_data/.pf-station ]] || fail 'the new host lost a directory'
[[ -z $(find "$nh_data/.pf-station" -mindepth 1 -print -quit) ]] || fail "the new host left configuration: $(ls -A "$nh_data/.pf-station")"
refute_line 'going back' "$work/output"
# The rerun is a new install and succeeds; success removes the marker before host-image.json is written.
run_ok "${nh_run[@]}"
assert_line 'Workstation available at https://office.example.com:9450/app/' "$work/output"
[[ ! -e $nh_data/.pf-station/new-host && -f $nh_data/.pf-station/host-image.json ]] || fail 'the marker outlived a successful install'
# Now an existing host: its front failing on the same image removes nothing.
: > "$MOCK_TRACE"
MOCK_FAIL_FRONT_IMAGE=$MOCK_ID run_bad "install-workstation: workstation startup failed (front-start-failed) in project $nh_project; both directories were retained. Check the project in Docker and retry." "${nh_run[@]}"
refute_line ' down ' "$MOCK_TRACE"
[[ -e $MOCK_WORLD/containers/station-$nh_project && -f $nh_data/.pf-station/install.override.yaml && -f $nh_data/.pf-station/host-image.json ]] ||
  fail 'a failed rerun removed an existing host'
# A marker beside host-image.json is stale (a run that failed otherwise and whose host then came up, or dev.31's
# installer succeeding after it): the host is an existing one, so its front failing removes nothing.
printf 'new host\n' > "$nh_data/.pf-station/new-host"
: > "$MOCK_TRACE"
MOCK_FAIL_FRONT_IMAGE=$MOCK_ID run_bad "install-workstation: workstation startup failed (front-start-failed) in project $nh_project; both directories were retained. Check the project in Docker and retry." "${nh_run[@]}"
refute_line ' down ' "$MOCK_TRACE"
refute_line 'the new host' "$work/output"
[[ -e $MOCK_WORLD/containers/station-$nh_project && -f $nh_data/.pf-station/install.override.yaml ]] ||
  fail 'a stale new-host marker removed an existing host'
rm -f -- "$nh_data/.pf-station/new-host"
# An existing host is any one of the three: only its container, only host-image.json, only an installer
# configuration. Each fails as before with its front down, and nothing is removed.
for only in container record override; do
  ex_data=$work/ex-$only-data
  ex_project=pf-station-$(hash_of "$ex_data")
  mkdir -m 0700 "$ex_data" "$ex_data/.pf-station"
  case $only in
    container) world containers "station-$ex_project" "project=$ex_project" service=station "image=$MOCK_ID" running=yes ;;
    record) printf '{"schema":1,"base":{"current":"%s","previous":null},"caddy":{"current":null,"previous":null}}\n' "$MOCK_ID" \
      > "$ex_data/.pf-station/host-image.json" ;;
    override) printf 'services:\n  station:\n    platform: linux/amd64\n' > "$ex_data/.pf-station/install.override.yaml" ;;
  esac
  : > "$MOCK_TRACE"
  MOCK_FAIL_FRONT_IMAGE=$MOCK_ID run_bad "workstation startup failed (front-start-failed) in project $ex_project; both directories were retained." \
    --scheme https --host office.example.com --port 9460 --bind 127.0.0.1 --data-dir "$ex_data" --workspace-dir "$work/ex-$only-ws"
  refute_line ' down ' "$MOCK_TRACE"
  refute_line 'the new host' "$work/output"
  [[ ! -e $ex_data/.pf-station/new-host && -f $ex_data/.pf-station/install.override.yaml ]] || fail "only $only: treated as a new host"
  rm -f -- "$MOCK_WORLD/containers/station-$ex_project" "$MOCK_WORLD/containers/caddy-$ex_project"
done
# A new host whose stage 0 never turns healthy (health-timeout) is left as before: its station keeps retrying, the
# configuration and the marker stay, so the next run is a new install still.
nt_data=$work/nt-data
nt_project=pf-station-$(hash_of "$nt_data")
nt_run=(--scheme https --host office.example.com --port 9451 --bind 127.0.0.1 --data-dir "$nt_data" --workspace-dir "$work/nt-ws")
: > "$MOCK_TRACE"
PF_INSTALL_TEST_GATE='2 4 1' MOCK_STATUS=starting run_bad "install-workstation: workstation startup failed (health-timeout) in project $nt_project; both directories were retained. Check the project in Docker and retry." "${nt_run[@]}"
refute_line ' down ' "$MOCK_TRACE"
[[ -e $MOCK_WORLD/containers/station-$nt_project && -f $nt_data/.pf-station/install.override.yaml && -f $nt_data/.pf-station/new-host ]] ||
  fail 'a new host that timed out was removed, or lost its marker'
# The run after it is still a new install: its front failing removes it, marker and all.
MOCK_FAIL_FRONT_IMAGE=$MOCK_ID run_bad "workstation startup failed (front-start-failed) in project $nt_project; the new host was removed" "${nt_run[@]}"
[[ ! -e $MOCK_WORLD/containers/station-$nt_project && -z $(find "$nt_data/.pf-station" -mindepth 1 -print -quit) ]] ||
  fail "the second run of a new host was not removed: $(ls -A "$nt_data/.pf-station")"
# A first run killed (kill -9) during its health gate, after it published the configuration and started the
# station: the marker keeps it a new host, so a rerun whose front fails removes it.
nk_data=$work/nk-data
nk_project=pf-station-$(hash_of "$nk_data")
nk_run=(--scheme https --host office.example.com --port 9452 --bind 127.0.0.1 --data-dir "$nk_data" --workspace-dir "$work/nk-ws")
PF_INSTALL_TEST_GATE='60 60 1' MOCK_STATUS=starting "$installer" "${nk_run[@]}" --key "$MOCK_KEY" > "$work/output" 2>&1 &
nk_pid=$!
for _ in $(seq 300); do
  [[ -f $nk_data/.pf-station/new-host && -f $nk_data/.pf-station/install.override.yaml && -e $MOCK_WORLD/containers/station-$nk_project ]] && break
  sleep 0.1
done
[[ -e $MOCK_WORLD/containers/station-$nk_project ]] || fail 'the first run never reached its health gate'
kill -9 "$nk_pid"
wait "$nk_pid" 2>/dev/null || true
# Its gate's sleep holds the data directory lock for at most one more poll.
sleep 2
: > "$MOCK_TRACE"
MOCK_FAIL_FRONT_IMAGE=$MOCK_ID run_bad "workstation startup failed (front-start-failed) in project $nk_project; the new host was removed" "${nk_run[@]}"
assert_line ' down --remove-orphans --timeout 90' "$MOCK_TRACE"
[[ ! -e $MOCK_WORLD/containers/station-$nk_project && ! -e $nk_data/.pf-station/new-host && ! -e $nk_data/.pf-station/install.override.yaml ]] ||
  fail 'a new host whose first run was killed was not removed on the rerun'
# compose down failing too: the line says what to run by hand; the configuration and the marker stay for it.
nd_data=$work/nd-data
nd_project=pf-station-$(hash_of "$nd_data")
nd_run=(--scheme https --host office.example.com --port 9453 --bind 127.0.0.1 --data-dir "$nd_data" --workspace-dir "$work/nd-ws")
MOCK_FAIL=down MOCK_FAIL_FRONT_IMAGE=$MOCK_ID run_bad "install-workstation: workstation startup failed (front-start-failed) in project $nd_project, and removing the new host failed too; remove it with: docker compose --project-name $nd_project --project-directory $nd_data/.pf-station down" "${nd_run[@]}"
[[ -f $nd_data/.pf-station/install.override.yaml && -f $nd_data/.pf-station/new-host ]] || fail 'a failed removal deleted the configuration Compose needs'
# A first download the proxy refuses (download-proxy-refused, or download-proxy-invalid) never gets better on its own
# (the proxy variables change only with a rerun): the gate fails at the first such status, not after its 300 s.
pr_data=$work/pr-data
pr_project=pf-station-$(hash_of "$pr_data")
rm -f "$MOCK_STATE.status-calls"
PF_INSTALL_TEST_GATE='60 60 1' MOCK_STATUS=proxyrefused run_bad "workstation startup failed (first-start-needs-network) in project $pr_project" \
  --scheme http --host localhost --port 3093 --data-dir "$pr_data" --workspace-dir "$work/pr-ws" --offline
[[ $(< "$MOCK_STATE.status-calls") == 1 ]] || fail "the gate polled $(< "$MOCK_STATE.status-calls") times on a refused proxy"
assert_line "The host's first start downloads the latest Bundle through the proxy this installer passed in, and the proxy did not let it through (stage 0: download-proxy-refused). Fix the proxy variables (or their credentials) in this shell and run the installer again." "$work/output"
assert_no_secret
printf 'PASS: a new host whose front does not start is removed (containers, network, its configuration, the marker), both directories kept, a rerun installs anew, also after a killed first run; an existing host (container, record or configuration) and other failures are left; a refused proxy fails the gate at once\n'
