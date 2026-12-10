#!/bin/bash
# Runs on the VM as root (uploaded by vm/provision.sh). Idempotent: safe to rerun.
# Inputs (env): SITE_HOST DL_HOST DL_ENABLED(0|1) SSH_ALLOW_FROM PUB_USER (the publishing account) PUB_KEY
#   DEVLIST_KEY (the developer-list key's public half) STAGE_DIR
set -euo pipefail
: "${SITE_HOST:?}" "${DL_HOST:?}" "${DL_ENABLED:?}" "${SSH_ALLOW_FROM:?}" "${PUB_USER:?}" "${PUB_KEY:?}" "${DEVLIST_KEY:?}" "${STAGE_DIR:?}"
case $PUB_USER in [a-z_]*) ;; *) echo "bad PUB_USER" >&2; exit 1 ;; esac
case $PUB_USER in *[!a-z0-9_-]*) echo "bad PUB_USER" >&2; exit 1 ;; esac
export DEBIAN_FRONTEND=noninteractive
log() { printf '== %s\n' "$*"; }

log "swap (1 GiB)"
if ! swapon --show=NAME --noheadings | grep -qx /swapfile; then
  [ -f /swapfile ] || { fallocate -l 1G /swapfile; chmod 600 /swapfile; mkswap /swapfile >/dev/null; }
  swapon /swapfile
fi
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
echo 'vm.swappiness=10' > /etc/sysctl.d/90-pf-swap.conf
sysctl -q -p /etc/sysctl.d/90-pf-swap.conf

log "packages (caddy from the official apt repo, held)"
if [ ! -f /etc/apt/sources.list.d/caddy-stable.list ]; then
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key \
    | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt \
    > /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
fi
apt-get update -qq
apt-get install -y -qq caddy rsync python3 ufw chrony unattended-upgrades >/dev/null
apt-mark hold caddy >/dev/null

log "publishing account $PUB_USER (no password, no sudo, forced command pf-channel-ssh)"
id "$PUB_USER" >/dev/null 2>&1 || useradd --create-home --home-dir "/home/$PUB_USER" --shell /bin/sh "$PUB_USER"
passwd -l "$PUB_USER" >/dev/null
# The channel tooling: pf-channel (the only writer of the channel), its forced command, rrsync for uploads.
test -x /usr/bin/rrsync || { echo "rrsync missing (rsync package)" >&2; exit 1; }
install -m 0755 "$STAGE_DIR/pf-channel" /usr/local/bin/pf-channel
install -m 0755 "$STAGE_DIR/pf-channel-ssh" /usr/local/bin/pf-channel-ssh
sha256sum /usr/local/bin/pf-channel /usr/local/bin/pf-channel-ssh
ssh_dir=/home/$PUB_USER/.ssh
install -d -m 0700 -o "$PUB_USER" -g "$PUB_USER" "$ssh_dir"
printf 'from="%s",restrict,command="/usr/local/bin/pf-channel-ssh" %s\n' "$SSH_ALLOW_FROM" "$PUB_KEY" > "$ssh_dir/authorized_keys"
chown "$PUB_USER:$PUB_USER" "$ssh_dir/authorized_keys"
chmod 0600 "$ssh_dir/authorized_keys"

log "directories"
# The developer list's directory; only pf-dev-hashes writes the list in it, provisioning never does.
install -d -m 0755 -o root -g root /etc/polyforge /etc/polyforge/site
install -d -m 0755 -o "$PUB_USER" -g "$PUB_USER" /srv/polyforge /srv/polyforge/dl /srv/polyforge/site /srv/polyforge/dl/speedtest
install -d -m 0700 -o "$PUB_USER" -g "$PUB_USER" /srv/polyforge/incoming
install -d -m 0755 -o "$PUB_USER" -g "$PUB_USER" /srv/polyforge/dl/channels /srv/polyforge/pointers
# Stable "latest" URL targets: written by pf-channel (the publishing account), read by Caddy per request (dl-block.caddy). Not under dl/.
install -d -m 0755 -o "$PUB_USER" -g "$PUB_USER" /srv/polyforge/latest
# The placeholder home page only until the site is published through pf-channel (S2): never overwrite a published one.
[ -e /srv/polyforge/site/index.html ] || install -m 0444 -o "$PUB_USER" -g "$PUB_USER" "$STAGE_DIR/site/index.html" /srv/polyforge/site/index.html
# ledger.tsv: append-only for everyone but root (chattr +a); pf-channel only ever opens it O_APPEND.
if [ ! -e /srv/polyforge/ledger.tsv ]; then
  printf '# path\tsha256\tkind\tversion\tpublished\tpruned\trun\n' > /srv/polyforge/ledger.tsv
  chown "$PUB_USER:$PUB_USER" /srv/polyforge/ledger.tsv
  chmod 0644 /srv/polyforge/ledger.tsv
fi
lsattr -d /srv/polyforge/ledger.tsv | awk '{print $1}' | grep -q a || chattr +a /srv/polyforge/ledger.tsv
lsattr -d /srv/polyforge/ledger.tsv
if [ ! -f /srv/polyforge/dl/speedtest/test-100m.bin ]; then
  head -c 100M /dev/urandom > /srv/polyforge/dl/speedtest/test-100m.bin
  chown "$PUB_USER:$PUB_USER" /srv/polyforge/dl/speedtest/test-100m.bin
  chmod 0444 /srv/polyforge/dl/speedtest/test-100m.bin
fi

log "developer list writer (root's forced command pf-dev-hashes, its own key)"
case $DEVLIST_KEY in ssh-ed25519\ *) ;; *) echo "bad DEVLIST_KEY" >&2; exit 1 ;; esac
case $DEVLIST_KEY in *[!A-Za-z0-9+/=@._\ -]*) echo "bad DEVLIST_KEY" >&2; exit 1 ;; esac
install -m 0755 "$STAGE_DIR/pf-dev-hashes" /usr/local/bin/pf-dev-hashes
sha256sum /usr/local/bin/pf-dev-hashes
# Root's other keys (the provisioning key among them) stay byte for byte: only the line naming this forced command
# is replaced, through a temp file renamed over the original.
devlist_cmd='command="/usr/local/bin/pf-dev-hashes"'
root_ssh=$(getent passwd root | cut -d: -f6)/.ssh
install -d -m 0700 -o root -g root "$root_ssh"
touch "$root_ssh/authorized_keys"
ak_tmp=$(mktemp "$root_ssh/.authorized_keys.XXXXXX")
rc=0; grep -vF "$devlist_cmd" "$root_ssh/authorized_keys" > "$ak_tmp" || rc=$?
[ "$rc" -le 1 ] || { rm -f "$ak_tmp"; echo "could not read root's authorized_keys" >&2; exit 1; }
printf 'from="%s",restrict,%s %s\n' "$SSH_ALLOW_FROM" "$devlist_cmd" "$DEVLIST_KEY" >> "$ak_tmp"
chmod 0600 "$ak_tmp"
mv -f "$ak_tmp" "$root_ssh/authorized_keys"

log "Caddyfile"
if [ "$DL_ENABLED" = 1 ]; then
  sed -e "s/__DL_HOST__/$DL_HOST/" -e "s/__SITE_HOST__/$SITE_HOST/" "$STAGE_DIR/dl-block.caddy" > "$STAGE_DIR/dl-block.rendered"
else
  printf '# %s is not served yet: its DNS record does not point here.\n' "$DL_HOST" > "$STAGE_DIR/dl-block.rendered"
fi
awk -v site="$SITE_HOST" -v dlfile="$STAGE_DIR/dl-block.rendered" '
  /__DL_BLOCK__/ { while ((getline l < dlfile) > 0) print l; next }
  { gsub(/__SITE_HOST__/, site); print }' "$STAGE_DIR/Caddyfile.tmpl" > "$STAGE_DIR/Caddyfile"
caddy fmt "$STAGE_DIR/Caddyfile" | diff -q - "$STAGE_DIR/Caddyfile" >/dev/null || echo "note: Caddyfile not in caddy fmt form"
install -d -m 0755 -o caddy -g caddy /var/log/caddy
# Validate as caddy: validation opens the log files, and root-created ones would lock the service out.
find /var/log/caddy -maxdepth 1 -type f ! -user caddy -delete
cf=$(mktemp /tmp/Caddyfile.XXXXXX)
install -m 0644 "$STAGE_DIR/Caddyfile" "$cf"
if ! out=$(runuser -u caddy -- caddy validate --config "$cf" --adapter caddyfile 2>&1); then
  printf '%s\n' "$out" | tail -5 >&2; rm -f "$cf"; exit 1
fi
rm -f "$cf"
echo "Caddyfile valid"
install -m 0644 "$STAGE_DIR/Caddyfile" /etc/caddy/Caddyfile
systemctl enable --now caddy >/dev/null
systemctl reload caddy

log "sshd hardening"
install -m 0644 "$STAGE_DIR/10-pf.conf" /etc/ssh/sshd_config.d/10-pf.conf
sshd -t
systemctl reload ssh

log "daily self-check (pf-vm-check.timer: pf-vm-selfcheck as $PUB_USER, read only)"
install -m 0755 "$STAGE_DIR/pf-vm-selfcheck" /usr/local/bin/pf-vm-selfcheck
sha256sum /usr/local/bin/pf-vm-selfcheck
sed "s/__PUB_USER__/$PUB_USER/" "$STAGE_DIR/pf-vm-check.service.tmpl" > /etc/systemd/system/pf-vm-check.service
install -m 0644 "$STAGE_DIR/pf-vm-check.timer" /etc/systemd/system/pf-vm-check.timer
printf 'SITE_HOST=%s\nDL_HOST=%s\nDL_ENABLED=%s\n' "$SITE_HOST" "$DL_HOST" "$DL_ENABLED" > /etc/pf-vm-check.env
chmod 0644 /etc/systemd/system/pf-vm-check.service /etc/pf-vm-check.env
systemctl daemon-reload
systemctl enable --now pf-vm-check.timer >/dev/null
# One run now: the result is there before the timer's first (vm-check reads it); a FAIL does not stop provisioning.
systemctl start pf-vm-check.service || echo "note: the self-check reported FAIL (journalctl -u pf-vm-check -p err)"

log "ufw"
ufw --force default deny incoming >/dev/null
ufw --force default allow outgoing >/dev/null
ufw allow proto tcp from "$SSH_ALLOW_FROM" to any port 22 comment 'ssh: dev machine' >/dev/null
ufw allow 80/tcp comment 'http (acme, redirect)' >/dev/null
ufw allow 443/tcp comment 'https' >/dev/null
ufw --force enable >/dev/null
ufw status verbose | sed -n '1,20p'

log "done"
