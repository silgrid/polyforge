# Quickstart (developers — from source)

**Developers, from source.** This walkthrough builds the AIHub from the
repository, starts a scratch one and files a minimal smoke work item on it
from a host. A newcomer who wants the shipped product starts at
[getting started](getting-started.md) (the Mac app and its hosts) instead.

What runs from a source checkout is the Go AIHub. Everything else runs on a
host: since 0.3.0-dev.29 the execution engine — the claims, the
per-work-item runtimes, the driver and the step dispatches — runs only
inside the station, the one resident process of a host, and every AIHub
business command (`pf projects`, `pf file`, `pf queue`, …) goes through that
station to a Cell's connection, so this walkthrough runs those commands in
a host's terminal. The terms it uses (work item, project, host, workspace,
capsule) are defined on the [concepts page](concepts.md).

Install Node.js 24 with npm (`.nvmrc` pins the major version), Go 1.26.12
(the toolchain pinned in `go.mod`), and Make. With nvm, run
`nvm install && nvm use` from the repository root to select Node. Check
`node --version` and `go version` before building. The work item
walkthrough also needs a host that can reach AIHub.
[Set up a host](getting-started.md).

**1. Build aihub** — the Go build in this repository, the one binary of
the AIHub server (`cmd/aihub`; a host's own `pf` is the CLI its Bundle
ships, and its `pf aihub` hands its arguments to the same binary). The
console is embedded, so its frontend is built first:

```sh
make webui-build
go build -o bin/aihub ./cmd/aihub
```

**2. Start AIHub in the foreground.** From the repository root, use a
private scratch directory and keep this terminal open:

```sh
umask 077
scratch="$HOME/.pf-quickstart"
mkdir -p "$scratch/aihub-data"
chmod 700 "$scratch"
bin/aihub --data-dir "$scratch/aihub-data" --listen 127.0.0.1:18420
```

On first start with an empty data directory, AIHub creates the bootstrap
admin (`usr_root`) and writes its API key to
`$HOME/.pf-quickstart/aihub-data/bootstrap-admin.key` with mode `0600`.
The startup log gives the path. Open the file privately and copy the key
for the readiness check and host setup. Keep it out of command arguments,
shell history, and shared logs.

In a second terminal, check the HTTP Basic challenge and then authenticate:

```sh
curl --disable --head http://127.0.0.1:18420/web/
curl --disable --head --fail --user usr_root http://127.0.0.1:18420/web/
```

The first command should return HTTP `401` with a `WWW-Authenticate: Basic`
header. Paste the key at curl's password prompt. HTTP `200` confirms the
console is serving authenticated requests. This listener is only reachable
in the Mac's own network namespace. The Mac app's workstation runs in
a container with its own loopback address. To continue with a containerized
or remote host, use an HTTPS endpoint reachable from that host so the key
is encrypted in transit.

**Optional on macOS.** To keep AIHub running after you close the terminal,
submit a job from your logged-in user's terminal without `sudo`. If the
foreground instance is running, stop it with Ctrl-C first. Run this from
the repository root, where the binary lives:

```sh
umask 077
scratch="$HOME/.pf-quickstart"
mkdir -p "$scratch/aihub-data"
chmod 700 "$scratch"
launchctl submit -l local.polyforge.aihub-quickstart \
  -o "$scratch/aihub.stdout.log" -e "$scratch/aihub.stderr.log" -- \
  "$PWD/bin/aihub" --data-dir "$scratch/aihub-data" --listen 127.0.0.1:18420
```

Check `$scratch/aihub.stderr.log` for startup messages and run the same
`/web/` readiness checks. The job belongs to the current login session.
Keep the checkout at the same path while the job is registered.

**3. Connect a host to the server.** In the host's settings, Settings ›
AIHub › Connections › **Add AIHub** with this server's address and the
bootstrap key. Once the connection works, save the key in a password
manager if you need it again, then delete `bootstrap-admin.key`. Bind a
workspace of the host to the project created
next (Settings › Workspaces, or `pf config set
'[workspace."<path>"]' projects=demo` in the host's terminal —
[getting started](getting-started.md), step 4). The rest runs in the
host's terminal; `--profile <name>` names the Cell when the host serves
more than one.

**4. Create the project:**

```
pf projects create --name demo
```

**5. File a minimal smoke work item.** `--bundle` makes it an execution
ticket — only execution tickets can be claimed; `develop` (the default
lane) is one of the workflow bundles shipped in `workflows/`:

```
pf file create --project demo \
  --bundle develop \
  --goal "Quickstart smoke: exercise the file -> submit -> watch -> wrap chain." \
  --content "Minimal smoke work item; no product change is expected." \
  --label smoke
pf queue --project demo
```

Filing alone runs nothing: the work item waits in the queue until it is
submitted and a host's engine claims it.

**6. Run it.** Running a work item also needs what getting started,
step 5, lists: the project's repositories registered (step 4 above
registers none), a model connection for the host's harness — every
workflow step is a harness session on the host — and the host's GitHub
login. Then submit, watch, answer and wrap the work item from the host's
terminal as [the user guide](user-guide.md#the-flow-of-a-work-item)
teaches; the command shapes are [commands](reference/commands.md).

**7. Stop AIHub.** Press Ctrl-C in the foreground terminal. If you used
the macOS job, remove it from the same user's terminal:

```sh
launchctl remove local.polyforge.aihub-quickstart
```
