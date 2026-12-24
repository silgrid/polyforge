#!/bin/sh
# e2e-parallel.sh — run the ./test acceptance package with one process per
# top-level test, E2E_JOBS processes at a time.
#
# Every test gets a fresh run of the compiled test binary: its own TestMain
# HOME, its own bin dir and its own process sweep (test/proc_hygiene_test.go),
# so the package's serial assumptions (no t.Parallel, process-wide env and
# goroutine counts) hold inside each process. The binaries — the TS pf
# bundled from apps/pf (it needs the root `npm ci`), aihub from
# ./cmd/aihub, fakepi from ./test/fakepi — are built once and handed in
# through PFV1_PREBUILT_BINS (test/v1_harness_test.go); the station under
# test is this tree's TS station unless ENGINE_UNDER_TEST names another
# (test/engine_host_test.go). Tests start
# slowest-first by the durations kept in
# $XDG_CACHE_HOME/polyforge/e2e-durations (tests it does not know go first);
# every run, narrowed or not, merges the durations it measured into it and
# drops the names the package does not have.
#
#   E2E_JOBS   concurrent test processes (default: three quarters of the CPU
#              count, at least 1, at most 24)
#   E2E_RUN    a Go regexp (RE2, matched by the test binary's -test.list)
#              over top-level test names (default: all)
#   E2E_TAGS   go build tags of the test binary (default: none)
#   E2E_LOGS   a directory that keeps every test's -v log and the verdict
#              table (times: name, seconds, PASS|FAIL|SKIP) after the run
#              (default: none — the work dir and its logs are removed);
#              a red test's log is there before its FAIL line, for a caller
#              that stops the run
#   E2E_SKIP   an EXTENDED regexp (grep -E, not RE2) over top-level test
#              names not to run (default: none), e.g. '^(TestA|TestB)$' — how
#              a verification run excludes the failures it proved
#              pre-existing; the trailer counts them as excluded and a
#              complete run still reports every listed test (ran + excluded
#              = listed); an invalid one is refused before anything builds
#
# A test fails when its process exits non-zero or prints no top-level
# PASS/SKIP verdict (-test.paniconexit0 keeps go test's guard against a
# stray os.Exit(0)); its full -v output is printed and the exit status is 1.
# `go test ./test/ -timeout 20m` still runs the package serially.
set -eu

if [ -n "${E2E_SKIP:-}" ]; then
	rc=0
	printf '' | grep -E -- "$E2E_SKIP" >/dev/null 2>&1 || rc=$?
	if [ "$rc" -eq 2 ]; then
		echo "e2e-parallel: E2E_SKIP is not a valid extended regexp (grep -E): $E2E_SKIP" >&2
		exit 2
	fi
fi

root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/pf-e2e-XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT TERM
cd "$root"

cpus=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)
jobs=$((cpus * 3 / 4))
[ "$jobs" -ge 1 ] || jobs=1
[ "$jobs" -le 24 ] || jobs=24
jobs=${E2E_JOBS:-$jobs}
cache=${XDG_CACHE_HOME:-${HOME:-$work}/.cache}/polyforge/e2e-durations

export GOWORK=off
tags=${E2E_TAGS-}
go test -c ${tags:+-tags "$tags"} -o "$work/e2e.test" ./test
# the binaries a switch names (PF_UNDER_TEST, FAKEPI_BIN) are not built;
# the harness links the given ones over these (test/engine_host_test.go)
pkgs="./cmd/aihub"
[ -n "${FAKEPI_BIN:-}" ] || pkgs="$pkgs ./test/fakepi"
mkdir -p "$work/bin"
go build -o "$work/bin/" $pkgs
if [ -z "${PF_UNDER_TEST:-}" ]; then
	if [ ! -d node_modules/esbuild ]; then
		echo "e2e-parallel: the TS pf is bundled from apps/pf and needs the root workspaces' dependencies: run \`npm ci\` at $root first" >&2
		exit 2
	fi
	env -u NODE_ENV node apps/pf/scripts/build.mjs --outfile "$work/bin/pf" --shebang "$(command -v node)" >/dev/null
fi
mkdir -p "$work/logs"
: >"$work/rc"

(cd test && "$work/e2e.test" -test.list "${E2E_RUN:-.}") | grep '^Test' >"$work/listed" || true
if [ -n "${E2E_SKIP:-}" ]; then
	grep -Ev -- "$E2E_SKIP" "$work/listed" >"$work/names" || true
else
	cp "$work/listed" "$work/names"
fi
listed=$(wc -l <"$work/listed" | tr -d ' ')
excluded=$((listed - $(wc -l <"$work/names" | tr -d ' ')))
excl_note=""
[ "$excluded" -eq 0 ] || excl_note=", $excluded excluded by E2E_SKIP"
known=$cache
[ -f "$known" ] || known=/dev/null
awk -v known="$known" 'FILENAME == known { d[$1] = $2; next } { print ($1 in d ? d[$1] : 1e9), $1 }' "$known" "$work/names" |
	sort -k1,1nr | cut -d' ' -f2 >"$work/queue"
total=$(wc -l <"$work/queue" | tr -d ' ')
if [ "$total" -eq 0 ]; then
	echo "e2e-parallel: no test matches E2E_RUN=${E2E_RUN:-.} (E2E_SKIP=${E2E_SKIP:-})" >&2
	exit 1
fi

start=$(date +%s)
E2E_WORK=$work PFV1_PREBUILT_BINS=$work/bin xargs -P "$jobs" -n 1 sh -c '
	cd test
	if "$E2E_WORK/e2e.test" -test.run "^$1\$" -test.v -test.paniconexit0 -test.timeout 10m >"$E2E_WORK/logs/$1.log" 2>&1; then
		echo "$1 0" >>"$E2E_WORK/rc"
	else
		echo "$1 $?" >>"$E2E_WORK/rc"
		[ -z "${E2E_LOGS:-}" ] || { mkdir -p "$E2E_LOGS" && cp "$E2E_WORK/logs/$1.log" "$E2E_LOGS/"; }
		echo "FAIL $1"
	fi
' _ <"$work/queue"
wall=$(($(date +%s) - start))

# top-level verdict lines only ("--- PASS: TestX (1.23s)"; subtests are indented)
cat "$work"/logs/*.log 2>/dev/null |
	sed -En 's/^--- (PASS|FAIL|SKIP): (Test[^ ]*) \(([0-9.]*)s\)$/\2 \3 \1/p' >"$work/times"
# failed: a non-zero exit, or exit 0 without a PASS/SKIP verdict line
failed=$(awk -v times="$work/times" 'FILENAME == times { if ($3 != "FAIL") ok[$1] = 1; next } $2 != 0 || !($1 in ok) { print $1 }' "$work/times" "$work/rc")
skipped=$(awk '$3 == "SKIP"' "$work/times" | wc -l | tr -d ' ')
ran=$(wc -l <"$work/rc" | tr -d ' ')

if [ -n "${E2E_RUN:-}" ]; then
	(cd test && "$work/e2e.test" -test.list .) | grep '^Test' >"$work/all" || true
else
	cp "$work/listed" "$work/all"
fi
{
	mkdir -p "$(dirname "$cache")" &&
		awk -v times="$work/times" -v known="$known" '
			FILENAME == times { d[$1] = $2; next }
			FILENAME == known { if (!($1 in d)) d[$1] = $2; next }
			$1 in d { print $1, d[$1] }' "$work/times" "$known" "$work/all" >"$cache.$$" &&
		mv "$cache.$$" "$cache"
} || true

if [ -n "${E2E_LOGS:-}" ]; then
	mkdir -p "$E2E_LOGS" && cp "$work"/logs/*.log "$work/times" "$E2E_LOGS"/ 2>/dev/null || true
fi

echo "slowest:"
sort -k2,2nr "$work/times" | head -5 | awk '{ printf "  %7.1fs  %s\n", $2, $1 }'
if [ -n "$failed" ] || [ "$ran" -ne "$total" ]; then
	for name in $failed; do
		echo "=== output of $name"
		cat "$work/logs/$name.log"
	done
	# ran/listed: a complete run has ran + excluded = listed
	echo "FAIL	e2e	$ran/$listed tests ran$excl_note, failed: $(echo "$failed" | tr '\n' ' ')	${wall}s (E2E_JOBS=$jobs)"
	exit 1
fi
echo "ok	e2e	$total tests ($skipped skipped$excl_note)	${wall}s (E2E_JOBS=$jobs)"
