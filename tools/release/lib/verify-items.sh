# shellcheck shell=bash
# lib/verify-items.sh: the core verification's checks (VERIFY_ITEMS), defined once: the verify step runs them on the
# frozen commit, the local gate's G8 (tools/gate/lib/g8.sh) runs the very same commands on an archive of HEAD and
# records the result (GATE_RECORDS/<commit>.txt, items GATE_VERIFY_GROUP.<name>). common.sh sources it (steps/verify.sh
# sources it again: definitions only); its commands call common.sh's runners.
#  - each check's command, and next to it its inputs: the paths whose change can change its result;
#  - verify_plan: which checks an earlier gate record's result still holds for (reused, 「复用自 <提交>」), which run;
#  - verify_items_run: the checks to run, in the lanes of VERIFY_LANES side by side unless the machine is loaded.

# sub NAME DIR CMD...: CMD in DIR under the heavy lock (not taken again while VERIFY_LOCK_HELD=1: verify_items_run holds
# it for both lanes), its output in VERIFY_OUT/NAME.log (never a pipe); appends "name rc began ended log run" to
# VERIFY_OUT/exit-codes.tsv and prints "name rc". A dry run prints the command.
sub() {
  local name=$1 dir=$2 began rc
  shift 2
  began=$(utc)
  local -a lock=(flock "$HEAVY_LOCK")
  [[ ${VERIFY_LOCK_HELD:-0} != 1 ]] || lock=()
  if run_in "$dir" "$VERIFY_OUT/$name.log" "${lock[@]}" "$@"; then rc=0; else rc=$?; fi
  if ! dry; then
    printf '%s\t%s\t%s\t%s\t%s\trun\n' "$name" "$rc" "$began" "$(utc)" "$VERIFY_OUT/$name.log" >> "$VERIFY_OUT/exit-codes.tsv"
    printf '%-22s %s\n' "$name" "$rc"
  fi
  return 0
}

# The checks, in the order verify runs and reports them.
VERIFY_ITEMS=(typecheck test-unit test-browser test-e2e-workstation test-desktop test-local service-typecheck service-test
  kiri-bundle-test boot-test launcher-test channel-test migrate-test site-test)

# ---------------------------------------------------------------- inputs (owner 12-05)
# A check's result holds for its inputs. Next to each command below, `inputs` names them: globs relative to the
# repository root (* spans /); after --not, paths taken out again: only another check's own test files (they run
# there and nothing here reads them). Every check also has VERIFY_KIT_IN: its command and runner (this file,
# common.sh), the workspaces' package.json and the lockfile (also in the toolchain fingerprint). Shared groups:
VERIFY_KIT_IN=(tools/release/lib/verify-items.sh tools/release/lib/common.sh package.json package-lock.json)
# the export skill's builder (and the two files it packs), which the host service imports to name the published kit
EXPORT_KIT=(apps/workstation/migrate-v02/kit.mjs apps/workstation/migrate-v02/kit.d.mts apps/workstation/migrate-v02/export-v02.mjs
  'apps/workstation/migrate-v02/skills/export-v02/*')
# the client and what it builds and imports: @polyforge/* (packages/), the host service's modules its tests import
# (apps/workstation/service/) and what they import (EXPORT_KIT), the shared tsconfig; its fixtures and e2e also read the
# repo's workflows/ and skills/
CLIENT_TS=('apps/client/*' 'packages/*' 'apps/workstation/service/*' "${EXPORT_KIT[@]}" tsconfig.base.json)
CLIENT_IN=("${CLIENT_TS[@]}" 'workflows/*' 'skills/*')
# the client's test files, each the one check's whose command runs it (no other file imports them)
CLIENT_UNIT=('apps/client/test/*.test.ts')
# (the Playwright config is the browser check's, yet a unit test reads it too: playwright-slots)
CLIENT_SPEC_FILES=('apps/client/test/*.spec.ts')
CLIENT_SPECS=("${CLIENT_SPEC_FILES[@]}" apps/client/playwright.config.ts)
CLIENT_E2E=(apps/client/test/workstation-e2e.mjs)
CLIENT_DESKTOP=(apps/client/test/desktop-smoke.mjs)
CLIENT_LOCAL=(apps/client/test/local-workstation-smoke.mjs apps/client/test/local-workstation-update-smoke.mjs)
# what the client's tests read outside apps/client (test/inputs-reach.mjs keeps these lists whole): the unit tests the
# brand icons, the Android launcher icon and the home page's favicon (brand-icon), the stage 0 and launcher sources
# they read (bundle-update-reasons), the Mac start (package-mac via its test), the native host packer, its layout and
# what it packs (native-local-build, native-ordinary-uninstall); the browser specs the Android and iOS shells' sources
# their shims mirror (android-shim, ios-shim) and the brand mark
CLIENT_UNIT_READS=('apps/brand/*' apps/android/app/src/main/res/values/ic_launcher.xml apps/site/src/favicon.svg
  'internal/bootloader/*' 'apps/workstation/launcher/*' apps/workstation/kiri/start.mjs 'apps/workstation/bundle/*'
  'apps/workstation/hostop/*' apps/workstation/channel/envelope.mjs 'apps/workstation/migrate-v02/*')
CLIENT_BROWSER_READS=('apps/brand/*' apps/android/app/src/main/kotlin/dev/polyforge/android/ShellPolicy.kt
  apps/ios/PolyforgeCore/Sources/PolyforgeCore/Bridge.swift)
# the host checks' own test files (the globs their commands run)
WS_SERVICE_TESTS=('apps/workstation/service/test/*.test.ts' 'apps/workstation/service/adapters/*.test.ts'
  'apps/workstation/service/pi-extensions/test/*.test.ts')
WS_KIRI_BUNDLE_TESTS=('apps/workstation/kiri/*.test.mjs' 'apps/workstation/bundle/*.test.mjs')
WS_BOOT_TESTS=('apps/workstation/boot/*.test.mjs')   # boot/*.test.mjs and boot/test/vectors/*.test.mjs
WS_LAUNCHER_TESTS=('apps/workstation/launcher/test/*.test.mjs')
WS_LAUNCHER_READS=('internal/bootloader/*' 'cmd/bootloader/*' go.mod go.sum apps/workstation/bundle/station-src.ts apps/workstation/test-host.mjs)
WS_CHANNEL_TESTS=(apps/workstation/channel/envelope.test.mjs apps/workstation/channel/test/run-tests.sh)
WS_MIGRATE_TESTS=('apps/workstation/migrate-v02/test/*.test.mjs')
WS_TESTS=("${WS_SERVICE_TESTS[@]}" "${WS_KIRI_BUNDLE_TESTS[@]}" "${WS_BOOT_TESTS[@]}" "${WS_LAUNCHER_TESTS[@]}"
  "${WS_CHANNEL_TESTS[@]}" "${WS_MIGRATE_TESTS[@]}")
# The root's runners some checks share with `npm run test:station` and the netns runs: they count for the checks they run.
GATE_STATION=(tools/test-station.sh)
GATE_NETNS=(tools/netns-run.sh)
# Paths no check reads (README「按项复用」has the evidence) but the files the inputs above name in them (docs/ for
# site-test, test/fixtures/transcripts/ for service-test, a few apps/android, apps/ios, apps/brand files for the client):
# an input wins. A change elsewhere here leaves every result standing. A changed path that is neither a check's input
# nor here cannot be judged: every check runs.
VERIFY_NOT_INPUTS=('docs/*' 'test/*' 'internal/*' 'cmd/*' 'webui/*' go.mod go.sum Makefile 'conformance/*' 'deploy/*'
  '.github/*' '.polyforge/*' 'tools/*' 'apps/android/*' 'apps/ios/*' 'apps/brand/*' apps/TESTING-real-devices.md
  apps/.gitignore AGENTS.md CLAUDE.md README.md LICENSE NOTICE .gitignore .nvmrc)

# inputs GLOB... [--not GLOB...]: under VERIFY_INPUTS_OF (verify_inputs) print the globs (excluded ones as !GLOB) and the
# kit's, and stop the command (return 1); otherwise nothing (the command runs).
inputs() {
  [[ -n ${VERIFY_INPUTS_OF:-} ]] || return 0
  local g neg=''
  for g in "${VERIFY_KIT_IN[@]}" "$@"; do
    if [[ $g == --not ]]; then neg='!'; continue; fi
    printf '%s%s\n' "$neg" "$g"
  done
  return 1
}

# verify_item NAME SRC WORK: check NAME (one of VERIFY_ITEMS) through sub on the installed snapshot SRC (a checkout's
# root, dependencies installed by snapshot_deps), its scratch under WORK (desktop/, local/), the browser test results
# under VERIFY_OUT/test-results.
# shellcheck disable=SC2016  # launcher-test's bash -c works out its own concurrency (6 on 8 CPUs or more, else 1)
verify_item() {
  local name=$1 src=$2 work=$3
  local apps=$src/apps client=$src/apps/client
  # The Chromium checks run in a network namespace with only lo: Docker starting and stopping containers on this host
  # changes its interfaces, and Chromium then fails requests in flight with ERR_NETWORK_CHANGED, loopback ones too
  # (dev.22). The local-HTTP ones run there too (their own headers ask for it).
  local -a netns=(unshare -n sh -c 'ip link set lo up && exec "$@"' netns)
  local -a pidns=(unshare -n -p -f --mount-proc sh -c 'ip link set lo up && exec "$@"' netns)   # the same, own pid namespace too
  case $name in
    # tsc over src/ and test/*.ts (tsconfig include): the unit and browser test files are its inputs, the .mjs smokes not
    typecheck) inputs "${CLIENT_TS[@]}" --not "${CLIENT_E2E[@]}" "${CLIENT_DESKTOP[@]}" "${CLIENT_LOCAL[@]}" "${WS_SERVICE_TESTS[@]}" &&
      sub typecheck "$client" npm run typecheck ;;
    test-unit) inputs "${CLIENT_IN[@]}" "${CLIENT_UNIT_READS[@]}" --not "${CLIENT_SPEC_FILES[@]}" "${CLIENT_E2E[@]}" "${CLIENT_DESKTOP[@]}" \
        "${CLIENT_LOCAL[@]}" "${WS_SERVICE_TESTS[@]}" "${WS_BOOT_TESTS[@]}" "${WS_LAUNCHER_TESTS[@]}" &&
      sub test-unit "$client" npm run test:unit ;;
    # VERIFY_BROWSER_WORKERS: the Playwright workers (CLIENT_BROWSER_WORKERS, the client's playwright.config.ts) when given
    test-browser) inputs "${CLIENT_IN[@]}" "${CLIENT_BROWSER_READS[@]}" "${GATE_NETNS[@]}" --not "${CLIENT_UNIT[@]}" "${CLIENT_E2E[@]}" \
        "${CLIENT_DESKTOP[@]}" "${CLIENT_LOCAL[@]}" "${WS_SERVICE_TESTS[@]}" &&
      sub test-browser "$client" "${netns[@]}" env CLIENT_FIXTURE_PORT=4490 \
        ${VERIFY_BROWSER_WORKERS:+"CLIENT_BROWSER_WORKERS=$VERIFY_BROWSER_WORKERS"} npm run test:browser -- --reporter=line \
        --output="$VERIFY_OUT/test-results" ;;
    # the e2e starts the host service from source with the repo's workflows (and the rest of apps/workstation it reads)
    test-e2e-workstation) inputs "${CLIENT_IN[@]}" 'apps/workstation/*' "${GATE_NETNS[@]}" --not "${CLIENT_UNIT[@]}" "${CLIENT_SPECS[@]}" \
        "${CLIENT_DESKTOP[@]}" "${CLIENT_LOCAL[@]}" "${WS_TESTS[@]}" &&
      sub test-e2e-workstation "$client" "${netns[@]}" npm run test:e2e:workstation ;;
    test-desktop) inputs "${CLIENT_IN[@]}" tools/release/lib/run-desktop-smoke.sh --not "${CLIENT_UNIT[@]}" "${CLIENT_SPECS[@]}" \
        "${CLIENT_E2E[@]}" "${CLIENT_LOCAL[@]}" "${WS_SERVICE_TESTS[@]}" &&
      sub test-desktop "$work" bash "$LIB/run-desktop-smoke.sh" source "$client" "$work/desktop" ;;
    # The two local Kiri smokes (client test:local): the Mac's own host start and its Bundle update against fixtures;
    # they listen on the fixed 127.0.0.1:30143 (a host listener there would fail them) and load it in Electron's Chromium.
    # run-desktop-smoke.sh copies apps/workstation for them (../workstation/kiri/start.mjs and its fixtures).
    # Also in their own pid namespace: the app tells its bundled Kiri daemon from another's by /bin/ps -A
    # (local-resources.ts), so a Kiri running on this machine (a polyforge host's own engine) would show as another's
    # and fail the limits steps; there ps sees only the smoke's stand-in daemons (rc.1).
    test-local) inputs "${CLIENT_IN[@]}" 'apps/workstation/*' tools/release/lib/run-desktop-smoke.sh --not "${CLIENT_UNIT[@]}" \
        "${CLIENT_SPECS[@]}" "${CLIENT_E2E[@]}" "${CLIENT_DESKTOP[@]}" "${WS_TESTS[@]}" &&
      sub test-local "$work" "${pidns[@]}" bash "$LIB/run-desktop-smoke.sh" source "$client" "$work/local" test:local ;;
    # The service runs its .ts files with Node 24's type stripping; its tsc (the root install's typescript and
    # @types/node) also rejects what stripping cannot run (erasableSyntaxOnly; dev.22 crashed on a parameter property).
    # Both import @polyforge/* and the client's src/ (shared contract, wire, migration copy); the tests read workflows/.
    service-typecheck) inputs 'apps/workstation/service/*' 'packages/*' 'apps/client/src/*' "${EXPORT_KIT[@]}" tsconfig.base.json &&
      sub service-typecheck "$apps/workstation/service" npm run typecheck ;;
    # the adapter tests replay the repo's recorded transcripts (test/fixtures/transcripts/)
    service-test) inputs 'apps/workstation/service/*' 'packages/*' 'apps/client/src/*' "${EXPORT_KIT[@]}" 'workflows/*' 'skills/*' \
        'test/fixtures/transcripts/*' &&
      sub service-test "$apps/workstation/service" npm test ;;
    # M (two-stage launcher): the image's stage 0 (boot/, with its power-loss matrix and the frozen vectors), stage 1
    # (launcher/test, two-stage with the real bootloader), the Mac start/export (kiri/), packaging (bundle/), the channel's
    # signer and downloader (channel/: envelope.mjs, segfetch.sh in dash and bash), the v0.2 migration (migrate-v02/),
    # the home page and install-mac.sh (site/).
    # bundle/ packages the service, launcher, pf (packages/), workflows/ and the skills: all of apps/workstation
    kiri-bundle-test) inputs 'apps/workstation/*' 'packages/*' 'workflows/*' 'skills/*' 'internal/bootloader/*' 'cmd/bootloader/*' go.mod go.sum \
        deploy/Dockerfile deploy/docker-compose.yml \
        "${GATE_STATION[@]}" "${GATE_NETNS[@]}" --not "${WS_SERVICE_TESTS[@]}" \
        "${WS_BOOT_TESTS[@]}" "${WS_LAUNCHER_TESTS[@]}" "${WS_CHANNEL_TESTS[@]}" "${WS_MIGRATE_TESTS[@]}" &&
      sub kiri-bundle-test "$apps" "${netns[@]}" bash -c 'node --test workstation/kiri/*.test.mjs workstation/bundle/*.test.mjs' ;;
    boot-test) inputs 'apps/workstation/boot/*' 'apps/workstation/channel/*' 'apps/workstation/launcher/*' \
        'internal/bootloader/*' 'cmd/bootloader/*' go.mod go.sum "${GATE_STATION[@]}" \
        --not "${WS_LAUNCHER_TESTS[@]}" "${WS_CHANNEL_TESTS[@]}" &&
      sub boot-test "$apps" bash -c 'node --test workstation/boot/*.test.mjs workstation/boot/test/vectors/*.test.mjs' ;;
    # the launcher's tests also start the image's engine gate (hub-run), put the bundle's station placeholder in a
    # fake release (fixtures) and keep the machine's own host out (test-host.mjs)
    launcher-test) inputs 'apps/workstation/launcher/*' 'apps/workstation/boot/*' 'apps/workstation/channel/*' \
        "${WS_LAUNCHER_READS[@]}" "${GATE_STATION[@]}" \
        --not "${WS_BOOT_TESTS[@]}" "${WS_CHANNEL_TESTS[@]}" &&
      sub launcher-test "$apps" bash -c 'node --test --test-concurrency=$(( $(getconf _NPROCESSORS_ONLN) < 8 ? 1 : 6 )) workstation/launcher/test/*.test.mjs' ;;
    channel-test) inputs 'apps/workstation/channel/*' "${GATE_STATION[@]}" "${GATE_NETNS[@]}" &&
      sub channel-test "$apps" "${netns[@]}" bash -c 'node --test workstation/channel/envelope.test.mjs && workstation/channel/test/run-tests.sh' ;;
    # migrate's harness test imports the host's session import (service TS): the workspace packages run from source.
    # Inputs: migrate-v02/, the service modules it reaches and their @polyforge/* (packages/), the client's src/ it imports.
    migrate-test) inputs 'apps/workstation/migrate-v02/*' 'apps/workstation/service/*' 'apps/client/src/*' 'packages/*' \
        "${GATE_STATION[@]}" "${GATE_NETNS[@]}" \
        --not "${WS_SERVICE_TESTS[@]}" &&
      sub migrate-test "$apps" "${netns[@]}" bash -c 'node --conditions=source --test --test-timeout=120000 workstation/migrate-v02/test/*.test.mjs' ;;
    # build.mjs inlines channel/segfetch.sh and verifies with channel/envelope.mjs; its test reads the brand master (the
    # page accent), docs/ headings the page links to, and the VM stage and Caddy site-publishing rules; build.mjs also
    # publishes the export skill it builds from the migrate-v02 directory.
    site-test) inputs 'apps/site/*' 'apps/workstation/channel/*' 'apps/workstation/migrate-v02/*' 'apps/brand/*' 'docs/*' \
        tools/release/vm/lib/stage.mjs tools/release/vm/files/Caddyfile.tmpl "${GATE_STATION[@]}" "${GATE_NETNS[@]}" \
        --not "${WS_CHANNEL_TESTS[@]}" "${WS_MIGRATE_TESTS[@]}" &&
      sub site-test "$apps" "${netns[@]}" bash -c 'node --test site/test/build.test.mjs && site/test/install-mac.test.sh' ;;
    *) echo "未知的核心验证子项：$name（${VERIFY_ITEMS[*]}）" >&2; return 2 ;;
  esac
}

# verify_inputs NAME: NAME's input globs, one per line (!GLOB: taken out); exit 2 for an unknown check.
verify_inputs() {
  local IFS=' '
  [[ " ${VERIFY_ITEMS[*]} " == *" $1 "* ]] || { echo "未知的核心验证子项：$1" >&2; return 2; }
  VERIFY_INPUTS_OF=1 verify_item "$1" /nonexistent /nonexistent
  return 0
}

# verify_hits FILE: the checks FILE is an input of, space-separated; "-" when it is none's and in VERIFY_NOT_INPUTS;
# "?" when neither (it cannot be judged). The globs are read once per shell (VERIFY_GLOBS); a check whose globs cannot
# be read (verify_inputs fails or prints nothing: it always prints VERIFY_KIT_IN) is in VERIFY_GLOBS_BAD, and then no
# file can be judged ("?"): a check with no globs would never be hit, and would be reused on any change.
declare -A VERIFY_GLOBS=()
VERIFY_GLOBS_BAD=''
verify_globs_load() {
  local name globs
  if (( ${#VERIFY_GLOBS[@]} == 0 )); then
    for name in "${VERIFY_ITEMS[@]}"; do
      if globs=$(verify_inputs "$name") && [[ -n $globs ]]; then VERIFY_GLOBS[$name]=$globs
      else VERIFY_GLOBS[$name]='' VERIFY_GLOBS_BAD+=" $name"; fi
    done
  fi
}
# shellcheck disable=SC2053  # the right-hand sides are the globs: matched, on purpose
verify_hits() {
  local f=$1 name g hits='' inc ex
  local - IFS=$'\n'
  set -f   # the globs are patterns here ([[ == ]]), never expanded against the file system
  verify_globs_load
  [[ -z $VERIFY_GLOBS_BAD ]] || { echo '?'; return 0; }
  for name in "${VERIFY_ITEMS[@]}"; do
    inc=0 ex=0
    for g in ${VERIFY_GLOBS[$name]}; do
      if [[ $g == '!'* ]]; then [[ $f == ${g#!} ]] && ex=1; else [[ $f == $g ]] && inc=1; fi
    done
    (( inc && !ex )) && hits+=" $name"
  done
  if [[ -n $hits ]]; then printf '%s\n' "${hits# }"; return 0; fi
  for g in "${VERIFY_NOT_INPUTS[@]}"; do [[ $f == $g ]] && { echo -; return 0; }; done
  echo '?'
}

# verify_diff_hits REPO A B: the checks some file of `git diff --no-renames --name-only A B` in REPO is an input of (a
# move counts both its paths), on one line, each name between spaces; or "?FILE" for the first changed file that cannot
# be judged (verify_hits "?"; an unreadable diff is "?unreadable diff", unreadable inputs "?(the inputs of NAME …)").
# Reader: verify_plan; it takes an answer that is neither (empty: this failed) as "?" too.
verify_diff_hits() {
  local f hit hits=' '
  verify_globs_load   # once here: each verify_hits below runs in a subshell
  [[ -z $VERIFY_GLOBS_BAD ]] || { printf '?(the inputs of%s cannot be read)\n' "$VERIFY_GLOBS_BAD"; return 0; }
  while IFS= read -r f; do
    [[ -n $f ]] || continue
    hit=$(verify_hits "$f")
    case $hit in -) ;; '?') printf '?%s\n' "$f"; return 0 ;; *) hits+="$hit " ;; esac
  done < <(git -C "$1" diff --no-renames --name-only "$2" "$3" 2> /dev/null || echo '?unreadable diff')
  printf '%s\n' "$hits"
}

# env_differs RECORDED NOW: the first env.* line the two fingerprints disagree on, as "key 记录的值 ≠ 现在的值"
# ("（没有）" for a line one side lacks: a record from before the environment was part of the fingerprint).
env_differs() {
  local k
  for k in $( { grep -o '^env\.[^'$'\t'']*' <<< "$1"; grep -o '^env\.[^'$'\t'']*' <<< "$2"; } | awk '!seen[$0]++'); do
    local a b
    a=$(awk -F '\t' -v k="$k" '$1 == k { print $2; f = 1 } END { if (!f) print "（没有）" }' <<< "$1")
    b=$(awk -F '\t' -v k="$k" '$1 == k { print $2; f = 1 } END { if (!f) print "（没有）" }' <<< "$2")
    [[ $a == "$b" ]] || { printf '%s %s ≠ %s\n' "$k" "$a" "$b"; return 0; }
  done
  echo '环境行的顺序不同'
}

# verify_plan COMMIT SRC OUT: per check, whether it is reused or runs (owner 12-05). A check reuses the result of an
# earlier gate record of commit A (GATE_RECORDS/*.txt, newest `recorded` first) when all three hold: A's toolchain
# and environment lines are SRC's (lib/toolchain-fingerprint.sh: a record made under another umask, user, HOME,
# engine or tool path is reused for nothing), its exit code in A is 0, and no file of `git diff --no-renames
# --name-only A COMMIT` (in REPO; a move counts both its paths) is one of its inputs. A record whose diff has a file that cannot be judged (verify_hits "?") is
# used for nothing; VERIFY_REUSE=0 reuses nothing (the gates' GATE_REUSE is theirs: never read here). OUT: one line per check, "name<TAB>reuse<TAB>record<TAB>A" or
# "name<TAB>run<TAB>why".
verify_plan() {
  local commit=$1 src=$2 out=$3 tool rec a name hits rc have diff
  local -A from=() why=()
  tool=$(bash "$LIB/toolchain-fingerprint.sh" "$src")
  if [[ ${VERIFY_REUSE:-1} == 0 ]]; then
    for name in "${VERIFY_ITEMS[@]}"; do why[$name]='VERIFY_REUSE=0'; done
  else
    while IFS=$'\t' read -r _ rec; do
      a=$(sed -n 's/^commit\t//p' "$rec")
      [[ $a =~ ^[0-9a-f]{40}$ ]] || continue
      have=$(grep -E '^(lock|node|npm|go|playwright|env\.[^'$'\t'']*)'$'\t' "$rec")
      if [[ $have != "$tool" ]]; then
        if [[ $(grep -v '^env\.' <<< "$have") != "$(grep -v '^env\.' <<< "$tool")" ]]; then
          for name in "${VERIFY_ITEMS[@]}"; do : "${why[$name]:=${a:0:12} 的工具链不同}"; done
        else
          diff=$(env_differs "$have" "$tool")
          for name in "${VERIFY_ITEMS[@]}"; do : "${why[$name]:=${a:0:12} 的环境不同：$diff}"; done
        fi
        continue
      fi
      git -C "$REPO" cat-file -e "$a^{commit}" 2> /dev/null || continue
      hits=$(verify_diff_hits "$REPO" "$a" "$commit") && [[ $hits == [' ?']* ]] || hits='?(no answer from verify_diff_hits)'
      if [[ $hits == '?'* ]]; then
        for name in "${VERIFY_ITEMS[@]}"; do : "${why[$name]:=相对 ${a:0:12} 改了判断不了的 ${hits#?}}"; done
        continue
      fi
      for name in "${VERIFY_ITEMS[@]}"; do
        [[ -z ${from[$name]:-} ]] || continue
        rc=$(gate_record_rc "$rec" "$name")
        if [[ $rc != 0 ]]; then : "${why[$name]:=在 ${a:0:12} 的退出码是 ${rc:-缺或重复}}"; continue; fi
        if [[ $hits == *" $name "* ]]; then : "${why[$name]:=相对 ${a:0:12} 改了它的输入}"; continue; fi
        from[$name]=$rec
      done
    done < <(for rec in "$GATE_RECORDS"/*.txt; do
               [[ -f $rec ]] && printf '%s\t%s\n' "$(sed -n 's/^recorded\t//p' "$rec")" "$rec"
             done | LC_ALL=C sort -r)
  fi
  : > "$out"
  for name in "${VERIFY_ITEMS[@]}"; do
    if [[ -n ${from[$name]:-} ]]; then
      printf '%s\treuse\t%s\t%s\n' "$name" "${from[$name]}" "$(sed -n 's/^commit\t//p' "${from[$name]}")" >> "$out"
    else
      printf '%s\trun\t%s\n' "$name" "${why[$name]:-没有门禁记录}" >> "$out"
    fi
  done
}

# verify_plan_apply PLAN: the reused checks' lines into VERIFY_OUT/exit-codes.tsv (from = the record), one 「复用自」 line
# each on stdout; prints nothing else. The names to run are left in VERIFY_TO_RUN.
verify_plan_apply() {
  local name what rec a
  VERIFY_TO_RUN=()
  while IFS=$'\t' read -r name what rec a; do
    if [[ $what == reuse ]]; then
      awk -F '\t' -v s="$name" -v g="$GATE_VERIFY_GROUP" -v rec="$rec" '$1 == "item" && $2 == g "." s { printf "%s\t%s\t-\t-\t%s\t%s\n", s, $3, $4, rec }' "$rec" \
        >> "$VERIFY_OUT/exit-codes.tsv"
      printf '%-22s 0（复用自 %s，记录 %s）\n' "$name" "${a:0:12}" "$rec"
    else
      VERIFY_TO_RUN+=("$name")
      printf '%-22s 要跑：%s\n' "$name" "$rec"
    fi
  done < "$1"
}

# ---------------------------------------------------------------- lanes
# The lanes verify_items_run runs side by side, each one's checks one after another in this order: Playwright, the two
# longest station checks each alone, the other station checks, and every check not named here in the last lane.
VERIFY_LANES=(test-browser launcher-test channel-test 'kiri-bundle-test boot-test migrate-test site-test')

# verify_items_run SRC WORK NAME...: the named checks, in the lanes of VERIFY_LANES at once, under one hold of the
# heavy lock for them all. They share nothing: the browser lane is in a network namespace of its own (its fixture port
# 4490, the specs' servers), writes VERIFY_OUT/test-results and the client's .cache/browser-fixture-4490*; the station
# checks serve HTTP in namespaces of their own or on ports the system picks, every temporary directory a mkdtemp
# (tools/test-station.sh runs the same commands at once); test-desktop and test-local build copies of the client under
# WORK; the e2e's build:web writes its own directory; Xvfb (desktop, local) picks a free display. Serial instead when
# VERIFY_PARALLEL=0, when only one lane has checks, or when the 1-minute load average is above
# VERIFY_PARALLEL_MAX_LOAD (default 3/4 of the CPUs) still after up to 2 minutes of waiting for it to drop (the load a
# gate's previous group leaves decays within that; a machine busy with other work stays above it). The browser lane's Playwright workers: VERIFY_BROWSER_WORKERS
# (default 4 beside the other lanes).
verify_items_run() {
  local src=$1 work=$2 name load max lock lane picked
  shift 2
  local -a lanes=() rest=() pids=()
  for lane in "${VERIFY_LANES[@]}"; do
    picked=''
    for name; do [[ " $lane " == *" $name "* ]] && picked+=" $name"; done
    [[ -z $picked ]] || lanes+=("${picked# }")
  done
  for name; do [[ " ${VERIFY_LANES[*]} " == *" $name "* ]] || rest+=("$name"); done
  (( ! ${#rest[@]} )) || lanes+=("${rest[*]}")
  max=${VERIFY_PARALLEL_MAX_LOAD:-$(( $(nproc) * 3 / 4 ))}
  load=$(cut -d ' ' -f1 /proc/loadavg)
  if (( ${#lanes[@]} > 1 )) && [[ ${VERIFY_PARALLEL:-1} != 0 ]] && ! dry; then
    local until=$((SECONDS + 120))
    while (( SECONDS < until )) && ! awk -v l="$load" -v m="$max" 'BEGIN { exit !(l <= m) }'; do
      sleep 5
      load=$(cut -d ' ' -f1 /proc/loadavg)
    done
  fi
  if (( ${#lanes[@]} < 2 )) || [[ ${VERIFY_PARALLEL:-1} == 0 ]] || ! awk -v l="$load" -v m="$max" 'BEGIN { exit !(l <= m) }'; then
    note "串行跑 $*（分路并行要两路以上有项、VERIFY_PARALLEL≠0、负载 ≤ $max）"
    dry || say "核心验证串行：$*（负载 $load，并行上限 $max$( [[ ${VERIFY_PARALLEL:-1} == 0 ]] && printf '，VERIFY_PARALLEL=0')）"
    for name; do verify_item "$name" "$src" "$work"; done
    return 0
  fi
  local shown
  shown=$(printf '%s | ' "${lanes[@]}")
  shown=${shown% | }
  shown=${shown/test-browser/test-browser（Playwright workers ${VERIFY_BROWSER_WORKERS:-4}）}
  if dry; then
    note "${#lanes[@]} 路并行（负载 $load ≤ $max），一次拿重任务锁 $HEAVY_LOCK：$shown"
    for lane in "${lanes[@]}"; do
      for name in $lane; do VERIFY_LOCK_HELD=1 VERIFY_BROWSER_WORKERS=${VERIFY_BROWSER_WORKERS:-4} verify_item "$name" "$src" "$work"; done
    done
    return 0
  fi
  say "核心验证 ${#lanes[@]} 路并行（负载 $load ≤ $max）：$shown"
  exec {lock}>> "$HEAVY_LOCK"
  flock "$lock"
  for lane in "${lanes[@]}"; do
    ( for name in $lane; do VERIFY_LOCK_HELD=1 VERIFY_BROWSER_WORKERS=${VERIFY_BROWSER_WORKERS:-4} verify_item "$name" "$src" "$work"; done ) &
    pids+=($!)
  done
  wait "${pids[@]}"
  exec {lock}>&-
  return 0
}
