#!/usr/bin/env bash
# Docker baseline checks of docker-restore against a fake docker: a buildx builder restarting is not a failure, while an
# ordinary container restarting or stopping, a lookalike name restarting, or a missing baseline builder still fail; a
# container of this run left behind is removed.
# Standalone: needs no release config, key, network namespace or real Docker. Exit 0 when all seven cases match.
set -uo pipefail
HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
KIT=$(cd -- "$HERE/.." && pwd -P)
T=$(mktemp -d) || exit 1
trap 'rm -rf "$T"' EXIT
cp "$KIT/../gate/release-public.pem" "$T/baseline-public.pem" || exit 1
cat > "$T/release.env" <<CFG
PF_RELEASE_PUBLIC_KEY=$T/baseline-public.pem
PF_RELEASE_DATA_DIR=$T/data
PF_RELEASE_DL_ORIGIN=https://baseline-dl.invalid
PF_RELEASE_SITE_ORIGIN=https://baseline-site.invalid
PF_RELEASE_SIGNING_KEY=$T/no-signing-key.pem
PF_RELEASE_MIRROR=$T/no-mirror
PF_RELEASE_STATE_DIR=$T/no-state
PF_RELEASE_SCRATCH=$T/scratch
PF_RELEASE_VM_HOST=192.0.2.10
PF_RELEASE_VM_PUB_USER=baselinepub
PF_RELEASE_VM_PUB_KEY=$T/no-baseline-key
CFG
chmod 600 "$T/release.env"
export PF_RELEASE_CONFIG=$T/release.env RELEASE_HEAVY_LOCK=$T/heavy.lock RELEASE_RUN_LOCK=$T/run.lock

mkdir -p "$T/bin" "$T/state"
cat > "$T/bin/docker" <<'SH'
#!/usr/bin/env bash
state=${FAKE_DOCKER_STATE:?}
case "$1 $2" in
  'ps -a') cat "$state/containers" ;;
  'ps -q') awk '{print $2}' "$state/running" ;;
  'volume ls') cat "$state/volumes" ;;
  'network ls') cat "$state/networks" ;;
  'image ls')
    if [[ " $* " == *' '{{.ID}}' '* ]]; then cat "$state/images"; else awk '{print $1}' "$state/images"; fi ;;
  'inspect --format')
    id=${*: -1}
    awk -v id="$id" '$2 == id { print "/" $1, $2, $3; found = 1 } END { exit found ? 0 : 1 }' "$state/running" ;;
  'buildx rm') exit 0 ;;
  'rm -fv')
    awk -v n="$3" '$0 != n' "$state/containers" > "$state/containers.tmp" && mv "$state/containers.tmp" "$state/containers" ;;
  'volume rm'|'network rm'|'image rm') exit 0 ;;
  *) echo "fake docker: unexpected arguments: $*" >&2; exit 1 ;;
esac
SH
chmod +x "$T/bin/docker"
export PATH=$T/bin:$PATH FAKE_DOCKER_STATE=$T/state

reset_state() {
  printf '%s\n' app buildx_buildkit_shared0 my_buildx_buildkit_x > "$T/state/containers"
  printf '%s\n' \
    'app c1 2026-12-01T00:00:00Z' \
    'buildx_buildkit_shared0 bc 2026-12-01T00:00:00Z' \
    'my_buildx_buildkit_x xc 2026-12-01T00:00:00Z' > "$T/state/running"
  printf '%s\n' vol1 > "$T/state/volumes"
  printf '%s\n' bridge > "$T/state/networks"
  printf '%s\n' 'fixture/app:1 img1' 'pf286-dev1-x:1 img2' > "$T/state/images"
}

pass=0 fail=0
run_case() {   # run_case NAME EXPECT MUTATE...
  local name=$1 want=$2 mutate=$3
  local W=$T/$name/w L=$T/$name/l rc
  mkdir -p "$W" "$L"
  reset_state
  env MODE=full VERSION=0.3.0-dev.1 TAG=dev1 PFX=pf286-dev1- W="$W" L="$L" REHEARSAL=0 \
    bash "$KIT/lib/steps/baseline.sh" > "$L/baseline.log" 2>&1 || { echo "FAIL $name: baseline failed"; sed 's/^/    /' "$L/baseline.log"; fail=$((fail + 1)); return; }
  "$mutate"
  env MODE=full VERSION=0.3.0-dev.1 TAG=dev1 PFX=pf286-dev1- W="$W" L="$L" REHEARSAL=0 \
    bash "$KIT/lib/steps/docker-restore.sh" > "$L/restore.log" 2>&1
  rc=$?
  if [[ $rc == "$want" ]]; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    echo "FAIL $name: expected exit $want, got $rc"
    sed 's/^/    /' "$L/restore.log"
  fi
}
restart() {   # restart NAME: change one running container's StartedAt
  local name=$1 tmp=$T/state/running.tmp
  awk -v n="$name" '$1 == n { $3 = "2026-12-02T00:00:00Z" } { print }' "$T/state/running" > "$tmp" && mv "$tmp" "$T/state/running"
}
mutate_none() { :; }
mutate_builder_restart() { restart buildx_buildkit_shared0; }
mutate_app_restart() { restart app; }
mutate_app_stop() { awk '$1 != "app"' "$T/state/running" > "$T/state/running.tmp" && mv "$T/state/running.tmp" "$T/state/running"; }
mutate_lookalike_restart() { restart my_buildx_buildkit_x; }
mutate_builder_deleted() {
  awk '$0 != "buildx_buildkit_shared0"' "$T/state/containers" > "$T/state/containers.tmp" && mv "$T/state/containers.tmp" "$T/state/containers"
  awk '$1 != "buildx_buildkit_shared0"' "$T/state/running" > "$T/state/running.tmp" && mv "$T/state/running.tmp" "$T/state/running"
}
mutate_own_left() { echo pf286-dev1-root >> "$T/state/containers"; }

run_case unchanged 0 mutate_none
run_case builder-restart 0 mutate_builder_restart
run_case app-restart 1 mutate_app_restart
run_case app-stopped 1 mutate_app_stop
run_case lookalike-restart 1 mutate_lookalike_restart
run_case builder-deleted 1 mutate_builder_deleted
run_case own-container-left 0 mutate_own_left
printf '\n通过 %d，失败 %d\n' "$pass" "$fail"
(( fail == 0 ))
