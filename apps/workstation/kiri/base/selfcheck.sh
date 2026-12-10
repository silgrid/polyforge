#!/bin/bash
# Self-check of base image B, inside B.
#   selfcheck.sh [--build] [ARCH]
# The Containerfile runs it as root with --build (last RUN, no network); test-in-image.sh runs it again in a
# container of the built image, as node and as root. ARCH is amd64 or arm64 (uname -m must match).
# B is Ubuntu, its CA certificates, the user and the state layout: no interpreter or tool of the product's (no Node,
# npm, python3, git, unzip, compiler, mise, govulncheck — they come after the start), no npm prefix setting (nvm
# refuses to work under one). With --build, HOME must be empty (the first mount of an empty named volume copies the
# image's HOME into it).
# Prints one `key=value` line per measured fact on stdout; any failed check exits 1 with `selfcheck: FAIL …`.
set -euo pipefail
build=0
if [[ ${1-} == --build ]]; then build=1; shift; fi
arch=${1-}

fail() { printf 'selfcheck: FAIL %s\n' "$*" >&2; exit 1; }
absent() { local path; for path; do [[ ! -e $path && ! -L $path ]] || fail "present: $path"; done; }

home=/var/lib/polyforge/station/home

# --- platform
# shellcheck source=/dev/null
. /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 24.04 ]] || fail "os $ID $VERSION_ID"
case "$(uname -m):$arch" in x86_64:amd64 | aarch64:arm64 | x86_64: | aarch64:) ;; *) fail "arch $(uname -m) for $arch" ;; esac
printf 'os=%s\narch=%s\n' "$PRETTY_NAME" "$(uname -m)"

# --- environment and user
[[ $HOME == "$home" ]] || fail "HOME=$HOME"
[[ ${PF_STATION_STATE-} == /var/lib/polyforge/station && ${PF_STATION_WORKSPACE-} == /workspace ]] || fail 'PF_STATION_*'
[[ ${DISABLE_AUTOUPDATER-} == 1 ]] || fail DISABLE_AUTOUPDATER
[[ $PATH == "$home/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" ]] || fail "PATH=$PATH"
for var in PI_CODING_AGENT_DIR CLAUDE_CONFIG_DIR NODE_VERSION YARN_VERSION NODE_OPTIONS NPM_CONFIG_PREFIX npm_config_prefix PREFIX; do
  [[ -z ${!var+set} ]] || fail "env $var is set"
done
if env | grep -q '^MISE_'; then fail "env MISE_* is set: $(env | grep '^MISE_' | cut -d= -f1 | tr '\n' ' ')"; fi
[[ $(getent passwd node) == "node:x:1000:1000::$home:/bin/bash" ]] || fail "passwd node: $(getent passwd node)"
[[ $(getent group node) == node:x:1000: ]] || fail "group node: $(getent group node)"
! getent passwd ubuntu > /dev/null || fail 'user ubuntu exists'
[[ $(getent passwd 1000 | cut -d: -f1) == node ]] || fail 'uid 1000 is not node'
absent /home/ubuntu
[[ $(stat -c '%u:%g %a' "$home") == '1000:1000 700' ]] || fail "HOME $(stat -c '%u:%g %a' "$home")"
[[ $(stat -c '%u:%g %a' /var/lib/polyforge/station) == '1000:1000 700' ]] || fail 'state directory'
[[ $(stat -c '%u:%g %a' /workspace) == '1000:1000 750' ]] || fail 'workspace directory'
if ((build)); then
  left=$(find "$home" -mindepth 1 -maxdepth 1 -printf '%f ')
  [[ -z $left ]] || fail "HOME is not empty: $left"
fi

# --- what B leaves to the start: none of these anywhere on PATH or in the usual places
for tool in node nodejs npm npx corepack yarn python3 python git unzip ssh curl gcc cc make mise govulncheck go pf pi claude gh; do
  ! command -v "$tool" > /dev/null || fail "$tool on PATH ($(command -v "$tool"))"
done
absent /opt/polyforge /usr/local/go /usr/local/lib/mise /etc/npmrc /usr/etc/npmrc "$home/.npmrc"

# --- what B carries: the CA bundle, and the tools stage 0's entrypoint and the station's own installers use
test -s /etc/ssl/certs/ca-certificates.crt || fail 'CA bundle'
for tool in bash sh setsid flock setpriv script tar gzip sha256sum install mv getent find awk du apt-get dpkg dpkg-query; do
  command -v "$tool" > /dev/null || fail "$tool missing"
done
test -s /usr/share/keyrings/ubuntu-archive-keyring.gpg || fail 'Ubuntu archive keyring (system-packages.ts signed-by)'
printf 'ca-certificates=%s\n' "$(dpkg-query -W -f='${Version}' ca-certificates)"

# --- no setuid/setgid surprises: exactly ubuntu:24.04's; nothing world-writable. Root only: an unprivileged find skips
# what it cannot read.
if [[ $(id -u) == 0 ]]; then
  allowed='/usr/bin/chage
/usr/bin/chfn
/usr/bin/chsh
/usr/bin/expiry
/usr/bin/gpasswd
/usr/bin/mount
/usr/bin/newgrp
/usr/bin/passwd
/usr/bin/su
/usr/bin/umount
/usr/sbin/pam_extrausers_chkpwd
/usr/sbin/unix_chkpwd'
  found=$(find / -xdev \( -path /proc -o -path /sys -o -path /dev \) -prune -o -type f -perm /6000 -print | LC_ALL=C sort)
  [[ $found == "$allowed" ]] || fail "setuid/setgid files differ from the list: $(diff <(printf '%s\n' "$allowed") <(printf '%s\n' "$found") | tr '\n' ' ')"
  writable=$(find / -xdev \( -path /proc -o -path /sys -o -path /dev -o -path /tmp -o -path /var/tmp -o -path /run/lock \) -prune \
    -o \( -type f -o -type d \) -perm -0002 -print)
  [[ -z $writable ]] || fail "world-writable: $writable"
  printf 'setuid=%s\n' "$(printf '%s\n' "$found" | wc -l)"
  printf 'packages=%s\n' "$(dpkg-query -W -f='${binary:Package}\n' | wc -l)"
fi
if ((build)); then
  left=$(find /tmp /var/tmp -mindepth 1 -maxdepth 1 -printf '%p ')
  [[ -z $left ]] || fail "left in /tmp or /var/tmp: $left"
fi
printf 'selfcheck=ok\n'
