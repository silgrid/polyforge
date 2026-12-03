#!/bin/bash
# Runs the cheap runtime checks inside an image: B (polyforge-base:… or a pf286-… build), an M host image
# (kiri/Containerfile on B) or, for a baseline, a released Kiri image. Host side: Docker and Node; no network inside
# the containers.
#   workstation/kiri/base/test-in-image.sh IMAGE [--base] [--host [--key-id ID]] [--full]
# --base: the image is B; run selfcheck.sh in it (as node and as root) with the versions from its labels, then the
#   enter-station.sh identity switch and mise's directories.
# --host: the image is an M host image (M-design §6 IMG gates, boot/CONTRACT.md §I1.1):
#   - labels: B's ai.silgrid.polyforge.base=1, …base.level/node/mise (kiri/export-base.mjs and kiri/start.mjs's
#     image collection select images by them);
#   - base.json: CONTRACT §I1.1's five keys, agreeing with the labels and the image's platform;
#   - channel.json: the new format, keyId = ID (default dev-1a312310322d2bf5, the dev channel; a test image signed with
#     a throwaway key passes its own); no PF_BOOT_* in the image's environment;
#   - exactly one pf: the seed's bin/pf (no other regular file named pf, none with the same bytes);
#   - `bundle.mjs self-check` as node: exit 0, status ok, seed version = base.json's version;
#   - `bundle.mjs status` offline (`docker run --rm --network none --init`, a fresh state volume), as the Mac starts
#     it (node, kiri/start.mjs offlineArgs) and as the Linux installer does (root + PF_STATION_USER): exit 0,
#     live false, state stopped, no selection;
#   - first boot (detached, no network, a fresh volume, origin and password as kiri/start.mjs gives them): stage 0
#     installs the seed (selection.current = the seed's version), stage 1 reaches READY within 120 s (state running,
#     running.ready), and `docker stop --time 90` ends it with exit status 0;
#   - the image's `pf` is the link to boot-station.sh.
# Always, as the image's user (node) on a copy of workstation/ and client/src/shared/ (the tests import the
# shared wire types):
#   - the adapters import (Pi, Claude); workspace-worker.py compiles;
#   - the python3 users: workspace-shell.test.ts (pty helper), workspace-worker.test.ts (ctypes Landlock/seccomp);
#     harnesses.test.ts (npm lookup);
#   - stage 0: boot/bootloader.test.mjs, boot/bootloader.powerloss.test.mjs, boot/test/vectors/tree-digest.test.mjs,
#     kiri/boot-station.test.mjs, kiri/enter-station.test.mjs;
#   - stage 1: launcher/test/*.test.mjs (python3 zipfile + unzip -tq extraction among them).
# The tests that need unshare/ip or root skip themselves, as in any unprivileged container.
# --full: the whole service suite (npm test) instead of its three files.
# Under emulation (an image for another architecture than the host's, i.e. arm64 through QEMU on x86) the power-loss
# matrix (boot/bootloader.powerloss.test.mjs) is left out: it shrinks stage 0's timers 100-fold
# (PF_BOOT_TEST_SCALE=0.01) and QEMU's slower process start trips them; run it on real arm64 (the Mac). Every test
# group is bounded to 20 minutes.
# Exit status: 0 when every step passed; every gate and test group runs, and any failure makes it 1. 2: usage.
set -euo pipefail
here=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
v=$(cd "$here/../../.." && pwd)
image=${1:?IMAGE}
shift
base=0 host=0 full=0 key_id=dev-1a312310322d2bf5
while (($#)); do
  case $1 in
    --base) base=1 ;;
    --host) host=1 ;;
    --full) full=1 ;;
    --key-id) key_id=${2:?--key-id ID}; shift ;;
    *) printf 'unknown option %s\n' "$1" >&2; exit 2 ;;
  esac
  shift
done
platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")
case "$(uname -m)" in x86_64) host_arch=amd64 ;; aarch64) host_arch=arm64 ;; *) host_arch=$(uname -m) ;; esac
boot_tests='bootloader.test.mjs bootloader.powerloss.test.mjs test/vectors/tree-digest.test.mjs'
[[ ${platform#linux/} == "$host_arch" ]] || boot_tests='bootloader.test.mjs test/vectors/tree-digest.test.mjs'
run() { docker run --rm --pull=never --network none --platform "$platform" "$@"; }
step() { printf '\n== %s\n' "$*"; }
label() { docker image inspect --format "{{index .Config.Labels \"ai.silgrid.polyforge.base$1\"}}" "$image"; }
failed=()

if ((base)); then
  node_version=$(label .node) mise_version=$(label .mise)
  for user in node 0; do
    step "selfcheck as $user"
    run --user "$user" -v "$here/selfcheck.sh:/run/selfcheck.sh:ro" --entrypoint bash "$image" \
      /run/selfcheck.sh "$node_version" "$mise_version" "${platform#linux/}"
  done
  # The Linux installer starts the image as root with PF_STATION_USER (kiri/enter-station.sh): B's passwd/group
  # layout must let it hand node's UID/GID over and drop to that user, as on node:24-bookworm-slim.
  step 'enter-station.sh as root with PF_STATION_USER=1001:1001, and =0:0'
  entry=(-v "$v/workstation/kiri/enter-station.sh:/opt/polyforge/bootstrap/enter-station.sh:ro"
    --entrypoint /opt/polyforge/bootstrap/enter-station.sh --user 0)
  got=$(run "${entry[@]}" -e PF_STATION_USER=1001:1001 "$image" sh -c 'id; getent passwd node')
  printf '%s\n' "$got"
  [[ $got == $'uid=1001(node) gid=1001(node) groups=1001(node)\nnode:x:1001:1001::/var/lib/polyforge/station/home:/bin/bash' ]] ||
    { echo 'enter-station: unexpected identity' >&2; exit 1; }
  got=$(run "${entry[@]}" -e PF_STATION_USER=0:0 "$image" sh -c 'id -u; getent passwd root | cut -d: -f6')
  [[ $got == $'0\n/var/lib/polyforge/station/home' ]] || { echo "enter-station root: $got" >&2; exit 1; }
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
  tag=pf286-d26-mimg-t$$
  cleanup() {
    docker rm -f "$tag-boot" > /dev/null 2>&1 || true
    docker volume rm "$tag-v1" "$tag-v2" "$tag-v3" > /dev/null 2>&1 || true
  }
  trap cleanup EXIT

  g_labels() {
    printf 'base=%s level=%s node=%s mise=%s\n' "$(label '')" "$(label .level)" "$(label .node)" "$(label .mise)"
    [[ $(label '') == 1 && $(label .level) =~ ^[1-9][0-9]*$ && -n $(label .node) && -n $(label .mise) ]]
  }
  g_base_json() {
    local got
    got=$(cat_file "$b/base.json")
    printf '%s\n' "$got"
    json 'Object.keys(j).join() === "level,version,platform,node,mise" && j.level === Number(a[0]) && j.platform === a[1]
      && j.node === a[2] && j.mise === a[3] && typeof j.version === "string"' \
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
  g_one_pf() {
    # shellcheck disable=SC2016 # expanded inside the container
    run --user 0 --entrypoint bash "$image" -c '
      set -euo pipefail
      seed=/opt/polyforge/bootstrap/seed/bin/pf
      named=$(find / -xdev \( -path /proc -o -path /sys -o -path /dev \) -prune -o -name pf -type f -print)
      echo "files named pf: $named"
      [[ $named == "$seed" ]]
      sum=$(sha256sum < "$seed")
      same=$(find / -xdev \( -path /proc -o -path /sys -o -path /dev \) -prune -o -type f -size "$(stat -c %s "$seed")c" -print |
        while read -r f; do [[ $(sha256sum < "$f") == "$sum" ]] && echo "$f"; done)
      echo "files with its bytes: $same"
      [[ $same == "$seed" ]]
      [[ $(readlink /usr/local/bin/pf) == /opt/polyforge/bootstrap/boot-station.sh && $(command -v pf) == /usr/local/bin/pf ]]'
  }
  g_self_check() {
    local got version
    got=$(run --entrypoint "$node" "$image" "$b/bundle.mjs" self-check) || return 1
    printf '%s\n' "$got"
    version=$(cat_file "$b/base.json" | node -p 'JSON.parse(require("node:fs").readFileSync(0)).version')
    json 'j.status === "ok" && j.abi === 1 && j.seed.version === a[0] && j.image.version === a[0]
      && ["pf", "station", "web", "workflows"].every(r => /^[0-9a-f]{64}$/.test(j.seed.trees[r]))' "$version" <<< "$got"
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
      if [[ $who == node ]]; then got=$(offline_status "$tag-v1") || return 1
      else got=$(offline_status "$tag-v2" --user 0 -e PF_STATION_USER=1000:1000) || return 1; fi
      printf '%s: %s\n' "$who" "$got"
      json 'j.abi === 1 && j.live === false && j.state === "stopped" && j.running === null && j.selection === null
        && j.error === null && j.image.version === a[0] && j.image.seed === a[0]' "$version" <<< "$got" || return 1
    done
  }
  g_first_boot() {
    local got version i
    version=$(cat_file "$b/base.json" | node -p 'JSON.parse(require("node:fs").readFileSync(0)).version')
    # As kiri/start.mjs starts it (an origin and a password; this one is throwaway).
    docker run -d --pull=never --network none --init --platform "$platform" --name "$tag-boot" \
      -e PF_STATION_ORIGIN=http://127.0.0.1:30143 -e PF_STATION_PASSWORD=pf286-test-in-image-throwaway \
      --mount "type=volume,src=$tag-v3,dst=/var/lib/polyforge/station" "$image" > /dev/null
    for ((i = 0; i < 90; i++)); do
      got=$(docker exec "$tag-boot" "$node" "$b/bundle.mjs" status 2> /dev/null) &&
        json 'j.selection && j.selection.current.version === a[0]' "$version" <<< "$got" 2> /dev/null && break
      sleep 2
    done
    printf 'status after %s s: %s\n' "$((i * 2))" "$got"
    json 'j.live === true && j.selection.current.version === a[0]' "$version" <<< "$got" || return 1
    # Stage 1 (the seed's launcher) gets the daemon and the station to READY: state running, running.ready.
    for ((i = 0; i < 60; i++)); do
      got=$(docker exec "$tag-boot" "$node" "$b/bundle.mjs" status 2> /dev/null) || got='{}'
      json 'j.state === "running" && j.running && j.running.ready' <<< "$got" 2> /dev/null && break
      sleep 2
    done
    printf 'stage 1 after %s s more: %s\n' "$((i * 2))" "$got"
    if ! json 'j.state === "running" && j.running.ready === true && j.crash === null' <<< "$got"; then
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
  gate 'exactly one pf' g_one_pf
  gate 'bundle.mjs self-check' g_self_check
  gate 'status offline (node; root + PF_STATION_USER)' g_status_offline
  gate 'first boot: seed installed, READY, stop exits 0' g_first_boot
fi

service_tests='test/workspace-shell.test.ts test/workspace-worker.test.ts test/harnesses.test.ts'
((full)) && service_tests='test/*.test.ts adapters/*.test.ts pi-extensions/test/*.test.ts'
step "tests in $image ($platform)"
# Five service tests replay recordings from the sibling pi-web checkout (../../../../pi-web from service/test).
fixtures=()
if [[ -d $v/../pi-web/lib/__fixtures__ ]]; then fixtures=(-v "$(cd "$v/../pi-web/lib/__fixtures__" && pwd):/pi-web-fixtures:ro"); fi
# shellcheck disable=SC2016 # expanded inside the container
if ! run -v "$v:/v:ro" "${fixtures[@]}" -e "SERVICE_TESTS=$service_tests" -e "BOOT_TESTS=$boot_tests" \
  --entrypoint bash "$image" -c '
  set -euo pipefail
  mkdir -p /tmp/v/client/src && cp -a /v/workstation /tmp/v/ && cp -a /v/client/src/shared /tmp/v/client/src/
  rm -rf /tmp/v/workstation/service/node_modules
  if [[ -d /pi-web-fixtures ]]; then mkdir -p /tmp/pi-web/lib && cp -a /pi-web-fixtures /tmp/pi-web/lib/__fixtures__; fi
  node=$(command -v node); test -x /opt/polyforge/node/bin/node && node=/opt/polyforge/node/bin/node
  echo "node $node $("$node" --version), python3 $(/usr/bin/python3 --version), user $(id -un) $(id -u):$(id -g)"
  cd /tmp/v/workstation/service
  echo "-- adapter import"
  "$node" --input-type=module -e "await import(\"./adapters/pi.ts\"); await import(\"./adapters/claude.ts\");"
  echo "-- workspace-worker.py compiles"
  /usr/bin/python3 -I -S -c "import sys; compile(open(sys.argv[1]).read(), sys.argv[1], \"exec\")" adapters/workspace-worker.py
  flags="--disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test --test-timeout=60000 --test-reporter=spec"
  rc=0
  # group DIR "FILES…": the file list is split and its globs expanded in DIR.
  group() {
    echo "-- $1: $2"
    # shellcheck disable=SC2086
    (cd "/tmp/v/workstation/$1" && timeout 1200 "$node" $flags $2) || { echo "-- FAILED: $1"; rc=1; }
  }
  group service "$SERVICE_TESTS"
  group boot "$BOOT_TESTS"
  group kiri "boot-station.test.mjs enter-station.test.mjs"
  group launcher "test/*.test.mjs"
  exit "$rc"
'; then failed+=(tests); fi

if ((${#failed[@]})); then
  printf '\ntest-in-image: FAILED: %s\n' "${failed[*]}" >&2
  exit 1
fi
printf '\ntest-in-image: ok\n'
