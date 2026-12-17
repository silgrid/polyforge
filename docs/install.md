# Install — hosts, platforms, upgrades

**Host installation.** Choose the instructions for the host you are running:

- **Linux native preview (phase A):** use a desktop build with the remote
  native-host option and the signed dev channel (or a development client,
  which reads only the dev channel and installs the newest development host
  from the wizard). Follow
  [Linux native host operations](#linux-native-host-operations) for setup,
  upgrades and recovery. This is not an in-place update of a container host.
- **Mac local host and existing container hosts:** start with the Mac app
  in [getting started](getting-started.md). The container instructions
  below do not apply to the Linux native preview.

This is the ops page for installing and upgrading hosts: the platform
support matrix, how a host is installed and upgraded, the shared team AIHub,
and the tools the dependency audit needs. Daily use is the
[user guide](user-guide.md); the terms this page uses (host, Cell, AIHub,
workspace) are defined on the [concepts page](concepts.md).

## Platform support

- **The Mac app runs on macOS on Apple silicon (arm64)** and runs the local
  host as a linux/arm64 container; an Intel Mac gets no Mac app.
- **A legacy remote host is a Linux amd64 server with Docker and Compose v2.**
  Linux arm64 is not verified for this container path.
- **The Linux native preview** uses no systemd and no Docker: the host
  Bundle ships its own supervisor process, started by the desktop client
  over SSH, and serves its page over HTTPS directly on the host's external
  address, with the self-signed certificate the install signs; the server
  needs no Tailscale, and an existing system Tailscale is left untouched.
  Root and ordinary accounts both install without sudo. The preview expects
  a Linux amd64 or arm64 bundle matching the target architecture; that is
  not a claim of real-host acceptance on both architectures.
- **The Linux desktop app** is an amd64 archive unpacked to
  `~/.local/lib/polyforge-client/<version>/`
  ([client README](../apps/desktop/README.md), 「Linux amd64 桌面客户端」). A
  development client reads only the dev channel for hosts and app updates. On a
  system with `kernel.apparmor_restrict_unprivileged_userns=1` (the Ubuntu
  24.04 default) its Chromium sandbox needs the AppArmor profile shipped in
  the archive: the app's `launch.sh` does not start until
  `/etc/apparmor.d/polyforge-client` exists and shows the one command to
  install it, `sudo install -m 644 <version dir>/polyforge-client.apparmor
  /etc/apparmor.d/polyforge-client && sudo apparmor_parser -r
  /etc/apparmor.d/polyforge-client`; the health check repeats it.
- **Container hosts:** Since 0.3.0-dev.29 there is no host-installed `pf` any more
  on this path; run `pf` inside the host's terminal. The Linux native bundle
  supplies a `pf` entry point on Linux. Phase A does not add a native macOS
  `pf`.
- **The shared team AIHub server** is the Go AIHub image, linux/amd64 only,
  deployed on a Linux service host (below).
- **Native Windows is not supported.** WSL2 is outside the Linux
  preview's real-host acceptance scope.
- **The workstation image (retired, published for v0.2.x only)** was the
  single-container whole machine. No release from v0.3.0 on publishes it;
  its data moves to v0.3 through the app's 「数据迁移」 page (export on the
  old machine, import into a workspace).

## Linux native host operations

This is an opt-in development preview, not a channel install or a
real-host acceptance result. It requires a desktop build with the native
remote-host entry. A development client reads only the dev channel, so it
lists and installs the latest development host directly from the wizard;
other clients read their chosen update channel and the steadier ones. On a
Mac the desktop app manages the remote Linux host and runs the local host
itself. There is no standalone CLI installer. For existing container hosts, use the
[legacy instructions](#install-a-container-host).

The native client–host compatibility window starts at the first native
version, `0.3.0-rc.5`. There is no native previous release for it to pair
with; the old container line (through `0.3.0-rc.4.dev.5`) is outside the
window. The native connection flow does not fall back to the old protocol;
if it identifies an old container host without a native version declaration,
follow the [manual cutover](#moving-from-a-linux-container-host).

### Prepare and install

1. Use a Linux machine with glibc 2.28 or newer and an SSH account (root or
   an ordinary account). No systemd and no sudo are needed. The desktop
   preflight checks architecture, account, legacy systemd units, ports,
   tools and free space. Provide `curl`, `tar`, `sha256sum`, `setsid`,
   `nohup` and `openssl` (it signs the host's certificate), and install Git,
   system Python 3 and your harness prerequisites yourself. Bundled Node
   runs Polyforge; it is not an installer for your project or harness
   toolchain.
2. Decide the host's external address — an IPv4 address or a DNS name
   the phones and the desktop can reach (the dialog suggests the SSH
   host) — and open the page port `P` and the preview port `P+1` in the
   server's firewall or cloud security group, for example on a firewalld
   host:

   ```sh
   firewall-cmd --add-port=<P>/tcp --add-port=<P+1>/tcp
   ```

   The desktop picks the ports itself when you name none — the page is
   the first free adjacent pair in `8443`–`8500` and the built-in AIHub the
   first free port in `8420`–`8459` (never the page or preview port) —
   and the preflight says which pair it will use instead of failing on an
   occupied port; you can also name one port yourself (`1024`–`65534`),
   and a taken pair then fails the check instead of being swapped. The
   service names and mappings are machine-wide:
   one native host per machine, not one per account.
3. Pick the package source. A channel version needs nothing on the target
   beyond outbound HTTPS to `dl.polyforge.silgrid.ai`: the desktop reads
   the signed catalogue of its update channel and the steadier ones,
   verifies the signature, keeps the newest version whose `minClient` it
   meets, and the target downloads the archive itself and checks its
   SHA-256. A development client reads only the dev channel; its wizard
   installs directly from there, with the version automatically the newest
   development host on the dev channel. No host-side development bundle
   directory is read.
4. From an open host page in the desktop app, choose **远程 Linux 原生主机…**
   from the host menu. Use the client's SSH public key, already authorized
   for the install account (root or an ordinary account) on the target. Confirm the server fingerprint against a
   trusted source, then run **预检并列出版本** (preflight and list versions).
   Select the channel version, fill in
   the host's **对外地址** (an IPv4 address or a DNS name, not an IPv6
   one) and — optionally — the page port, and choose **安装或修复** (install
   or repair). The install signs the host's own certificate for that
   address (below), the station starts serving `https://<对外地址>:<P>`
   directly, and the desktop pins the certificate so the page opens with
   no other setup. Wait for `committed`, then use **通过 HTTPS 保存并打开**
   (save and open via HTTPS). SSH is for management; the page uses the
   external address and the host's own certificate, not an SSH tunnel or
   a container's private CA. Resolve a version or certificate error
   before signing in.

On a fresh install with no built-in AIHub store, the install operation
creates it and signs the default Cell in to it (`server`, `api_key` and
`user_id` in the `[hub.default]` section of `config.toml`). There is no key to copy by hand. This does not
import an old AIHub store.

**Host state directory.** A native host keeps its engine and its
configuration in its own state directory `<state>` — `/var/lib/polyforge/station`
for a root install, `~/.local/state/polyforge/station` for an ordinary Linux
account and for the Mac local host. The engine's data directory is
`<state>/engine` (the daemon socket, cells and harness directories); the
configuration is `<state>/config/config.toml`. The install writes both into
the station's `station.env` (`POLYFORGE_DATA_DIR`, `POLYFORGE_CONFIG_DIR`).
A pf already installed in the account (a v0.2 host, say) is unaffected: the
host does not read, write or delete the account's `~/.local/share/polyforge`
or `~/.config/polyforge`. When the preflight finds another pf running in the
account, its warning says so and the install proceeds anyway — the new host
uses its own directories and the two never meet.

**Account boundary.** Install as root or as an ordinary account; neither
needs sudo, and no systemd unit, sudoers rule or root-setup program is
written. The install account owns the installation and state directories:
root uses `/opt/polyforge` and `/var/lib/polyforge/station`; an ordinary
account uses `~/.local/lib/polyforge` and
`~/.local/state/polyforge/station`. The install downloads or copies the
chosen bundle (a channel archive into `releases/.dl/`), checks its
SHA-256, unpacks it into `releases/<version>/` and runs
the release's `hostop install`; it starts the supervisor process from
`<install>/current` with the bundle's own Node. Work is not isolated by a
container.

### The host's own certificate

The station serves HTTPS with the one self-signed certificate the install
signs for the external address: `<state>/host/tls/server.crt` with its
`server.key` (both `0600`, owned by the install account; the key is never
logged). It is valid for 800 days — about two years, the longest a TLS
server certificate Safari on iOS accepts — carries no chain and renews
never: nothing re-signs it in place. The certificate is created only
when it does not exist; a repair or reinstall keeps the pair it finds,
so the phones and the desktop keep trusting the host across them.

The desktop pins the certificate's SHA-256 fingerprint for that host
(the host's name is never checked, so a new address keeps working);
the Android app checks the fingerprint that rides in the pairing code,
an iPhone installs the certificate itself first (see the host page's
设置 › 主机 › 对外访问 › 手机). After a rotation the old pins stop
working on purpose — see the [upgrade notes](upgrade.md) for the flow.

**Rotating the certificate or changing the address.** The host's SSH
management dialog offers **修改对外地址 / 轮换证书**: it rewrites the
host's recorded origins to the address you name, optionally deletes the
certificate pair and signs a fresh one for the new address, then restarts
the station and waits for its page. Rotation throws away the old
certificate — the desktop rereads and re-pins the new one over SSH, and
the phones need the new certificate: the Android app re-pairs from a
new code, an iPhone installs the new certificate again. Changing the
address without rotating keeps a certificate that still names the old
one, so an iPhone needs the rotation ticked and the new certificate
installed again. The host's health page warns while the certificate has
60 days or less left.

### Register or deregister a workspace

After signing into the host page as its owner, open **设置 → 工作空间**
(Settings → Workspaces) and choose **添加工作空间** (Add workspace). The
dialog browses directories on the host itself, not on the client, through
the host's `GET /api/workspaces/browse` and `POST /api/workspaces/folder`;
the desktop app, a browser and a phone all use the same dialog. It opens at
the parent of the most recently registered workspace, or at the host
account's home directory. The path field and **转到** (Go), breadcrumbs,
**上级目录** (Parent) and **显示隐藏目录** (Show hidden directories) move
between directories; single-click selects a directory, double-click or
Enter enters it, and **＋ 新建文件夹** (New folder) creates one empty folder
in the current directory and selects it. Protected directories, registered
workspaces and directories that contain or sit inside a registered one
are marked in place with their reason; a protected directory itself can
be opened, while the inside of protected roots such as `/proc`, `/sys` and
`/dev` cannot, and protected, registered or nested directories cannot be
added. New folder creates only an empty directory, initializes nothing and
registers nothing; folder names are at most 64 characters and cannot
contain `/`, `"`, `\` or control characters; a repeat with an existing
directory name is idempotent, and a file or symlink of that name is refused. The selection bar shows the
full path and verdict, and **添加此目录** (Add this directory) is enabled
only for `ok`; a failed registration shows the host's reason in the dialog
and leaves it open, and closing the dialog lets a registration already in
progress finish with a notification. The footer says that registration
creates `scratch/` and `www/` in the directory, does not change existing
files, and does not bind a project. On a macOS native host only folders
under the account's home directory can be chosen; anything outside it is
protected and refused on registration as well.

Registration still uses `POST /api/workspaces/register`: the host checks
access and permissions, rejects protected or overlapping paths, and
registers the real directory, initializing the workspace layout (`scratch/`,
`www/` and the explanatory files) without changing existing files or
binding projects. The picker routes require the host owner's login (browse
is read-only; creating a folder is a same-origin write). If initialization
fails, correct the reported problem and retry initialization in
Settings › Workspaces.

To remove it from the workspace list, choose **维护 → 注销工作空间**
(Maintenance → Deregister workspace). This preserves directories, files,
capsules, and pf mappings; the sessions become read-only history. Removing
the registration does not stop pf from taking work for an existing mapping.

### Upgrade and roll back

- **Upgrade:** in the desktop app, choose the newer host version offered
  from the signed channel (on a development client, the latest development
  host from the dev channel) and start **upgrade**. A development client
  whose installed host is not a development version reports that it needs
  reinstalling. The candidate bundle's
  `hostop` pauses new work and waits for the host to be idle. It stops the
  services, snapshots the built-in AIHub, switches `current`, and migrates
  the store if the candidate's AIHub check reports pending schema versions.
  An unrecognized check result stops the upgrade rather than triggering a
  migration. Every stop stops the supervisor and its services and every
  start launches them from the `current` symlink; there is no compatibility
  path. The preflight refuses with `hostop-legacy-units-present` while
  `/etc/systemd/system/polyforge-station.service` or
  `/etc/systemd/system/polyforge-aihub.service` exists — remove the old
  units first as described in the [upgrade notes](upgrade.d/589.md) (they
  also cover `/etc/sudoers.d/polyforge` and
  `polyforge-tailscale.service`). A host installed by an older release that
  wrote systemd units (rc.5, or a development build of the Tailscale-based
  install) therefore cannot upgrade in place: clean those files up and run
  the install flow (**安装或修复**) on it once more; the host's
  configuration, workspaces and built-in AIHub store are kept. See the
  [upgrade notes](upgrade.md) for what changed.
- **Verification is part of the operation.** The supervisor's built-in
  AIHub and station services must stay up with no restart; the page, web
  login endpoint, local `pf` status and built-in AIHub must all be ready for
  five seconds. The host stays paused through
  verification and resumes work at commit. The page can be unavailable
  while the services are stopped; watch the desktop operation rather than
  the host page.
- **Automatic rollback:** if the candidate fails verification, the operation
  attempts to return to the previous installed version and restore the
  pre-change snapshot if the store was touched. `rolled-back` means the
  previous version is back in service; it does not mean the candidate
  bundle was deleted. If rollback fails, preserve the logs and state.
- **Manual rollback:** choose the previous installed native version in the
  native management flow. A matching snapshot is required. If that version
  can read the current built-in AIHub store, it keeps it; if the schema is
  too new, it restores the snapshot and quarantines the replaced store.
  Check the snapshot before confirming: the restored store may not show
  writes made after that snapshot. This is not a rollback to a Docker host.

### Uninstall and keep data

This option requires both a desktop build with the lifecycle controls and
an installed native bundle that supports uninstall. Reopen
**远程 Linux 原生主机…** using the original trusted SSH connection. Choose
**检查卸载与 AIHub 数据** (check uninstall and AIHub data), then **卸载并保留数据**
(uninstall and keep data) if offered. Confirm the target and version and
watch the operation over SSH. A page going offline does not mean the
operation has finished.

On `committed`, the supervisor and its services are stopped, the `pf`
entry point and the installation directory (`/opt/polyforge` or
`~/.local/lib/polyforge`) are removed. Host state — the host's own
certificate pair included — the
built-in AIHub store, workspaces and the desktop list entry are kept. Both
root and ordinary accounts uninstall without sudo; there is no password
step. If the connection drops, reconnect; the desktop resumes the same
operation by itself. Removing a host from
the desktop list is a separate operation and leaves the host unchanged.

To delete the data as well, tick **同时删除数据** (also delete data) and
type the host name the dialog shows before the button
**卸载并删除数据** is enabled. After `committed` the host state directory
(`/var/lib/polyforge/station` or `~/.local/state/polyforge/station`, with
the host's certificate pair under `host/tls/` and — on a Mac local host —
the built-in node's state under `tailscale/`, the built-in AIHub store, its
snapshots and quarantine) is removed last;
if the operation stops before that, the desktop removes it on its next
progress check. Workspaces and the desktop list entry are kept.

### Built-in AIHub: restore, delete, clear

The same dialog lists the built-in AIHub's snapshots after
**检查卸载与 AIHub 数据**. **从快照恢复** (restore from snapshot) replaces
the current store with the chosen snapshot and moves the current one into
quarantine. **删除 AIHub 数据** (delete AIHub data) moves the store and
all snapshots into quarantine and creates an empty store for the same
administrator with a new key. **清空隔离区** (clear quarantine) deletes
the quarantine permanently. Delete and clear are enabled only after typing
the host name. Each runs the current release's `hostop`: it pauses the
host, stops the supervisor and its services (both station and AIHub stop
during the change), applies the change, starts them and resumes; a failure
after the stop leaves the operation stuck with the host held, and the
desktop's retry resumes the same operation.

### Health and interrupted operations

On the Linux host, use `pf doctor` from the installed host account for
workspace and tooling diagnostics. Missing tools need administrator or
user action; do not apply the old container package installer here. To
check the native supervisor and its logs without changing anything (for an
ordinary account the state directory is `~/.local/state/polyforge/station`):

```sh
readlink /opt/polyforge/current
tail -n 50 /var/lib/polyforge/station/host/logs/station.log
tail -n 50 /var/lib/polyforge/station/host/logs/aihub.log
tail -n 50 /var/lib/polyforge/station/host/logs/supervisor.log
```

The host Bundle's own supervisor process runs the built-in AIHub, then the
station once the AIHub is up. The desktop client starts it over SSH from
`current`; it is not a boot service, so a server reboot does not bring the
host back. When the desktop shows the host as unreachable, open **检查**
(Check) on its row and choose **启动** (Start); that window shows the
supervisor, station and AIHub processes, the page, preview and AIHub ports,
and the tail of each log. Logs live in `<state>/host/logs/`
(`supervisor.log`, `station.log`, `aihub.log`, all `0600`, 10 MiB with one
`.1` rotation); every (re)launch writes a `--- polyforge start <ISO> ---`
marker, and a failed start reports the last station issue line after the
last marker. A running process alone does not prove readiness. If the page
does not load, check the firewall still admits the page and preview ports
and that the desktop's saved address matches the host's; if the ports
answer but the page does not, check the native operation and service logs.
If a stop or restart is required for maintenance, do it from outside the
station; stopping it can end its web terminals.

If SSH drops, reconnect and check the **same** operation before starting
another. `hostop` runs outside the SSH session and the station. Once the
old process is confirmed dead, the client resumes an interrupted operation
by running its recorded command again with `--resume`; the host decides
whether that run proceeds. If an uninstall's installation directory is
already gone, the client finishes it by removing what is left. On a root install,
operation state is `/var/lib/polyforge/station/host/host-op.json`; the event
log is `ops/<id>.jsonl` relative to that same `host/` directory. Check the
last event for `committed`, `rolled-back` or `failed`. A `hold` in that
directory intentionally prevents the supervisor from starting the AIHub
and station during a stopped phase. If the desktop offers **强制继续** (force) or **取消主机操作**
(cancel) while waiting for idle, an accepted request is not a completed
operation. Do not remove `hold`, edit the operation record, move `current`
by hand, or send signals to force or cancel.
If the client cannot confirm the operation's identity or safe recovery
path, leave the files in place and inspect the result. Redact private
paths, hostnames and secrets before sharing diagnostics.

### Moving from a Linux container host

This is a fresh install, not a native version rollback or an import. Let
work finish, stop the old host and disable its automatic restart before
cutover. Keep its data, configuration and container intact for fallback;
do not point native services at that state or copy the old store into the
new one. The built-in AIHub starts fresh. The new host serves its page on
its own external HTTPS address (above);
reconnect your harness and shared AIHub as needed, and add the new HTTPS
address to the desktop instead of reusing the old entry.

[Register existing workspaces](#register-or-deregister-a-workspace) using
their real paths on the Linux host. If you
retain a `/workspace` symlink for old Git worktree paths or scripts, don't
use the alias as the registered workspace path. Check desktop sign-in,
the supervisor's services (the **检查** window), `pf doctor`, and a small
work item before relying on the new host. To fall back, let any active
operation settle. Stop the native host before restarting the old container
host (use the desktop to stop it, or create `<state>/host/hold` and end the
supervisor process). If falling back across a reboot, the native host does
not start by itself, so it cannot come up alongside the old host. The old
host will not contain new data written on the native host. Stopping the
native services is not [uninstalling](#uninstall-and-keep-data) and does
not delete data.

## Install a container host

**The local host on a Mac.** Install the Mac app with the install line of
[getting started](getting-started.md), step 1; its first open starts the
local host with its built-in AIHub.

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
[apps/station/README.md](../apps/station/README.md) (in Chinese),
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

## Upgrade the Mac app or a container host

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
engine into the station): pause each running work item (`pf pause <wi>`),
then upgrade the host's Bundle, then `pf answer <wi>`: the engine
continues from the capsule. A rollback to dev.28 keeps the built-in AIHub's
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

- **npm** — comes with Node.js. On a legacy container host: Settings ›
  Harness › Install Node.js (into `~/.local`). On native Linux, install it
  with your system's tools and make it available on the service's `PATH`.
- **govulncheck**, pinned:
  `GOBIN=$HOME/.local/bin go install golang.org/x/vuln/cmd/govulncheck@v1.10.0`
  (needs Go 1.26 or newer; use the host account's `HOME` and make sure the
  service can find the binary on `PATH`). `govulncheck -version` names the
  scanner version and its database (`https://vuln.go.dev`). The legacy
  base-level-5 image carries neither tool; the full bar run in the verify
  container (`.polyforge/Dockerfile.verify`) has both, the scanner at this
  release.

The gate reads the public advisory data over the network (the npm registry's
advisory endpoint and vuln.go.dev), so an unreachable source is a red bar
too. Every audited surface prints when its data was fetched (UTC) and its
source — `surface <name>: advisories fetched <time> from <source>` — so a
report's freshness is visible. `pf doctor`'s `audit tools` row reports each missing tool with this
install command; it only warns and never moves the doctor's exit code.
