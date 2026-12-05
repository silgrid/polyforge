#!/usr/bin/env bash
# test-station.sh (npm run test:station): the station-side suites of the release kit's core verification
# (tools/release/lib/steps/verify.sh: kiri-bundle, boot, launcher, channel, migrate, site), the same commands from
# apps/, the local-HTTP ones in a loopback-only network namespace (tools/netns-run.sh). They import node: built-ins
# only, but for kiri-bundle: bundle/package.mjs builds the station with esbuild from the workspaces (CONTRACT 附录 D),
# so it needs the root's npm ci; and for migrate: its harness test compares the scripts' encoding with the host's
# session import (service/import-v02-sessions.ts), whose imports reach the workspace packages, which a checkout runs
# from source (their "source" export condition, as the service's own tests do; there is no dist/). Every suite runs;
# the summary names each one's exit code, and the script exits 1 when any failed.
set -uo pipefail
tools=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "$tools/../apps" || exit
netns=("$tools/netns-run.sh")
summary=()
failed=0
suite() {   # suite NAME CMD...
  local name=$1 rc=0
  shift
  echo "== test:station $name"
  "$@" || rc=$?
  summary+=("$(printf '%-12s %s' "$name" "$rc")")
  (( rc == 0 )) || failed=1
}
suite kiri-bundle "${netns[@]}" bash -c 'node --test workstation/kiri/*.test.mjs workstation/bundle/*.test.mjs'
suite boot bash -c 'node --test workstation/boot/*.test.mjs workstation/boot/test/vectors/*.test.mjs'
suite launcher bash -c 'node --test --test-concurrency=1 workstation/launcher/test/*.test.mjs'
suite channel "${netns[@]}" bash -c 'node --test workstation/channel/envelope.test.mjs && workstation/channel/test/run-tests.sh'
suite migrate "${netns[@]}" bash -c 'node --conditions=source --test --test-timeout=120000 workstation/migrate-v02/test/*.test.mjs'
suite site "${netns[@]}" bash -c 'node --test site/test/build.test.mjs && site/test/install-mac.test.sh'
printf '%s\n' '== test:station exit codes' "${summary[@]}"
exit "$failed"
