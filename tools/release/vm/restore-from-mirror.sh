#!/bin/bash
# Usage: vm/restore-from-mirror.sh [--dry-run]. Only from a clean mirror onto a fresh VM: a rebuild never overwrites a
# channel.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=lib/root-ssh.sh
. "$here/lib/root-ssh.sh"
PUB_USER=${PUB_USER:-$PF_RELEASE_VM_PUB_USER}
MIRROR_ROOT=${MIRROR_ROOT:-$PF_RELEASE_MIRROR/root}
dry=0
case ${1:-} in --dry-run) dry=1 ;; '') ;; *) echo "usage: vm/restore-from-mirror.sh [--dry-run]" >&2; exit 2 ;; esac
die() { echo "restore-from-mirror: $*" >&2; exit 1; }
pfc_mirror() { PF_CHANNEL_ROOT=$MIRROR_ROOT python3 -I "$here/files/pf-channel" "$@"; }
view() {
  jq -S '{channels: (.channels | map_values({pointers: (.pointers | map_values(.sha256)), files: (.files | map_values({sha256, size})),
    unknown: (.unknown // [])})), site, keys, aliases, ledger: .ledger.sha256}' "$1"
}
work=$(mktemp -d)
trap 'rm -rf "$work"; rm -f "${VM_KNOWN_HOSTS:-}"' EXIT

vm_root_ssh
trap 'rm -rf "$work"; rm -f "$VM_KNOWN_HOSTS"' EXIT
for f in pf-channel pf-channel-ssh pf-vm-selfcheck; do
  want=$(sha256sum "$here/files/$f" | cut -d ' ' -f1)
  got=$("${ssh_root[@]}" "sha256sum /usr/local/bin/$f 2> /dev/null" | cut -d ' ' -f1)
  [ "$got" = "$want" ] || die "the VM's /usr/local/bin/$f is not the kit's (${got:-missing}): run vm/provision.sh first"
done
echo "VM $VM_IP: helpers = kit"

[ -d "$MIRROR_ROOT/dl/channels" ] || die "no mirror at $MIRROR_ROOT"
pfc_mirror status --json --verify > "$work/mirror.json"
[ "$(jq -r .lock "$work/mirror.json")" = free ] || die "the mirror's pf-channel lock is held"
bad=$(jq -r '.channels[] | ((.files | to_entries[] | select(.value.mismatch or .value.unledgered) | .key), (.unknown // [])[])' "$work/mirror.json")
[ -z "$bad" ] || die "the mirror is not clean (files that differ from its ledger, are not in it, or are unknown): $(head -5 <<< "$bad")"
parts=()
for p in dl/channels dl/keys site pointers latest ledger.tsv; do [ -e "$MIRROR_ROOT/$p" ] && parts+=("$p"); done
echo "mirror $MIRROR_ROOT: clean; $(cd "$MIRROR_ROOT" && find "${parts[@]}" -type f | wc -l) files, $(cd "$MIRROR_ROOT" && du -sb "${parts[@]}" | awk '{ s += $1 } END { print s }') bytes in ${parts[*]}"

vm_root_home=/root
remote=$vm_root_home/pf-restore
"${ssh_root[@]}" "install -d -m 0700 $remote && cat > $remote/remote-restore.sh" < "$here/files/remote-restore.sh"
"${ssh_root[@]}" "PUB_USER=$PUB_USER MODE=check bash $remote/remote-restore.sh" || die "the VM is not fresh: nothing restored"
if [ "$dry" = 1 ]; then echo "dry run: would copy ${parts[*]} to the VM and compare its status with the mirror's"; exit 0; fi

tar -C "$MIRROR_ROOT" -cf - "${parts[@]}" | "${ssh_root[@]}" "PUB_USER=$PUB_USER MODE=restore bash $remote/remote-restore.sh" > "$work/restore.out"
sed '/^--- status$/,$d' "$work/restore.out"
sed '1,/^--- status$/d' "$work/restore.out" > "$work/vm.json"

if ! cmp -s <(view "$work/vm.json") <(view "$work/mirror.json"); then
  diff <(view "$work/mirror.json") <(view "$work/vm.json") | head -20 || true
  die "the VM's channel differs from the mirror after the restore (above: < mirror, > VM)"
fi
bad=$(jq -r '.channels[] | (.files | to_entries[] | select(.value.mismatch or .value.unledgered) | .key)' "$work/vm.json")
[ -z "$bad" ] && [ "$(jq -r .ledger.append_only "$work/vm.json")" = true ] || die "the VM after the restore: files $bad, ledger append-only $(jq -r .ledger.append_only "$work/vm.json")"
echo "restored: the VM's channel = the mirror's ($(jq '[.channels[].files | length] | add // 0' "$work/vm.json") files, $(jq '[.channels[].pointers | length] | add // 0' "$work/vm.json") pointers, ledger $(jq -r '.ledger.rows' "$work/vm.json") rows, append-only); next: vm/vm-check.sh, then the DNS records"
