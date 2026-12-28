# shellcheck shell=bash
# Sourced by vm/provision.sh and vm/restore-from-mirror.sh. vm_root_ssh sets ssh_root, root's ssh to the VM, trusting only a key with
# VM_HOSTKEY's fingerprint, in a known_hosts file of this run; the user's ~/.ssh is neither read nor written.
# shellcheck source=../../lib/config.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../../lib/config.sh"
release_config_load || exit 1
VM_IP=${VM_IP:-$PF_RELEASE_VM_HOST}
VM_HOSTKEY=${VM_HOSTKEY:-${PF_RELEASE_VM_HOSTKEY:-}}
ROOT_KEY_FILE=${ROOT_KEY_FILE:-${PF_RELEASE_VM_ROOT_KEY:-}}
vm_root_ssh() {
  local got
  [ -n "$VM_HOSTKEY" ] && [ -n "$ROOT_KEY_FILE" ] ||
    { echo "needs VM_HOSTKEY and ROOT_KEY_FILE (release config PF_RELEASE_VM_HOSTKEY / PF_RELEASE_VM_ROOT_KEY)" >&2; exit 1; }
  VM_KNOWN_HOSTS=$(mktemp)
  trap 'rm -f "$VM_KNOWN_HOSTS"' EXIT
  ssh-keyscan -t ed25519 "$VM_IP" 2> /dev/null > "$VM_KNOWN_HOSTS"
  got=$(ssh-keygen -lf "$VM_KNOWN_HOSTS" 2> /dev/null | awk '{print $2}')
  [ "$got" = "$VM_HOSTKEY" ] || { echo "host key mismatch: ${got:-none} (want $VM_HOSTKEY)" >&2; exit 1; }
  ssh_root=(ssh -F /dev/null -o BatchMode=yes -o ConnectTimeout=10 -o IdentitiesOnly=yes -o IdentityAgent=none
    -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$VM_KNOWN_HOSTS" -i "$ROOT_KEY_FILE" "root@$VM_IP")
}
