#!/bin/bash
# Provision (or re-provision) the distribution VM from the dev machine. Idempotent.
# Usage: vm/provision.sh            (the VM, its host key, hosts, accounts and keys from the release config, lib/config.sh;
#                                     env overrides win; root's ssh trusts only the pinned host key, vm/lib/root-ssh.sh)
# Then: vm/restore-from-mirror.sh rebuilds a new VM's channel from the mirror (PROVISION.md: Rebuild from the mirror).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=lib/root-ssh.sh
. "$here/lib/root-ssh.sh"   # the release config; VM_IP, VM_HOSTKEY, ROOT_KEY_FILE; vm_root_ssh
SITE_HOST=${SITE_HOST:-${PF_RELEASE_SITE_ORIGIN#https://}}
DL_HOST=${DL_HOST:-${PF_RELEASE_DL_ORIGIN#https://}}
SSH_ALLOW_FROM=${SSH_ALLOW_FROM:-${PF_RELEASE_VM_SSH_ALLOW_FROM:-}}
PUB_USER=${PUB_USER:-$PF_RELEASE_VM_PUB_USER}
PUB_KEY_FILE=${PUB_KEY_FILE:-$PF_RELEASE_VM_PUB_KEY}
[ -n "$SSH_ALLOW_FROM" ] || { echo "provision needs SSH_ALLOW_FROM (release config PF_RELEASE_VM_SSH_ALLOW_FROM)" >&2; exit 1; }
# Refuse to talk to a machine whose host key changed; ssh_root trusts only that key.
vm_root_ssh

[ -f "$PUB_KEY_FILE" ] || ssh-keygen -q -t ed25519 -N '' -C "$PUB_USER@polyforge-publish" -f "$PUB_KEY_FILE"

# dl is only configured once its DNS record points at this VM (avoids failing ACME retries).
DL_ENABLED=0
[ "$(dig +short "$DL_HOST" @1.1.1.1 | tail -1)" = "$VM_IP" ] && DL_ENABLED=1
echo "dl enabled: $DL_ENABLED"

echo "kit helpers (compare with the sha256 the VM prints below):"
(cd "$here/files" && sha256sum pf-channel pf-channel-ssh pf-vm-selfcheck)

vm_root_home=/root   # root's home on the VM (the VM's path, not this machine's): provisioning stages its files there
stage=$vm_root_home/pf-provision
"${ssh_root[@]}" "rm -rf $stage && mkdir -p $stage/site"
tar -C "$here/files" -cf - . | "${ssh_root[@]}" "tar -C $stage -xf -"
tar -C "$here/site" -cf - . | "${ssh_root[@]}" "tar -C $stage/site -xf -"
"${ssh_root[@]}" "SITE_HOST=$SITE_HOST DL_HOST=$DL_HOST DL_ENABLED=$DL_ENABLED SSH_ALLOW_FROM=$SSH_ALLOW_FROM \
  PUB_USER=$PUB_USER PUB_KEY='$(cat "$PUB_KEY_FILE.pub")' STAGE_DIR=$stage bash $stage/remote-provision.sh"

# A fresh session must still get in after the sshd/ufw changes.
"${ssh_root[@]}" true && echo "root ssh: new session ok"
# The installed helpers are the kit's, byte for byte.
for f in pf-channel pf-channel-ssh pf-vm-selfcheck; do
  want=$(sha256sum "$here/files/$f" | cut -d ' ' -f1)
  got=$("${ssh_root[@]}" "sha256sum /usr/local/bin/$f" | cut -d ' ' -f1)
  [ "$got" = "$want" ] || { echo "installed $f differs from the kit" >&2; exit 1; }
done
echo "helpers: installed = kit"
