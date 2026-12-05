#!/bin/bash
# Self-check of base image B, inside B.
#   selfcheck.sh [--build] NODE_VERSION MISE_VERSION GOVULNCHECK_VERSION [ARCH]
# The Containerfile runs it as root with --build (last RUN, no network); test-in-image.sh runs it again in a
# container of the built image, as node and as root. ARCH is amd64 or arm64 (uname -m must match).
# With --build, HOME must be empty (the first mount of an empty named volume copies the image's HOME into it),
# so every tool that writes state (npm, mise, govulncheck) runs with a scratch HOME here.
# Prints one `key=value` line per measured version on stdout; any failed check exits 1 with `selfcheck: FAIL …`.
set -euo pipefail
build=0
if [[ ${1-} == --build ]]; then build=1; shift; fi
node_version=${1:?NODE_VERSION} mise_version=${2:?MISE_VERSION} govulncheck_version=${3:?GOVULNCHECK_VERSION} arch=${4-}

fail() { printf 'selfcheck: FAIL %s\n' "$*" >&2; exit 1; }
check() { local what=$1; shift; "$@" > /dev/null 2>&1 || fail "$what"; }
absent() { local path; for path; do [[ ! -e $path && ! -L $path ]] || fail "present: $path"; done; }

home=/var/lib/polyforge/station/home
node=/opt/polyforge/node

# --- platform
# shellcheck source=/dev/null
. /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 24.04 ]] || fail "os $ID $VERSION_ID"
case "$(uname -m):$arch" in x86_64:amd64 | aarch64:arm64 | x86_64: | aarch64:) ;; *) fail "arch $(uname -m) for $arch" ;; esac
printf 'os=%s\narch=%s\n' "$PRETTY_NAME" "$(uname -m)"

# --- environment and user (the layout of node:24-bookworm-slim + the dev.25 runtime image)
[[ $HOME == "$home" ]] || fail "HOME=$HOME"
[[ ${PF_STATION_STATE-} == /var/lib/polyforge/station && ${PF_STATION_WORKSPACE-} == /workspace ]] || fail 'PF_STATION_*'
[[ ${DISABLE_AUTOUPDATER-} == 1 ]] || fail DISABLE_AUTOUPDATER
case ":$PATH:" in *:/usr/local/bin:*:$home/.local/bin:*) ;; *) fail "PATH=$PATH" ;; esac
[[ ${MISE_CONFIG_DIR-} == "$home/.config/mise" && ${MISE_DATA_DIR-} == "$home/.local/share/mise" &&
   ${MISE_CACHE_DIR-} == "$home/.cache/mise" && ${MISE_STATE_DIR-} == "$home/.local/state/mise" ]] || fail 'MISE_*_DIR'
for var in PI_CODING_AGENT_DIR CLAUDE_CONFIG_DIR NODE_VERSION YARN_VERSION NODE_OPTIONS NPM_CONFIG_PREFIX; do
  [[ -z ${!var+set} ]] || fail "env $var is set"
done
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

# --- private Node: the station runs it by absolute path; /usr/local/bin/{node,npm,npx} are root's links to it
[[ $("$node/bin/node" --version) == "v$node_version" ]] || fail "node $("$node/bin/node" --version)"
for tool in node npm npx; do
  [[ $(readlink "/usr/local/bin/$tool") == "$node/bin/$tool" ]] || fail "/usr/local/bin/$tool"
done
[[ $(node --version) == "v$node_version" ]] || fail 'node on PATH'
absent "$node/include" "$node/share" "$node/lib/node_modules/corepack" "$node/bin/corepack" /opt/yarn-*
# go, gofmt: Go only builds govulncheck in a throwaway stage; a project's Go comes from mise.
for tool in corepack yarn yarnpkg nodejs pf pi claude go gofmt; do ! command -v "$tool" > /dev/null || fail "$tool on PATH"; done
absent /usr/local/go
test -s "$node/LICENSE" || fail 'Node LICENSE'
# harnesses.ts systemExecutable: npm's real path and every directory up to / are root's and not group/other
# writable, else the station refuses to install harnesses with it.
"$node/bin/node" -e '
  const { realpathSync, lstatSync } = require("node:fs"); const { dirname } = require("node:path");
  for (let p = realpathSync("/usr/local/bin/npm"); ; p = dirname(p)) {
    const { uid, mode } = lstatSync(p);
    if (uid !== 0 || (mode & 0o022)) { console.error(p, uid, (mode & 0o7777).toString(8)); process.exit(1); }
    if (p === "/") break;
  }' || fail 'npm path is not root-controlled'
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
# npm turns on Node's compile cache under os.tmpdir(): a root-owned /tmp/node-compile-cache must not stay in B.
export TMPDIR=$scratch
npm_version=$(HOME=$scratch npm --version --logs-max=0 --no-update-notifier)
[[ $(HOME=$scratch npm --logs-max=0 --no-update-notifier config get prefix) == "$scratch/.local" ]] || fail 'npm prefix'
# The prefix comes from $node/etc/npmrc (npm's builtin globalconfig, under the private Node, not /usr/local).
# shellcheck disable=SC2016 # npm expands ${HOME} itself
grep -qx 'prefix=${HOME}/.local' "$node/etc/npmrc" || fail 'npmrc'
printf 'node=%s\nnpm=%s\n' "$("$node/bin/node" --version)" "$npm_version"

# --- python3: full package (ctypes for workspace-worker.py's Landlock/seccomp, pty for the terminal, zipfile)
[[ $(readlink -f /usr/bin/python3) == /usr/bin/python3.12 ]] || fail 'python3 is not 3.12'
check 'python3 stdlib imports' /usr/bin/python3 -I -S -c \
  'import base64, ctypes, errno, fcntl, json, os, platform, pty, re, secrets, selectors, signal, stat, struct, sys, termios, time, zipfile; ctypes.CDLL(None, use_errno=True).prctl'
check 'python3 imports (site)' /usr/bin/python3 -I -c 'import ctypes, pty, zipfile'
printf 'python3=%s\n' "$(/usr/bin/python3 --version)"

# --- other tools the product runs (file:line in README.md)
for tool in /bin/bash /usr/bin/script /usr/bin/setpriv; do test -x "$tool" || fail "$tool"; done
for tool in git ssh unzip curl flock setpriv tar gzip du awk find getent sha256sum install mv; do
  command -v "$tool" > /dev/null || fail "$tool missing"
done
test -s /etc/ssl/certs/ca-certificates.crt || fail 'CA bundle'
# libatomic1: Node >= 26 installed through mise needs it (Containerfile, apt line).
test -f "/usr/lib/$(uname -m)-linux-gnu/libatomic.so.1" || fail 'libatomic.so.1 (libatomic1)'
# curl (level 3): HTTPS through the system CA bundle, as the terminal's and the agents' shells use it.
curl_out=$(curl --version) || fail 'curl --version'
[[ $(head -n 1 <<< "$curl_out") == 'curl '* ]] || fail "curl --version: $curl_out"
grep -q '^Protocols:.* https' <<< "$curl_out" || fail 'curl without https'
printf 'git=%s\nssh=%s\nunzip=%s\ncurl=%s\n' "$(git --version)" "$(ssh -V 2>&1)" "$(unzip -v | head -n 1)" "$(head -n 1 <<< "$curl_out")"
# build-essential (level 4): gcc, g++, make and the C library headers; a C and a C++ file compile, link and run, and
# make drives a build (in the scratch directory, nothing left behind).
for tool in gcc g++ cc c++ make; do command -v "$tool" > /dev/null || fail "$tool missing (build-essential)"; done
mkdir "$scratch/cc"
printf '#include <stdio.h>\nint main(void) { puts("cc-ok"); return 0; }\n' > "$scratch/cc/hello.c"
printf '#include <iostream>\nint main() { std::cout << "cxx-ok" << std::endl; }\n' > "$scratch/cc/hello.cc"
# shellcheck disable=SC2016 # make's own variables.
printf 'all: hello hello-cxx\nhello: hello.c\n\t$(CC) -o $@ $<\nhello-cxx: hello.cc\n\t$(CXX) -o $@ $<\n' > "$scratch/cc/Makefile"
make -s -C "$scratch/cc" CC=cc CXX=c++ > /dev/null || fail 'make with cc and c++'
[[ $("$scratch/cc/hello") == cc-ok && $("$scratch/cc/hello-cxx") == cxx-ok ]] || fail 'compiled programs do not run'
printf 'gcc=%s\nmake=%s\n' "$(gcc --version | head -n 1)" "$(make --version | head -n 1)"

# --- mise, run with a scratch HOME and data directories so nothing lands in HOME
[[ $(stat -c '%u:%g %a' /usr/local/bin/mise) == '0:0 755' ]] || fail 'mise owner/mode'
test -e /usr/local/lib/mise/.disable-self-update || fail 'mise self-update not disabled'
mise_out=$(HOME=$scratch MISE_CONFIG_DIR=$scratch/c MISE_DATA_DIR=$scratch/d MISE_CACHE_DIR=$scratch/k \
  MISE_STATE_DIR=$scratch/s MISE_OFFLINE=1 /usr/local/bin/mise --version)
[[ $mise_out == "$mise_version "* ]] || fail "mise --version: $mise_out"
printf 'mise=%s\n' "$mise_out"

# --- govulncheck (level 3): the dependency-audit gate's Go scanner, root's static binary of the pinned release.
# Telemetry off through its mode file under a scratch config directory: golang.org/x/telemetry then neither writes
# counters nor starts its sidecar process. Offline (--network=none) the database's date is left out, not an error.
[[ $(stat -c '%u:%g %a' /usr/local/bin/govulncheck) == '0:0 755' ]] || fail 'govulncheck owner/mode'
mkdir -p "$scratch/.config/go/telemetry"
printf 'off\n' > "$scratch/.config/go/telemetry/mode"
govulncheck_out=$(cd "$scratch" && HOME=$scratch XDG_CONFIG_HOME=$scratch/.config /usr/local/bin/govulncheck -version) ||
  fail "govulncheck -version: $govulncheck_out"
grep -qxF "Scanner: govulncheck@$govulncheck_version" <<< "$govulncheck_out" || fail "govulncheck -version: $govulncheck_out"
printf 'govulncheck=%s\n' "$govulncheck_version"

# --- no setuid/setgid surprises: exactly ubuntu:24.04's, plus openssh-client's ssh-keysign and ssh-agent (as today's
# images); nothing world-writable. Root only: an unprivileged find skips what it cannot read.
if [[ $(id -u) == 0 ]]; then
  allowed='/usr/bin/chage
/usr/bin/chfn
/usr/bin/chsh
/usr/bin/expiry
/usr/bin/gpasswd
/usr/bin/mount
/usr/bin/newgrp
/usr/bin/passwd
/usr/bin/ssh-agent
/usr/bin/su
/usr/bin/umount
/usr/lib/openssh/ssh-keysign
/usr/sbin/pam_extrausers_chkpwd
/usr/sbin/unix_chkpwd'
  found=$(find / -xdev \( -path /proc -o -path /sys -o -path /dev \) -prune -o -type f -perm /6000 -print | LC_ALL=C sort)
  [[ $found == "$allowed" ]] || fail "setuid/setgid files differ from the list: $(diff <(printf '%s\n' "$allowed") <(printf '%s\n' "$found") | tr '\n' ' ')"
  writable=$(find / -xdev \( -path /proc -o -path /sys -o -path /dev -o -path /tmp -o -path /var/tmp -o -path /run/lock \) -prune \
    -o \( -type f -o -type d \) -perm -0002 -print)
  [[ -z $writable ]] || fail "world-writable: $writable"
  printf 'setuid=%s\n' "$(printf '%s\n' "$found" | wc -l)"
fi
if ((build)); then
  left=$(find /tmp /var/tmp -mindepth 1 -maxdepth 1 ! -path "$scratch" -printf '%p ')
  [[ -z $left ]] || fail "left in /tmp or /var/tmp: $left"
fi
printf 'selfcheck=ok\n'
