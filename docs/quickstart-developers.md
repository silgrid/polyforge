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

Prerequisites: a Go toolchain, and a host
([getting started](getting-started.md)) that can reach the machine the
AIHub runs on. The build commands run from the repo root; everything local
lands under `/tmp/pf-quickstart` (substitute your own paths).

**1. Build aihub** — the Go build in this repository, the one binary of
the AIHub server (`cmd/aihub`; a host's own `pf` is the CLI its Bundle
ships, and its `pf aihub` hands its arguments to the same binary). The
console is embedded, so its frontend is built first:

```
make webui-build
go build -o bin/aihub ./cmd/aihub
```

**2. Start aihub on a scratch data dir and port.** On first start over an
empty data dir, aihub seeds a bootstrap admin (`usr_root`) and writes its
API key to `<data-dir>/bootstrap-admin.key` (mode 0600; the log names the
file, never the key). Copy the key, then delete the file — the key is not
stored anywhere else:

```
mkdir -p /tmp/pf-quickstart/aihub-data
bin/aihub --data-dir /tmp/pf-quickstart/aihub-data --listen 127.0.0.1:18420 \
  > /tmp/pf-quickstart/aihub.log 2>&1 &
cat /tmp/pf-quickstart/aihub-data/bootstrap-admin.key
```

The host must reach this server: choose a `--listen` address it can reach
(the loopback address above serves a host on the same machine's network
only).

**3. Connect a host to the server.** In the host's settings, Settings ›
Polyforge › AIHub › **Add AIHub** with this server's address and the
bootstrap key, then bind a workspace of the host to the project created
next (Settings › Polyforge › Workspaces, or `pf config set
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

**7. Tear down:**

```
kill <AIHUB_PID>
```
