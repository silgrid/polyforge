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
  single-container whole machine. No release from v0.3.0 on publishes it —
  [workstation](workstation.md).

## Install a host

**The local host on a Mac.** Install the Mac app with the install line of
[getting started](getting-started.md), step 1; its first open starts the
local host with its built-in AIHub.

**A Linux remote host.** The Mac app's **Add remote host** wizard installs
it over SSH ([getting started](getting-started.md), step 3). Without the
wizard, the host installer package does the same by hand on the target Linux
amd64 server: the home page, <https://polyforge.silgrid.ai>, gives the
command that downloads the package, checks its sha256 and unpacks it into
`polyforge-host-installer/`. It needs Bash, GNU Coreutils, `flock`, `curl`,
a Docker CLI that reaches the local Docker Engine (23 or newer) and Docker
Compose v2 — no sudo. From that directory, with the host key read with echo
off (so it never lands in your shell history):

```
read -rsp 'Host key: ' ws_key
printf '%s\n' "$ws_key" | ./install-workstation.sh \
  --scheme https --host office.example.com --port 8443 \
  --data-dir ~/polyforge/data --workspace-dir ~/polyforge/workspace --key-stdin
unset ws_key
```

`--data-dir` holds the host's state (keys included: back it up as a secret)
and `--workspace-dir` is mounted as the host's `/workspace`, one workspace
per first-level folder. The built-in AIHub of a Linux host stays off unless
the install passes `--aihub` or it is started later from the host's
settings. Every parameter — resource limits, the HTTPS front, offline
installs, reinstalling, moving a host — is documented in
[apps/workstation/README.md](../apps/workstation/README.md) (in Chinese),
the installer's reference.

## Upgrade a host

- **The Mac app** updates through its **Check for Updates…** menu item, or
  the install line again ([getting started](getting-started.md)).
- **A host's Bundle** — its service, web pages, `pf`, workflows and skills —
  updates inside the host: a host's updates show on Settings › General ›
  Host. The host's launcher runs the update as one transaction, and it is
  what keeps the station, the built-in AIHub and tailscaled alive — there is
  no other supervisor.
- **A Linux host's image** is upgraded with a newer installer package:

  ```
  printf '%s\n' "$ws_key" | ./install-workstation.sh --upgrade --data-dir ~/polyforge/data --key-stdin
  ```

  `--upgrade` keeps the scheme, host name, port, bind address and workspace
  directory of the last install in that data dir; the key is passed again.
  When the new image does not come up healthy and a different previous image
  exists, the installer starts the previous image again and exits 10 (the
  host stays usable; the new image is kept for a retry).

**From 0.3.0-dev.28 to dev.29** (the release that moved the execution
engine into the station): pause each running work item (`pf pause <wi>`) —
or run `pf ops drain --upgrade` and wait until it answers idle (a settled
pause counts as idle) — then upgrade the host's Bundle, then
`pf resume <wi>`: the engine continues from the capsule. A forced drain
interrupts running dispatches, and the engine's restart reconciliation
treats them like a crash. A rollback to dev.28 keeps the built-in AIHub's
data and the on-disk state. A data dir still on the pre-Cell layout is
migrated on dev.28 first: dev.29 requires `layout-version=cells-v1`.
dev.29's image is base level 3 (it adds `curl` and `govulncheck`), so an
older host's settings offer an image update as well; the dev.29 Bundle
still runs on the older image.

The per-version history, the server-side schema changes included, is
[upgrade.md](upgrade.md).

## The shared team AIHub

A team's shared AIHub server is the Go AIHub image a formal release
publishes (`ghcr.io/silgrid/polyforge-aihub:<tag>`, linux/amd64, entrypoint
`/aihub`, the one binary `cmd/aihub` builds), deployed on its service host with
`.polyforge/deploy.sh <version> --confirm <version>` —
[release](reference/release.md). A host connects to it from Settings ›
Polyforge › AIHub › **Add AIHub** with the server address and a personal API
key (`pf_k1_…`) from its admin ([getting started](getting-started.md),
step 6); its projects then bind to workspaces beside the built-in AIHub's.
A host's built-in AIHub is never deployed this way: it ships inside the
host's Bundle and changes only with it.

## Optional: the web workbench (pi-web)

Pi Web (npm package `@silgrid/pi-web`, its own MIT-licensed package,
developed in this repository under [`pi-web/`](../pi-web/) and released with
each formal release's tag) is a local browser UI for the pi coding
agent with a Polyforge panel. A host does not need it: the host's own UI is
its workstation service. Pi Web ships only as part of the formal GitHub
Release — the `silgrid-pi-web-<tag>.tgz` asset with its `SHA256SUMS` line —
and is not installed from the npm registry; the host-installed path that
used to install it beside `pf` is removed. To run it as a long-lived
service, the package ships `pi-web/deploy-piweb.sh`; its deployment options
are documented in the [Pi Web README](../pi-web/README.md), and a pinned
release is deployed with
`.polyforge/deploy.sh <version> --confirm <version> --component pi-web`
([release](reference/release.md)). To run the package's install check by
hand after an install:

```
node "$(npm root -g)/@silgrid/pi-web/bin/pi-web-install-check.js"
```

## Dependency-audit tools

A machine that runs the full verification bar outside a container (a
`verify` step at the full tier, run by the station's execution engine), and
a machine that cuts a release (`.polyforge/release.sh`, whose default
dependency audit runs the same gate's command on the release host, after the
build) need the dependency-audit gate's two tools on `PATH`, and the gate
fails closed without them — a missing tool is a red bar (on the release
host, a preflight problem before any gate), never a skip:

- **npm** — comes with Node.js (Linux: `apt install nodejs npm`; on a host,
  Settings › General › Development environment installs Node.js and Go
  through mise).
- **govulncheck**, pinned:
  `go install golang.org/x/vuln/cmd/govulncheck@v1.10.0` (needs Go 1.26 or
  newer), then put `$(go env GOPATH)/bin` on `PATH`; `govulncheck -version`
  names the scanner version and its database (`https://vuln.go.dev`). A
  host's image of base level 3 or later already carries this release in
  `/usr/local/bin`; the gate's `go` comes from mise, as above.

The gate reads the public advisory data over the network (the npm registry's
advisory endpoint and vuln.go.dev), so an unreachable source is a red bar
too. Every audited surface prints when its data was fetched (UTC) and its
source — `surface <name>: advisories fetched <time> from <source>` — so a
report's freshness is visible. `pf doctor`'s `audit tools` row reports each missing tool with this
install command; it only warns and never moves the doctor's exit code.
