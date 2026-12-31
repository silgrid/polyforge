# Install — hosts, platforms, upgrades

**Host installation.** Choose the instructions for the host you are running:

- **Linux native preview (phase A):** use a desktop build with the remote
  native-host option and the signed dev channel (or a development client,
  which reads only the dev channel and installs the newest development host
  from the wizard). Follow
  [Linux native host operations](#linux-native-host-operations) for setup,
  upgrades and recovery. This is not an in-place update of a container host.
- **Mac local host:** start with the Mac app in
  [getting started](getting-started.md).
- **Existing container host:** it can only be replaced by a native one:
  [Moving from a Linux container host](#moving-from-a-linux-container-host).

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
- **The Windows desktop app** is one x64 installer for Windows 10 or later;
  it connects to hosts and installs Linux ones over SSH, as the Linux app
  does. See [The Windows app](#the-windows-app).
- **Container hosts:** Since 0.3.0-dev.29 there is no host-installed `pf` any more
  on this path; run `pf` inside the host's terminal. The Linux native bundle
  supplies a `pf` entry point on Linux. Phase A does not add a native macOS
  `pf`.
- **The shared team AIHub server** is the Go AIHub image, linux/amd64 only,
  deployed on a Linux service host (below).
- **A host does not run on Windows;** only the app does. WSL2 is outside the
  Linux preview's real-host acceptance scope.
- **The workstation image (retired, published for v0.2.x only)** was the
  single-container whole machine. No release from v0.3.0 on publishes it;
  its data moves to v0.3 through the app's 「数据迁移」 page (export on the
  old machine, import into a workspace).

## The Windows app

It has no local host: add a host by its address, or have the app install one
on a Linux server over SSH. Nobody has walked through the app on a real
Windows PC yet; the list to do it by is WIN1–WIN9 in
[real-device testing](../apps/TESTING-real-devices.md).

- **Install:** download the installer and double-click it. It asks nothing,
  needs no administrator password, installs for this Windows account only and
  opens the app. The development build is at
  `https://dl.polyforge.silgrid.ai/channels/dev/windows-client/windows-amd64/latest`;
  the [home page](https://polyforge.silgrid.ai) offers a preview or a release
  once one carries the Windows app.
- **It is not signed.** When Windows stops it, choose 「更多信息」 (More info),
  then 「仍要运行」 (Run anyway); expect this with every new version. A PC with
  Smart App Control on may refuse it altogether: do not turn that off for
  Polyforge, use the host's page in a browser.
- **Upgrade:** there is no automatic update. Download the new installer and
  run it; it closes the running app and replaces it. Saved hosts stay.
- **Uninstall:** in Windows 「设置 › 应用 › 已安装的应用」. The saved hosts and
  their keys stay in the data directory; delete it yourself when you no longer
  need them. A copy of the installer stays too.

The development app and the released app install side by side:

| | Development | Preview and release |
|---|---|---|
| Name | `Polyforge Dev` | `Polyforge` |
| Installed in | `%LOCALAPPDATA%\Programs\polyforge-dev-client` | `%LOCALAPPDATA%\Programs\polyforge-client` |
| Data: hosts, keys, settings | `%APPDATA%\Polyforge Dev` | `%APPDATA%\Polyforge` |
| Copy of the installer | `%LOCALAPPDATA%\polyforge-dev-client-updater` | `%LOCALAPPDATA%\polyforge-client-updater` |

## Linux native host operations

This is an opt-in development preview, not a channel install or a
real-host acceptance result. It requires a desktop build with the native
remote-host entry. A development client reads only the dev channel, so it
lists and installs the latest development host directly from the wizard;
other clients read their chosen update channel and the steadier ones. On a
Mac the desktop app manages the remote Linux host and runs the local host
itself. There is no standalone CLI installer. For an existing container host, see
[Moving from a Linux container host](#moving-from-a-linux-container-host).

The native client–host compatibility window starts at the first native
version, `0.3.0-rc.5`. There is no native previous release for it to pair
with; the old container line (through `0.3.0-rc.4.dev.5`) is outside the
window. The native connection flow does not fall back to the old protocol;
if it identifies an old container host without a native version declaration,
follow the [manual cutover](#moving-from-a-linux-container-host).

### Prepare and install

1. Use a Linux machine with glibc 2.28 or newer and an SSH account (root or
   an ordinary account). No systemd and no sudo are needed. The desktop
   preflight checks architecture, account, ports, tools and free space.
   Provide `curl`, `tar`, `sha256sum`, `setsid`, `nohup` and `openssl` (it signs the host's certificate), and install Git,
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
host's recorded origins to the address you name, optionally signs a fresh
certificate pair for the new address, then restarts the station and waits
for its page. The new pair is signed first and only then replaces the old
one: when signing fails, the old certificate and address stay. A change
that fails holds nothing back; correct it and save again. Rotation throws
away the old certificate — the desktop rereads and re-pins the new one
over SSH, and the phones need the new certificate: the Android app
re-pairs from a new code, an iPhone installs the new certificate again. Changing the
address without rotating keeps a certificate that still names the old
one, so an iPhone needs the rotation ticked and the new certificate
installed again. The host's health page warns while the certificate has
60 days or less left.

### Register or deregister a workspace

After signing into the host page as its owner, open **设置 → 工作空间**
(Settings → Workspaces) and choose **添加工作空间** (Add workspace). The dialog browses directories on the host itself, not on the client, through `GET /api/workspaces/browse`, `POST /api/workspaces/folder`, `POST /api/workspaces/folder/rename` and `POST /api/workspaces/folder/delete`; the desktop app, a browser and a phone share it. It opens at the parent of the most recently registered workspace or the host account's home directory; entries opened from a specific directory go straight to that directory and register it with the `.` row's fix button.

The path field and **转到** (Go), breadcrumbs, **显示隐藏目录** (Show hidden directories) and Cancel navigate the tree. Only directories are listed, with `.` and `..` rows at the top: `.` and every directory row have four buttons — rename, new child folder, delete and fix (register); `..` has none and returns to the parent.

Registered directories show **已固定**; protected, registered and nested directories disable actions with their reason; symlink rows have no rename or delete. Delete asks for confirmation with the full path and removes only an empty folder; rename refuses an existing target. Folder names are at most 64 characters and cannot contain `/`, `"`, `\` or control characters; a leading `.` needs show-hidden.

A failed registration shows the host's reason at the bottom of the dialog and keeps it open; closing the dialog lets registration finish with a notification, and results with **完成** stay in the footer. On a macOS native host only folders under the account's home directory can be chosen; anything outside it is protected and refused on registration as well. On narrow screens (< 600px) row actions collapse into an in-row **⋯** menu with touch targets at least 44px.

Registration still uses `POST /api/workspaces/register`: the host checks
access and permissions, rejects protected or overlapping paths, and
registers the real directory, initializing the workspace layout (`scratch/`,
`www/` and the explanatory files) without changing existing files or
binding projects. The picker routes require the host owner's login (browse
is read-only; creating, renaming or deleting a folder is a same-origin write). If initialization
fails, correct the reported problem and retry initialization in
Settings › Workspaces.

To remove it from the workspace list, choose **维护 → 注销工作空间**
(Maintenance → Deregister workspace). This preserves directories, files,
capsules, and pf mappings; the sessions become read-only history. Removing
the registration does not stop pf from taking work for an existing mapping.

### Upgrade and roll back

- **Upgrade from the host's page:** on a computer or a phone, the page
  shows a card when the host's own channel has a newer version — a
  development host reads the dev channel, an rc the rc and release
  channels, a release only the release channel. Click **更新** (update): the
  host downloads the package itself, checks its signature and SHA-256 and
  starts the upgrade; the page loses the host for a moment and refreshes
  once it is done, and so does every other open page of this host. If the
  update is interrupted (the server rebooted, say), resume it from the
  desktop app's management window. The desktop app must meet the new host's
  `minClient` before it opens that host again; the card does not check this.
- **Upgrade from the desktop app:** in the management window, choose the
  newer host version offered
  from the signed channel (on a development client, the latest development
  host from the dev channel) and start **upgrade**. A development client
  whose installed host is not a development version reports that it needs
  reinstalling.
- **What an upgrade does**, whichever way it was started: the candidate
  bundle's `hostop` pauses new work and waits only for a sync, publish or merge
  that a ticket runs with the host's own tool, asking every two seconds.
  Everything else is interrupted: steps, ticket butlers, sessions, background
  tasks, and a `git push`, a release script or a gate a session runs itself.
  Once the upgrade is over the tickets go on from there by themselves, and so
  does each session that was answering or had background work: it gets one
  system notice to go on. A session that waited for your answer needs a message
  from you, and a background task (`pf task`) is not run again. It stops the
  services, snapshots the built-in AIHub, switches `current`, and migrates
  the store if the candidate's AIHub check reports pending schema versions.
  An unrecognized check result stops the upgrade rather than triggering a
  migration. After the operation commits, only the current and previous
  installed versions are kept: every other release older than the current one
  and its package under `releases/.dl` are deleted, while the current and
  previous versions keep their `.status` and `.lock` files there and lose their
  `.tar` archives.
  Pre-update snapshots under `<state>/aihub/snapshots` are never deleted, and
  a rolled-back, failed or cancelled operation deletes nothing. Every stop
  stops the supervisor and its services and every
  start launches them from the `current` symlink; there is no compatibility
  path. See the [upgrade notes](upgrade.md) for what changed.
- **Verification is part of the operation.** The supervisor's built-in
  AIHub and station services must stay up with no restart; the page, web
  login endpoint, local `pf` status and built-in AIHub must all be ready for
  five seconds. The host stays paused through
  verification and resumes work at commit. The page can be unavailable
  while the services are stopped; the update card goes on once the
  host answers again, the desktop operation shows every step.
- **Automatic rollback:** if the candidate fails verification, the operation
  attempts to return to the previous installed version and restore the
  pre-change snapshot if the store was touched. `rolled-back` means the
  previous version is back in service; it does not mean the candidate
  bundle was deleted. A rolled-back, failed or cancelled operation deletes
  no installed versions, packages or snapshots; pre-update snapshots under
  `<state>/aihub/snapshots` are never deleted. If rollback fails, preserve
  the logs and state.
- **Manual rollback:** choose the previous installed native version in the
  native management flow. A matching snapshot is required. If that version
  can read the current built-in AIHub store, it keeps it; if the schema is
  too new, it restores the snapshot and quarantines the replaced store.
  After a committed rollback, only the current and previous installed
  versions are kept: older releases and their packages under
  `releases/.dl` are deleted, while the current and previous versions keep
  their `.status` and `.lock` files there and lose their `.tar` archives.
  Pre-update snapshots under `<state>/aihub/snapshots` are never deleted,
  and a rolled-back, failed or cancelled operation deletes nothing. Check
  the snapshot before confirming: the restored store may not show writes
  made after that snapshot. This is not a rollback to a Docker host.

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
desktop's retry resumes the same operation. Restoring a snapshot runs the
current release's `aihub migrate` to bring the restored store to the current
data format; a failing migration fails the restore, and retrying the same
restore runs only the migration again without repeating `aihub restore`.
Snapshots under `<state>/aihub/snapshots` are never deleted by version
cleanup or by restore.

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

## Install a host

**The local host on a Mac.** Install the Mac app with the install line of
[getting started](getting-started.md), step 1; its first open starts the
local host with its built-in AIHub. Pi and Claude Code run on your own
Node: the host looks for tools in `~/.local/bin`, then in Homebrew's
`/opt/homebrew/bin`, then in the system directories. Link a `node` and
`npm` installed elsewhere into `~/.local/bin`.

**A Linux remote host.** The desktop app installs the native host over SSH:
[Linux native host operations](#linux-native-host-operations).

**An existing container host.** Its installer is gone: there is no new
container install and no image upgrade. Its container keeps running as it
is; to get newer versions, [move to a native
host](#moving-from-a-linux-container-host).

## Upgrade the Mac app or a host

- **The Mac app** updates itself: choose **Check for Updates…** in its menu,
  then **更新**. It downloads the new version, quits, takes its place and
  opens again. The install line works too
  ([getting started](getting-started.md)).
- **The local host on a Mac** is upgraded from its own page, on the Mac or a
  phone. The app's menu bar item can still do it for now. If the upgrade is
  interrupted, the Mac app goes on with it by itself.
- **A Linux native host** is upgraded from its own page, on a computer or a
  phone, or from the desktop app, which also rolls it back:
  [Linux native host operations](#linux-native-host-operations).

**From 0.3.0-dev.28 to dev.29** (the release that moved the execution
engine into the station): pause each running work item (`pf pause <wi>`),
then upgrade the host's Bundle, then `pf answer <wi>`: the engine
continues from the capsule. A rollback to dev.28 keeps the built-in AIHub's
data and the on-disk state. A data dir still on the pre-Cell layout is
migrated first, with the host stopped, by the `pf` of GitHub release v0.2.4
(its arguments: `migrate cell-layout --apply --data-dir <dir>`): dev.29 and later
require `layout-version=cells-v1`.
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

A team's shared AIHub server is the Go AIHub image a distribution channel
publishes, for linux/amd64 and linux/arm64. How to install one, upgrade it,
go back, copy its backups away and serve it at a domain is in
[the shared AIHub](reference/release.md#the-shared-aihub). A host connects to it from Settings ›
AIHub › Connections › **Add AIHub** with the server address and a personal API
key (`pf_k1_…`) from its admin ([getting started](getting-started.md),
step 6); its projects then bind to workspaces beside the built-in AIHub's.
A host's built-in AIHub is never deployed this way: it ships inside the
host's Bundle and changes only with it.

## Connect a team's Slack

An AIHub connects to one Slack workspace. Each person binds their own Slack
account to their AIHub user, and the app writes to them privately. The AIHub
dials out to Slack (Socket Mode), so it needs no public address, only a way out
to `slack.com`.

An AIHub admin does this once:

1. At <https://api.slack.com/apps> choose **Create New App › From a manifest**,
   pick the workspace, and paste the JSON below.
2. **Install App › Install to Workspace** gives the Bot Token (`xoxb-…`).
3. **Basic Information › App-Level Tokens › Generate Token and Scopes**, with
   the scope `connections:write`, gives the App Token (`xapp-…`).
4. In the desktop's Settings › AIHub › the AIHub › **连接**, fill both Tokens
   into **Slack** and press **连接**.

```json
{
  "display_information": { "name": "Polyforge", "description": "队友找你、你的工单停下来问你、做完了，都私信告诉你", "background_color": "#1f2937" },
  "features": {
    "app_home": { "home_tab_enabled": false, "messages_tab_enabled": true, "messages_tab_read_only_enabled": false },
    "bot_user": { "display_name": "Polyforge", "always_online": false },
    "slash_commands": [
      { "command": "/polyforge", "description": "绑定你的 Polyforge 账号", "usage_hint": "设置里给的码", "should_escape": false }
    ]
  },
  "oauth_config": { "scopes": { "bot": ["chat:write", "commands", "im:history"] } },
  "settings": {
    "event_subscriptions": { "bot_events": ["message.im"] },
    "interactivity": { "is_enabled": true },
    "org_deploy_enabled": false, "socket_mode_enabled": true, "token_rotation_enabled": false
  }
}
```

Then each person presses **绑定我的 Slack** in the same place and sends the
line it shows (`/polyforge 482913`) in Slack within 10 minutes. The app answers
with the name it bound and a private message. One Slack account belongs to one
user. Binding is done on a computer; the messages reach Slack on a phone as
well.

What the app may do, and what it cannot:

| Permission | Used for |
| --- | --- |
| `chat:write` | Write to a person privately, and change the app's own messages |
| `commands` | `/polyforge <code>` |
| `im:history` (event `message.im`) | Read what a person types to the app itself |
| `connections:write` (App Token) | The AIHub's connection to Slack |

It reads no channel, no conversation between people, no member list, no e-mail
address and no file.

Before connecting, know that:

- What is sent through the app, messages and a work item's questions included,
  is stored by Slack, and the workspace's admins may be able to read it.
- The Tokens are kept in the AIHub's data directory and are in no snapshot and
  no deploy backup. After a restore, or an upgrade that failed and went back by
  itself, fill them in again; the bindings are still there, and everybody gets
  the first private message again.
- What someone types in Slack during the tens of seconds the AIHub restarts or
  is offline may not arrive. Send it again when no reaction follows.
- **断开** clears everybody's binding. **更换 Token** keeps them within the same
  workspace, and clears them when the new Token is of another one. With a new
  app in the same workspace, everybody gets the first private message again.

## Connect a team's Jira

An AIHub writes its people's new tickets to Jira Cloud, each with the login of
the person who filed it. It writes one way: what changes in Jira does not come
back by itself. Jira Server and Data Center are not supported.

Read this first:

- **The AIHub needs an HTTPS address** that opens without a certificate warning
  in the browser of everyone who connects
  ([set one up](reference/release.md#domain-and-https-域名与-https)). Atlassian sends
  the browser back to it, and every issue links to it. An AIHub built into a host has none and
  cannot connect. Whether Atlassian accepts an IP address in place of a domain is not verified.
- **The AIHub's server must reach** `auth.atlassian.com` and `api.atlassian.com`.
- **Atlassian does not approve of this kind of registration.** It wants one app that all
  customers share, not one app for each team, and says so for private apps too. The change was
  due by December 31, 2025, and apps that do not follow "may lose access to our platform in the
  future" ([Atlassian's guidance](https://www.atlassian.com/blog/developer/building-secure-and-scalable-integrations-our-guidance-for-third-party-apps)).
  If that happens the sync stops; the tickets in Polyforge are not affected.

### Register the app

An AIHub admin does this once. Any Atlassian account will do. The steps follow Atlassian's
[OAuth 2.0 (3LO) page](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/);
we have not yet clicked through them for Polyforge, so a label may differ.

1. On a computer, open Polyforge's Settings › AIHub › the AIHub › **连接**. In **Jira**, fill
   **AIHub 的地址** with the HTTPS address, then copy **回调地址**. It looks like
   `https://aihub.example.com/api/v1/jira/callback`.
2. Open <https://developer.atlassian.com/console/myapps/> and sign in. Choose
   **Create › OAuth 2.0 integration**, type a name such as `Polyforge`, accept the terms and
   press **Create**. If it asks for a grant type, choose the account-level one: a
   resource-level login reaches only the Jira sites the person picks.
3. In the left menu choose **Permissions**. Next to **Jira API** press **Add**, then **Configure**.
   On the **Classic scopes** tab add these three and save: `read:jira-work`, `write:jira-work`, `read:jira-user`.
4. In the left menu choose **Authorization**. Next to **OAuth 2.0 (3LO)** press **Add** or
   **Configure**, paste the callback address into **Callback URL** and press **Save changes**.
5. In the left menu choose **Distribution**, press **Edit**, turn on **Sharing** and save.
   Without it only you can connect. The form may also ask for a vendor name, a privacy policy
   address and whether the app stores personal data. The AIHub keeps each person's Jira name and
   login, and Polyforge does not use Atlassian's personal data reporting API. Which answers the
   form needs is not verified.
6. In the left menu choose **Settings** and copy the **Client ID** and the **Secret**.
7. Back in Polyforge, fill in **Client ID** and **Client Secret** and press **连接**.

### Everyone connects their own Jira

1. In the same place press **连接我的 Jira**, then **去 Jira 授权**, within 10 minutes. Atlassian
   warns that it has not reviewed the app. Pick the Jira site and accept.
2. The page then says which Jira name was connected to which Polyforge user. Go back to
   Polyforge: your Jira name is there.
3. A project maintainer who has connected opens the project's settings › 概况 › **Jira** and picks the Jira
   project, the issue type and, if the automatic choice is not right, the status for finished
   tickets. A project with none picked is not synced.

You need the right to browse the Jira project and to create, edit and move issues in it. When
Atlassian refuses everybody but the admins, a Jira admin has turned on
**Block user apps**: Atlassian Administration › **Apps › Sites** › the site › **Connected apps ›
Settings**.

What the app may do:

| Permission | Used for |
| --- | --- |
| `read:jira-work` | List projects, issue types and statuses; read an issue and its comments |
| `write:jira-work` | Create an issue, change its title and text, move it to another status, comment on it |
| `read:jira-user` | Read your own name in Jira |
| `offline_access` (asked for when you connect, not in the console) | Keep working after the first hour |

Before connecting, know that:

- **What is stored in Jira:** a ticket's title, its three-line brief (做什么, 为什么, 做完后), its status and a
  link with its project and number, and the comments people write on it, each under its writer's
  name if they connected. Everyone who can see the Jira project can read them, and the AIHub
  cannot take them back. The rest of the ticket, its automatic records and pictures are not sent.
- **The link opens without a login** and shows only the ticket's number and where to search for
  it. It does not say whether the ticket exists.
- **What is stored on the AIHub:** the Client Secret and everybody's login, in `jira.json` in its data directory.
  The file is in no snapshot and no deploy backup. After a restore by hand, an admin fills in
  the app again and everybody connects again. An upgrade that fails and goes back by itself
  leaves the file alone.
- A login not used for 90 days expires, and one whose access was taken away at Atlassian ends within
  an hour. Settings and the person's tickets then say so. Connect again, and what was missed is written.
- When Jira refuses a single call, for example because a right is missing, only that ticket waits: it shows
  Jira's words and the AIHub tries again in 10 minutes. A mistyped Client Secret shows on tickets
  as `Unauthorized`: fill in the right one with **更换**. Nobody has to connect again.
- To add a Jira site to your login, connect again and pick it: **断开**, then **连接我的 Jira**.
- **断开** starts over: tickets filed until you connect again are not written later. An admin's
  **断开** does that for everybody. An admin who changes the Client ID makes everybody connect again; what was missed is written.
- A company workflow that asks for a field, such as a resolution, when an issue is closed refuses the last
  move. The ticket says why, and the AIHub tries again every 10 minutes.

## Dependency-audit tools

A machine that runs the full verification bar outside a container (a
`verify` step at the full tier, run by the station's execution engine)
needs the dependency-audit gate's two tools on `PATH`, and the gate
fails closed without them — a missing tool is a red bar, never a skip:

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
