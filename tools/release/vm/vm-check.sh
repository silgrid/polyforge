#!/bin/bash
# Read-only health/security check of the distribution VM, run from the dev machine.
# Exit 0 = all PASS (WARN allowed), 1 = at least one FAIL.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# The VM, its hosts, the publishing account and key come from the release config (lib/config.sh); env overrides win.
# shellcheck source=../lib/config.sh
. "$here/../lib/config.sh"
release_config_load || exit 1
VM_IP=${VM_IP:-$PF_RELEASE_VM_HOST}
SITE_HOST=${SITE_HOST:-${PF_RELEASE_SITE_ORIGIN#https://}}
DL_HOST=${DL_HOST:-${PF_RELEASE_DL_ORIGIN#https://}}
PUB_USER=${PUB_USER:-$PF_RELEASE_VM_PUB_USER}
PUB_KEY_FILE=${PUB_KEY_FILE:-$PF_RELEASE_VM_PUB_KEY}
MIN_CERT_DAYS=${MIN_CERT_DAYS:-14}
MAX_DISK_PCT=${MAX_DISK_PCT:-70}
# Live pointers of release/rc/dev are verified with the bundle public key (never the private key) and envelope.mjs.
CHANNEL_PUBKEY=${CHANNEL_PUBKEY:-$PF_RELEASE_PUBLIC_KEY}
ENVELOPE_MJS=${ENVELOPE_MJS:-$(cd "$here/../../.." && pwd)/apps/workstation/channel/envelope.mjs}   # this checkout's product tree
fails=0
pass() { printf 'PASS  %s\n' "$*"; }
warn() { printf 'WARN  %s\n' "$*"; }
fail() { printf 'FAIL  %s\n' "$*"; fails=$((fails + 1)); }
check() { local name=$1; shift; if "$@"; then pass "$name"; else fail "$name"; fi; }

resolves_here() { [ "$(dig +short "$1" @1.1.1.1 | tail -1)" = "$VM_IP" ]; }
status_of() { curl -s -o /dev/null -m 15 -w '%{http_code}' "$@"; }
header_of() { curl -s -I -m 15 "$1" | tr -d '\r' | awk -v h="$(echo "$2" | tr "[:upper:]" "[:lower:]")" 'tolower($1)==h":" {sub(/^[^:]*: /,""); print}'; }
cert_days() {
  local end
  end=$(echo | openssl s_client -connect "$VM_IP:443" -servername "$1" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
  [ -n "$end" ] || { echo -1; return; }
  echo $(( ($(date -d "$end" +%s) - $(date +%s)) / 86400 ))
}

# selfcheck_verdict SUMMARY NOW: one line on the VM's daily self-check (SUMMARY: status --json's selfcheck), exit 1 when it
# is missing, failed, unreadable or older than 26 hours.
selfcheck_verdict() {
  local s=$1 t age
  [ -n "$s" ] || { echo "daily self-check: no result on the VM (pf-vm-check.timer not installed: run vm/provision.sh)"; return 1; }
  if jq -e 'has("error")' <<<"$s" >/dev/null; then echo "daily self-check: unreadable ($(jq -r .error <<<"$s"))"; return 1; fi
  t=$(jq -r .time <<<"$s")
  age=$(( ($2 - $(date -d "$t" +%s 2>/dev/null || echo 0)) / 3600 ))
  if [ "$(jq -r .ok <<<"$s")" != true ]; then
    echo "daily self-check failed at $t: $(jq -r '.failed | join(", ")' <<<"$s") (on the VM: journalctl -u pf-vm-check -p err)"; return 1
  fi
  [ "$age" -le 26 ] || { echo "daily self-check: the last one is ${age} h old ($t): pf-vm-check.timer not running?"; return 1; }
  echo "daily self-check ok at $t"
}

check_host() {
  local h=$1 probe=$2 days
  check "$h resolves to $VM_IP" resolves_here "$h"
  days=$(cert_days "$h")
  if [ "$days" -ge "$MIN_CERT_DAYS" ]; then pass "$h certificate valid for $days days"; else fail "$h certificate days left: $days"; fi
  check "$h https $probe 200" test "$(status_of "https://$h$probe")" = 200
  check "$h http redirects to https" test "$(curl -s -o /dev/null -m 15 -w '%{http_code} %{redirect_url}' "http://$h/")" = "308 https://$h/"
  local u
  for u in "https://$h$probe" "https://$h/no-such-file-$$"; do
    check "$h HSTS ($u)" test -n "$(header_of "$u" Strict-Transport-Security)"
    check "$h nosniff ($u)" test "$(header_of "$u" X-Content-Type-Options)" = nosniff
    check "$h no Server header ($u)" test -z "$(header_of "$u" Server)"
  done
  check "$h unknown path 404" test "$(status_of "https://$h/no-such-file-$$")" = 404
  check "$h dotfile 404" test "$(status_of "https://$h/.env")" = 404
  check "$h POST 405" test "$(status_of -X POST "https://$h/")" = 405
}

check_host "$SITE_HOST" /

if resolves_here "$DL_HOST"; then
  check_host "$DL_HOST" /speedtest/test-100m.bin
  check "$DL_HOST / redirects to the home page" test "$(curl -s -o /dev/null -m 15 -w '%{http_code} %{redirect_url}' "https://$DL_HOST/")" = "302 https://$SITE_HOST/"
  check "$DL_HOST no directory listing" test "$(status_of "https://$DL_HOST/speedtest/")" = 404
  check "$DL_HOST range requests (resume)" test "$(status_of -r 0-99 "https://$DL_HOST/speedtest/test-100m.bin")" = 206
else
  warn "$DL_HOST does not resolve to $VM_IP yet (DNS record missing): dl checks skipped"
fi

if dig +short CAA "$SITE_HOST" @1.1.1.1 | grep -q 'issue "letsencrypt.org"'; then pass "CAA on $SITE_HOST"; else warn "no CAA record on $SITE_HOST"; fi

check "bare IP over http serves nothing (404)" test "$(status_of "http://$VM_IP/")" = 404
check "bare IP over https: TLS handshake refused" test "$(status_of -k "https://$VM_IP/")" = 000

pub=(ssh -o BatchMode=yes -o ConnectTimeout=10 -i "$PUB_KEY_FILE" -o IdentitiesOnly=yes "$PUB_USER@$VM_IP")
check "$PUB_USER forced command answers ping" test "$("${pub[@]}" ping 2>/dev/null)" = pong
check "$PUB_USER cannot run arbitrary commands" bash -c '! "$@" id >/dev/null 2>&1' _ "${pub[@]}"
status=$("${pub[@]}" status 2>/dev/null)
disk=$(sed -n 's/^disk_used_pct=\([0-9]*\)%$/\1/p' <<<"$status")
if [ -n "$disk" ] && [ "$disk" -le "$MAX_DISK_PCT" ]; then pass "disk used ${disk}%"; else fail "disk used: ${disk:-unknown}%"; fi
check "caddy active" grep -qx 'caddy=active' <<<"$status"
# Channel tooling (S1): the installed helpers are the kit's, the ledger is append-only, nothing is locked or left over.
check "pf-channel installed = kit" grep -qx "pf_channel_sha256=$(sha256sum "$here/files/pf-channel" | cut -d ' ' -f1)" <<<"$status"
check "pf-channel-ssh installed = kit" grep -qx "pf_channel_ssh_sha256=$(sha256sum "$here/files/pf-channel-ssh" | cut -d ' ' -f1)" <<<"$status"
check "pf-vm-selfcheck installed = kit" grep -qx "pf_vm_selfcheck_sha256=$(sha256sum "$here/files/pf-vm-selfcheck" | cut -d ' ' -f1)" <<<"$status"
check "ledger.tsv append-only (chattr +a)" grep -qx 'ledger_append_only=1' <<<"$status"
check "pf-channel lock free" grep -qx 'lock=free' <<<"$status"
check "$PUB_USER ledger answers (header first)" test "$("${pub[@]}" ledger 2>/dev/null | head -n 1)" = "$(printf '# path\tsha256\tkind\tversion\tpublished\tpruned\trun')"
# --verify: pf-channel re-hashes every published file (the latest-alias checks below compare those sha256s).
sjson=$("${pub[@]}" status --json --verify 2>/dev/null)
json_ok() { jq -e '.schema == 1' <<<"$sjson" >/dev/null 2>&1; }
check "$PUB_USER status --json parses" json_ok
if [ "$(jq '.incoming | length' <<<"$sjson" 2>/dev/null)" = 0 ]; then pass "incoming empty"; else warn "incoming holds runs: $(jq -c .incoming <<<"$sjson" 2>/dev/null)"; fi
# The VM's daily self-check (B7, dev.31: pf-vm-check.timer runs pf-vm-selfcheck; vm/provision.sh installs it and runs it
# once): its last result as status --json reports it, ok and at most 26 hours old.
if msg=$(selfcheck_verdict "$(jq -c '.selfcheck // empty' <<<"$sjson" 2>/dev/null)" "$(date +%s)"); then pass "$msg"; else fail "$msg"; fi
unk=$(jq -r '[.channels[]?.unknown[]?] | length' <<<"$sjson" 2>/dev/null)
if [ "$unk" = 0 ]; then pass "no unknown files under dl/channels"; else warn "unknown files under dl/channels: $unk"; fi
check "$PUB_USER prune --dry-run answers (read-only)" bash -c '"$@" prune test --dry-run 2>/dev/null | jq -e ".channel == \"test\"" >/dev/null' _ "${pub[@]}"
refused() { local rc; "${pub[@]}" "$1" >/dev/null 2>&1; rc=$?; [ "$rc" = 2 ]; }
for cmd in 'status; id' 'promote ../etc --dry-run' 'prune prod --dry-run' 'purge-test --confirm dev' \
           'rsync --server --sender -logDtpr . incoming/' 'revert test mac --to-version 0.0.1 --confirm 0.0.2'; do
  check "$PUB_USER refuses: $cmd" refused "$cmd"
done
check "$DL_HOST /channels/ no listing" test "$(status_of "https://$DL_HOST/channels/")" = 404
npointers=0
for ch in release rc dev; do
  for rel in $(jq -r --arg c "$ch" '.channels[$c].pointers // {} | keys[]' <<<"$sjson" 2>/dev/null); do
    npointers=$((npointers + 1))
    tmp=$(mktemp)
    if curl --http1.1 -fsS -m 30 -o "$tmp" "https://$DL_HOST/${rel#dl/}" &&
       node "$ENVELOPE_MJS" verify --public-key "$CHANNEL_PUBKEY" --channel "$ch" "$tmp" >/dev/null 2>&1; then
      pass "live pointer verifies: $rel"
    else
      fail "live pointer does not verify: $rel"
    fi
    rm -f "$tmp"
  done
done
[ "$npointers" -gt 0 ] || pass "no live release/rc/dev pointers yet (nothing to verify)"
# Stable "latest" URLs (owner 2026-12-03): /channels/<ch>/<series>/latest answers 302 (no-cache) to exactly the file
# the signed live pointer names; that file's bytes on the VM (status --verify) have the pointer's sha256 and its size
# over https is the pointer's; the VM's alias file says the same. No live pointer: 404. The Mac DMG (owner 2026-12-03):
# /channels/<ch>/mac/latest.dmg likewise for the pointer's `dmg` (VM alias latest/<ch>/mac.dmg); no `dmg`: 404, no alias.
alias_ok() {   # alias_ok CH SERIES [dmg]: the live pointer exists
  local ch=$1 series=$2 tmp pay file sha size url got name=latest alias=$2 sel=
  [ "${3:-}" = dmg ] && name=latest.dmg alias=mac.dmg sel=.dmg
  tmp=$(mktemp -d)
  url="https://$DL_HOST/channels/$ch/$series"
  if ! curl --http1.1 -fsS -m 30 -o "$tmp/env" "$url/manifest.json" ||
     ! node "$ENVELOPE_MJS" verify --public-key "$CHANNEL_PUBKEY" --channel "$ch" "$tmp/env" --payload-out "$tmp/payload" >/dev/null 2>&1; then
    echo "live pointer of $ch/$series does not verify"; rm -rf "$tmp"; return 1
  fi
  pay=$tmp/payload
  if [ -n "$sel" ] && ! jq -e 'has("dmg")' "$pay" >/dev/null; then
    rm -rf "$tmp"
    got=$(status_of "$url/$name")
    [ "$got" = 404 ] || { echo "the live pointer has no dmg but $name answers $got"; return 1; }
    got=$(jq -r --arg a "latest/$ch/$alias" '.aliases[$a] // empty' <<<"$sjson")
    [ -z "$got" ] || { echo "the live pointer has no dmg but the VM alias latest/$ch/$alias = '$got'"; return 1; }
    echo "$url/$name -> 404 (the live pointer has no dmg)"; return 0
  fi
  file=$(jq -r "$sel.file" "$pay") sha=$(jq -r "$sel.sha256" "$pay") size=$(jq -r "$sel.size" "$pay")
  rm -rf "$tmp"
  got=$(curl -s -o /dev/null -m 15 -w '%{http_code} %{redirect_url}' "$url/$name")
  [ "$got" = "302 $url/$file" ] || { echo "$name answers '$got', want '302 $url/$file'"; return 1; }
  got=$(header_of "$url/$name" Cache-Control)
  [ "$got" = no-cache ] || { echo "$name Cache-Control '$got'"; return 1; }
  got=$(jq -r --arg c "$ch" --arg r "dl/channels/$ch/$series/$file" '.channels[$c].files[$r] | select(.mismatch == null and .unledgered == null) | .sha256' <<<"$sjson")
  [ "$got" = "$sha" ] || { echo "$file on the VM: sha256 '$got' (status --verify), pointer says $sha"; return 1; }
  got=$(header_of "$url/$file" Content-Length)
  [ "$got" = "$size" ] || { echo "$file over https: Content-Length '$got', pointer says $size"; return 1; }
  got=$(jq -r --arg a "latest/$ch/$alias" '.aliases[$a] // empty' <<<"$sjson")
  [ "$got" = "$file" ] || { echo "VM alias latest/$ch/$alias = '$got'"; return 1; }
  echo "$url/$name -> $file ($sha)"
}
if resolves_here "$DL_HOST"; then
  for ch in release rc dev; do
    for series in mac android installer base/amd64; do
      if jq -e --arg c "$ch" --arg r "dl/channels/$ch/$series/manifest.json" '.channels[$c].pointers[$r]' <<<"$sjson" >/dev/null 2>&1; then
        if msg=$(alias_ok "$ch" "$series"); then pass "latest alias: $msg"; else fail "latest alias $ch/$series: $msg"; fi
        if [ "$series" = mac ]; then
          if msg=$(alias_ok "$ch" mac dmg); then pass "latest.dmg alias: $msg"; else fail "latest.dmg alias $ch/mac: $msg"; fi
        fi
      else
        check "latest alias $ch/$series: no live pointer -> 404" test "$(status_of "https://$DL_HOST/channels/$ch/$series/latest")" = 404
        if [ "$series" = mac ]; then
          check "latest.dmg alias $ch/mac: no live pointer -> 404" test "$(status_of "https://$DL_HOST/channels/$ch/mac/latest.dmg")" = 404
        fi
      fi
    done
  done
fi
password_refused() { ! ssh -o BatchMode=yes -o ConnectTimeout=10 -o PubkeyAuthentication=no -o PreferredAuthentications=password,keyboard-interactive "root@$VM_IP" true 2>/dev/null; }
check "password login refused" password_refused

echo "fails=$fails"
[ "$fails" -eq 0 ]
