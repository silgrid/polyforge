# shellcheck shell=bash
# The core verification's checks, defined once: the verify step runs them on the frozen commit, the local gate's G8 on an archive
# of HEAD, and a gate record's results are reused. Definitions only; the commands call common.sh's runners.

# sub NAME DIR CMD...: CMD in DIR under the heavy lock (VERIFY_LOCK_HELD=1: verify_items_run already holds it), its output in
# VERIFY_OUT/NAME.log, never a pipe; appends "name rc began ended log run" to VERIFY_OUT/exit-codes.tsv.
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

# In the order verify runs and reports them.
VERIFY_ITEMS=(typecheck test-unit test-browser test-e2e-workstation test-desktop service-typecheck service-test
  bundle-test segfetch-test site-test)

# A check's result holds for its inputs: globs relative to the repository root (* spans /); after --not, paths taken out again, only
# another check's own test files. The client's *.spec.ts stay test-unit's inputs, its tests read them. Every check also has:
VERIFY_KIT_IN=(tools/release/lib/verify-items.sh tools/release/lib/common.sh tools/release/lib/aihub-build.sh package.json package-lock.json)
# the client, what it builds and imports, and what its fixtures and e2e read
CLIENT_TS=('apps/desktop/*' 'packages/*' 'apps/pf/*' 'apps/station/*' 'apps/hostop/state/*' tsconfig.base.json)
CLIENT_IN=("${CLIENT_TS[@]}" 'workflows/*' 'skills/*')
# the client's test files by the check that runs them; unit tests also read the specs' text and the Playwright config, so test-unit
# takes none of CLIENT_SPECS out
CLIENT_UNIT=('apps/desktop/test/*.test.ts')
CLIENT_SPECS=('apps/desktop/test/*.spec.ts' apps/desktop/playwright.config.ts)
CLIENT_E2E=(apps/desktop/test/workstation-e2e.mjs)
CLIENT_DESKTOP=(apps/desktop/test/desktop-smoke.mjs)
# what the client's tests read outside apps/desktop; tools/release/test/inputs-reach.mjs keeps these lists whole
CLIENT_UNIT_READS=('apps/brand/*' conformance/tables/candidate-vectors.json apps/android/app/src/main/res/values/ic_launcher.xml apps/site/src/favicon.svg
  'apps/hostop/*' tools/dev-build.sh tools/unit-env.mjs)
CLIENT_BROWSER_READS=(test/ts/github-fixture.mts 'apps/brand/*' apps/android/app/src/main/kotlin/dev/polyforge/android/ShellPolicy.kt
  'apps/hostop/*' tools/third-party.mjs)
WS_SERVICE_TESTS=('apps/station/test/*.test.ts')
WS_BUNDLE_TESTS=('apps/station/bundle/*.test.mjs')
WS_TESTS=("${WS_SERVICE_TESTS[@]}" "${WS_BUNDLE_TESTS[@]}")
SITE_SEGFETCH_TESTS=(apps/site/test/segfetch.test.sh)
# Runners some checks share with `npm run test:station` and the netns runs.
GATE_STATION=(tools/test-station.sh)
GATE_NETNS=(tools/netns-run.sh)
# Paths no check reads (README 「按项复用」 has the evidence) but for those the inputs above name: an input wins. A changed path that
# is neither an input nor here cannot be judged, and then every check runs.
VERIFY_NOT_INPUTS=('docs/*' 'test/*' 'internal/*' 'cmd/*' go.mod go.sum Makefile 'conformance/*' 'deploy/*'
  '.github/*' '.polyforge/*' 'tools/*' 'apps/android/*' 'apps/brand/*' apps/TESTING-real-devices.md
  apps/.gitignore AGENTS.md CLAUDE.md README.md LICENSE NOTICE .gitignore .nvmrc)

# Under VERIFY_INPUTS_OF (verify_inputs) prints the globs (excluded ones as !GLOB) and the kit's and returns 1, so that the command
# is not run; otherwise nothing.
inputs() {
  [[ -n ${VERIFY_INPUTS_OF:-} ]] || return 0
  local g neg=''
  for g in "${VERIFY_KIT_IN[@]}" "$@"; do
    if [[ $g == --not ]]; then neg='!'; continue; fi
    printf '%s%s\n' "$neg" "$g"
  done
  return 1
}

# Docker starting and stopping containers changes the host's interfaces, and Chromium then fails requests in flight with
# ERR_NETWORK_CHANGED, loopback ones too: the Chromium and local-HTTP checks run with only lo.
VERIFY_NETNS=(unshare -n sh -c 'ip link set lo up && exec "$@"' netns)

# On the installed snapshot SRC, scratch under WORK.
verify_item() {
  local name=$1 src=$2 work=$3
  local apps=$src/apps client=$src/apps/desktop
  case $name in
    # tsc covers src/ and test/*.ts, so the test files are its inputs and the .mjs smokes are not
    typecheck) inputs "${CLIENT_TS[@]}" test/ts/github-fixture.mts --not "${CLIENT_E2E[@]}" "${CLIENT_DESKTOP[@]}" "${WS_SERVICE_TESTS[@]}" &&
      sub typecheck "$client" npm run typecheck ;;
    test-unit) inputs "${CLIENT_IN[@]}" "${CLIENT_UNIT_READS[@]}" --not "${CLIENT_E2E[@]}" "${CLIENT_DESKTOP[@]}" \
        "${WS_SERVICE_TESTS[@]}" &&
      sub test-unit "$client" npm run test:unit ;;
    test-browser) inputs "${CLIENT_IN[@]}" "${CLIENT_BROWSER_READS[@]}" "${GATE_NETNS[@]}" --not "${CLIENT_UNIT[@]}" "${CLIENT_E2E[@]}" \
        "${CLIENT_DESKTOP[@]}" "${WS_SERVICE_TESTS[@]}" &&
      sub test-browser "$client" "${VERIFY_NETNS[@]}" env CLIENT_FIXTURE_PORT=4490 \
        ${VERIFY_BROWSER_WORKERS:+"CLIENT_BROWSER_WORKERS=$VERIFY_BROWSER_WORKERS"} npm run test:browser -- --reporter=line \
        --output="$VERIFY_OUT/test-results" ;;
    # the e2e starts the host service from source
    test-e2e-workstation) inputs "${CLIENT_IN[@]}" 'apps/station/*' "${GATE_NETNS[@]}" --not "${CLIENT_UNIT[@]}" "${CLIENT_SPECS[@]}" \
        "${CLIENT_DESKTOP[@]}" "${WS_TESTS[@]}" &&
      sub test-e2e-workstation "$client" "${VERIFY_NETNS[@]}" npm run test:e2e:workstation ;;
    test-desktop) inputs "${CLIENT_IN[@]}" tools/release/lib/run-desktop-smoke.sh --not "${CLIENT_UNIT[@]}" "${CLIENT_SPECS[@]}" \
        "${CLIENT_E2E[@]}" "${WS_SERVICE_TESTS[@]}" &&
      sub test-desktop "$work" bash "$LIB/run-desktop-smoke.sh" source "$client" "$work/desktop" ;;
    # Node runs the service's .ts files by type stripping; its tsc also rejects what stripping cannot run (erasableSyntaxOnly).
    service-typecheck) inputs test/fixtures/teardown.ts test/fixtures/project-settings.ts test/fixtures/update-channel.ts test/fixtures/agy-package.ts test/fixtures/claude-accounts.mts test/fixtures/agy-accounts.mts test/ts/hub.mts test/ts/path.mts 'apps/station/*' 'packages/*' 'apps/pf/*' 'apps/desktop/src/*' tsconfig.base.json &&
      sub service-typecheck "$apps/station" npm run typecheck ;;
    # claude-accounts.mts and agy-accounts.mts each start their -cli.mjs
    service-test) inputs test/fixtures/teardown.ts test/fixtures/project-settings.ts test/fixtures/update-channel.ts test/fixtures/agy-package.ts test/fixtures/claude-accounts.mts test/fixtures/claude-accounts-cli.mjs \
        test/fixtures/agy-accounts.mts test/fixtures/agy-accounts-cli.mjs 'apps/station/*' 'packages/*' 'apps/pf/*' 'apps/desktop/src/*' 'workflows/*' 'skills/*' \
        test/ts/hub.mts test/ts/path.mts 'test/fixtures/transcripts/*' 'test/fixtures/butler/*' conformance/tables/candidate-vectors.json tools/unit-env.mjs &&
      sub service-test "$apps/station" npm test ;;
    # bundle/ packages the service, pf, workflows/ and the skills
    bundle-test) inputs test/fixtures/teardown.ts 'apps/station/bundle/*' 'apps/station/*' 'packages/*' 'apps/pf/*' tools/third-party.mjs 'workflows/*' 'skills/*' \
        deploy/Dockerfile deploy/docker-compose.yml \
        "${GATE_STATION[@]}" "${GATE_NETNS[@]}" --not "${WS_SERVICE_TESTS[@]}" &&
      sub bundle-test "$apps" "${VERIFY_NETNS[@]}" bash -c 'node --test station/bundle/*.test.mjs' ;;
    segfetch-test) inputs apps/site/segfetch.sh "${SITE_SEGFETCH_TESTS[@]}" apps/site/test/test-server.mjs "${GATE_STATION[@]}" \
        "${GATE_NETNS[@]}" &&
      sub segfetch-test "$apps" "${VERIFY_NETNS[@]}" bash -c 'site/test/segfetch.test.sh' ;;
    # The page inlines site/segfetch.sh, verifies with the release kit's envelope.mjs and links docs/ headings; smoke.mjs opens the
    # built pages under the CSP of the VM's Caddyfile.
    site-test) inputs 'apps/site/*' tools/release/lib/envelope.mjs 'packages/contract/src/*' conformance/tables/release-versions.json \
        apps/desktop/package.json 'apps/brand/*' 'docs/*' \
        tools/release/vm/files/Caddyfile.tmpl "${GATE_STATION[@]}" "${GATE_NETNS[@]}" \
        --not "${SITE_SEGFETCH_TESTS[@]}" &&
      sub site-test "$apps" "${VERIFY_NETNS[@]}" bash -c 'node --test site/test/build.test.mjs && site/test/install-mac.test.sh && SITE_CADDYFILE=../tools/release/vm/files/Caddyfile.tmpl node site/test/smoke.mjs' ;;
    *) echo "未知的核心验证子项：$name（${VERIFY_ITEMS[*]}）" >&2; return 2 ;;
  esac
}

# NAME's input globs, one per line (!GLOB: taken out); exit 2 for an unknown check.
verify_inputs() {
  local IFS=' '
  [[ " ${VERIFY_ITEMS[*]} " == *" $1 "* ]] || { echo "未知的核心验证子项：$1" >&2; return 2; }
  VERIFY_INPUTS_OF=1 verify_item "$1" /nonexistent /nonexistent
  return 0
}

# The checks FILE is an input of; "-" when it is none's and in VERIFY_NOT_INPUTS; "?" when neither. When any check's globs cannot be
# read every file is "?": a check with no globs would never be hit, and would be reused on any change.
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

# The checks some file changed between A and B is an input of, each name between spaces; "?..." for the first one that cannot be
# judged, an unreadable diff included. --no-renames: a move counts both its paths. verify_plan takes any other answer as "?" too.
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

# The first env.* line the two fingerprints disagree on.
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

# A check reuses the newest gate record whose toolchain and environment lines are SRC's, where it ended 0 and was not flaky, and
# since whose commit none of its inputs changed. A record whose diff has a file that cannot be judged is used for nothing;
# VERIFY_REUSE=0 reuses nothing. OUT, per check: "name<TAB>reuse<TAB>record<TAB>commit" or "name<TAB>run<TAB>why".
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
        if grep -qE "^item\s$GATE_VERIFY_GROUP\.$name\s0\s.*\sflaky(\s|$)" "$rec"; then : "${why[$name]:=在 ${a:0:12} 是偶发}"; continue; fi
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

# The reused checks' lines go into VERIFY_OUT/exit-codes.tsv; the names to run are left in VERIFY_TO_RUN.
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

# Side by side, each lane's checks one after another; a check not named here runs in the last lane.
VERIFY_LANES=(test-browser segfetch-test 'bundle-test site-test')

# All lanes under one hold of the heavy lock. They share nothing: the browser lane has a network namespace of its own, the station
# checks serve HTTP in namespaces of their own or on ports the system picks, test-desktop builds a copy of the client under WORK, and
# Xvfb picks a free display. Serial when VERIFY_PARALLEL=0, or while the 1-minute load average stays above VERIFY_PARALLEL_MAX_LOAD
# (default 3/4 of the CPUs) for 2 minutes: the load an earlier gate group leaves decays within that.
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
  shown=${shown/test-browser/test-browser（Playwright workers ${VERIFY_BROWSER_WORKERS:-8}）}
  if dry; then
    note "${#lanes[@]} 路并行（负载 $load ≤ $max），一次拿重任务锁 $HEAVY_LOCK：$shown"
    for lane in "${lanes[@]}"; do
      for name in $lane; do VERIFY_LOCK_HELD=1 VERIFY_BROWSER_WORKERS=${VERIFY_BROWSER_WORKERS:-8} verify_item "$name" "$src" "$work"; done
    done
    return 0
  fi
  say "核心验证 ${#lanes[@]} 路并行（负载 $load ≤ $max）：$shown"
  exec {lock}>> "$HEAVY_LOCK"
  flock "$lock"
  for lane in "${lanes[@]}"; do
    ( for name in $lane; do VERIFY_LOCK_HELD=1 VERIFY_BROWSER_WORKERS=${VERIFY_BROWSER_WORKERS:-8} verify_item "$name" "$src" "$work"; done ) &
    pids+=($!)
  done
  wait "${pids[@]}"
  exec {lock}>&-
  return 0
}
