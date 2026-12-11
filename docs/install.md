# Install — hosts, platforms, upgrades

**Host installation.** Polyforge runs on hosts: the local host the Polyforge
Mac app runs on a Mac, and the Linux servers the app adds as remote hosts.
Newcomers start with the app at [getting started](getting-started.md), which
walks both. Since 0.3.0-dev.29 there is no host-installed `pf` any more: the
one-line installer, its development channel, the macOS `pf` binaries and a
`pf` running natively on macOS are removed. A host carries its own `pf`.

This is the ops page for installing and upgrading hosts: the platform
support matrix, how a host is installed and upgraded, the shared team AIHub,
and the tools the dependency audit needs. Daily use is the
[user guide](user-guide.md); the terms this page uses (host, Cell, AIHub,
workspace) are defined on the [concepts page](concepts.md).

## Platform support

- **The Mac app runs on macOS on Apple silicon (arm64)** and runs the local
  host as a linux/arm64 container; an Intel Mac gets no Mac app.
- **A remote host is a Linux amd64 server with Docker and Compose v2.**
  Linux arm64 servers are not verified as remote hosts.
- **There is no host-installed `pf` any more**: no macOS `pf` binaries to
  install and no native macOS `pf`. A user's `pf` commands run in a host's
  terminal ([getting started](getting-started.md)).
- **The shared team AIHub server** is the Go AIHub image, linux/amd64 only,
  deployed on a Linux service host (below).
- **Windows is not verified and not supported**: no Windows support is
  promised.
- **The workstation image (retired, published for v0.2.x only)** was the
  single-container whole machine. No release from v0.3.0 on publishes it;
  its data moves to v0.3 through the app's 「数据迁移」 page (export on the
  old machine, import into a workspace).

## Install a host

**The local host on a Mac.** Install the Mac app with the install line of
[getting started](getting-started.md), step 1. On first open, the app
downloads the signed ARM64 host image from the package's default channel
or your saved update channel, then starts the local host with its built-in
AIHub.

**A Linux remote host.** The Mac app's **Add remote host** wizard installs
it over SSH ([getting started](getting-started.md), step 3). Without the
wizard, the host installer package does the same by hand on the target Linux
amd64 server. The home page offers only the apps, no host install command:
download the package from the download site's installer directory
(`https://dl.polyforge.silgrid.ai/channels/rc/installer/polyforge-host-installer-<version>.tar.gz`
for a preview; `release` and `dev` in place of `rc` for the other channels),
check it against the sha256 the channel's signed installer manifest beside
it names (`installer/manifest.json`: its base64 `payload` is JSON with
`file` and `sha256`), and unpack it into
`polyforge-host-installer/` — the installer's reference below shows the
command. It needs Bash, GNU Coreutils, `flock`, `curl`,
a Docker CLI that reaches the local Docker Engine (23 or newer) and Docker
Compose v2, and it runs as root (a root shell, or `sudo -i` first): the host
runs as root only, its home `/root` kept in `<data-dir>/station/home` (any
other user is refused before anything changes). From that directory, with
the host key read with echo off (so it never lands in your shell history):

```
read -rsp 'Host key: ' ws_key
printf '%s\n' "$ws_key" | ./install-workstation.sh \
  --scheme https --host office.example.com --port 8443 \
  --data-dir ~/polyforge/data --workspace-dir ~/polyforge/workspace --key-stdin
unset ws_key
```

`--data-dir` holds the host's state (keys included: back it up as a secret)
and `--workspace-dir` is mounted as the host's `/workspace`, one workspace
per first-level folder. `--host` takes a DNS name, an IPv4 address or an IPv6
address (`2001:db8::1`, brackets optional). A host published on any address
but loopback is served over HTTPS only, by a Caddy front in its own container
with its internal CA; `--scheme http` is accepted only for a loopback bind
(127.0.0.0/8 or `::1`). The built-in AIHub of a Linux host stays off unless
the install passes `--aihub` or it is started later from the host's
settings. Every parameter — resource limits, the HTTPS front, offline
installs, reinstalling, moving a host — is documented in
[apps/workstation/README.md](../apps/workstation/README.md) (in Chinese),
the installer's reference.

Behind a proxy, set the proxy variables (`https_proxy`, `no_proxy`, upper
or lower case) in the shell that runs the installer: its image downloads go
through them, and it passes them into the host, which downloads its Bundle
and runs its container engine through the same proxy. The output names the
variables, never their values. A proxy answering 407 (missing or wrong
credentials) fails a download at once instead of retrying. On the server
the installer also loads the two kernel modules the host's container engine
needs for its networks and published ports (`nft_masq`, `nft_nat`) when the
kernel ships them but has not loaded them, and lists them in
`/etc/modules-load.d/polyforge-kiri.conf` for the next boot on systemd
(modules loaded by hand are added there too); on a kernel without them, or
when loading fails, it says so and installs anyway. A new host whose HTTPS front
does not start after the port check (its port taken meanwhile) is removed
again — its containers, not its two directories — so the same command
reruns as a fresh install, also after a first run that was interrupted; any
other failure leaves it retrying, and an existing host is never removed.

One server can carry several hosts, each with its own data directory,
workspace directory and published port (its own Compose project, named after
the data directory). The Mac app's 「新建 Docker 主机」 defaults both
directories from the name given there — `~/polyforge/<name>/data` and
`~/polyforge/<name>/workspace` — so another name is another host and the same
name is the same host (installing again reinstalls or upgrades it). By hand,
give each host its own `--data-dir`, `--workspace-dir` and `--port`: before
it changes anything, the installer refuses a `--port` another container
publishes (running or stopped) or, where `ss` is installed, something else
listens on. When several hosts on one server turn on remote access, Tailscale
adds a number to the tailnet name of each later device with the same name
(per Tailscale's documentation; not tested here), and the name can be changed
in the host's settings before its first login.

## Upgrade a host

- **The Mac app** updates through its **Check for Updates…** menu item, or
  the install line again ([getting started](getting-started.md)).
- **A host's Bundle** — its service, web pages, `pf`, workflows and skills —
  updates inside the host: a host's updates show on Settings › Host ›
  This host. The host's launcher runs the update as one transaction, and it is
  what keeps the station, the built-in AIHub and tailscaled alive — there is
  no other supervisor.
- **A Linux host's image** is upgraded with a newer installer package:

  ```
  printf '%s\n' "$ws_key" | ./install-workstation.sh --upgrade --data-dir ~/polyforge/data --key-stdin
  ```

  `--upgrade` keeps the scheme, host name, port, bind address and workspace
  directory of the last install in that data dir; the key is passed again.
  An earlier HTTP install published on a non-loopback address moves to HTTPS
  on the same host and port, its data kept; the Mac app's image upgrade
  follows it on its own (it fetches the front's CA over SSH and updates the
  saved address), and a host upgraded by hand is connected once over SSH from
  the Mac app (no reinstall).
  When the new image does not come up healthy and a different previous image
  exists, the installer starts the previous image again and exits 10 (the
  host stays usable; the new image is kept for a retry).

**From 0.3.0-dev.28 to dev.29** (the release that moved the execution
engine into the station): pause each running work item (`pf pause <wi>`) —
or run `pf ops drain --upgrade` and wait until it answers idle (a settled
pause counts as idle) — then upgrade the host's Bundle, then
`pf answer <wi>`: the engine continues from the capsule. A forced drain
interrupts running dispatches, and the engine's restart reconciliation
treats them like a crash. A rollback to dev.28 keeps the built-in AIHub's
data and the on-disk state. A data dir still on the pre-Cell layout is
migrated on dev.28 first: dev.29 requires `layout-version=cells-v1`.
dev.29's image is base level 3 (it adds `curl` and `govulncheck`), so an
older host's settings offer an image update as well; the dev.29 Bundle
still runs on the older image. dev.31's is base level 4 (it adds
`build-essential`: `gcc`, `g++`, `make` and the C library headers), offered
the same way; the dev.31 Bundle still runs on level 1 and later. Level 5 (rc.4)
is the other way round: the image keeps only Ubuntu, its CA certificates and
stage 0. Each Bundle brings its own Node; git, `openssh-client`, curl,
python3, unzip, `build-essential`, libatomic1 and gh are the default system
packages the station installs in the background after it starts (Settings ›
Host › Development environment › System packages, about 250 MB of downloads
on a new container; until git and python3 are there the host claims no work
and says 「组件未装好」); and Pi and Claude Code run on the owner's Node —
Settings › Harness › **Install Node.js** puts nodejs.org's LTS into
`~/.local`. The switch to level 5 is manual once, with the Bundle's: see
[upgrade.md](upgrade.md).

The per-version history, the server-side schema changes included, is
[upgrade.md](upgrade.md).

## The shared team AIHub

A team's shared AIHub server is the Go AIHub image a formal release — or a
development pre-release, `release.sh --channel dev` — publishes
(`ghcr.io/silgrid/polyforge-aihub:<tag>`, linux/amd64, entrypoint
`/aihub`, the one binary `cmd/aihub` builds), deployed on its service host with
`.polyforge/deploy.sh <version> --confirm <version>` —
[release](reference/release.md). A host connects to it from Settings ›
AIHub › Connections › **Add AIHub** with the server address and a personal API
key (`pf_k1_…`) from its admin ([getting started](getting-started.md),
step 6); its projects then bind to workspaces beside the built-in AIHub's.
A host's built-in AIHub is never deployed this way: it ships inside the
host's Bundle and changes only with it.

## Dependency-audit tools

A machine that runs the full verification bar outside a container (a
`verify` step at the full tier, run by the station's execution engine), and
a machine that cuts a release (`.polyforge/release.sh`, whose default
dependency audit runs the same gate's command on the release host, after the
build) need the dependency-audit gate's two tools on `PATH`, and the gate
fails closed without them — a missing tool is a red bar (on the release
host, a preflight problem before any gate), never a skip:

- **npm** — comes with Node.js (on a host: Settings › Harness › Install
  Node.js, into `~/.local`; Linux elsewhere: `apt install nodejs npm`).
- **govulncheck**, pinned:
  `GOBIN=$HOME/.local/bin go install golang.org/x/vuln/cmd/govulncheck@v1.10.0`
  (needs Go 1.26 or newer; on a host `~/.local/bin` is first on `PATH` and
  on the state volume); `govulncheck -version` names the scanner version and
  its database (`https://vuln.go.dev`). A host's image carries neither tool
  (base level 5); the full bar run in the verify container
  (`.polyforge/Dockerfile.verify`) has both, the scanner at this release.

The gate reads the public advisory data over the network (the npm registry's
advisory endpoint and vuln.go.dev), so an unreachable source is a red bar
too. Every audited surface prints when its data was fetched (UTC) and its
source — `surface <name>: advisories fetched <time> from <source>` — so a
report's freshness is visible. `pf doctor`'s `audit tools` row reports each missing tool with this
install command; it only warns and never moves the doctor's exit code.
