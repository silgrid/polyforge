#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2034 # check() evals its single-quoted assertion later
# Conformance tests for site/segfetch.sh against test-server.mjs (local HTTPS, self-signed).
# Network namespace only:
#   unshare -n sh -c 'ip link set lo up && exec "$@"' netns site/test/segfetch.test.sh
# SEGFETCH_TEST_SHELLS (default "dash bash") picks the shells segfetch.sh runs under (bash runs as --posix); a path
# to a wrapper works too, e.g. one that runs bash 3.2.57 (the macOS /bin/sh) in POSIX mode. With more than one shell,
# each shell's cases run at once in a run of their own (its own server, files and request log; no case depends on
# another shell's), and each run's output is printed whole, in the order given, when all have ended.
# Exit 0 when every case passes.
set -u
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
seg=$here/../segfetch.sh
[ -z "$(ip route show default 2>/dev/null)" ] || { echo 'run inside unshare -n (see header)' >&2; exit 2; }
read -r -a shells <<< "${SEGFETCH_TEST_SHELLS:-dash bash}"
if [ "${#shells[@]}" -gt 1 ]; then
  runs=$(mktemp -d) pids=()
  trap 'kill "${pids[@]}" 2>/dev/null; rm -rf "$runs"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  for i in "${!shells[@]}"; do SEGFETCH_TEST_SHELLS=${shells[$i]} "$0" > "$runs/$i.log" 2>&1 & pids+=($!); done
  rc=0
  for pid in "${pids[@]}"; do wait "$pid" || rc=1; done
  pids=()
  for i in "${!shells[@]}"; do cat "$runs/$i.log"; done
  exit "$rc"
fi
work=$(mktemp -d)
server_pid=
cleanup() { [ -n "$server_pid" ] && kill "$server_pid" 2>/dev/null; rm -rf "$work"; }
trap cleanup EXIT
pass=0 fail=0
ok() { pass=$((pass + 1)); printf '  ok   %s\n' "$1"; }
bad() { fail=$((fail + 1)); printf '  FAIL %s\n' "$1"; [ -f "$work/err" ] && sed 's/^/       | /' "$work/err" | tail -n 8; }
check() { if eval "$2"; then ok "$1"; else bad "$1 [$2]"; fi; }

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout "$work/key.pem" -out "$work/cert.pem" \
  -days 1 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 2>/dev/null || { echo 'openssl failed' >&2; exit 2; }
export CURL_CA_BUNDLE=$work/cert.pem
mkdir "$work/srv"
MiB=1048576
head -c $((20 * MiB + 12345)) /dev/urandom > "$work/srv/f20.bin"
head -c $((30 * MiB)) /dev/urandom > "$work/srv/f30.bin"
head -c $((1 * MiB + 7)) /dev/urandom > "$work/srv/f1.bin"
sha() { sha256sum "$1" | cut -d' ' -f1; }
size() { wc -c < "$1" | tr -d ' '; }
S20=$(size "$work/srv/f20.bin") H20=$(sha "$work/srv/f20.bin")
S30=$(size "$work/srv/f30.bin") H30=$(sha "$work/srv/f30.bin")
S1=$(size "$work/srv/f1.bin") H1=$(sha "$work/srv/f1.bin")
# $work/slow/wc waits 0.3 s first: on PATH it makes segfetch's file-size reads (sf_len) slow, as on a loaded host
mkdir "$work/slow"
printf '#!/bin/sh\nsleep 0.3\nexec %s "$@"\n' "$(command -v wc)" > "$work/slow/wc" && chmod +x "$work/slow/wc"
log=$work/requests.log
node "$here/test-server.mjs" --dir "$work/srv" --cert "$work/cert.pem" --key "$work/key.pem" --log "$log" > "$work/port" &
server_pid=$!
for _ in $(seq 50); do [ -s "$work/port" ] && break; sleep 0.1; done
port=$(cat "$work/port")
[ -n "$port" ] || { echo 'server did not start' >&2; exit 2; }
O=https://127.0.0.1:$port

# run SHELL [args...]: runs segfetch, sets rc, out (stdout), last (last stderr line). Fresh log per run.
run() {
  local sh=$1; shift
  : > "$log"
  $sh "$seg" "$@" > "$work/out" 2> "$work/err"; rc=$?
  out=$(cat "$work/out"); last=$(tail -n 1 "$work/err")
}
json() { node -e 'const o=JSON.parse(process.argv[1]); console.log(o[process.argv[2]])' "$out" "$1" 2>/dev/null; }
reqs() { grep -c . "$log"; }
parts_bytes() { cat "$1".d/*/[0-9]* 2>/dev/null | wc -c; }
# resumed_at K: number of range requests that start K bytes into a 10-way segment of f20.bin
resumed_at() { grep -o '"range":"bytes=[0-9]*' "$log" | cut -d= -f2 | awk -v k="$1" -v seg=$((S20 / 10)) '$1 % seg == k' | wc -l; }
curls_left() { pgrep -f "curl.*127.0.0.1:$port" > /dev/null; }
# served: body bytes the server sent in this run, the probe's left out
served() { grep -v '"range":"bytes=0-0"' "$log" | grep -o '"bytes":[0-9]*' | cut -d: -f2 | awk '{ s += $1 } END { print s + 0 }'; }
# xfer_ms: the transfer on the server's clock: ms from the first request but the probe arriving to the last one closing
xfer_ms() { node -e 'const r = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map(l => JSON.parse(l))
  .filter(x => x.range !== "bytes=0-0"); console.log(Math.max(...r.map(x => x.end)) - Math.min(...r.map(x => x.start)))' "$log"; }

export SEGFETCH_BACKOFF="0 0 0 0 0 0"
for shname in "${shells[@]}"; do
  sh=$shname; [ "$shname" = bash ] && sh='bash --posix'
  tag=$(basename "$shname")
  echo "== segfetch.sh under $sh"
  d=$work/dl-$tag; mkdir -p "$d"

  echo '-- C1 happy path: 10 segments over HTTP/1.1, one connection each'
  run "$sh" "$S20" "$H20" "$d/a.bin" "$O/rate=8000000/f20.bin"
  check 'C1 exit 0' '[ $rc = 0 ]'
  check 'C1 file matches' '[ "$(sha "$d/a.bin")" = "$H20" ]'
  check 'C1 stats mode=segmented segments=10' '[ "$(json mode)" = segmented ] && [ "$(json segments)" = 10 ]'
  check 'C1 11 connections (probe + 10)' '[ "$(json connectionsOpened)" = 11 ] && [ "$(reqs)" = 11 ] && [ "$(grep -o "\"conn\":[0-9]*" "$log" | sort -u | wc -l)" = 11 ]'
  check 'C1 every request HTTP/1.1 with ALPN http/1.1' '! grep -v "\"http\":\"1.1\"" "$log" | grep -q . && ! grep -v "\"alpn\":\"http/1.1\"" "$log" | grep -q .'
  check 'C1 probe is bytes=0-0, segments are 206' '[ "$(grep -c "\"range\":\"bytes=0-0\"" "$log")" = 1 ] && [ "$(grep -c "\"status\":206" "$log")" = 11 ]'
  check 'C1 10 parallel connections' '[ "$(grep -o "\"peak\":[0-9]*" "$log" | cut -d: -f2 | sort -n | tail -1)" -ge 10 ]'
  check 'C1 parts directory removed' '[ ! -e "$d/a.bin.d" ]'

  echo '-- C2 small file (< 4 MiB): one plain stream, no probe'
  run "$sh" "$S1" "$H1" "$d/s.bin" "$O/-/f1.bin"
  check 'C2 exit 0, mode single, 1 request without Range' '[ $rc = 0 ] && [ "$(json mode)" = single ] && [ "$(reqs)" = 1 ] && grep -q "\"range\":null" "$log"'

  echo '-- C3 kill (SIGTERM) mid-download, rerun resumes each segment'
  : > "$log"
  $sh "$seg" "$S30" "$H30" "$d/k.bin" "$O/rate=1000000/f30.bin" > /dev/null 2> "$work/err" & p=$!
  for _ in $(seq 100); do [ "$(parts_bytes "$d/k.bin")" -ge $((8 * MiB)) ] && break; sleep 0.1; done
  kill -TERM "$p"; wait "$p"; rc=$?
  check 'C3 SIGTERM exit 143, reason download-aborted' '[ $rc = 143 ] && [ "$(tail -n 1 "$work/err")" = download-aborted ]'
  sleep 0.5
  check 'C3 no curl left behind' '! curls_left'
  had=$(parts_bytes "$d/k.bin")
  check 'C3 parts kept, dest absent' '[ "$had" -ge $((8 * MiB)) ] && [ ! -e "$d/k.bin" ] && [ -f "$d/k.bin.d/$H30/plan.json" ]'
  run "$sh" "$S30" "$H30" "$d/k.bin" "$O/-/f30.bin"
  check 'C3 rerun exit 0, file matches' '[ $rc = 0 ] && [ "$(sha "$d/k.bin")" = "$H30" ]'
  check 'C3 rerun resumed (resumedBytes = kept, fetched = rest = what the server sent)' '[ "$(json resumedBytes)" -ge $((8 * MiB)) ] && [ $(( $(json resumedBytes) + $(json fetchedBytes) )) = "$S30" ] && [ "$(json fetchedBytes)" = "$(served)" ]'
  check 'C3 rerun ranges start past the segment starts' '[ "$(grep -c "\"range\":\"bytes=[0-9]*-" "$log")" -ge 2 ] && ! grep "\"range\":\"bytes=3145728-" "$log" | grep -q .'

  echo '-- C4 kill -9 of the main process: workers stop their curl, rerun completes'
  : > "$log"
  $sh "$seg" "$S30" "$H30" "$d/k9.bin" "$O/rate=1000000/f30.bin" > /dev/null 2>&1 & p=$!
  for _ in $(seq 100); do [ "$(parts_bytes "$d/k9.bin")" -ge $((5 * MiB)) ] && break; sleep 0.1; done
  kill -KILL "$p"; wait "$p" 2>/dev/null
  for _ in $(seq 40); do curls_left || break; sleep 0.1; done
  check 'C4 orphan curls gone within 4 s' '! curls_left'
  run "$sh" "$S30" "$H30" "$d/k9.bin" "$O/-/f30.bin"
  check 'C4 rerun exit 0, file matches, resumed' '[ $rc = 0 ] && [ "$(sha "$d/k9.bin")" = "$H30" ] && [ "$(json resumedBytes)" -gt 0 ]'

  echo '-- C5 server without Range (200 to the probe): one stream'
  run "$sh" "$S20" "$H20" "$d/n.bin" "$O/norange/f20.bin"
  check 'C5 exit 0, mode single, file matches' '[ $rc = 0 ] && [ "$(json mode)" = single ] && [ "$(sha "$d/n.bin")" = "$H20" ] && [ "$(reqs)" = 2 ]'

  echo '-- C6 Range lost after the probe (segments get 200): drop to one stream'
  run "$sh" "$S20" "$H20" "$d/l.bin" "$O/rangelost/f20.bin"
  check 'C6 exit 0, mode single, file matches' '[ $rc = 0 ] && [ "$(json mode)" = single ] && [ "$(sha "$d/l.bin")" = "$H20" ]'
  run "$sh" "$S20" "$H20" "$d/l2.bin" "$O/badrange/f20.bin"
  check 'C6b wrong Content-Range: exit 0 via one stream' '[ $rc = 0 ] && [ "$(json mode)" = single ] && [ "$(sha "$d/l2.bin")" = "$H20" ]'

  echo '-- C7 corrupt byte: digest mismatch, one more plain stream, then fail; nothing left at dest'
  run "$sh" "$S20" "$H20" "$d/c.bin" "$O/corrupt=15000000/f20.bin"
  check 'C7 exit 9 download-digest-mismatch' '[ $rc = 9 ] && [ "$last" = download-digest-mismatch ]'
  check 'C7 dest and parts absent' '[ ! -e "$d/c.bin" ] && [ ! -e "$d/c.bin.d" ] && [ -z "$(ls -A "$d" | grep "^c\.bin")" ]'
  check 'C7 second pass was one plain stream' '[ "$(grep -c "\"range\":null" "$log")" = 1 ]'
  echo old > "$d/c2.bin"
  run "$sh" "$S20" "$H20" "$d/c2.bin" "$O/corrupt=5/f20.bin"
  check 'C7b existing dest untouched on failure' '[ $rc = 9 ] && [ "$(cat "$d/c2.bin")" = old ]'

  echo '-- C8 4xx other than 408/429: download-http-status at once, not retried'
  run "$sh" "$S20" "$H20" "$d/m.bin" "$O/-/missing.bin"
  check 'C8 404 exit 5 download-http-status, 1 request, dest absent' '[ $rc = 5 ] && [ "$last" = download-http-status ] && [ "$(reqs)" = 1 ] && [ ! -e "$d/m.bin" ]'
  run "$sh" "$S1" "$H1" "$d/m1.bin" "$O/-/missing.bin"
  check 'C8b small file 404: exit 5, 1 request' '[ $rc = 5 ] && [ "$(reqs)" = 1 ] && [ ! -e "$d/m1.bin" ]'
  run "$sh" "$S20" "$H20" "$d/m2.bin" "$O/status=410:999,n=$tag/f20.bin" "$O/-/f20.bin"
  check 'C8c 410 on the first origin: exit 5, 1 request, the second origin not tried' '[ $rc = 5 ] && [ "$(reqs)" = 1 ] && [ ! -e "$d/m2.bin" ]'
  run "$sh" "$S1" "$H1" "$d/m3.bin" "$O/status=403:999,n=$tag/f1.bin"
  check 'C8d 403 small file: exit 5, 1 request' '[ $rc = 5 ] && [ "$(reqs)" = 1 ]'
  run "$sh" "$S20" "$H20" "$d/m4.bin" "$O/status=408:2,n=$tag/f20.bin"
  check 'C8e 408 x2 is retried: exit 0' '[ $rc = 0 ] && [ "$(sha "$d/m4.bin")" = "$H20" ] && [ "$(grep -c "\"status\":408" "$log")" = 2 ]'
  run "$sh" "$S1" "$H1" "$d/m5.bin" "$O/status=429:2,n=$tag/f1.bin"
  check 'C8f 429 x2 is retried: exit 0' '[ $rc = 0 ] && [ "$(sha "$d/m5.bin")" = "$H1" ] && [ "$(reqs)" = 3 ]'
  run "timeout 15 $sh" "$S20" "$H20" "$d/m6.bin" "$O/rate=100000,refuse=0/f20.bin"
  check 'C8g one segment refused while the others are still on their way: exit 5 at once' '[ $rc = 5 ] && [ "$last" = download-http-status ] && ! curls_left'

  echo '-- C9 size mismatch'
  run "$sh" $((S20 + 1)) "$H20" "$d/z.bin" "$O/-/f20.bin"
  check 'C9 expected larger: exit 8, one stream refused by Content-Length' '[ $rc = 8 ] && [ "$last" = download-size-mismatch ] && [ ! -e "$d/z.bin" ] && [ ! -e "$d/z.bin.d" ]'
  run "$sh" $((S20 - 1)) "$H20" "$d/z2.bin" "$O/-/f20.bin"
  check 'C9b expected smaller: exit 8' '[ $rc = 8 ] && [ ! -e "$d/z2.bin" ]'
  run "$sh" $((S1 - 1)) "$H1" "$d/z3.bin" "$O/norange/f1.bin"
  check 'C9c small file, server longer: exit 8' '[ $rc = 8 ] && [ ! -e "$d/z3.bin" ]'

  echo '-- C10 redirect is an error, not retried'
  run "$sh" "$S20" "$H20" "$d/r.bin" "$O/redirect/f20.bin"
  check 'C10 exit 4 download-redirect, 1 request' '[ $rc = 4 ] && [ "$last" = download-redirect ] && [ "$(reqs)" = 1 ]'

  echo '-- C11 transient failures are retried'
  run "$sh" "$S20" "$H20" "$d/t.bin" "$O/status=503:3,n=$tag/f20.bin"
  check 'C11 503 x3 then ok: exit 0' '[ $rc = 0 ] && [ "$(sha "$d/t.bin")" = "$H20" ]'
  run "$sh" "$S20" "$H20" "$d/t2.bin" "$O/cut=300000:6,n=$tag/f20.bin"
  check 'C11b 6 responses cut mid-body: exit 0, 5 retries resume at segment start + 300000' '[ $rc = 0 ] && [ "$(sha "$d/t2.bin")" = "$H20" ] && [ "$(json connectionsOpened)" = 16 ] && [ "$(resumed_at 300000)" = 5 ]'
  run "$sh" "$S20" "$H20" "$d/t3.bin" "$O/status=503:999,n=$tag/f20.bin" "$O/-/f20.bin"
  check 'C11c second origin used after the first fails' '[ $rc = 0 ] && [ "$(sha "$d/t3.bin")" = "$H20" ]'
  SEGFETCH_STALL_SECONDS=2 run "$sh" "$S1" "$H1" "$d/st.bin" "$O/stall=1000:1,n=$tag/f1.bin"
  check 'C11d stalled connection is retried: exit 0' '[ $rc = 0 ] && [ "$(sha "$d/st.bin")" = "$H1" ]'
  SEGFETCH_STALL_SECONDS=1 SEGFETCH_BACKOFF="0 0" run "$sh" "$S1" "$H1" "$d/st2.bin" "$O/stall=1000:99,n=$tag/f1.bin"
  check 'C11e always stalled: exit 7 download-stalled' '[ $rc = 7 ] && [ "$last" = download-stalled ] && [ ! -e "$d/st2.bin" ]'

  echo '-- C12 inputs and limits'
  run "$sh" --max-size 1000 "$S20" "$H20" "$d/x.bin" "$O/-/f20.bin"
  check 'C12 too large: exit 3, no request' '[ $rc = 3 ] && [ "$last" = download-too-large ] && [ "$(reqs)" = 0 ]'
  run "$sh" "$S1" "$H1" "$d/x.bin" "http://127.0.0.1:$port/-/f1.bin"
  check 'C12b http:// refused: exit 2' '[ $rc = 2 ] && [ "$last" = download-input-invalid ]'
  run "$sh" "$S1" nothex "$d/x.bin" "$O/-/f1.bin"
  check 'C12c bad sha256: exit 2' '[ $rc = 2 ]'

  echo '-- C13 a different sha256 under DEST.d is discarded'
  mkdir -p "$d/o.bin.d/$(printf 'a%.0s' $(seq 64))" && echo junk > "$d/o.bin.d/$(printf 'a%.0s' $(seq 64))/0"
  run "$sh" "$S20" "$H20" "$d/o.bin" "$O/-/f20.bin"
  check 'C13 exit 0, stale directory gone' '[ $rc = 0 ] && [ ! -e "$d/o.bin.d" ]'

  echo '-- C14 10 connections are faster than 1 under a per-connection limit'
  # The 3x is taken over the transfer on the server's clock (xfer_ms), the part parallel connections speed up. The fixed
  # costs around it (process starts, 1 s polls, joining and hashing) grow on a loaded host; end to end, 10 connections
  # only have to be faster.
  t0=$(date +%s%N); run "$sh" "$S20" "$H20" "$d/p10.bin" "$O/rate=2000000/f20.bin"; t10=$(( ($(date +%s%N) - t0) / 1000000 ))
  rc10=$rc x10=$(xfer_ms)
  t0=$(date +%s%N); run "$sh" -n 1 "$S20" "$H20" "$d/p1.bin" "$O/rate=2000000/f20.bin"; t1=$(( ($(date +%s%N) - t0) / 1000000 ))
  x1=$(xfer_ms)
  check "C14 transfer 10 conns ${x10} ms vs 1 conn ${x1} ms (>= 3x); end to end ${t10} ms vs ${t1} ms" \
    '[ $rc10 = 0 ] && [ $rc = 0 ] && [ $((x1)) -ge $((3 * x10)) ] && [ $((t10)) -lt $((t1)) ]'

  echo '-- C15 fetchedBytes counts every byte, those in before a slow first progress poll too'
  PATH="$work/slow:$PATH" run "$sh" "$S20" "$H20" "$d/w.bin" "$O/-/f20.bin"
  check 'C15 exit 0, fetchedBytes = what the server sent = size' '[ $rc = 0 ] && [ "$(json fetchedBytes)" = "$(served)" ] && [ "$(served)" = "$S20" ]'
done

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
