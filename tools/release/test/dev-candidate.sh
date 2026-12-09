#!/usr/bin/env bash
# The checkout, configuration and every legacy plan step are fixtures.
# Stub scripts expand their own variables; check invokes commands by name.
# shellcheck disable=SC2016,SC2317
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT
repo=$t/repo kit=$t/repo/tools/release
mkdir -p "$kit/lib/steps" "$repo/.polyforge" "$repo/packages/shared/src" "$repo/workflows/_shared/scripts" "$t/home" "$t/bin"
cp "$root/workflows/_shared/scripts/env-fingerprint" "$repo/workflows/_shared/scripts/"
cp "$root/tools/release/dev-release.sh" "$kit/"
for f in common config env-settings verify-items entry; do
  if [[ -f $root/tools/release/lib/$f.sh ]]; then cp "$root/tools/release/lib/$f.sh" "$kit/lib/"; fi
done
cp "$root/packages/shared/src/release-order.mjs" "$repo/packages/shared/src/"
printf 'env_umask=022\n' > "$repo/.polyforge/verify-scope.conf"
for cmd in ssh curl rsync flock openssl docker; do
  printf '#!/bin/sh\nprintf "unexpected %%s\\n" "$0" >> "$TRACE"\nexit 91\n' > "$t/bin/$cmd"
  chmod +x "$t/bin/$cmd"
done
for step in preflight baseline freeze deps verify verify-installer pf aihub package bundle-check migrate-e2e base images caddy installer mac smoke-local ssh-e2e drill smoke-bundle android-smoke knob-audit stage gates rehearse publish-vm prune-vm docker-restore secret-scan handoff; do
  printf 'echo "fixture-step %s $DIST_CHANNEL $VERSION"\n' "$step" > "$kit/lib/steps/$step.sh"
done
export HOME=$t/home XDG_CONFIG_HOME=$t/home/config GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
fixture_git() { git -C "$repo" -c user.name=fixture -c user.email=fixture@example.invalid "$@"; }
fixture_git init -q
fixture_git commit -q --allow-empty -m before
older=$(fixture_git rev-parse HEAD)
fixture_git commit -q --allow-empty -m current
head=$(fixture_git rev-parse HEAD)

cfg=$t/fixture.env
cat > "$cfg" <<EOF_CFG
PF_RELEASE_SIGNING_KEY=$t/no-signing-key
PF_RELEASE_PUBLIC_KEY=$t/no-public-key
PF_RELEASE_DATA_DIR=$t/data
PF_RELEASE_MIRROR=$t/mirror
PF_RELEASE_STATE_DIR=$t/state
PF_RELEASE_SCRATCH=$t/scratch
PF_RELEASE_DL_ORIGIN=https://download.invalid
PF_RELEASE_SITE_ORIGIN=https://site.invalid
PF_RELEASE_VM_HOST=vm.invalid
PF_RELEASE_VM_PUB_USER=fixture
PF_RELEASE_VM_PUB_KEY=$t/no-ssh-key
EOF_CFG
printf 'UNEXPECTED_CONFIG_READ\n' > "$t/poison.env"
export PATH=$t/bin:$PATH TRACE=$t/trace RELEASE_RUN_LOCK=$t/lock
export PF_RELEASE_CONFIG=$t/poison.env
fail=0
check() {
  local name=$1 want=$2 text=$3 rc=0
  shift 3
  "$@" > "$t/out" 2>&1 || rc=$?
  printf '%s: exit %s (expected %s)\n' "$name" "$rc" "$want"
  if [[ $rc != "$want" ]] || ! grep -Fq -- "$text" "$t/out" || grep -Eq 'UNEXPECTED_CONFIG_READ|该步的计划打印失败|entered-legacy' "$t/out" ||
    [[ $PF_RELEASE_CONFIG == "$t/poison.env" && $(< "$t/out") == *fixture-step* ]]; then
    fail=1
    sed -n '1p' "$t/out"
  fi
}
entry() { timeout 3 bash "$kit/dev-release.sh" "$@"; }
v=0.3.0-rc.4.dev.1
args=(--channel dev --version "$v")
blocked='尚未接通分发'
check candidate 0 "$blocked" entry bundle "${args[@]}" --dry-run
check commit-head 0 "$head" entry bundle "${args[@]}" --dry-run --commit "${head:0:12}"
check commit-other 1 '但 HEAD 是' entry bundle "${args[@]}" --dry-run --commit "$older"
check commit-unknown 1 '没有提交' entry bundle "${args[@]}" --dry-run --commit missing-ref
check commit-empty 2 '--commit' entry bundle "${args[@]}" --dry-run --commit ''
check commit-missing 2 '--commit' entry bundle "${args[@]}" --dry-run --commit
check real-publish 1 "$blocked" entry bundle "${args[@]}"
for mode in app image full site; do check "mode-$mode" 1 "$blocked" entry "$mode" "${args[@]}" --dry-run; done
for ch in rc stable test; do check "channel-$ch" 1 "$blocked" entry bundle --version "$v" --channel "$ch" --dry-run; done
check channel-omitted 1 "$blocked" entry bundle --version "$v" --dry-run
check resume 1 "$blocked" entry bundle "${args[@]}" --dry-run --resume verify
check resume-empty 2 '--resume' entry bundle "${args[@]}" --dry-run --resume ''
check until 1 "$blocked" entry bundle "${args[@]}" --dry-run --until preflight
check rehearsal 1 "$blocked" entry full --version "$v" --dry-run --rehearsal
check only 1 "$blocked" entry bundle "${args[@]}" --dry-run --only verify
check security 1 "$blocked" entry bundle "${args[@]}" --dry-run --security
check keep-going 1 "$blocked" entry bundle "${args[@]}" --dry-run --keep-going
check duplicate-version 2 '--version' entry bundle "${args[@]}" --version 0.3.0-rc.4 --dry-run
check duplicate-channel 2 '--channel' entry bundle "${args[@]}" --channel dev --dry-run
check foreign-line 1 '--version' entry bundle --channel dev --version 0.4.0-rc.4.dev.1 --dry-run
for bad in 0.3.0-rc.4.dev.0 0.3.0-rc.4.dev.01 0.3.0-rc.04.dev.1 0.3.0-rc.4.dev.1+build v0.3.0-rc.4.dev.1; do
  check "bad-$bad" 1 '--version' entry bundle --channel dev --version "$bad" --dry-run
done

export PF_RELEASE_CONFIG=$cfg
check valid-config-real-publish 1 "$blocked" entry bundle "${args[@]}"
check legacy-rc 0 'fixture-step publish-vm dev 0.3.0-rc.4' entry bundle --channel dev --version 0.3.0-rc.4 --dry-run
check legacy-dev 0 'fixture-step publish-vm dev 0.3.0-dev.31' entry bundle --channel dev --version 0.3.0-dev.31 --dry-run
check legacy-test 0 'fixture-step rehearse test 0.3.0-rc.4' entry full --rehearsal --version 0.3.0-rc.4 --dry-run
for context in need_context need_channel_context; do
  check "$context" 1 "$blocked" env MODE=bundle VERSION="$v" W="$t/work" L="$t/log" TAG=fixture PFX=fixture DIST_CHANNEL=dev \
    timeout 3 bash -c '. "$1"; "$2"; echo entered-legacy' _ "$kit/lib/common.sh" "$context"
done
mirror_root=$t/mirror/root
mkdir -p "$mirror_root/dl/channels/dev"
index=$mirror_root/dl/channels/dev/index.json
write_index() { jq -cn --arg v "$1" '{payload: ({version: $v} | tojson | @base64)}' > "$index"; }
write_index "$v"
check site-candidate-index 1 "$blocked" entry site --channel dev --dry-run
write_index 0.3.0-rc.4
check legacy-site 0 'fixture-step publish-vm dev 0.3.0-rc.4' entry site --channel dev --dry-run
if [[ -e $t/trace || -e $t/lock || -e $t/state || -e $t/scratch || -e $t/data ]]; then
  echo 'FAIL: unexpected network, signing, lock or state activity'
  fail=1
fi
exit "$fail"
