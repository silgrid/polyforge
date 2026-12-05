#!/usr/bin/env bash
# S0 spike end to end on the local Redroid (s0/redroid.sh up first): build the x86_64 AAR + the redroid APK, install
# with fresh app data, interactive login through the app's login link registered at Headscale (the link never printed),
# self-check #1, background > BG_SEC then foreground (node restart timing), self-check #2, a TLS name-mismatch load that
# must be refused, screenshots. Exit 0 only if both self-checks have no "fail" and the mismatch is refused.
#
#   OUT=<dir> s0/run-s0.sh        (default OUT=./build/s0-redroid)
# Env: WORK (as redroid.sh), ADB_PORT (15555), REDROID_PREFIX and REDROID_NET (as redroid.sh), BG_SEC (60; the app's
# close delay, plan A17), SKIP_BUILD=1.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/.." && pwd)
WORK=${WORK:-$HOME/.cache/pf286-s0}
ADB_PORT=${ADB_PORT:-15555}
P=${REDROID_PREFIX:-pf286-d26-redroid}
N=${REDROID_NET:-172.31.226}
BG_SEC=${BG_SEC:-60}
OUT=${OUT:-$root/build/s0-redroid}
PKG=dev.polyforge.android
A=(adb -s "127.0.0.1:$ADB_PORT")
mkdir -p "$OUT/shots"
log() { printf '[s0] %s\n' "$*" >&2; }
shot() { "${A[@]}" exec-out screencap -p >"$OUT/shots/$1.png"; }
lc() { "${A[@]}" logcat -d -s PF-S0 | grep -v AUTHURL || true; }
wait_log() { # pattern seconds
  local i
  for ((i = 0; i < $2 * 2; i++)); do "${A[@]}" logcat -d -s PF-S0 | grep -q -- "$1" && return 0; sleep 0.5; done
  log "timeout waiting for: $1"; return 1
}
tap() { # content-desc
  "${A[@]}" shell uiautomator dump /data/local/tmp/ui.xml >/dev/null 2>&1
  local xy
  xy=$("${A[@]}" shell cat /data/local/tmp/ui.xml | python3 -c "
import re,sys
m=re.search(r'content-desc=\"$1\"[^>]*bounds=\"\[(\d+),(\d+)\]\[(\d+),(\d+)\]\"', sys.stdin.read())
print('%d %d'%((int(m[1])+int(m[3]))//2,(int(m[2])+int(m[4]))//2) if m else '')")
  [[ -n $xy ]] || { log "no view $1"; return 1; }
  # shellcheck disable=SC2086
  "${A[@]}" shell input tap $xy
}
selfcheck() { # name
  "${A[@]}" logcat -c
  "${A[@]}" shell su 0 am start -n $PKG/.S0Activity --es action selfcheck >/dev/null 2>&1
  wait_log SELFCHECK 180
  "${A[@]}" shell run-as $PKG cat files/selfcheck.json >"$OUT/$1.json"
  shot "$1"
  python3 - "$OUT/$1.json" <<'EOF'
import json, sys
d = json.load(open(sys.argv[1]))
for c in d['checks']:
    print(f"  {c['result']:5} {c['id']}")
print('  summary', d['summary'])
sys.exit(1 if d['summary']['fail'] else 0)
EOF
}

if [[ ${SKIP_BUILD:-0} != 1 ]]; then
  log "build"
  ABIS=android/amd64 "$root/build-aar.sh" >/dev/null
  (cd "$root" && ./gradlew --console=plain -q :app:testDebugUnitTest :app:assembleRedroid -Ppf.testCa="$WORK/ca/ca.crt")
fi
apk=$root/app/build/outputs/apk/redroid/app-redroid.apk
log "install (fresh data)"
"${A[@]}" uninstall $PKG >/dev/null 2>&1 || true
"${A[@]}" install "$apk" >/dev/null
"${A[@]}" push "$WORK/ca/ca.crt" /data/local/tmp/s0-ca.pem >/dev/null
"${A[@]}" shell "run-as $PKG sh -c 'mkdir -p files && cp /data/local/tmp/s0-ca.pem files/test-ca.pem'"
"${A[@]}" logcat -c
t0=$(date +%s%3N)
"${A[@]}" shell su 0 am start -n $PKG/.S0Activity --es control "https://$N.10" --es tailnet http://tshost.tse2e.test/ \
  --es tailnetHttps https://tshost.tse2e.test/ --es direct "http://$N.12:8080/" --es hostname polyforge-redroid \
  --es tailnetSuffix .tse2e.test --ei bgCloseSec "$BG_SEC" >/dev/null
wait_log 'login link ready' 60
sleep 2; shot 01-needs-login
log "login: tap Login (Custom Tab / browser), register the link at Headscale"
tap login || true
sleep 2; shot 02-login-link-opened
id=$("${A[@]}" logcat -d -s PF-S0 | grep AUTHURL | tail -1 | sed -E 's#.*/register/([A-Za-z0-9_-]+).*#\1#' | tr -d '\r')
docker exec "$P-hs" headscale auth register --auth-id "$id" --user owner >/dev/null
unset id
"${A[@]}" shell su 0 am start -n $PKG/.S0Activity >/dev/null 2>&1
wait_log 'state Running' 60
log "running $(($(date +%s%3N) - t0)) ms after launch (includes the scripted login)"
rc=0
log "self-check #1"; selfcheck selfcheck-1 || rc=1

log "background ${BG_SEC}s+10s"
"${A[@]}" shell su 0 am start -n $PKG/.S0Activity --es action tailnet >/dev/null 2>&1; sleep 3
"${A[@]}" shell input keyevent KEYCODE_HOME
sleep $((BG_SEC + 10))
lc | grep -E 'closing node|closed' >&2 || { log "node did not close in background"; rc=1; }
"${A[@]}" logcat -c
"${A[@]}" shell su 0 am start -n $PKG/.S0Activity >/dev/null 2>&1
wait_log 'foreground cycle' 120
lc | grep 'foreground cycle' >&2
shot 03-after-foreground
log "self-check #2"; selfcheck selfcheck-2 || rc=1

log "TLS name mismatch through the tunnel must be refused"
"${A[@]}" shell su 0 am start -n $PKG/.S0Activity --es tailnetHttps https://100.64.0.1/ >/dev/null 2>&1; sleep 2
"${A[@]}" logcat -c
"${A[@]}" shell su 0 am start -n $PKG/.S0Activity --es action https >/dev/null 2>&1
wait_log 'load https://100.64.0.1' 60
if lc | grep 'load https://100.64.0.1' | grep -q 'err=ssl'; then log "refused (ssl)"; else log "NOT refused"; rc=1; fi
shot 04-tls-mismatch
"${A[@]}" shell su 0 am start -n $PKG/.S0Activity --es tailnetHttps https://tshost.tse2e.test/ >/dev/null 2>&1
lc >"$OUT/logcat-tail.txt"
log "done rc=$rc → $OUT"
exit $rc
