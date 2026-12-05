#!/bin/bash
# Rebuild a new distribution VM's channel from the mirror (B6, dev.31; plan v1 §9.2 `--restore-from-mirror`). The
# mirror (the release config's PF_RELEASE_MIRROR/root, the same pf-channel root the VM serves) equals the VM after
# every publish, so a lost VM comes back from it: a new machine, vm/provision.sh, this script, vm/vm-check.sh, then
# the DNS records (PROVISION.md: Rebuild from the mirror).
#  1. root's ssh with the pinned host key (vm/lib/root-ssh.sh); the VM's pf-channel, pf-channel-ssh and
#     pf-vm-selfcheck are the kit's (else run vm/provision.sh first);
#  2. the mirror is clean (`pf-channel status --json --verify` there: lock free, no file differs from its ledger or
#     is missing from it, no unknown file): a broken mirror is not copied;
#  3. the VM is fresh (files/remote-restore.sh check: empty ledger, no channel file): a rebuild never overwrites a
#     channel, there is no --force;
#  4. a tar of the mirror's dl/channels, dl/keys, site, pointers, latest and ledger.tsv over that ssh into
#     remote-restore.sh restore (owner the publishing account, files 0444, the ledger append-only again);
#  5. the VM's `pf-channel status --json --verify` equals the mirror's: each channel's pointers, files (sha256, size)
#     and unknown files, the site and key files, the latest aliases, the ledger's sha256. Exit 0 only then.
# Usage: vm/restore-from-mirror.sh [--dry-run]   (--dry-run: steps 1–3 and what would be copied; nothing written)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=lib/root-ssh.sh
. "$here/lib/root-ssh.sh"   # the release config; VM_IP, VM_HOSTKEY, ROOT_KEY_FILE; vm_root_ssh
PUB_USER=${PUB_USER:-$PF_RELEASE_VM_PUB_USER}
MIRROR_ROOT=${MIRROR_ROOT:-$PF_RELEASE_MIRROR/root}
dry=0
case ${1:-} in --dry-run) dry=1 ;; '') ;; *) echo "usage: vm/restore-from-mirror.sh [--dry-run]" >&2; exit 2 ;; esac
die() { echo "restore-from-mirror: $*" >&2; exit 1; }
pfc_mirror() { PF_CHANNEL_ROOT=$MIRROR_ROOT python3 -I "$here/files/pf-channel" "$@"; }
# view STATUS_JSON: the comparable part of a `pf-channel status --json` (no time, disk, lock or helpers)
view() {
  jq -S '{channels: (.channels | map_values({pointers: (.pointers | map_values(.sha256)), files: (.files | map_values({sha256, size})),
    unknown: (.unknown // [])})), site, keys, aliases, ledger: .ledger.sha256}' "$1"
}
work=$(mktemp -d)
trap 'rm -rf "$work"; rm -f "${VM_KNOWN_HOSTS:-}"' EXIT

# 1. the VM and its tools
vm_root_ssh
trap 'rm -rf "$work"; rm -f "$VM_KNOWN_HOSTS"' EXIT
for f in pf-channel pf-channel-ssh pf-vm-selfcheck; do
  want=$(sha256sum "$here/files/$f" | cut -d ' ' -f1)
  got=$("${ssh_root[@]}" "sha256sum /usr/local/bin/$f 2> /dev/null" | cut -d ' ' -f1)
  [ "$got" = "$want" ] || die "the VM's /usr/local/bin/$f is not the kit's (${got:-missing}): run vm/provision.sh first"
done
echo "VM $VM_IP: helpers = kit"

# 2. the mirror
[ -d "$MIRROR_ROOT/dl/channels" ] || die "no mirror at $MIRROR_ROOT"
pfc_mirror status --json --verify > "$work/mirror.json"
[ "$(jq -r .lock "$work/mirror.json")" = free ] || die "the mirror's pf-channel lock is held"
bad=$(jq -r '.channels[] | ((.files | to_entries[] | select(.value.mismatch or .value.unledgered) | .key), (.unknown // [])[])' "$work/mirror.json")
[ -z "$bad" ] || die "the mirror is not clean (files that differ from its ledger, are not in it, or are unknown): $(head -5 <<< "$bad")"
parts=()
for p in dl/channels dl/keys site pointers latest ledger.tsv; do [ -e "$MIRROR_ROOT/$p" ] && parts+=("$p"); done
echo "mirror $MIRROR_ROOT: clean; $(cd "$MIRROR_ROOT" && find "${parts[@]}" -type f | wc -l) files, $(cd "$MIRROR_ROOT" && du -sb "${parts[@]}" | awk '{ s += $1 } END { print s }') bytes in ${parts[*]}"

# 3. the VM is fresh; remote-restore.sh is uploaded each time (root's home on the VM: the VM's path, not this machine's)
vm_root_home=/root
remote=$vm_root_home/pf-restore
"${ssh_root[@]}" "install -d -m 0700 $remote && cat > $remote/remote-restore.sh" < "$here/files/remote-restore.sh"
"${ssh_root[@]}" "PUB_USER=$PUB_USER MODE=check bash $remote/remote-restore.sh" || die "the VM is not fresh: nothing restored"
if [ "$dry" = 1 ]; then echo "dry run: would copy ${parts[*]} to the VM and compare its status with the mirror's"; exit 0; fi

# 4. copy
tar -C "$MIRROR_ROOT" -cf - "${parts[@]}" | "${ssh_root[@]}" "PUB_USER=$PUB_USER MODE=restore bash $remote/remote-restore.sh" > "$work/restore.out"
sed '/^--- status$/,$d' "$work/restore.out"
sed '1,/^--- status$/d' "$work/restore.out" > "$work/vm.json"

# 5. the VM equals the mirror
if ! cmp -s <(view "$work/vm.json") <(view "$work/mirror.json"); then
  diff <(view "$work/mirror.json") <(view "$work/vm.json") | head -20 || true
  die "the VM's channel differs from the mirror after the restore (above: < mirror, > VM)"
fi
bad=$(jq -r '.channels[] | (.files | to_entries[] | select(.value.mismatch or .value.unledgered) | .key)' "$work/vm.json")
[ -z "$bad" ] && [ "$(jq -r .ledger.append_only "$work/vm.json")" = true ] || die "the VM after the restore: files $bad, ledger append-only $(jq -r .ledger.append_only "$work/vm.json")"
echo "restored: the VM's channel = the mirror's ($(jq '[.channels[].files | length] | add // 0' "$work/vm.json") files, $(jq '[.channels[].pointers | length] | add // 0' "$work/vm.json") pointers, ledger $(jq -r '.ledger.rows' "$work/vm.json") rows, append-only); next: vm/vm-check.sh, then the DNS records"
