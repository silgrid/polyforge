# Quickstart (macOS — one Mac as one machine: local aihub + pf + daemon + lane)

**Host installation (macOS).** This walkthrough installs `pf` on a Mac — the
host path, which stays supported. A newcomer who wants the Polyforge Mac app
(the local host with its built-in AIHub) instead starts at
[getting started](getting-started.md).

Everything below uses existing commands only — the macOS-native `pf`
asset from the release (it is the CLI, the daemon and, as `pf aihub`, the
server), the same CLI verbs, and `tools/install.sh` (a
port conflict beware: aihub here keeps the standard port 8080 so the
installer's config matches; use another port only if 8080 is taken —
both sides, consistently). The terms this walkthrough uses (work item,
project, machine, workspace, daemon, lane) are defined on the
[concepts page](concepts.md).

**1. Download the native darwin asset from the current release** —
`pf-darwin-arm64` (or `pf-darwin-amd64` on an Intel Mac); the same binary
runs the local server as `pf aihub`:

```
VER=$(gh release view --repo silgrid/polyforge --json tagName -q .tagName)
gh release download "$VER" --repo silgrid/polyforge --pattern 'pf-darwin-*' \
  --dir /tmp/pf-quickstart/bin
chmod +x /tmp/pf-quickstart/bin/*
xattr -c /tmp/pf-quickstart/bin/*
codesign -f -s - /tmp/pf-quickstart/bin/*
mkdir -p /tmp/pf-quickstart/aihub-data
```

The `xattr -c` / `codesign -f -s -` pair clears the quarantine attribute and
ad-hoc signs each downloaded binary, so macOS does not kill it on first run
(`Killed: 9`).

**2. Start the local aihub and keep it alive.** The keep-alive is a HAND-RUN
tmux restart loop — you start it, and after a reboot you start it again
by hand; nothing in pf starts, restarts or supervises aihub:

```
tmux new-session -d -s aihub 'while :; do \
  /tmp/pf-quickstart/bin/pf-darwin-arm64 aihub --data-dir /tmp/pf-quickstart/aihub-data \
  --listen 127.0.0.1:8080 >> /tmp/pf-quickstart/aihub.log 2>&1; sleep 5; done'
```

On first start over an empty data dir, aihub seeds a bootstrap admin
(`usr_root`) and writes `<data-dir>/bootstrap-admin.key` (mode 0600; the
log names the file, never the key). Copy the key, then DELETE the file —
the key is not stored anywhere else:

```
cat /tmp/pf-quickstart/aihub-data/bootstrap-admin.key   # copy it, then delete the file
rm /tmp/pf-quickstart/aihub-data/bootstrap-admin.key
```

**3. Create the project and a machine identity** with the downloaded pf,
pointed at the local aihub with the bootstrap key (every connection entry
is also a per-command flag). The machine user's API key is the daemon's
credential; its plaintext is shown exactly once. The last command grants
the machine user the maintainer role on demo — aihub's first-heartbeat
machine registration admits an admin or any project member (viewer, writer
or maintainer), so without a membership the daemon's heartbeat can never
register this machine:

```
PF=/tmp/pf-quickstart/bin/pf-darwin-arm64
$PF --server http://127.0.0.1:8080 --api-key "<BOOTSTRAP_KEY>" projects create --name demo
$PF --server http://127.0.0.1:8080 --api-key "<BOOTSTRAP_KEY>" users create --display-name smoke-machine --user-type machine
$PF --server http://127.0.0.1:8080 --api-key "<BOOTSTRAP_KEY>" api-keys create --user <MACHINE_USER_ID>
$PF --server http://127.0.0.1:8080 --api-key "<BOOTSTRAP_KEY>" projects members add demo --user <MACHINE_USER_ID> --role maintainer
```

**4. Install pf the ordinary way, against your own local aihub** — `PF_KEY`
is the MACHINE key just created (read with echo off, so it never lands in
your shell history), the host argument `127.0.0.1` makes the config point at
this Mac's aihub (single-machine form):

```
read -rs PF_KEY
curl -s -H "Authorization: token $(gh auth token)" \
  https://raw.githubusercontent.com/silgrid/polyforge/main/tools/install.sh \
  | bash -s -- "$PF_KEY" 127.0.0.1
```

**5. Add the `[workspace]` mapping to your config** — the installer
writes only the flat connection keys (polyforge#113), so until a Cell has
a mapping the daemon serves reads only and executes no work item
(polyforge#286); the mapping below is what lets it run work, and the
mapped directory must pre-exist. Use `pf config` (the one supported
writer) rather than editing the file — the running daemon takes it
without a restart:

```
mkdir -p "$HOME/polyforge-workspace"
pf config set '[workspace."'"$HOME"'/polyforge-workspace"]' projects=demo
```

**6. Start the daemon** — the tmux session `polyforge-daemon` supervises
it (the same single supervision path as on Linux):

```
pf daemon ensure      # starts the daemon (a no-op when it already runs); tmux session polyforge-daemon supervises it
```

The daemon's first heartbeat registers this machine — because its key's
user is a maintainer of demo (the grant of step 3): machine registration
requires an admin or any project member (viewer, writer or maintainer), and
a registration failure shows in `~/.local/share/polyforge/daemon.log`. Then continue with the
[from-zero smoke run](quickstart-developers.md) from step **5. File a minimal smoke work item** —
drop the `bin/` prefix (pf is installed) and the `--config` flags (your
config lives at `~/.config/polyforge/cli.toml`; same verbs). File →
submit → watch → wrap; `pf doctor` at any point.

