# shellcheck shell=bash
# lib/verify-items.sh: the core verification's checks (common.sh VERIFY_ITEMS), defined once (owner 12-04): the verify
# step runs them on the frozen commit, precheck.sh --gates runs the very same commands on an archive of HEAD (INTEG) and
# records the result (common.sh gate_record_write) for the verify step to reuse. Sourced after common.sh.

# sub NAME DIR CMD...: CMD in DIR under the heavy lock, its output in VERIFY_OUT/NAME.log (never a pipe); appends
# "name rc began ended log run" to VERIFY_OUT/exit-codes.tsv and prints "name rc". A dry run prints the command.
sub() {
  local name=$1 dir=$2 began rc
  shift 2
  began=$(utc)
  if run_in "$dir" "$VERIFY_OUT/$name.log" flock "$HEAVY_LOCK" "$@"; then rc=0; else rc=$?; fi
  if ! dry; then
    printf '%s\t%s\t%s\t%s\t%s\trun\n' "$name" "$rc" "$began" "$(utc)" "$VERIFY_OUT/$name.log" >> "$VERIFY_OUT/exit-codes.tsv"
    printf '%-22s %s\n' "$name" "$rc"
  fi
  return 0
}

# verify_item NAME SRC WORK: check NAME (one of VERIFY_ITEMS) through sub on the installed snapshot SRC (a checkout's
# root, dependencies installed by snapshot_deps), its scratch under WORK (desktop/, local/), the browser test results
# under VERIFY_OUT/test-results.
verify_item() {
  local name=$1 src=$2 work=$3
  local apps=$src/apps client=$src/apps/client
  # The Chromium checks run in a network namespace with only lo: Docker starting and stopping containers on this host
  # changes its interfaces, and Chromium then fails requests in flight with ERR_NETWORK_CHANGED, loopback ones too
  # (dev.22). The local-HTTP ones run there too (their own headers ask for it).
  local -a netns=(unshare -n sh -c 'ip link set lo up && exec "$@"' netns)
  case $name in
    typecheck) sub typecheck "$client" npm run typecheck ;;
    test-unit) sub test-unit "$client" npm run test:unit ;;
    test-browser) sub test-browser "$client" "${netns[@]}" env CLIENT_FIXTURE_PORT=4490 npm run test:browser -- --reporter=line \
                    --output="$VERIFY_OUT/test-results" ;;
    test-e2e-workstation) sub test-e2e-workstation "$client" "${netns[@]}" npm run test:e2e:workstation ;;
    test-desktop) sub test-desktop "$work" bash "$LIB/run-desktop-smoke.sh" source "$client" "$work/desktop" ;;
    # The two local Kiri smokes (client test:local): the Mac's own host start and its Bundle update against fixtures;
    # they listen on the fixed 127.0.0.1:30143 (a host listener there would fail them) and load it in Electron's Chromium.
    test-local) sub test-local "$work" "${netns[@]}" bash "$LIB/run-desktop-smoke.sh" source "$client" "$work/local" test:local ;;
    # The service runs its .ts files with Node 24's type stripping; its tsc (the root install's typescript and
    # @types/node) also rejects what stripping cannot run (erasableSyntaxOnly; dev.22 crashed on a parameter property).
    service-typecheck) sub service-typecheck "$apps/workstation/service" npm run typecheck ;;
    service-test) sub service-test "$apps/workstation/service" npm test ;;
    # M (two-stage launcher): the image's stage 0 (boot/, with its power-loss matrix and the frozen vectors), stage 1
    # (launcher/test, two-stage with the real bootloader), the Mac start/export (kiri/), packaging (bundle/), the channel's
    # signer and downloader (channel/: envelope.mjs, segfetch.sh in dash and bash), the v0.2 migration (migrate-v02/),
    # the home page and install-mac.sh (site/).
    kiri-bundle-test) sub kiri-bundle-test "$apps" "${netns[@]}" bash -c 'node --test workstation/kiri/*.test.mjs workstation/bundle/*.test.mjs' ;;
    boot-test) sub boot-test "$apps" bash -c 'node --test workstation/boot/*.test.mjs workstation/boot/test/vectors/*.test.mjs' ;;
    launcher-test) sub launcher-test "$apps" bash -c 'node --test --test-concurrency=1 workstation/launcher/test/*.test.mjs' ;;
    channel-test) sub channel-test "$apps" "${netns[@]}" bash -c 'node --test workstation/channel/envelope.test.mjs && workstation/channel/test/run-tests.sh' ;;
    # migrate's harness test imports the host's session import (service TS): the workspace packages run from source.
    migrate-test) sub migrate-test "$apps" "${netns[@]}" bash -c 'node --conditions=source --test --test-timeout=120000 workstation/migrate-v02/test/*.test.mjs' ;;
    site-test) sub site-test "$apps" "${netns[@]}" bash -c 'node --test site/test/build.test.mjs && site/test/install-mac.test.sh' ;;
    *) echo "未知的核心验证子项：$name（${VERIFY_ITEMS[*]}）" >&2; return 2 ;;
  esac
}
