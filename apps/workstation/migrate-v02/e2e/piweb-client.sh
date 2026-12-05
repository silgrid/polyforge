#!/bin/sh
# The migration e2e's browser stand-in for v0.2.4 Pi Web (run.sh runs it with docker exec in the helper container on
# the e2e network, so every request crosses the network like a browser's). Uses only Pi Web's own HTTP routes:
# /api/web-auth, /api/cwd/validate, /api/agent/new + /api/agent/<id> (sessions), /api/files/<path> (file browser
# upload and download). Prints `key=value` lines on stdout; never prints the password.
#   login                       PIWEB=http://<ip>:30141 PWFILE=<file with the password>
#   sessions DIR                a Pi Web Pi session and a Pi Web Claude session in DIR, two prompts each
#   probe-dir DIR               file-browser list status of DIR (before any session has DIR as its cwd)
#   upload FILE DIR             upload FILE into DIR with the file browser (DIR registered first, as opening it does)
#   download PATH OUT           download PATH with the file browser into OUT
set -eu
jar=/tmp/mige-piweb-jar
say() { printf 'mige-client: %s\n' "$*" >&2; }
die() { printf 'mige-client: FAIL: %s\n' "$*" >&2; exit 1; }
: "${PIWEB:?PIWEB}"
field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s);process.stdout.write(String(v[process.argv[1]]??""))})' "$1"; }
post() { curl -sS -b $jar -H 'Content-Type: application/json' -d "$2" "$PIWEB$1"; }

case ${1:-} in
  login)
    : "${PWFILE:?PWFILE}"
    body=$(node -e 'process.stdout.write(JSON.stringify({password:require("fs").readFileSync(process.argv[1],"utf8").trim()}))' "$PWFILE")
    out=$(curl -sS -c $jar -H 'Content-Type: application/json' -d "$body" "$PIWEB/api/web-auth")
    [ "$(printf '%s' "$out" | field ok)" = true ] || die "login refused: $out"
    say 'logged in' ;;
  sessions)
    dir=$2
    post /api/cwd/validate "{\"cwd\":\"$dir\"}" | grep -q '"success":true' || die "$dir is not registrable"
    pi=$(post /api/agent/new "{\"cwd\":\"$dir\",\"type\":\"prompt\",\"message\":\"一：Pi Web 的 Pi 会话\",\"provider\":\"fixture\",\"modelId\":\"mige-model\"}" | field sessionId)
    [ -n "$pi" ] || die 'no Pi Web Pi session'
    sleep 5
    post "/api/agent/$pi" '{"type":"prompt","message":"二：Pi 第二轮"}' | grep -q '"success":true' || die 'second Pi prompt refused'
    sleep 5
    claude=$(post /api/agent/new "{\"cwd\":\"$dir\",\"harness\":\"claude\",\"type\":\"prompt\",\"message\":\"甲：Pi Web 的 Claude 会话\"}" | field sessionId)
    [ -n "$claude" ] || die 'no Pi Web Claude session'
    sleep 10
    post "/api/agent/$claude" '{"type":"prompt","message":"乙：Claude 第二轮"}' | grep -q '"success":true' || die 'second Claude prompt refused'
    sleep 10
    echo "piweb_pi=$pi"
    echo "piweb_claude=$claude" ;;
  probe-dir)
    code=$(curl -sS -o /dev/null -w '%{http_code}' -b $jar "$PIWEB/api/files$2?type=list")
    echo "list_status=$code" ;;
  upload)
    file=$2 dir=$3
    post /api/cwd/validate "{\"cwd\":\"$dir\"}" | grep -q '"success":true' || die "$dir is not registrable"
    code=$(curl -sS -o /tmp/mige-upload.json -w '%{http_code}' -b $jar -F "files=@$file" "$PIWEB/api/files$dir?conflict=overwrite")
    [ "$code" = 200 ] || die "upload answered $code: $(head -c 300 /tmp/mige-upload.json)"
    echo "upload_status=$code" ;;
  download)
    path=$2 out=$3
    code=$(curl -sS -o "$out" -w '%{http_code}' -b $jar "$PIWEB/api/files$path?type=download")
    echo "download_status=$code" ;;
  *) die 'usage: piweb-client.sh login|sessions DIR|probe-dir DIR|upload FILE DIR|download PATH OUT' ;;
esac
