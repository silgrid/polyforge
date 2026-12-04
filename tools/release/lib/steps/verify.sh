#!/usr/bin/env bash
# verify: the core verification, every release, on the snapshot. Each check runs under the heavy lock with its output
# in L/verify/<check>.log (never a pipe); all checks run, then the step fails if any exit code is not 0.
# Exit codes: L/verify/exit-codes.tsv. build:web writes W/web, the page the Bundles carry.
set -uo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

out=$L/verify
client=$W/source/client
codes=$out/exit-codes.tsv
run mkdir -p "$out"
dry || : > "$codes"
failed=0
sub() {   # sub NAME DIR CMD...
  local name=$1 dir=$2 began rc
  shift 2
  began=$(utc)
  if run_in "$dir" "$out/$name.log" flock "$HEAVY_LOCK" "$@"; then rc=0; else rc=$?; fi
  if ! dry; then
    printf '%s\t%s\t%s\t%s\n' "$name" "$rc" "$began" "$(utc)" >> "$codes"
    printf '%-22s %s\n' "$name" "$rc"
    (( rc == 0 )) || failed=1
  fi
}
# The Claude adapter tests replay recordings kept beside v0.3.0 in the repository: workstation/service/adapters reads
# ../../../../pi-web/lib/__fixtures__, i.e. V/../pi-web. The snapshot gets a copy at the same relative place (W/pi-web).
run rm -rf "$W/pi-web"
run mkdir -p "$W/pi-web/lib"
run cp -a "$(dirname -- "$V")/pi-web/lib/__fixtures__" "$W/pi-web/lib/__fixtures__"
sub typecheck "$client" npm run typecheck
sub test-unit "$client" npm run test:unit
# The two Chromium checks run in a network namespace with only lo: Docker starting and stopping containers on this host
# changes its interfaces, and Chromium then fails requests in flight with ERR_NETWORK_CHANGED, loopback ones too (dev.22).
netns=(unshare -n sh -c 'ip link set lo up && exec "$@"' netns)
sub test-browser "$client" "${netns[@]}" env CLIENT_FIXTURE_PORT=4490 npm run test:browser -- --reporter=line --output="$out/test-results"
sub test-e2e-workstation "$client" "${netns[@]}" npm run test:e2e:workstation
sub test-desktop "$W" bash "$LIB/run-desktop-smoke.sh" source "$client" "$W/desktop"
# The two local Kiri smokes (client test:local): the Mac's own host start and its Bundle update against fixtures. In the
# same lo-only namespace: they listen on the fixed 127.0.0.1:30143 (a host listener there would fail them) and load it in
# Electron's Chromium (ERR_NETWORK_CHANGED as above).
sub test-local "$W" "${netns[@]}" bash "$LIB/run-desktop-smoke.sh" source "$client" "$W/local" test:local
# The service runs its .ts files with Node 24's type stripping; its tsc (the snapshot client's typescript and @types/node,
# installed by deps) also rejects what stripping cannot run (erasableSyntaxOnly; dev.22 crashed on a parameter property).
sub service-typecheck "$W/source/workstation/service" npm run typecheck
sub service-test "$W/source/workstation/service" npm test
# M (two-stage launcher): the image's stage 0 (boot/, with its power-loss matrix and the frozen vectors), stage 1
# (launcher/test, two-stage with the real bootloader), the Mac start/export (kiri/), packaging (bundle/), the channel's
# signer and downloader (channel/: envelope.mjs, segfetch.sh in dash and bash), the home page and install-mac.sh (site/).
# The local-HTTP ones run in the lo-only namespace (their own headers ask for it).
sub kiri-bundle-test "$W/source" "${netns[@]}" bash -c 'node --test workstation/kiri/*.test.mjs workstation/bundle/*.test.mjs'
sub boot-test "$W/source" bash -c 'node --test workstation/boot/*.test.mjs workstation/boot/test/vectors/*.test.mjs'
sub launcher-test "$W/source" bash -c 'node --test --test-concurrency=1 workstation/launcher/test/*.test.mjs'
sub channel-test "$W/source" "${netns[@]}" bash -c 'node --test workstation/channel/envelope.test.mjs && workstation/channel/test/run-tests.sh'
# v0.2 migration (migrate-v02/: export and import scripts, their package/records contract, fake pf and session routes).
sub migrate-test "$W/source" "${netns[@]}" bash -c 'node --test --test-timeout=120000 workstation/migrate-v02/test/*.test.mjs'
sub site-test "$W/source" "${netns[@]}" bash -c 'node --test site/test/build.test.mjs && site/test/install-mac.test.sh'
sub build-web "$client" npm run build:web -- --outDir "$W/web" --emptyOutDir
check '页面已构建（W/web/index.html）' test -s "$W/web/index.html"
(( failed == 0 )) || die "核心验证有失败项，见 $codes"
dry || say '核心验证全部 0'
