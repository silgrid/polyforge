#!/bin/sh
# segfetch.sh: segmented parallel HTTPS downloader (plan-distribution v2 §5.1), the POSIX twin of
# workstation/bundle/segfetch.mjs. Needs only sh, curl and stock tools (macOS bash 3.2 / BSD, Linux dash / GNU).
# Used by the Linux host installer (base and Caddy images) and inlined into site/install-mac.sh by site/build.mjs
# (everything between the BEGIN/END segfetch-lib lines).
#
# Usage: segfetch.sh [-n CONNECTIONS] [--max-size BYTES] [-q] SIZE SHA256 DEST URL [URL...]
#   Each URL is the same file on another origin. Stats JSON goes to stdout; progress and errors to stderr,
#   and on failure the last stderr line is the reason code.
#
# Behaviour (identical to segfetch.mjs):
# - HTTP/1.1 only, one TCP connection per request (one curl per request), https only, redirects are errors.
# - probe `Range: bytes=0-0`: segmented only on 206 whose Content-Range total equals SIZE, else one plain stream.
#   Files under 4 MiB always use one stream. N segments (default 10, each >= 1 MiB, last takes the remainder).
# - segment i is the file DEST.d/SHA256/i; its length is its progress, so a rerun resumes at start+length.
#   plan.json beside them records the plan; a different plan, or anything else under DEST.d, is discarded.
# - every request aborts after 30 s without bytes (stalled); no whole-download time limit.
# - a failed request is retried up to 6 times per segment (1/2/4/8/16/30 s), each retry on the next URL; a 4xx
#   answer other than 408 and 429 is final (download-http-status at once, no retry, no other URL).
# - a segment answered with 200, or a 206 whose Content-Range/Content-Length differs from the request,
#   drops everything to one stream.
# - parts are joined in order into DEST.d/SHA256/out, size and sha256 are checked, then sync and rename onto
#   DEST. DEST is never written before that. A size or digest mismatch deletes DEST.d and runs one plain stream
#   once more; a second mismatch fails and deletes DEST.d. Other failures keep DEST.d for resume.
#
# Exit codes / reason codes:
#   0 ok                          6 download-network (connection error or short body, after retries)
#   2 download-input-invalid      7 download-stalled (no byte for 30 s on the last attempt)
#   3 download-too-large          8 download-size-mismatch
#   4 download-redirect           9 download-digest-mismatch
#   5 download-http-status       10 download-io (local file system)
#                               130 / 143 download-aborted (SIGINT / SIGTERM; DEST.d kept for resume)
# Test knobs (also options of segfetch.mjs): SEGFETCH_BACKOFF="1 2 4 8 16 30", SEGFETCH_STALL_SECONDS=30.

# BEGIN segfetch-lib
sf_code() {
  case $1 in
    ok) echo 0 ;; download-input-invalid) echo 2 ;; download-too-large) echo 3 ;; download-redirect) echo 4 ;;
    download-http-status) echo 5 ;; download-network) echo 6 ;; download-stalled) echo 7 ;;
    download-size-mismatch) echo 8 ;; download-digest-mismatch) echo 9 ;; download-io) echo 10 ;;
    download-aborted) echo 130 ;; *) echo 6 ;;
  esac
}
sf_say() { [ "$SF_QUIET" = 1 ] || printf '%s\n' "$*" >&2; }
sf_len() { if [ -f "$1" ]; then wc -c < "$1" | tr -d ' '; else echo 0; fi; }
sf_sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
sf_cut() { if [ "$2" -eq 0 ]; then : > "$1"; else head -c "$2" "$1" > "$1.cut" && mv -f "$1.cut" "$1"; fi; }
sf_url() { printf '%s\n' "$SF_URLS" | sed -n "$(($1 % SF_NURLS + 1))p"; }
# shellcheck disable=SC2086 # word-split list
sf_backoff() { sf_k=$1; set -- ${SEGFETCH_BACKOFF:-1 2 4 8 16 30}; [ "$sf_k" -lt $# ] || return 0; shift "$sf_k"; echo "$1"; }
sf_hdr() { tr -d '\r' < "$1" | tr '[:upper:]' '[:lower:]' | sed -n "s/^$2:[[:space:]]*//p" | tail -n 1; }

# sf_request URL OUT_REDIRECT HDR [curl args...]: one curl on its own connection, watched so that it dies with
# the main process (even after SIGKILL) or when another worker aborts the run. Sets sf_crc, sf_status.
sf_request() {
  sf_u=$1 sf_o=$2 sf_h=$3; shift 3
  : > "$sf_h"
  if [ "$sf_o" = - ]; then sf_out=/dev/null; else sf_out=$sf_o; fi
  curl --http1.1 --proto =https -sS --fail --connect-timeout "${SEGFETCH_STALL_SECONDS:-30}" \
    --speed-limit 1 --speed-time "${SEGFETCH_STALL_SECONDS:-30}" -H 'Accept-Encoding: identity' \
    -A polyforge-segfetch/1 -D "$sf_h" "$@" "$sf_u" >> "$sf_out" 2>> "$sf_run/curl.err" &
  sf_cpid=$!
  echo x >> "$sf_run/conn.$sf_wid"
  while kill -0 "$sf_cpid" 2>/dev/null; do
    if ! kill -0 "$SF_MAIN" 2>/dev/null || [ -e "$sf_run/abort" ]; then kill "$sf_cpid" 2>/dev/null; exit 143; fi
    sleep 1
  done
  wait "$sf_cpid"; sf_crc=$?; sf_cpid=
  sf_status=$(tr -d '\r' < "$sf_h" | sed -n 's/^HTTP\/[0-9.]* \([0-9][0-9][0-9]\).*/\1/p' | tail -n 1)
  [ -n "$sf_status" ] || sf_status=000
}
# sf_classify: reason for a failed request from sf_crc/sf_status (redirect/http-status/stalled/network).
sf_classify() {
  case $sf_status in
    3??) echo download-redirect ;;
    000) if [ "$sf_crc" = 28 ]; then echo download-stalled; else echo download-network; fi ;;
    2??) if [ "$sf_crc" = 28 ]; then echo download-stalled; else echo download-network; fi ;;
    *) echo download-http-status ;;
  esac
}
# sf_retry ATTEMPT REASON: 0 = retry (after the backoff), 1 = give up.
sf_retry() {
  case $2 in download-http-status|download-network|download-stalled) ;; *) return 1 ;; esac
  # 4xx (except 408 Request Timeout, 429 Too Many Requests) will not change on a retry.
  if [ "$2" = download-http-status ]; then case $sf_status in 408|429) ;; 4??) return 1 ;; esac; fi
  sf_wait=$(sf_backoff "$1"); [ -n "$sf_wait" ] || return 1
  sleep "$sf_wait"
}

# Worker for segment I (bytes A..B) or, with I=stream, the plain stream. Writes its result to run/I.rc.
sf_worker() {
  sf_wid=$1 sf_a=$2 sf_b=$3 sf_n=0
  trap '[ -n "${sf_cpid:-}" ] && kill "$sf_cpid" 2>/dev/null; exit 143' TERM
  sf_part=$sf_dir/$sf_wid sf_total=$((sf_b - sf_a + 1))
  while :; do
    if [ "$sf_wid" = stream ]; then
      : > "$sf_part"; sf_done=0
      sf_request "$(sf_url "$sf_n")" "$sf_part" "$sf_run/$sf_wid.hdr" --max-filesize "$SF_SIZE"
      sf_clen=$(sf_hdr "$sf_run/$sf_wid.hdr" content-length)
      sf_got=$(sf_len "$sf_part")
      if [ "$sf_crc" = 63 ] || { [ "$sf_status" = 200 ] && [ -n "$sf_clen" ] && [ "$sf_clen" != "$SF_SIZE" ]; }; then
        sf_r=download-size-mismatch
      elif [ "$sf_status" != 200 ] && [ "${sf_status#2}" != "$sf_status" ]; then sf_r=download-http-status
      elif [ "$sf_status" = 200 ] && [ "$sf_got" -eq "$SF_SIZE" ] && [ "$sf_crc" = 0 ]; then sf_r=ok
      elif [ "$sf_status" = 200 ] && [ "$sf_crc" = 0 ] && [ -z "$sf_clen" ]; then sf_r=download-size-mismatch
      else sf_r=$(sf_classify); fi
    else
      sf_done=$(sf_len "$sf_part")
      if [ "$sf_done" -ge "$sf_total" ]; then sf_r=ok; break; fi
      sf_from=$((sf_a + sf_done)); sf_want=$((sf_b - sf_from + 1))
      sf_request "$(sf_url "$sf_n")" "$sf_part" "$sf_run/$sf_wid.hdr" -r "$sf_from-$sf_b" --max-filesize "$sf_want"
      sf_cr=$(sf_hdr "$sf_run/$sf_wid.hdr" content-range)
      sf_clen=$(sf_hdr "$sf_run/$sf_wid.hdr" content-length)
      sf_got=$(sf_len "$sf_part")
      if [ "$sf_crc" = 63 ] || [ "$sf_got" -gt "$sf_total" ] || { [ "${sf_status#2}" != "$sf_status" ] && {
           [ "$sf_status" != 206 ] || [ "$sf_cr" != "bytes $sf_from-$sf_b/$SF_SIZE" ] ||
           { [ -n "$sf_clen" ] && [ "$sf_clen" != "$sf_want" ]; }; }; }; then
        sf_cut "$sf_part" "$sf_done"; sf_r=range-lost
      elif [ "$sf_status" != 206 ]; then sf_cut "$sf_part" "$sf_done"; sf_r=$(sf_classify)
      elif [ "$sf_got" -eq "$sf_total" ]; then sf_r=ok
      else sf_r=$(sf_classify); fi
    fi
    [ "$sf_r" = ok ] && break
    sf_retry "$sf_n" "$sf_r" || break
    sf_n=$((sf_n + 1))
  done
  echo "$sf_r" > "$sf_run/$sf_wid.rc"
}

sf_progress() { # RECEIVED FINAL
  sf_now=$(date +%s); sf_dt=$((sf_now - sf_t0)); [ "$sf_dt" -gt 0 ] || sf_dt=1
  if [ "$2" = 1 ] || [ -t 2 ] || [ $((sf_now - sf_shown)) -ge 10 ]; then
    sf_shown=$sf_now
    [ "$SF_QUIET" = 1 ] || awk -v r="$1" -v t="$SF_SIZE" -v s=$(( ($1 - sf_base_bytes) / sf_dt )) -v tty="$( [ -t 2 ] && echo 1)" -v f="$2" \
      'BEGIN { printf "%s%5.1f%%  %.1f / %.1f MB  %.2f MB/s%s", (tty ? "\r" : ""), (t ? 100 * r / t : 100), r / 1e6, t / 1e6, s / 1e6, (tty && !f ? "" : "\n") > "/dev/stderr" }'
  fi
}

# sf_pass MODE: run all workers of one pass (MODE = segmented | stream); sf_r = ok or the first failure.
# Runs in the main shell (no command substitution) so that the signal traps see the worker pids.
sf_pass() {
  sf_run=$sf_dir/run; rm -rf "$sf_run"; mkdir -p "$sf_run" || { sf_r=download-io; return; }
  # sf_base_bytes: what the parts hold before their workers start (the stream worker empties its part; a segment's
  # resumes where it is), so this pass fetched sf_sum - sf_base_bytes however late the first poll below comes
  sf_pids='' sf_ids='' sf_base_bytes=0
  if [ "$1" = stream ]; then
    sf_ids=stream; (sf_worker stream 0 $((SF_SIZE - 1))) & sf_pids=$!
  else
    sf_i=0
    while [ "$sf_i" -lt "$sf_count" ]; do
      sf_a=$((sf_i * sf_seg)); sf_b=$((sf_a + sf_seg - 1)); [ "$sf_i" -eq $((sf_count - 1)) ] && sf_b=$((SF_SIZE - 1))
      sf_base_bytes=$((sf_base_bytes + $(sf_len "$sf_dir/$sf_i")))
      (sf_worker "$sf_i" "$sf_a" "$sf_b") & sf_pids="$sf_pids $!"; sf_ids="$sf_ids $sf_i"; sf_i=$((sf_i + 1))
    done
  fi
  sf_t0=$(date +%s); sf_shown=$sf_t0; sf_bad=
  while :; do
    sf_sum=0 sf_left=0
    for sf_i in $sf_ids; do
      sf_sum=$((sf_sum + $(sf_len "$sf_dir/$sf_i")))
      if [ -f "$sf_run/$sf_i.rc" ]; then
        sf_r=$(cat "$sf_run/$sf_i.rc"); [ "$sf_r" = ok ] || [ -n "$sf_bad" ] || sf_bad=$sf_r
      else sf_left=$((sf_left + 1)); fi
    done
    [ -n "$sf_bad" ] && [ "$sf_left" -gt 0 ] && : > "$sf_run/abort"
    [ "$sf_left" -eq 0 ] && break
    sf_progress "$sf_sum" 0
    sleep 1
  done
  wait; sf_pids=
  sf_progress "$sf_sum" 1
  SF_CONNS=$((SF_CONNS + $(cat "$sf_run"/conn.* 2>/dev/null | wc -l)))
  SF_FETCHED=$((SF_FETCHED + sf_sum - sf_base_bytes))
  [ -n "$sf_bad" ] && [ -s "$sf_run/curl.err" ] && sed 's/^/segfetch: curl: /' "$sf_run/curl.err" | tail -n 3 >&2
  rm -rf "$sf_run"
  sf_r=${sf_bad:-ok}
}

# sf_probe: sf_mode = segmented | stream, or sf_r = the failure.
sf_probe() {
  sf_run=$sf_dir/run; mkdir -p "$sf_run" || { sf_r=download-io; return; }
  sf_wid=probe sf_n=0
  while :; do
    sf_request "$(sf_url "$sf_n")" - "$sf_run/probe.hdr" -r 0-0
    if [ "${sf_status#2}" != "$sf_status" ] && [ "$sf_crc" = 0 ]; then
      sf_mode=stream
      [ "$sf_status" = 206 ] && [ "$(sf_hdr "$sf_run/probe.hdr" content-range)" = "bytes 0-0/$SF_SIZE" ] && sf_mode=segmented
      break
    fi
    sf_r=$(sf_classify)
    sf_retry "$sf_n" "$sf_r" || break
    sf_n=$((sf_n + 1))
  done
  SF_CONNS=$((SF_CONNS + $(wc -l < "$sf_run/conn.probe"))); rm -rf "$sf_run"
}

# sf_prepare: DEST.d holds only SHA256/, whose plan.json equals this plan (else it is emptied).
sf_prepare() {
  mkdir -p "$sf_base" && chmod 700 "$sf_base" || return 1
  for sf_e in "$sf_base"/* "$sf_base"/.[!.]*; do
    [ -e "$sf_e" ] && [ "$sf_e" != "$sf_dir" ] && { rm -rf "$sf_e" || return 1; }
  done
  mkdir -p "$sf_dir" || return 1
  if [ "$(cat "$sf_dir/plan.json" 2>/dev/null)" != "$sf_plan" ]; then
    rm -rf "${sf_dir:?}"/* && printf '%s\n' "$sf_plan" > "$sf_dir/plan.json" || return 1
  fi
}

# sf_commit FILE: size, sha256, sync, rename onto DEST; sf_r = ok or the reason (sf_verify=1 on a mismatch).
sf_commit() {
  if [ "$(sf_len "$1")" -ne "$SF_SIZE" ]; then sf_r=download-size-mismatch sf_verify=1
  elif [ "$(sf_sha "$1")" != "$SF_SHA" ]; then sf_r=download-digest-mismatch sf_verify=1
  elif sync && mv -f "$1" "$SF_DEST"; then rm -rf "$sf_base"; sf_r=ok
  else sf_r=download-io; fi
}

# sf_join: concatenate the segments in order into out and commit it.
sf_join() {
  sf_i=0; : > "$sf_dir/out" || { sf_r=download-io; return; }
  while [ "$sf_i" -lt "$sf_count" ]; do
    cat "$sf_dir/$sf_i" >> "$sf_dir/out" || { sf_r=download-io; return; }; sf_i=$((sf_i + 1))
  done
  sf_commit "$sf_dir/out"
}

# sf_stream: one plain-stream pass and commit.
sf_stream() {
  sf_count=1 sf_mode=stream
  mkdir -p "$sf_dir" || { sf_r=download-io; return; }
  sf_say "segfetch: 1 connection, $SF_SIZE bytes"
  sf_pass stream; [ "$sf_r" = ok ] && sf_commit "$sf_dir/stream"
}

# shellcheck disable=SC2317 # invoked from the signal traps
sf_abort() {
  trap - INT TERM HUP
  [ -n "${sf_run:-}" ] && [ -d "$sf_run" ] && : > "$sf_run/abort"
  # shellcheck disable=SC2086 # pid list
  [ -n "${sf_pids:-}" ] && kill $sf_pids 2>/dev/null
  wait; [ -n "${sf_run:-}" ] && rm -rf "$sf_run"
  SF_REASON=download-aborted; printf '\nsegfetch: interrupted, rerun to resume\ndownload-aborted\n' >&2
  exit "$1"
}

# sf_fetch: download using SF_SIZE SF_SHA SF_DEST SF_URLS (newline separated) SF_N SF_MAX SF_QUIET.
# Returns the exit code; SF_REASON holds the reason, SF_STATS the stats JSON.
sf_fetch() {
  SF_MAIN=$$ SF_CONNS=0 SF_FETCHED=0 SF_RESUMED=0 SF_REASON=download-input-invalid SF_STATS='{}' sf_pids='' sf_run=''
  SF_NURLS=$(printf '%s\n' "$SF_URLS" | grep -c .)
  case $SF_SIZE in ''|*[!0-9]*) return 2 ;; esac
  case $SF_N in ''|*[!0-9]*|0) return 2 ;; esac
  case $SF_MAX in ''|*[!0-9]*) return 2 ;; esac
  SF_SHA=$(printf '%s' "$SF_SHA" | tr 'A-F' 'a-f')
  printf '%s' "$SF_SHA" | grep -Eq '^[0-9a-f]{64}$' || return 2
  [ "$SF_NURLS" -gt 0 ] && [ -n "$SF_DEST" ] || return 2
  printf '%s\n' "$SF_URLS" | grep -v '^https://[^/@]*/' | grep -q . && return 2
  if [ "$SF_SIZE" -gt "$SF_MAX" ]; then SF_REASON=download-too-large; return 3; fi
  sf_base=$SF_DEST.d sf_dir=$SF_DEST.d/$SF_SHA sf_mode=stream sf_r=ok sf_verify=0 sf_t_start=$(date +%s) sf_count=0
  trap 'sf_abort 130' INT; trap 'sf_abort 143' TERM; trap 'sf_abort 129' HUP
  if [ "$SF_N" -gt 1 ] && [ "$SF_SIZE" -ge 4194304 ]; then
    sf_count=$((SF_SIZE / 1048576)); [ "$sf_count" -gt "$SF_N" ] && sf_count=$SF_N
    sf_seg=$((SF_SIZE / sf_count)) sf_plan='' sf_i=0
    while [ "$sf_i" -lt "$sf_count" ]; do
      sf_a=$((sf_i * sf_seg)); sf_b=$((sf_a + sf_seg - 1)); [ "$sf_i" -eq $((sf_count - 1)) ] && sf_b=$((SF_SIZE - 1))
      sf_plan="$sf_plan${sf_plan:+,}[$sf_a,$sf_b]"; sf_i=$((sf_i + 1))
    done
    sf_plan="{\"version\":1,\"size\":$SF_SIZE,\"sha256\":\"$SF_SHA\",\"segments\":[$sf_plan]}"
    if mkdir -p "$sf_dir"; then sf_mode=; sf_probe; else sf_r=download-io; fi
    if [ "$sf_mode" = segmented ]; then
      if sf_prepare; then
        sf_i=0
        while [ "$sf_i" -lt "$sf_count" ]; do SF_RESUMED=$((SF_RESUMED + $(sf_len "$sf_dir/$sf_i"))); sf_i=$((sf_i + 1)); done
        [ "$SF_RESUMED" -gt 0 ] && sf_say "segfetch: resuming, $SF_RESUMED bytes already here"
        sf_say "segfetch: $sf_count connections, $SF_SIZE bytes"
        sf_pass segmented
        if [ "$sf_r" = range-lost ]; then
          sf_say "segfetch: server stopped honouring Range, falling back to one stream"
          rm -rf "$sf_base"; sf_r=ok; sf_stream
        elif [ "$sf_r" = ok ]; then sf_join; fi
      else sf_r=download-io; fi
    elif [ "$sf_mode" = stream ]; then sf_stream; fi
  else sf_stream; fi
  if [ "$sf_verify" = 1 ]; then
    sf_say "segfetch: $sf_r, deleting the parts and retrying with one stream"
    rm -rf "$sf_base"; sf_stream
  fi
  case $sf_r in download-size-mismatch|download-digest-mismatch) rm -rf "$sf_base" ;; esac
  trap - INT TERM HUP
  SF_REASON=$sf_r sf_segs=$sf_count sf_m=segmented
  [ "$sf_mode" = segmented ] || { sf_segs=1 sf_m=single; }
  # shellcheck disable=SC2034 # read by the caller
  SF_STATS="{\"mode\":\"$sf_m\",\"segments\":$sf_segs,\"connectionsOpened\":$SF_CONNS,\"fetchedBytes\":$SF_FETCHED,\"resumedBytes\":$SF_RESUMED,\"ms\":$(( ($(date +%s) - sf_t_start) * 1000 ))}"
  return "$(sf_code "$sf_r")"
}
# END segfetch-lib

usage() { printf 'Usage: segfetch.sh [-n CONNECTIONS] [--max-size BYTES] [-q] SIZE SHA256 DEST URL [URL...]\ndownload-input-invalid\n' >&2; exit 2; }
SF_N=10 SF_MAX=4294967296 SF_QUIET=0
while [ $# -gt 0 ]; do
  case $1 in
    -n) [ $# -ge 2 ] || usage; SF_N=$2; shift 2 ;;
    --max-size) [ $# -ge 2 ] || usage; SF_MAX=$2; shift 2 ;;
    -q) SF_QUIET=1; shift ;;
    --) shift; break ;;
    -*) usage ;;
    *) break ;;
  esac
done
[ $# -ge 4 ] || usage
SF_SIZE=$1 SF_SHA=$2 SF_DEST=$3; shift 3
SF_URLS=$(printf '%s\n' "$@")
command -v curl >/dev/null 2>&1 || { printf 'segfetch: curl is required\ndownload-input-invalid\n' >&2; exit 2; }
sf_fetch; rc=$?
if [ "$rc" = 0 ]; then
  printf '%s\n' "$SF_STATS"
  sf_say "segfetch: ok $SF_DEST ($SF_STATS)"
else
  printf 'segfetch: failed (%s)\n%s\n' "$SF_STATS" "$SF_REASON" >&2
fi
exit "$rc"
