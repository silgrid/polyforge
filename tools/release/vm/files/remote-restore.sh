#!/bin/bash
# Runs on the VM as root, uploaded and started by vm/restore-from-mirror.sh (B6, dev.31): a new VM's channel from the
# mirror. Inputs (env): PUB_USER (the publishing account), MODE check | restore; restore reads a tar of the mirror's
# dl/channels, dl/keys, site, pointers, latest and ledger.tsv on stdin.
#  check    the VM is fresh (what vm/provision.sh leaves on a new machine): the ledger has its header only, dl/channels,
#           pointers/ and latest/ hold no file. Prints why not and exits 1 otherwise. A rebuild never overwrites a
#           channel: there is no --force.
#  restore  check again; unpack into a staging directory beside the root (same file system), then each part replaces
#           the fresh one (the provisioned placeholder page goes when the mirror has a site), the ledger is the
#           mirror's (append-only lifted for the copy, set again), everything owned by PUB_USER, files 0444 (the ledger
#           0644), directories 0755; dl/speedtest and incoming/ stay as provisioned. Prints `pf-channel status --json
#           --verify` run as PUB_USER, which the dev machine compares with the mirror's.
set -euo pipefail
: "${PUB_USER:?}" "${MODE:?}"
case $PUB_USER in [a-z_]*) ;; *) echo "bad PUB_USER" >&2; exit 1 ;; esac
case $PUB_USER in *[!a-z0-9_-]*) echo "bad PUB_USER" >&2; exit 1 ;; esac
R=${PF_CHANNEL_ROOT:-/srv/polyforge}   # the VM's channel root (the tests point it elsewhere, as pf-channel's)
PF_CHANNEL=${PF_CHANNEL:-/usr/local/bin/pf-channel}
PARTS=(dl/channels dl/keys site pointers latest)

fresh() {   # the channel is empty: nothing a rebuild could overwrite
  local why=() rows
  [ -f "$R/ledger.tsv" ] || why+=("$R/ledger.tsv missing (run vm/provision.sh first)")
  rows=$(grep -vc '^#' "$R/ledger.tsv" 2> /dev/null || true)
  [ "${rows:-0}" = 0 ] || why+=("ledger.tsv has $rows rows")
  for d in dl/channels pointers latest; do
    [ -z "$(find "$R/$d" -type f -print -quit 2> /dev/null)" ] || why+=("$R/$d holds files")
  done
  if [ ${#why[@]} -gt 0 ]; then printf 'not a fresh VM: %s\n' "${why[@]}" >&2; return 1; fi
  echo "fresh VM: empty ledger, no channel files"
}

case $MODE in
  check) fresh ;;
  restore)
    fresh
    stage=$(mktemp -d "$R/.restore.XXXXXX")
    trap 'rm -rf "$stage"' EXIT
    # GNU tar skips members with ../ and drops a leading /; only the expected parts are taken from it
    tar -x -C "$stage" --no-same-owner --no-same-permissions -f -
    for part in "${PARTS[@]}"; do
      [ -e "$stage/$part" ] || continue
      chown -R "$PUB_USER:$PUB_USER" "$stage/$part"
      find "$stage/$part" -type d -exec chmod 0755 {} +
      find "$stage/$part" -type f -exec chmod 0444 {} +
      [ -z "$(find "$stage/$part" ! -type f ! -type d -print -quit)" ] || { echo "$part: not only files and directories" >&2; exit 1; }
      mkdir -p "$(dirname "$R/$part")"
      rm -rf "${R:?}/${part:?}"
      mv "$stage/$part" "$R/$part"
      echo "restored $part: $(find "$R/$part" -type f | wc -l) files"
    done
    [ -f "$stage/ledger.tsv" ] || { echo "the mirror sent no ledger.tsv" >&2; exit 1; }
    chattr -a "$R/ledger.tsv"
    cat "$stage/ledger.tsv" > "$R/ledger.tsv"
    chown "$PUB_USER:$PUB_USER" "$R/ledger.tsv"
    chmod 0644 "$R/ledger.tsv"
    chattr +a "$R/ledger.tsv"
    echo "restored ledger.tsv: $(grep -vc '^#' "$R/ledger.tsv") rows, $(lsattr -d "$R/ledger.tsv" | awk '{print $1}')"
    runuser -u "$PUB_USER" -- env PF_CHANNEL_ROOT="$R" "$PF_CHANNEL" status --json --verify > "$stage/status.json"
    echo '--- status'
    cat "$stage/status.json"
    ;;
  *) echo "MODE must be check or restore" >&2; exit 2 ;;
esac
