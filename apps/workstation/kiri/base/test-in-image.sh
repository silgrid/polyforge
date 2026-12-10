#!/bin/bash
# Runs the cheap runtime checks inside an image: B (polyforge-base:… or a pf286-… build), an M host image
# (kiri/Containerfile on B) or, for a baseline, a released Kiri image. Host side: Docker and Node; no network inside
# the containers.
#   workstation/kiri/base/test-in-image.sh IMAGE [--base] [--host [--key-id ID] [--bundle DIR]] [--full]
# --base: the image is B; run selfcheck.sh in it (as node and as root) with the versions from its labels, then the
#   enter-station.sh as root (HOME /root or the image's; another PF_STATION_USER refused) and mise's directories.
# --host: the image is a seedless host image (stage 0 version 2, boot/CONTRACT.md §I1.1 and 附录 B):
#   - labels: B's ai.silgrid.polyforge.base=1, …base.level/node/mise and the upper image's ai.silgrid.polyforge.stage0=2
#     (kiri/export-base.mjs, kiri/start.mjs's image collection and the Linux installer read them);
#   - base.json: the six keys (CONTRACT §I1.1's five + stage0 2), agreeing with the labels and the image's platform;
#   - channel.json: the new format, keyId = ID (default dev-1a312310322d2bf5, the dev channel; a test image signed with
#     a throwaway key passes its own); no PF_BOOT_* in the image's environment;
#   - no seed: no regular file named pf anywhere, no bootstrap/seed; the image's `pf` is the link to boot-station.sh;
#   - `bundle.mjs self-check` as node: exit 0, status ok, abi 1, stage0 2, seed null, image version = base.json's;
#   - `bundle.mjs status` offline (`docker run --rm --network none --init`, a fresh state volume), as the image's own
#     user (node) and as both hosts start it (root + PF_STATION_USER=0:0, kiri/start.mjs offlineArgs): exit 0,
#     live false, state stopped, no selection, stage0 2, image.seed null;
#   - offline first boot (no network, no channel): stage 0 stays in backoff with install.reason download-network and
#     selects nothing (the first start needs the network, owner D2);
#   - first boot against a local test channel (test-channel.mjs: a fake-stage-1 Bundle signed with the TEST-ONLY
#     vector key, served from a sidecar container whose network namespace the host container joins; that channel.json
#     is mounted over the image's for this one container): stage 0 downloads, verifies and installs it
#     (selection.current = its version), stage 1 reaches READY within 120 s, and `docker stop --time 90` exits 0;
#   - native smoke (native-smoke.mjs, by the image's Node as node, no network): every native module (*.node) of the
#     Bundle given with --bundle DIR (its component ZIPs, DIR/*.zip, unpacked) is required, and `git --version`,
#     `ssh -V` and `node -e` run; without --bundle only the three commands.
# Always, as the image's user (node) on a copy of workstation/ and client/src/shared/ (the tests import the
# shared wire types), with the repository's packages/, node_modules/ (npm ci's workspace links) and workflows/ mounted
# read-only beside the copy, under /tmp: the service and its tests import the TS workspace packages (@polyforge/*),
# which Node finds upward from the copy and loads from source with --conditions=source, as on the host:
#   - the adapters import (Pi, Claude); workspace-worker.py compiles;
#   - the python3 users: workspace-shell.test.ts (pty helper), workspace-worker.test.ts (ctypes Landlock/seccomp);
#     harnesses.test.ts (npm lookup);
#   - stage 0: boot/bootloader.test.mjs, boot/bootloader.powerloss.test.mjs (their test channel listens on 127.0.0.1 of
#     the --network none container), boot/test/vectors/tree-digest.test.mjs,
#     kiri/boot-station.test.mjs, kiri/enter-station.test.mjs;
#   - stage 1: launcher/test/*.test.mjs but the namespace files below (python3 zipfile + unzip -tq extraction among them).
# Left out here, by name (`netns_files`, `netns_cases` below): the cases that run in private network or mount
# namespaces, which need root (polyforge#299: they fail as any other user, never skip). They run as root on the host
# (test:station, G8/G5); this unprivileged container as node runs the rest. Tests that only need root (another uid's files) skip as node.
# --full: the whole service suite (npm test) instead of its three files.
# Under emulation (an image for another architecture than the host's, i.e. arm64 through QEMU on x86) the test groups
# do not run, only the checks above: emulated, /proc, timers and Landlock differ from the real machine, so their
# results decide nothing there; the image's own architecture (the Mac for arm64) runs them. Every test group is
# bounded to 20 minutes.
# Exit status: 0 when every step passed; every gate and test group runs, and any failure makes it 1. 2: usage.
set -euo pipefail
here=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
v=$(cd "$here/../../.." && pwd)
image=${1:?IMAGE}
shift
base=0 host=0 full=0 key_id=dev-1a312310322d2bf5 bundle=''
while (($#)); do
  case $1 in
    --base) base=1 ;;
    --host) host=1 ;;
    --full) full=1 ;;
    --key-id) key_id=${2:?--key-id ID}; shift ;;
    --bundle) bundle=${2:?--bundle DIR}; shift ;;
    *) printf 'unknown option %s\n' "$1" >&2; exit 2 ;;
  esac
  shift
done
if [[ -n $bundle ]] && ! compgen -G "$bundle/*.zip" > /dev/null; then printf -- '--bundle %s: no component ZIP (*.zip)\n' "$bundle" >&2; exit 2; fi
platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")
case "$(uname -m)" in x86_64) host_arch=amd64 ;; aarch64) host_arch=arm64 ;; *) host_arch=$(uname -m) ;; esac
run() { docker run --rm --pull=never --network none --platform "$platform" "$@"; }
step() { printf '\n== %s\n' "$*"; }
label() { docker image inspect --format "{{index .Config.Labels \"ai.silgrid.polyforge.base$1\"}}" "$image"; }
failed=()

if ((base)); then
  node_version=$(label .node) mise_version=$(label .mise) govulncheck_version=$(label .govulncheck)
  for user in node 0; do
    step "selfcheck as $user"
    run --user "$user" -v "$here/selfcheck.sh:/run/selfcheck.sh:ro" --entrypoint bash "$image" \
      /run/selfcheck.sh "$node_version" "$mise_version" "$govulncheck_version" "${platform#linux/}"
  done
  # Both hosts start the image as root with PF_STATION_USER=0:0 (kiri/enter-station.sh), the long-running starts with
  # HOME=/root (station/home bound there): root's passwd home stays /root. A start that keeps the image's HOME (a
  # one-shot stage 0 run) moves root's passwd home there. Any other PF_STATION_USER is refused.
  step 'enter-station.sh as root with PF_STATION_USER=0:0 (HOME /root, the image'"'"'s HOME), and =1001:1001 refused'
  entry=(-v "$v/workstation/kiri/enter-station.sh:/opt/polyforge/bootstrap/enter-station.sh:ro"
    --entrypoint /opt/polyforge/bootstrap/enter-station.sh --user 0)
  # shellcheck disable=SC2016 # $HOME expands in the container.
  got=$(run "${entry[@]}" -e PF_STATION_USER=0:0 -e HOME=/root "$image" sh -c 'id -u; getent passwd root | cut -d: -f6; echo "$HOME"')
  [[ $got == $'0\n/root\n/root' ]] || { echo "enter-station root, HOME /root: $got" >&2; exit 1; }
  got=$(run "${entry[@]}" -e PF_STATION_USER=0:0 "$image" sh -c 'id -u; getent passwd root | cut -d: -f6')
  [[ $got == $'0\n/var/lib/polyforge/station/home' ]] || { echo "enter-station root: $got" >&2; exit 1; }
  if got=$(run "${entry[@]}" -e PF_STATION_USER=1001:1001 "$image" sh -c 'echo ran' 2>&1); then
    echo "enter-station ran for 1001:1001: $got" >&2; exit 1
  fi
  [[ $got == "enter-station: the host runs as root only: PF_STATION_USER must be 0:0, not '1001:1001'" ]] ||
    { echo "enter-station 1001:1001: $got" >&2; exit 1; }
  # mise keeps everything under HOME even with the upper layers' XDG_CONFIG_HOME (pf's directory).
  step 'mise directories with XDG_CONFIG_HOME set'
  got=$(run -e XDG_CONFIG_HOME=/var/lib/polyforge/station/polyforge-config -e MISE_OFFLINE=1 "$image" \
    sh -c 'mise doctor 2>/dev/null | sed -n "/^dirs:/,/^\$/p"')
  printf '%s\n' "$got"
  for dir in 'cache: ~/.cache/mise' 'config: ~/.config/mise' 'data: ~/.local/share/mise' 'state: ~/.local/state/mise'; do
    grep -qF "  $dir" <<< "$got" || { echo "mise dirs: no $dir" >&2; exit 1; }
  done
fi

if ((host)); then
  b=/opt/polyforge/bootstrap node=/opt/polyforge/node/bin/node
  # gate NAME FUNCTION: runs it in a subshell, records a failure and goes on.
  gate() {
    step "gate: $1"
    if ("$2"); then printf 'gate %s: ok\n' "$1"; else printf 'gate %s: FAIL\n' "$1" >&2; failed+=("$1"); fi
  }
  # json EXPR [ARGS…]: evaluates EXPR on stdin's JSON (j) with Node on the host; a falsy result exits 1.
  json() {
    node -e 'const j = JSON.parse(require("node:fs").readFileSync(0, "utf8")); const a = process.argv.slice(2);
      const r = eval(process.argv[1]); if (!r) { console.error("false: " + process.argv[1], JSON.stringify(j)); process.exit(1) }' "$@"
  }
  cat_file() { run --entrypoint cat "$image" "$1"; }
  # A fresh state volume per use, removed on exit with the containers of this run.
  tag=pf286-tii-t$$
  # The test channel's directory is bind-mounted: it must be visible to the Docker daemon (TMPDIR on a shared path
  # when this shell runs in a container of its own; R passes its run directory).
  chandir=$(mktemp -d "${TMPDIR:-/tmp}/pf286-tii-XXXXXX")
  cleanup() {
    docker rm -f "$tag-boot" "$tag-chan" "$tag-off" > /dev/null 2>&1 || true
    docker volume rm "$tag-v1" "$tag-v2" "$tag-v3" "$tag-v4" "$tag-v5" > /dev/null 2>&1 || true
    rm -rf "$chandir"
  }
  trap cleanup EXIT

  stage0_label() { docker image inspect --format '{{index .Config.Labels "ai.silgrid.polyforge.stage0"}}' "$image"; }
  g_labels() {
    printf 'base=%s level=%s node=%s mise=%s stage0=%s\n' "$(label '')" "$(label .level)" "$(label .node)" "$(label .mise)" "$(stage0_label)"
    [[ $(label '') == 1 && $(label .level) =~ ^[1-9][0-9]*$ && -n $(label .node) && -n $(label .mise) && $(stage0_label) == 2 ]]
  }
  g_base_json() {
    local got
    got=$(cat_file "$b/base.json")
    printf '%s\n' "$got"
    json 'Object.keys(j).join() === "level,version,platform,node,mise,stage0" && j.level === Number(a[0]) && j.platform === a[1]
      && j.node === a[2] && j.mise === a[3] && typeof j.version === "string" && j.stage0 === 2' \
      "$(label .level)" "$platform" "$(label .node)" "$(label .mise)" <<< "$got"
  }
  g_channel() {
    local got env
    got=$(cat_file "$b/channel.json")
    json 'Object.keys(j).sort().join() === "channel,keyId,origins,publicKeyPem,root" && j.keyId === a[0]
      && (console.log("keyId " + j.keyId), true)' "$key_id" <<< "$got" || return 1
    env=$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$image")
    ! grep '^PF_BOOT_' <<< "$env"
  }
  g_no_seed() {
    # shellcheck disable=SC2016 # expanded inside the container
    run --user 0 --entrypoint bash "$image" -c '
      set -euo pipefail
      named=$(find / -xdev \( -path /proc -o -path /sys -o -path /dev \) -prune -o -name pf -type f -print)
      echo "files named pf: ${named:-none}"
      [[ -z $named && ! -e /opt/polyforge/bootstrap/seed ]]
      ls -A /opt/polyforge/bootstrap
      [[ $(ls -A /opt/polyforge/bootstrap | tr "\n" " ") == "base.json boot-station.sh bundle.mjs channel.json engine-gate.mjs enter-station.sh release-order.mjs segfetch.mjs " ]]
      [[ $(readlink /usr/local/bin/pf) == /opt/polyforge/bootstrap/boot-station.sh && $(command -v pf) == /usr/local/bin/pf ]]'
  }
  g_self_check() {
    local got version
    got=$(run --entrypoint "$node" "$image" "$b/bundle.mjs" self-check) || return 1
    printf '%s\n' "$got"
    version=$(cat_file "$b/base.json" | node -p 'JSON.parse(require("node:fs").readFileSync(0)).version')
    json 'j.status === "ok" && j.abi === 1 && j.stage0 === 2 && j.seed === null && j.image.version === a[0]' "$version" <<< "$got"
  }
  offline_status() {
    local vol=$1; shift
    docker run --rm --pull=never --network none --init --platform "$platform" \
      --mount "type=volume,src=$vol,dst=/var/lib/polyforge/station" "$@" \
      --entrypoint "$b/enter-station.sh" "$image" "$node" "$b/bundle.mjs" status
  }
  g_status_offline() {
    local got version
    version=$(cat_file "$b/base.json" | node -p 'JSON.parse(require("node:fs").readFileSync(0)).version')
    for who in node root; do
      case $who in
        node) got=$(offline_status "$tag-v1") || return 1 ;;
        *) got=$(offline_status "$tag-v5" --user 0 -e PF_STATION_USER=0:0) || return 1 ;;
      esac
      printf '%s: %s\n' "$who" "$got"
      json 'j.abi === 1 && j.stage0 === 2 && j.live === false && j.state === "stopped" && j.running === null && j.selection === null
        && j.error === null && j.image.version === a[0] && j.image.seed === null' "$version" <<< "$got" || return 1
    done
  }
  g_offline_first_boot() {
    local got i
    docker run -d --pull=never --network none --init --platform "$platform" --name "$tag-off" \
      -e PF_STATION_ORIGIN=http://127.0.0.1:30143 -e PF_STATION_PASSWORD=pf286-test-in-image-throwaway \
      --mount "type=volume,src=$tag-v4,dst=/var/lib/polyforge/station" "$image" > /dev/null
    for ((i = 0; i < 60; i++)); do
      got=$(docker exec "$tag-off" "$node" "$b/bundle.mjs" status 2> /dev/null) &&
        json 'j.state === "backoff" && j.install && j.install.reason === "download-network"' <<< "$got" 2> /dev/null && break
      sleep 1
    done
    printf 'status: %s\n' "$got"
    json 'j.live === true && j.selection === null && j.state === "backoff" && j.install.reason === "download-network"' <<< "$got" || return 1
    docker stop --time 90 "$tag-off" > /dev/null || return 1
    [[ $(docker inspect --format '{{.State.ExitCode}}' "$tag-off") == 0 ]]
  }
  g_first_boot() {
    local got version=0.3.0-test.1 i port=38080
    chmod 0777 "$chandir"
    # The channel is built inside the image (its node and python3) for the image's architecture.
    run -v "$v:/v:ro" -v "$chandir:/out" --entrypoint "$node" "$image" /v/workstation/kiri/base/test-channel.mjs make /out \
      "http://127.0.0.1:$port" "$version" || return 1
    docker run -d --pull=never --network none --platform "$platform" --name "$tag-chan" -v "$v:/v:ro" -v "$chandir:/out:ro" \
      --entrypoint "$node" "$image" /v/workstation/kiri/base/test-channel.mjs serve /out "$port" > /dev/null || return 1
    # As kiri/start.mjs starts it (an origin and a password; this one is throwaway), in the channel's namespace; the
    # fake stage 1 records into FAKE_DIR.
    docker run -d --pull=never --network "container:$tag-chan" --init --platform "$platform" --name "$tag-boot" \
      -e PF_STATION_ORIGIN=http://127.0.0.1:30143 -e PF_STATION_PASSWORD=pf286-test-in-image-throwaway \
      -e FAKE_DIR=/var/lib/polyforge/station -v "$chandir/channel.json:$b/channel.json:ro" \
      --mount "type=volume,src=$tag-v3,dst=/var/lib/polyforge/station" "$image" > /dev/null || return 1
    for ((i = 0; i < 60; i++)); do
      got=$(docker exec "$tag-boot" "$node" "$b/bundle.mjs" status 2> /dev/null) || got='{}'
      json 'j.selection && j.selection.current.version === a[0] && j.state === "running" && j.running && j.running.ready' "$version" <<< "$got" 2> /dev/null && break
      sleep 2
    done
    printf 'status after %s s: %s\n' "$((i * 2))" "$got"
    docker logs "$tag-chan" 2>&1 | sed 's/^/  channel: /'
    if ! json 'j.live === true && j.selection.current.version === a[0] && j.state === "running" && j.running.ready === true
        && j.crash === null && j.install === null' "$version" <<< "$got"; then
      docker logs --tail 20 "$tag-boot" 2>&1 | sed 's/^/  log: /'
      return 1
    fi
    # The Mac stops it with `stop --time 90` (kiri/start.mjs): stage 0 stops stage 1's group and exits 0.
    docker stop --time 90 "$tag-boot" > /dev/null || return 1
    got=$(docker inspect --format '{{.State.ExitCode}}' "$tag-boot")
    printf 'exit code after stop: %s\n' "$got"
    docker logs --tail 4 "$tag-boot" 2>&1 | sed 's/^/  log: /'
    [[ $got == 0 ]]
  }
  gate labels g_labels
  gate base.json g_base_json
  gate "channel.json keyId=$key_id, no PF_BOOT_*" g_channel
  gate 'no seed (no pf file, no bootstrap/seed)' g_no_seed
  gate 'bundle.mjs self-check' g_self_check
  gate 'status offline (node; root + PF_STATION_USER=0:0)' g_status_offline
  gate 'offline first boot: backoff download-network, nothing selected' g_offline_first_boot
  g_native() {
    local dir=$chandir/native zip
    mkdir -p "$dir"
    if [[ -n $bundle ]]; then
      for zip in "$bundle"/*.zip; do unzip -q "$zip" -d "$dir/$(basename "$zip" .zip)" || return 1; done
    fi
    chmod -R a+rX "$dir"
    run -v "$v:/v:ro" -v "$dir:/bundle:ro" --entrypoint "$node" "$image" /v/workstation/kiri/base/native-smoke.mjs "${platform#linux/}" /bundle
  }
  gate 'first boot from a local test channel: downloaded, READY, stop exits 0' g_first_boot
  gate "native smoke: ${bundle:+every *.node of the Bundle required, }git, ssh, node run" g_native
fi

boot_tests='bootloader.test.mjs bootloader.powerloss.test.mjs test/vectors/tree-digest.test.mjs'
service_tests='test/workspace-shell.test.ts test/workspace-worker.test.ts test/harnesses.test.ts'
((full)) && service_tests='test/*.test.ts adapters/*.test.ts pi-extensions/test/*.test.ts'
if [[ ${platform#linux/} != "$host_arch" ]]; then
  step "tests in $image ($platform): not run under emulation on $host_arch (only the gates count; run them on $platform)"
  if ((${#failed[@]})); then
    printf '\ntest-in-image: FAILED: %s\n' "${failed[*]}" >&2
    exit 1
  fi
  printf '\ntest-in-image: ok (gates only, emulated)\n'
  exit 0
fi
step "tests in $image ($platform)"
# /tmp/v is apps/, so /tmp stands for the repository's root: packages/ (the TS workspace packages), node_modules/ (npm
# ci's links to them: node_modules/@polyforge/<name> -> ../../packages/<name>, real paths outside node_modules, where
# Node would not strip types), workflows/ (the lanes the --full suite's pf and station tests load) and
# test/fixtures/transcripts/ (the recordings the adapters' tests replay) go there.
# --mount, unlike -v, refuses a missing source (no npm ci at the root) instead of creating it.
root=$(cd "$v/.." && pwd)
workspace=()
for dir in packages node_modules workflows test/fixtures/transcripts; do workspace+=(--mount "type=bind,src=$root/$dir,dst=/tmp/$dir,readonly"); done
# The namespace cases, left out of the in-image run (header): whole launcher files by name (netns_files: every case
# in them runs in a namespace; a new launcher test file runs here unless it is added), the cases of the files that
# also hold others by name (netns_cases). kiri/in-image-skip.test.mjs fails when a case of the files run here calls
# needRoot (itself or through a helper) and is not left out.
netns_files='container-engine|release|segfetch|supervise|supervise-hub|supervise-switch|supervise-tailscale|two-stage'
netns_cases=('^aihub restore: the snapshot comes back' '^aihub delete: busy refused' '^a delete whose init fails afterwards'
  '^a delete that cannot finish holds the hub' '^aihub purge removes the named quarantine entries' '^a hub that did not exit cleanly'
  '^a key the hub refuses \(401\)' '^an upgrade needs room beside the hub store' '^as root with PF_STATION_USER=0:0 in a privileged container'
  '^as root, a PF_STATION_USER other than 0:0 is refused' "^HOME bound to the state's home elsewhere")
NETNS_CASES=$(IFS='|'; printf '%s' "${netns_cases[*]}")
# shellcheck disable=SC2016 # expanded inside the container
if ! run -v "$v:/v:ro" "${workspace[@]}" -e "SERVICE_TESTS=$service_tests" -e "BOOT_TESTS=$boot_tests" -e "NETNS_CASES=$NETNS_CASES" -e "NETNS_FILES=$netns_files" \
  --entrypoint bash "$image" -c '
  set -euo pipefail
  mkdir -p /tmp/v/client/src && cp -a /v/workstation /tmp/v/ && cp -a /v/client/src/shared /tmp/v/client/src/
  rm -rf /tmp/v/workstation/service/node_modules
  node=$(command -v node); test -x /opt/polyforge/node/bin/node && node=/opt/polyforge/node/bin/node
  echo "node $node $("$node" --version), python3 $(/usr/bin/python3 --version), user $(id -un) $(id -u):$(id -g)"
  cd /tmp/v/workstation/service
  echo "-- adapter import"
  "$node" --conditions=source --input-type=module -e "await import(\"./adapters/pi.ts\"); await import(\"./adapters/claude.ts\");"
  echo "-- workspace-worker.py compiles"
  /usr/bin/python3 -I -S -c "import sys; compile(open(sys.argv[1]).read(), sys.argv[1], \"exec\")" adapters/workspace-worker.py
  flags="--disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test --test-timeout=60000 --test-reporter=spec"
  rc=0
  # group DIR "FILES…" [NODE_FLAG…]: the file list is split and its globs expanded in DIR.
  group() {
    echo "-- $1: $2"
    # shellcheck disable=SC2086
    (cd "/tmp/v/workstation/$1" && timeout 1200 "$node" $flags "${@:3}" $2) || { echo "-- FAILED: $1"; rc=1; }
  }
  group service "$SERVICE_TESTS" --conditions=source
  group boot "$BOOT_TESTS"
  group kiri "boot-station.test.mjs enter-station.test.mjs" "--test-skip-pattern=$NETNS_CASES"
  launcher_tests=""
  for f in /tmp/v/workstation/launcher/test/*.test.mjs; do
    [[ $(basename "$f" .test.mjs) =~ ^($NETNS_FILES)$ ]] || launcher_tests+="test/$(basename "$f") "
  done
  group launcher "$launcher_tests" "--test-skip-pattern=$NETNS_CASES"
  exit "$rc"
'; then failed+=(tests); fi

if ((${#failed[@]})); then
  printf '\ntest-in-image: FAILED: %s\n' "${failed[*]}" >&2
  exit 1
fi
printf '\ntest-in-image: ok\n'
