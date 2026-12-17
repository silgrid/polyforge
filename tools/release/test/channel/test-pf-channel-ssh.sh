#!/usr/bin/env bash
# The forced command vm/files/pf-channel-ssh: every allowed command reaches pf-channel (or rrsync) with exactly the
# expected argv; everything else is refused with exit 2 and reaches nothing. Runs a copy whose two program paths point
# at recorders, under dash (Ubuntu's /bin/sh). Exit 0 = every case passes.
# Single quotes are meant: the recorders and the refused commands must reach the forced command unexpanded.
# shellcheck disable=SC2016
set -uo pipefail
HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
SRC=$HERE/../../vm/files/pf-channel-ssh
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
printf '#!/bin/sh\nfor a; do printf "[%%s]" "$a"; done > %s/argv\n' "$T" > "$T/pf-channel"
printf '#!/bin/sh\n{ printf "rrsync"; for a; do printf "[%%s]" "$a"; done; } > %s/argv\n' "$T" > "$T/rrsync"
chmod +x "$T/pf-channel" "$T/rrsync"
sed -e "s#^PF_CHANNEL=.*#PF_CHANNEL=$T/pf-channel#" -e "s#^RRSYNC=.*#RRSYNC=$T/rrsync#" "$SRC" > "$T/ssh-cmd"
SH=$(command -v dash || echo sh)
pass=0 fail=0
R=20261202T120000Z-test-0-0-1-dev-1
S=$(printf '%064d' 0 | tr 0 a)
allow() {   # allow COMMAND ARGV
  rm -f "$T/argv"
  if SSH_ORIGINAL_COMMAND=$1 "$SH" "$T/ssh-cmd" > /dev/null 2>&1 && [[ $(cat "$T/argv" 2> /dev/null) == "$2" ]]; then pass=$((pass + 1))
  else fail=$((fail + 1)); printf 'FAIL 应允许：%q → 要 %s 得 %s\n' "$1" "$2" "$(cat "$T/argv" 2> /dev/null)"; fi
}
deny() {   # deny COMMAND
  rm -f "$T/argv"
  SSH_ORIGINAL_COMMAND=$1 "$SH" "$T/ssh-cmd" > /dev/null 2>&1
  local rc=$?
  if [[ $rc == 2 && ! -e $T/argv ]]; then pass=$((pass + 1)); else fail=$((fail + 1)); printf 'FAIL 应拒绝：%q（rc=%s，argv=%s）\n' "$1" "$rc" "$(cat "$T/argv" 2> /dev/null)"; fi
}
ping_ok() { [[ $(SSH_ORIGINAL_COMMAND=ping "$SH" "$T/ssh-cmd") == pong ]]; }
if ping_ok; then pass=$((pass + 1)); else fail=$((fail + 1)); echo 'FAIL ping'; fi

allow 'status' '[status]'
allow 'status --json --verify' '[status][--json][--verify]'
allow 'ledger' '[ledger]'
allow "promote $R --dry-run" "[promote][$R][--dry-run]"
allow "promote $R --confirm 0.0.1-dev.1" "[promote][$R][--confirm][0.0.1-dev.1]"
allow 'prune test --dry-run' '[prune][test][--dry-run]'
allow 'prune dev --dry-run' '[prune][dev][--dry-run]'
allow "prune rc --confirm $S" "[prune][rc][--confirm][$S]"
allow "prune dev --confirm $S" "[prune][dev][--confirm][$S]"
allow "revert test --snapshot - --confirm $S" "[revert][test][--snapshot][-][--confirm][$S]"
allow "revert dev --snapshot - --confirm $S" "[revert][dev][--snapshot][-][--confirm][$S]"
allow 'revert rc bundle/linux-amd64 --to-version 0.3.0-rc.3 --confirm 0.3.0-rc.3' '[revert][rc][bundle/linux-amd64][--to-version][0.3.0-rc.3][--confirm][0.3.0-rc.3]'
allow 'revert rc linux-client/linux-amd64 --to-version 0.3.0-rc.3 --confirm 0.3.0-rc.3' '[revert][rc][linux-client/linux-amd64][--to-version][0.3.0-rc.3][--confirm][0.3.0-rc.3]'
deny 'revert rc bundle/amd64 --to-version 0.3.0-rc.3 --confirm 0.3.0-rc.3'
deny 'revert rc base/amd64 --to-version 0.3.0-rc.3 --confirm 0.3.0-rc.3'
allow "prune release --confirm $S" "[prune][release][--confirm][$S]"
deny 'prune stable --dry-run'
allow 'revert dev bundle/linux-amd64 --to-version 0.3.0-dev.20261217.1 --confirm 0.3.0-dev.20261217.1' '[revert][dev][bundle/linux-amd64][--to-version][0.3.0-dev.20261217.1][--confirm][0.3.0-dev.20261217.1]'
allow 'revert release aihub/arm64 --to-version 0.3.0-rc.1 --confirm 0.3.0-rc.1' '[revert][release][aihub/arm64][--to-version][0.3.0-rc.1][--confirm][0.3.0-rc.1]'
deny 'revert release aihub/riscv64 --to-version 0.3.0-rc.1 --confirm 0.3.0-rc.1'
allow 'purge-test --confirm test' '[purge-test][--confirm][test]'
allow "drop-incoming $R" "[drop-incoming][$R]"
allow 'refresh-aliases' '[refresh-aliases]'
allow "rsync --server -logDtpre.iLsfxCIvu --partial . $R/" 'rrsync[-wo][-no-del][/srv/polyforge/incoming]'

deny ''
deny 'id'
deny 'ping extra'
deny 'status; id'
deny 'status && id'
deny 'status $(id)'
deny 'status `id`'
deny 'status | id'
deny 'status > /tmp/x'
deny 'status *'
deny 'status --json --json --json'
deny $'status\nid'
deny 'ledger extra'
deny 'promote ../etc --dry-run'
deny "promote $R"
deny "promote $R --confirm"
deny "promote $R --confirm v1"
deny "promote $R --dry-run extra"
deny 'prune prod --dry-run'
deny 'prune test --confirm abc'
deny "revert test --snapshot /etc/passwd --confirm $S"
deny 'revert test mac --to-version 0.0.1 --confirm 0.0.2'
deny 'revert test mac/../x --to-version 0.0.1 --confirm 0.0.1'
deny 'purge-test --confirm dev'
deny 'drop-incoming ..'
deny 'refresh-aliases dev'
deny 'refresh-aliases --all'
deny "rsync --server --sender -logDtpre.iLsfxCIvu . $R/"
deny 'scp -t /srv'
deny 'sh -c id'
deny "promote $(printf 'x%.0s' {1..400})"

printf '\n通过 %d，失败 %d\n' "$pass" "$fail"
(( fail == 0 ))
