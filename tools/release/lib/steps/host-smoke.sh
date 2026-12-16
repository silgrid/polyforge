#!/usr/bin/env bash
# host-smoke (host, full): the native host's lifecycle on throwaway Ubuntu hosts without systemd or sudo
# (lib/smoke/host-smoke.sh: root and an ordinary account, install → upgrade → bad candidate rolls back → manual rollback
# with interrupted and concurrent reruns → uninstall keeping data → reinstall → supervisor and start-host recovery across
# kills and a container restart, the built-in AIHub's data checked), from this run's linux-amd64 inputs: the pf
# artifact, the pinned runtime, the pinned Tailscale, W/web and the hostop the package step built. Docker names start
# with PFX.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

runtime=$(dryval '<ARTIFACTS/node/<runtime.json 的版本>/linux-amd64>' runtime_dir linux-amd64) || die '准备不了 linux-amd64 的 Node'
ts=$(dryval '<ARTIFACTS/tailscale/<tailscale.json 的版本>/amd64>' tailscale_dir linux-amd64) || die '准备不了 linux-amd64 的 Tailscale'
commit=$(dryval '<冻结的提交>' cat "$W/source-commit.txt")
run_to "$L/host-smoke.log" flock "$HEAVY_LOCK" bash "$LIB/smoke/host-smoke.sh" --source "$W/source" --commit "$commit" \
  --pf-artifact "$W/pf-artifact/linux-amd64" --runtime "$runtime" --tailscale "$ts" --web "$W/web" --hostop "$W/bundle/hostop.mjs" \
  --version "$VERSION" --min-client "$MIN_CLIENT" --work "$W/host-smoke" --prefix "${PFX}hs-" ||
  die "host-smoke 失败（见 $L/host-smoke.log 与 $W/host-smoke/）"
dry || grep '^host-smoke:\|: ' "$L/host-smoke.log" | tail -n 20
