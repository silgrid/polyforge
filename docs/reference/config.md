# Config — every real key, each once, in one place

The one authority for Polyforge's two configuration files: `cli.toml`
(the CLI and daemon config) and `.polyforge.yaml` (the workspace-level
per-step settings) — plus the per-repository verification bar,
`.polyforge/verify-scope.conf`, its dependency-audit exemption ledger,
`.polyforge/audit-exemptions.conf`, its environment declaration,
`.polyforge/environment.json`, its deployable environments,
`.polyforge/envs/<name>.json`, its landing-subject patterns,
`.polyforge/landings.conf`, its ticket-branch sweep,
`.polyforge/branch-sweep.conf`, and the lanes the butler files ready,
`.polyforge/butler.conf`. Every key that exists is documented here; a
key not on this page does not exist. The load behavior (precedence, validation,
refusals) is stated once per file; the [commands page](commands.md) owns
the command surface, and [extending](../extending.md) indexes the
extension points that point into this page. The concepts (workspace,
repo mapping, machine) are defined on the [concepts
page](../concepts.md).

## Cross-machine face: no new key

The cross-machine capability is default-on and zero-config. There is no
`cli.toml` key, no `.polyforge.yaml` key and no station flag an operator must
set: every Cell always creates/loads its `cells/<profile>/machine-key`, registers
through the existing heartbeat, and disables a face at runtime only when the
schema/hub cannot support it (an old hub answers no `machine_face_version`).
Rekeying a machine is an explicit verb (`pf machines rekey`), not config.

## Native Linux station

Run the release's `runtime/bin/node` with `station/station.mjs` and no engine
arguments. The station opens `web/`, `workflows/` and `bin/pf` in that release,
independent of the service's working directory. Use the service account's
ordinary `HOME` for `~/.config/polyforge/cli.toml` and
`~/.local/share/polyforge/` (including `daemon.sock` by default).

| Setting | Native station |
| --- | --- |
| `PF_STATION_STATE` | Station state, default `~/.local/state/polyforge/station`; a root installation sets `/var/lib/polyforge/station`. |
| `PF_STATION_PORT` | Loopback page listener on port `P`, default `30141`, range 1–65534. The preview listener uses loopback port `P+1`. |
| `PF_STATION_ORIGIN` | Origin served on the page listener in addition to its loopback origin; defaults to the loopback origin. For system Tailscale Serve, set the HTTPS origin with no path. |
| `PF_STATION_PREVIEW_ORIGIN` | Preview origin for that page, with the same scheme and host but a different port. Defaults to the loopback preview origin for a loopback page, or port 8443 of the configured page origin. |

Native station reads the host login key from `<state>/host/host-key`, a
private file owned by the service account, not an environment variable.
The existence of `<state>/host/host-op.json` starts the engine paused;
`pf resume --host` changes only the running engine. See the
[service README](../../apps/workstation/service/README.md) for readiness probes.
Launcher-managed Kiri keeps its own configuration.

Native workspace registrations are kept in the existing private
`<state>/workspaces.json` registry. The service account's `HOME` is still
its default session directory, not the boundary for registered workspaces.
Register an existing writable directory through the authenticated station
API; the registry records its canonical absolute path. The filesystem root,
`HOME` itself, the station's install and state trees, pf's config and data
trees, and the other protected locations in the
[workspace API reference](../../apps/workstation/service/README.md#workspaces)
are not selectable. Deregistration does not alter `cli.toml`, named Cell
files, or anything in the workspace directory. Its existing `[workspace]`
mappings and memory policies stay until changed separately. Kiri retains
its first-level workspace picker and existing workspace management.

On a first install of a new built-in AIHub store, the native station can
initialize the default Cell before its socket serves. It verifies the
service-account-owned `0600` file `<state>/aihub/hostop-init.key` with the
built-in AIHub on IPv4 loopback, without redirects. It fills the existing
`api_key` and `user_id` settings in the ordinary `cli.toml`, choosing the
numerical loopback address of the built-in AIHub for `server` if unset.
The config file is private; the key is never supplied as a process argument
or environment variable. This does not replace an existing `api_key`,
`user_id`, another `server`, an existing default Cell's state, or a named Cell
already using the built-in Hub. It does not bind on upgrade, rollback or a
reinstall over retained data. The initialization file remains private in
host state for install replay; this path never reissues the key.

## cli.toml

`~/.config/polyforge/cli.toml` (override with `--config PATH`; there is
no environment override for the path). One location, no
secondary lookup. Precedence: command-line flag > `PF_*` environment >
this file > built-in defaults. A Cell's connection (`server`, `api_key`) has
no flag or environment override: `--server` and `--api-key` are refused by
every `pf` verb, and `PF_SERVER`/`PF_API_KEY` by every verb but the local
repair verbs (`config`, `doctor`, `init`, `version`), which ignore an inherited
value with one stderr line naming the variable(s) — never a value — and
never use it as configuration or a network target — the station reads the
Cell's connection from its file and forwards every business call through it. A missing file is not an error (defaults
apply, empty mapping); a malformed file IS an error — silent
misconfiguration is worse than a loud failure — and so is a mapping that
fails validation. The file is validated on load by every `pf` command
and by the station (the same check).

### Host and Cells — `cli.toml` and `cli-<profile>.toml`

One station (the **Host** — the host's one resident process, whose
execution engine dev.28 ran as a separate daemon; the `[daemon]` table and
the `daemon-id` file keep that name) serves one or more **Cells**; a Cell is
one AIHub identity domain (one server, one user) with its own workspaces,
queue, tasks, machine identity and execution state. A Cell is a unit of
state isolation, never a sandbox: every Cell runs inside the one Host
process. Cells and their keys are added, repaired, rotated and removed in
the host page's Settings › AIHub (the Cell lifecycle has no `pf` verb, cut-list O1; `pf cell list` only reads the registry), which
writes these files through the same writer as `pf config`.

- `~/.config/polyforge/cli.toml` is the one **Host file**: the Host keys
  and the `default` Cell's keys.
- `cli-<profile>.toml` in the same directory defines exactly one **named
  Cell** and carries Cell keys only. A Host-only key in it is refused naming
  the file, the line and the key.
- A profile name matches `[a-z0-9][a-z0-9-]{0,31}`. `default` is reserved
  (`cli-default.toml` is refused); a name is never renamed — another name
  is another Cell.
- An `instances/` directory next to `cli.toml` is not a configuration form
  and is refused by name.
- The Cell's deploy configuration file lives in the same directory,
  named `deploy.env` for the default Cell and `deploy-<profile>.env` for a
  named one (the Cell file naming; the daemon states it to every step
  process as `PF_DEPLOY_ENV` — [release.md](release.md), the deploy
  configuration section).
- `--config PATH` addresses one local file for configuration and repair; it
  never selects a Cell.

A key's scope is fixed by this table, never by the file it sits in (the
one partition; `packages/pf-core/src/config/cellcfg.ts` owns it):

| key | section | scope | class | note |
|---|---|---|---|---|
| `daemon_socket` | flat | Host-only | restart-only | the one UDS |
| `max_concurrent_jobs` | `[daemon]` | Host-only | live | the Host hard ceiling (`pf ops max` overrides it temporarily) |
| `max_concurrent_tasks` | `[daemon]` | Host-only | live | the task lane's one Host-wide bound (every Cell's one-off tasks share it; default 2) |
| `max_concurrent_bars` | `[daemon]` | Host-only | live | the Host heavy-run admission's slots |
| `bar_load_threshold` | `[daemon]` | Host-only | live | the Host heavy-run admission's load gate |
| `transient_error_patterns` | `[daemon]` | Host-only | live | the additional failure-classification list whose matches classify a failure `upstream_transient` (each item plain text, matched as a case-insensitive substring; judged after the allowance/auth row and before the other built-in rows) |
| `model_error_patterns` | `[daemon]` | Host-only | live | the additional failure-classification list whose matches classify a failure model-class (`exit_model_class`) |
| `slow_model_median_latency` | `[daemon]` | Host-only | live | the slow-model judgement's single-call median bound (default `60s`) |
| `slow_model_p90_latency` | `[daemon]` | Host-only | live | the slow-model judgement's single-call p90 bound (default `180s`) |
| `harness_root` | `[daemon]` | Host-only | restart-only | parent of the per-Cell harness roots (`<harness_root>/cells/<profile>`) |
| `operator_agent_dir` | `[daemon]` | Host-only | restart-only | shared credential source; `auth.json` and `models.json` are copied, while embedded worker agents/extensions are not; a configured source without readable `auth.json` refuses startup. |
| `python` | `[daemon]` | Host-only | restart-only | the interpreter the workflow step scripts run under (`PF_PYTHON`); resolved and checked at the daemon's start |
| `container_engine` | `[daemon]` | Host-only | restart-only | the container backend a verification container runs on, `docker` or `podman` (polyforge#159, 84-engine); injected into every step as `PF_CONTAINER_ENGINE` |
| `layout_version` | — | Host state | read-only | reports `<data-dir>/layout-version`; never settable |
| `server` | flat | Cell | connection-change | one normalized AIHub per Cell; another address of it only (same Hub user) |
| `api_key` | flat | Cell | connection-change; write-only | same-identity rotation only |
| `user_id` | flat | Cell | cli-only | caller identity for `answer.answered_by` |
| `claude_bin` | flat | Cell | live | execution configuration |
| `step_timeout` | `[daemon]` | Cell | live | execution configuration |
| `stall_window` | `[daemon]` | Cell | live | execution configuration |
| `command_path` | `[daemon]` | Cell | live | the PATH of the commands the daemon runs in-process, and of every step process behind the daemon's `pf` directory and the harness binary's |
| `cell_max_concurrent_jobs` | `[daemon]` | Cell | live | optional per-Cell ceiling; absent = no extra limit. A reload applies it to the Cell's admission at once, clamped to the Host ceiling (`max_concurrent_jobs`); unset (or `0`) falls back to the Host's current ceiling. A raise admits queued work up to the new value, a lower value only stops new starts (nothing is killed); other Cells are untouched. `GET /profiles` reports the applied value and the effective `max_concurrent` |
| `machine_id` | `[daemon]` | Cell | restart-only | seeds `cells/<profile>/daemon-id`; the file wins once written |
| `heartbeat_every` | `[daemon]` | Cell | live | that Cell's heartbeat cadence (Go duration) |
| `agent_language` | `[daemon]` | Cell | live | the language of that Cell's step agents; when unset in a named Cell, it follows the default Cell's value |
| `source` | `[model]` | — | retired | an older release's per-Cell pi credential declaration (`shared-default` or a directory). Every Cell, named or not, now runs on the models and credentials set in Settings › Harness: the pi minimal set (`auth.json`, `models.json`) is synced from the Host `operator_agent_dir` into each Cell's own harness root (`cells/<profile>`, or `<harness_root>/cells/<profile>`, with its own `step-agent`, `step-agent-sessions` and `summarize-cwd`), and every Cell's claude steps run on the operator's `~/.claude`. A `[model]` table left in any file still parses and is never read, whatever it declares, and never keeps a Cell from executing — `pf config set model.source` and `pf config get model.source` refuse it, `pf config unset model.source` removes the row, `pf doctor`'s config row names it as a warn. |
| `[workspace."<path>"]` | table | Cell | next-claim | the Cell's repo mapping |
| `[memory_policy."<path>"."<entry>"]` | table family | Cell | next-claim | wrap-summary policy |
| `step_tiers.default` | `[step_tiers]` | Host-only | live | the host default chain (polyforge#316): its ordered `<harness>:<model>[:<effort>]` candidates — a level of every step's model chain, below the step's own lists and the workspace yaml's ([the precedence](#steps--model-candidates-per-project-and-step)); the host page's Settings › Harness › 默认值 edits it, each write naming the list it read and refused when the stored list changed since; direct edits go through `pf config set step_tiers.default … --host`. Any other `[step_tiers]` row (an older release's capability tier) still parses and is never read — `pf config set` refuses to write one, `pf doctor` names it. [Section](#step_tiers--the-host-default-chain) |

The CLI resolves a Cell-scoped command's Cell from `--profile`, then
`PF_PROFILE`, then the cwd matched against the Host's effective workspace
index, then `default` ([commands: profile
resolution](commands.md#the-invocation-shape)). The cwd step takes the
Cells whose workspace is the cwd or one of its ancestors: none falls
through to `default`, one is the answer, and several — a directory more
than one Cell maps — are told apart by the project the command names (the
Cell mapping that project in this directory, else the one candidate
mapping it in any workspace); with no project, or one that picks none, the
command is refused `DAEMON-400` naming every candidate Cell and its
projects, and nothing is sent. A local verb that runs
with the station down (`pf config`) matches the cwd against the index
built from these files on disk instead (source `disk`) by the same rule; business commands
never route from the disk index — when the effective index cannot be read
they fail `DAEMON-410` naming it, and nothing is sent.

Machine identity is per Cell: each Cell keeps its own
`cells/<profile>/daemon-id` and `cells/<profile>/machine-key` (the default
Cell's moved there by dev.28's cell-layout migration), registers with
its own Hub and heartbeats through its own connection. `[daemon]
machine_id` seeds the id before the file exists (default
`m-<short hostname>` for the default Cell, `m-<short hostname>-<profile>`
for a named one); once written the file wins, and a differing
configured value refuses that Cell — never the Host. Every Cell's machine
id is its own (its step and task processes are told apart by it): a named
Cell sharing one with another Cell is invalid, visibly so, whatever the
file order. `[daemon]
heartbeat_every` (a Go duration) is that Cell's heartbeat cadence.

Identity and conflicts: a normalized server (`scheme://host:port`,
lowercase, no trailing slash) belongs to at most one Cell, and a
(directory, project) pair names one Cell (directories compared after
resolving symlinks). Two Cells conflict when one's workspace is a strict
ancestor of the other's (`workspace <a> overlaps <b>`), or when one
directory is a workspace of both and both map a project there
(`workspace <dir> maps project(s) <p> in both Cells (a directory's project names one Cell)`);
the same directory with disjoint projects is valid ([below](#workspacepath--the-repo-mapping)). Nesting inside one
Cell's own mapping is unchanged (the deepest root wins). The `default` Cell is the baseline: a named Cell that
conflicts with it is invalid; named Cells that conflict with each other are
all invalid, whatever the file order. An invalid named Cell is isolated and
visible on the Host's Cell registry; an invalid Host file blocks the
Host start. A reload of any Cell's file whose new mapping would conflict
with another serving Cell's live mapping is refused `DAEMON-409` and
applies nothing
(the reload's refusal: `config reload: the [workspace] mapping conflicts with a serving Cell — Cell <profile>: <reason>; nothing was applied: …`),
and a named Cell's add or repair over one is refused the same way and
leaves the Cell invalid; a named Cell is judged against the other Cells'
files (the whole Host set) as well, so a file and a running mapping that
disagree (a hand edit not reloaded, a refused reload) refuse by the
stricter of the two.
A write of any Cell's mapping — `pf config set|unset '[workspace."<path>"]'`
in `cli.toml` or a `cli-<profile>.toml`, or the host page's settings adding a Cell with its workspace — is judged by the same rules against the other
Cells' files on disk before anything lands: a write that would add a
conflict with another Cell (a named Cell invalid on its own is not
compared) is refused `DAEMON-409`, exit 1, and no file changes —
`config: the [workspace] mapping of <file> (Cell <profile>) would conflict with another Cell — Cell <other>: workspace <dir> maps project(s) <p> in both Cells (…); nothing was written: …`
(or `… workspace <a> overlaps <b> …` for a strict ancestor), one
`Cell <other>: <reasons>` per conflicting Cell. Only the conflicts the
write adds are refused: a conflict already on disk does not block a write
that keeps it or removes part of it.

### Flat keys

Root-level wherever they appear in the file, but they must come before
any table header (TOML semantics: every key after a `[...]` header
belongs to that table):

| Key | Env override | Controls | Default |
| --- | --- | --- | --- |
| `server` | — | the Cell's aihub base URL (read by the daemon; the CLI never dials it) | `http://localhost:8420` (default Cell only) |
| `api_key` | — | the Cell's aihub api key (Bearer; used by the daemon only) | — |
| `daemon_socket` | `PF_DAEMON_SOCKET` | daemon unix socket path | `daemon.sock` in `$POLYFORGE_DATA_DIR`, else `~/.local/share/polyforge` |
| `user_id` | `PF_USER_ID` | caller identity for answer.answered_by | — |
| `claude_bin` | — | the Claude Code binary of claude steps (see below) | `claude` |

There is NO default
`project` key: a config carrying one refuses to load with migration
guidance (replace it with a `[workspace]` section, then run
`pf doctor`). A `projects` key at the top level is the same refusal.
Any other top-level key is an unknown-key error — the former
`anthropic_auth_token` is hard-deleted (polyforge#171), so a residual
key in an old cli.toml fails at startup, never silent acceptance.

### `[workspace."<path>"]` — the repo mapping

The daemon's ONLY workspace source (polyforge#113). One section per
workspace, `projects = ["..."]` under each:

```toml
[workspace."/srv/team/workspaces/main"]
projects = ["polyforge", "webapp"]

[workspace."/home/you/ws2"]
projects = ["demo"]
```

`~` at the start of a key expands to the home directory (`~` alone or
`~/…`); the result must be absolute with no trailing separator (never
silently trimmed). Every mapped
workspace directory must pre-exist; the daemon creates and writes only
`capsules/` inside each and refuses to start when any is missing or
unusable. Capsules route per
claimed work item's project through the inverse mapping;
`<workspace>/capsules/<project>-<seq>/`. Inside a section only the
`projects` key is legal (an array of quoted strings); duplicates and
other keys are line-named parse errors. A project maps to one workspace
per Cell: a project in two sections of one file is a load error naming
both, and a `pf config set` of a section that adds a project another
section of the Cell already maps is refused naming it — `project "<p>" is
already mapped to workspace <dir> in this Cell` — with nothing written
(unmap it there first). `pf doctor` checks the mapping.

A Cell with no section is **unbound** (polyforge#286): its data plane
serves, its execution plane is closed — nothing is claimed, submitted,
resumed or spawned, with `execution_disabled` `no workspace configured …`
on `GET /status` and `GET /profiles` — until a section is added, which
opens it at the reload with no restart. A Cell starts unbound when its
file has no section, and becomes unbound when a write removes its last
section (`pf config unset '[workspace."<path>"]'`): the running daemon
closes the execution plane at once, and refuses the change (`DAEMON-409`
naming the work, nothing applied) while the Cell holds work — a job record
of any state (running, paused, waiting on a human, or a parked close the
hub has not taken), a queued or claiming submit, a submit or automatic
claim still writing its queue entry, a running one-off task.
The plane closes before that check, so a submit, resume or spawn arriving
while the change applies is refused as on any closed Cell — a submit that
passed its first check before the plane closed is refused when it queues
(the plane is checked again in the same step) — and a refused change
reopens it. A parked work item holds nothing here: `pf answer`
claims it afresh and clones its capsule into the workspace its project
maps to then. A section left with `projects = []` keeps its workspace
mapped (the Cell is not unbound). Moving a project between two workspaces of one Cell is two
writes — unmap it from the first, map it to the second. Every Cell of a
machine may be unbound (owner ruling 2026-12-01): the station runs all the
same, and it serves every Cell's reads. On an
unbound Cell `pf recall`, `pf remember` and `pf file create` take any
`--project` they are given — AIHub decides membership, its refusal shown
as-is — and they, like `pf queue`, refuse without `--project`, naming the
unbound Cell; on a bound Cell they keep validating it against the
mapping.

One directory may be a `[workspace."<path>"]` of several Cells when the
projects they map there are disjoint (symlinks resolved; a project both
map there, or a workspace strictly inside another Cell's, is a conflict —
[Host and Cells](#host-and-cells--clitoml-and-cli-profiletoml)). Capsules
(`capsules/<project>-<seq>`), delivery branches and the yaml's
`steps.<project>` keys are named by project, so the Cells never collide;
the layout, the `capsules/` paths and the locking are unchanged. The Cells
share the directory's `.repo/<name>` clones (a repo name used there must
be the same remote for every Cell), `scratch/`, the notes file,
`.polyforge.yaml` and the user lanes (`.polyforge/workflows/<lane>/`). A
command run in such a directory picks its Cell by the project it names
(above); a program that invokes `pf` (a workstation, a panel) passes
`--profile` or `--project` / a `<project>#<seq>` slug and never relies on
the cwd there.

### Data layout — `layout-version` and `cells/<profile>`

The Host root (`--data-dir`, default `~/.local/share/polyforge`) keeps the
Host state — the socket, `migration/` — and the read-only `layout-version`
(`cells-v1`). dev.28's `daemon.lock` is no longer written (the launcher
keeps one station per host) and its decision feed's `decisions.json` is
no longer read or written (cut-list D1); a rollback to dev.28 finds both as
dev.28 left them. Every Cell runs the host's installed lanes,
`workflows/`: the factory lanes the host Bundle ships, brought in at
every engine start, and the lanes the owner edited or added
(`_installed.json` records which; a `workflows/.tmp-*` entry is a lane a
kill -9 cut short mid-swap, removed at the next start —
[workflow contract](workflow-contract.md#installed-lanes)); a release
before rc.3 never reads it. The engine no longer reads or writes the
registry era's `lanes/` cache or `lane-confirmations.json`; both stay as
they are.
The Host root's `envs/` belongs to `pf ops envs`: `cache/<project>/<repo>.git`
(the bare copies a deploy reads declarations from), `state/<project>.<env>.json`
(the last deploy's record; one still `running` at a start was cut by a
station stop: it becomes `interrupted`, the process group it names is
killed when its environment carries the run's `PF_ENV_RUN`, and nothing
is run again), `logs/<project>.<env>/` (each run's redacted output, `0600`)
and `run/` (a run's temporary worktree).
Every Cell, `default` included, writes under `cells/<profile>/`
(`daemon-id`, `machine-key`, `runtime-state.json`, `claiming.json`,
`submit-queue.json`, `manual-models.json`, `events/`, `git/`,
`task-reports/`, `step-agent*/`,
`summarize-cwd/`); with `harness_root` set, a Cell's harness dirs live
under `<harness_root>/cells/<profile>/`. A data dir with the pre-Cell
layout and no `layout-version` is refused at start: dev.29 carries no
migration of it, so run dev.28's cell-layout migration before upgrading
([upgrade.md](../upgrade.md)); an empty one is initialized.

### `[daemon]` — the daemon knobs

The production knobs of the station's execution engine (the table keeps
dev.28's name — the file format is frozen, polyforge#286 — and so does this
page, which says "the daemon" for that engine), read from the Host file and
the Cell files (decision 2026-10-16 G2). Precedence: an explicit flag of the
engine's launch (tests/dev only; the Flag column) > this table > the
built-in default. At most one table per file.

```toml
[daemon]
step_timeout = "45m"                 # --step-timeout: Go duration, > 0
stall_window = "10m"                 # --stall-window: Go duration, non-zero; negative disables
harness_root = "/srv/polyforge/h"    # --harness-root: absolute path
operator_agent_dir = "/home/u/.pi/agent"  # --operator-agent-dir: absolute path
python = "/usr/bin/python3"         # no flag: absolute path, Python >= 3.12
max_concurrent_jobs = 6             # --max-concurrent-jobs: unquoted integer >= 1
max_concurrent_tasks = 2            # no flag: unquoted integer >= 1 (every Cell's tasks share it)
max_concurrent_bars = 2             # no flag: unquoted integer >= 1
bar_load_threshold = 12             # no flag: unquoted number > 0
transient_error_patterns = ["temporarily down", "edge node restarting"]  # no flag: an array of quoted texts (case-insensitive substrings)
model_error_patterns = ['weird model failure']                          # no flag: the same shape
slow_model_median_latency = "60s"    # no flag: quoted Go duration > 0
slow_model_p90_latency = "180s"      # no flag: quoted Go duration > 0
command_path = "/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin"  # no flag: absolute dirs, ':'-separated
agent_language = "zh-CN"            # no flag: quoted "en" or "zh-CN"
```

Every key is optional (absent = the daemon default). `ask_warm_window` is
refused by name, naming the line to delete: a step no longer asks the owner
and waits for the reply, so no process is kept resident for one. The keys
and their defaults:

| Key | Flag | Default | Controls |
| --- | --- | --- | --- |
| `step_timeout` | `--step-timeout` | `90m` | T: the cumulative step runtime bound across a step's dispatches. |
| `stall_window` | `--stall-window` | `10m` | N: the driver between steps (not waiting on a human) for longer than this is judged stalled; a negative value disables it. |
| `harness_root` | `--harness-root` | `<data-dir>` | Parent root of the step harness dirs: `<root>/step-agent` (the dedicated step agent dir), `/step-agent-sessions` (pi sessions) and `/summarize-cwd` (the working directory of the summarize lane's one-shot dispatches, never the daemon's `$HOME` cwd). Claude has no dir here: claude steps run on the operator's `~/.claude` ([`claude_bin`](#claude_bin)). Host-only: every Cell, the default one included, keeps its own harness dirs under `<harness_root>/cells/<profile>/` (the `[model] source` row), so the doctor's `cells` object answers each Cell's own config roots (85a2, polyforge#142). Replaces the former `--harness-sessions-root`, which is refused. |
| `operator_agent_dir` | `--operator-agent-dir` | `~/.pi/agent` | `auth.json` and `models.json` are copied from this source; embedded worker agents/extensions are not copied from it; a configured source without readable `auth.json` refuses startup. |
| `python` | — | `python3` on the daemon's `PATH` | The interpreter a workflow's step scripts run under — every step process gets it as `PF_PYTHON`, and a skill runs a script as `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/<name>.py"` (docs/reference/workflow-contract.md, "Scripts"). The daemon resolves it once at its start — this key, else `python3` on the station's own `PATH` (the launcher's, not an interactive shell's) — and asks the interpreter for its version: a missing interpreter, one that does not answer, or one older than 3.12 refuses the start naming the source, the path, the version and this key; a set value is never replaced by the `PATH`'s. A quoted absolute path. `pf doctor`'s `python3` row judges the same rule from the shell it runs in. Host-only, restart-only. |
| `container_engine` | — | `docker` | The container backend a repo's verification container runs on (polyforge#159, 84-engine): `docker`, the CLI client exactly as before, or `podman` — the same container convention under podman's own semantics: a prepared image is started by its local ID (podman answers the bare digest; the backend normalizes it to `sha256:<64 hex>`), podman's `image not known` is the missing-image answer (`pf-verify-image-missing`, the run not judged, never pulled), a build's containers run under a private crun `--no-new-keyring` wrapper this backend generates and removes, and a verification container starts on the default bridge network. Exactly `"docker"` or `"podman"`, quoted; an explicit empty string and any other spelling are refused naming the key — never a silent fallback to the other engine's images and volumes. The engine is a Host capability: one per Host (a named Cell's file never carries it), no auto-detection, and the daemon resolves it once at its start and injects it into every step process as `PF_CONTAINER_ENGINE` (a step's scripts select their backend by it: unset, they keep the docker client). Restart-only: a change is reported pending and a Host restart applies it — drain the Host's runs before switching (a container of the other engine is invisible to a sweep, and the two engines' images and volumes are not interchangeable). Host-only. |
| `max_concurrent_jobs` | `--max-concurrent-jobs` | CPUs − 2, at most one per 2.5 GiB of memory (at least `1`) | The configured cap on concurrently running jobs; `pf ops max N` overrides it until the station restarts, and a reload that **changes** `max_concurrent_jobs` overrides `pf ops max` too (last action wins). The default is the host's own: the CPUs are the station's available parallelism (a cgroup CPU quota counts) and the memory its cgroup limit when one is set, else the machine's; it is worked out at each start and reload, so a host given more CPUs or memory takes the new default at the next one. `pf config get max_concurrent_jobs` prints it, and 设置 › 此主机 ›「运行容量」 shows and edits the three capacity keys (a blank field unsets the key). |
| `max_concurrent_tasks` | — | `2` (`task.DefaultLimit`) | The task lane's one Host-wide concurrency bound: how many one-off tasks (the analysis tasks, polyforge#72) run at once over every Cell of the Host. A start beyond it waits on the analysis queue (a queued request survives a restart). Tasks take NO `max_concurrent_jobs` (or `cell_max_concurrent_jobs`) slot — those bound work-item jobs only — so a full job ceiling never refuses a task and running tasks never hold back a job start; the task lane answers to this key alone. Live (the default Cell's file): a reload applies a change at once — the next start is judged by the new value; a lowered bound holds back only new starts, nothing running is stopped. |
| `max_concurrent_bars` | — | one per 16 CPUs (at least `1`) | The heavy-run admission's global slots (a heavy run tends to fill every CPU, so the default keeps them few; the CPUs are counted as for `max_concurrent_jobs`): how many dispatches of a step declaring `resources: { admission: heavy }` (the develop lane's verification) run at once across every repo, work item and Cell of the Host. A further run waits in the admission queue — ordered by the work item's priority, then by when it first queued — holding no process, no budget and no job slot (`max_concurrent_jobs` does not count it while it waits — the freed slot may start other work — and counts it again once it is admitted, so the running count can briefly exceed the cap: new starts wait, nothing is stopped). Live (the default Cell's file): the next dispatch tick honours a change. |
| `bar_load_threshold` | — | cores − 4 (at least `1`) | The heavy-run admission's load gate: a further heavy run is admitted only while the 1-minute load average (`/proc/loadavg`) is below this value and at least 60 s have passed since the last admission (the 1-minute average shows a new run's load only after about a minute; the queued run's reason says `load settling after the last start`). It never holds the only run (with no admitted run running the next one starts whatever the load), and it is ignored where the load cannot be read. An unquoted number > 0; live like `max_concurrent_bars`. |
| `transient_error_patterns` | — | none (no additional rules) | The additional failure-classification list (polyforge#51): every item is plain text, and a failure text that contains one — compared case-insensitively, a regular-expression character being an ordinary character — is classified `upstream_transient` (the same model retried after the transient backoff, never counted; the third in a row on one model switches to the next candidate, the last candidate retrying on — the step's cumulative T is the only limit, like the built-in transients'; a task's failures are classified the same way). Judged after the allowance/auth row and before every other built-in row, on the text of an exited dispatch and of a live error turn alike — never on the driver's own error. A pattern that would swallow an allowance or auth failure cannot: that row is judged first and covers the bare 402. Written through `pf config set` as a JSON list of strings; a pattern a double-quoted value cannot hold verbatim (a backslash, a `"`, a non-printable character such as a tab) is stored as a single-quoted literal so it reads back verbatim (such a pattern that also holds `'` is refused — match a shorter part of the message that leaves the quote out), a pattern holding a regular-expression character is written as it is, and an empty pattern is refused. Host-only, live: the next text classification reads the reloaded rules, no restart. |
| `model_error_patterns` | — | none (no additional rules) | The same list for model-class texts (polyforge#51): a match classifies the failure `exit_model_class`, switching the candidate at once — on a live error turn too, like the allowance row. The same shape, the same quoting rules and the same live behavior as `transient_error_patterns`. |
| `slow_model_median_latency` | — | `60s` | The slow-model judgement's single-call median bound (polyforge#51): a cumulative-T expiry is `step_timeout_slow_model` only when the dying dispatch itself ran at least half of T AND at least 5 of its completed model calls were individually slow — the median over this bound or the p90 over `slow_model_p90_latency`. The call in progress counts nowhere; a dispatch of many fast calls (median under the bound) stays `step_timeout_long_task` however long it waited (the polyforge#25 misjudgement). A quoted Go duration > 0; live: every tick replays the live bounds, so a reload reaches an in-flight dispatch. |
| `slow_model_p90_latency` | — | `180s` | The slow-model judgement's single-call p90 bound (polyforge#51); the same rules as `slow_model_median_latency`. |
| `command_path` | — | the `PATH` the station hands its engine | The `PATH` of the git and gh the daemon runs in-process, and the heart of every step process's `PATH` — so the scripts a step runs (`verify.py`, `run.py`, `facts.py`, `gate.py`, …) run their commands and the scope engine `workflows/_shared/scripts/verify-scope` (the engine's `go list` included) under it, and so do the step agent's own commands and the harness itself. Set, a step's `PATH` is, each entry once in this order: the directory of the daemon's own `pf` executable (symlinks resolved), so the step's `pf step …` resolves; the directory of the step's harness binary (`pi`, or `claude_bin`) as the daemon resolves it on its own `PATH`, so a harness that is a `#!/usr/bin/env node` script finds the `node` an npm or nvm install keeps beside it; then the key's entries — a value that lacks either directory (such as the example above) costs a step neither. Unset, the step and the in-process commands inherit the `PATH` the station hands its engine: the station process's own with `$HOME/.local/bin` first, so a tool the owner installed into `~/.local` (on the state volume, kept across a container rebuild) resolves there. It is the launcher's environment, not an interactive shell's, so a toolchain only a shell profile (`.zshrc`, `.bashrc`) puts on `PATH` is not found there (`go: command not found`, exit 127, and the engine falls back to the full tier). A quoted value of `:`-separated entries, each an absolute directory (no empty entry, no `~` or `$HOME` expansion); it replaces the rest of `PATH` whole, so keep the system directories (`/usr/local/bin:/usr/bin:/bin`) in it — the engine itself is a python3 program that needs `git` (its `bash -c`-run commands and its audit helper are shell). It applies only to a repository whose bar runs on the host: one whose merged tree carries `.polyforge/Dockerfile.verify` runs its engine and bar in a container whose `PATH` is the image's (docs/concepts.md, "The light verification"); a script finds its `docker` client on this `PATH` first. `GET /status` reports it as `command_path` and the step `PATH` it composes (before the harness's directory) as `step_path`; `pf doctor`'s `daemon command path` row shows `step_path` and whether `pf` and the engine's tools (`git`, and `go` for a Go repo verified on the host — not for one verified in its container, whose image provides it) resolve under it. Live: the next run uses a changed value. |
| `agent_language` | — | `en` | The language of the daemon's step agents: prompt instruction, hand-off headings and stamps; fixed per dispatch. Exactly `"en"` or `"zh-CN"`, quoted; any other spelling is refused naming the key. A named Cell that leaves this key unset follows the default Cell's live value; when both are unset the effective value is `en`. Live: a dispatch that starts a new conversation after the change takes the new value; a running dispatch, and one that resumes its previous conversation, keeps the language it started with. |

A bad value, an unknown key or a duplicate is refused naming the file,
the line and the key (`config …: line N: [daemon] step_timeout: "soon"
is not a Go duration`); a Host file that does not load keeps the station's
engine from starting. Change a key with `pf config set <key> <value>` or
the host page's settings — never a hand edit: each write asks the
station to apply it right after the write (dev.29 has no separate reload
verb, cut-list M5), so the live keys apply without a restart, the
next-claim and restart-only keys are reported as described below, and
`pf ops status` shows what is pending.

### `claude_bin`

A flat key (before any table header), e.g.
`claude_bin = "/opt/claude/bin/claude"`, naming the Claude Code binary
the daemon runs for steps whose harness is `claude`. Precedence: the
daemon's `--claude-bin` flag (tests/dev) > `claude_bin` > `claude` on
PATH. How the binary is invoked and where its credentials live: the
`--claude-bin` row of `pf help daemon` (`claude -p --safe-mode
--setting-sources user` with the AGENTS.md plugin off and no
cross-session messaging inbox). Every claude step — of every Cell — runs
on the operator's default Claude config dir, `~/.claude` of the daemon's
user (polyforge#292): the same login and `settings.json` as the
operator's own sessions, so a token in its env block and an OAuth login
(`claude login`) work alike; the daemon sets no `CLAUDE_CONFIG_DIR` (an
inherited one is stripped) and never manages credentials. The step's
context stays clean: `--safe-mode` and the flags above switch off the
user-level `CLAUDE.md`, skills, plugins, hooks, MCP servers, custom
commands and agents, output styles and auto-memory. What of
`~/.claude/settings.json` still applies to a step: the env block (it
overrides the step's environment — `pf doctor` warns when it gives one of
the adapter's own switches another value, or sets `CLAUDE_CONFIG_DIR`),
`permissions` (a deny or ask rule refuses the matching tool call of a
step), `sandbox` (`pf doctor` warns when it is on), `apiKeyHelper` and the
like. A step's tool surface is pre-approved and nothing else exists
(`--tools`/`--allowedTools Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Agent
--permission-mode dontAsk --permission-prompts none`); a step whose lane
declares `access` ([workflow-contract.md](workflow-contract.md),
Environment) changes two arguments and nothing else: its compiled rules
join `permissions` in the flag-level `--settings` JSON beside the
AGENTS.md plugin switch — `files: read-only` a deny rule
`Edit(//<capsule>/repos/**)` (Write stays, for `artifacts/`),
`files: workspace` `blockWritesOutsideWorkingDirectories: true` (Claude
Code 2.1.314 or later), each denied command a `Bash(<glob>)` deny rule —
and `network: open` appends `WebFetch,WebSearch` to both tool lists.
These flag-level rules add to the `permissions` of
`~/.claude/settings.json` (a deny anywhere wins), and under `dontAsk` a
denied call is refused at once. A step that declares no `access` gets the
argv above byte for byte. A step's native session lands in
`~/.claude/projects/<capsule path>/` beside the operator's own. The
guided writer is the host page's Settings › Harness (a Claude model
connection), which puts the gateway's address and key into the env block
of `~/.claude/settings.json`, other keys kept (polyforge#142, 85a2).
The running daemon applies a changed `claude_bin` on the reload
(`pf config` notifies it); no restart is needed unless the daemon was
started with an explicit `--claude-bin` flag, which pins the value and is
reported as overridden.

Every claude step also starts with the Bash tool's per-call timeouts set:
`BASH_DEFAULT_TIMEOUT_MS=600000` (10 minutes, for a command that names no
timeout of its own) and `BASH_MAX_TIMEOUT_MS` = the daemon's supervision
tool window (`--tool-window`, test/dev-only) minus one minute (`1740000`
with the default 30-minute window), so a long `make test` runs in the
foreground instead of hitting Claude Code's 2-minute default. The default
never exceeds the max: a tool window of 11 minutes or less gives
default = max. A key the env block of `~/.claude/settings.json` carries
itself wins: the daemon adds neither key that block sets (the daemon never
writes that file; the account page's form is the guided writer, 85a2;
`pf doctor` shows whether each key is set),
and a default it adds next to an operator's own
`BASH_MAX_TIMEOUT_MS` is clamped to that max. pi steps get neither Bash
variable.

Every step, pi and claude alike, also starts with `PF_TOOL_WINDOW_MS` set
to the supervision tool window in milliseconds (`1800000` with the default
30-minute window). It is the harness-neutral binding the step scripts
(`verify.py`, `run.py`, `gate.py`) derive their deadline from, below the
tool rule, so no single blocking call is still running when the daemon
judges it hung (`docs/reference/commands.md`).

Every step also carries the daemon's own command environment, so a
command a step runs resolves what the daemon's in-process commands
resolve: with `[daemon] command_path` set, its `PATH` is the daemon's
own `pf` directory, its harness binary's directory and the key's value,
each entry once (unset: the `PATH` the station hands its engine —
`$HOME/.local/bin` first — inherited; a reload moves it for the next dispatch), `PF_PYTHON` is the interpreter the daemon resolved at its
start (`[daemon] python`, else `python3` on its `PATH`), and
`PF_CONTAINER_ENGINE` is the container backend the daemon resolved at
its start (`[daemon] container_engine`, `docker` or `podman`; unset
outside a Host — the scripts' own docker default), `PF_CAPSULE`,
`PF_LANE_DIR` and `PF_SHARED_DIR` are the capsule root, the lane snapshot
the step runs (`<capsule>/workflows/<lane>`) and the shared tree beside it
(`<capsule>/workflows/_shared`) — where a step's scripts run from (docs/reference/workflow-contract.md, "Scripts"). `TMPDIR` is also set by the daemon: a short link under `/tmp/pf-<uid>/` to `<capsule>/artifacts/downloads/tmp/` (a unix socket under it must fit 107 bytes); it is created before pi or Claude starts and is unique per capsule. Explicit overrides by a tool or configuration are outside this guarantee. See [workflow contract Scripts environment](workflow-contract.md#scripts) for the complete variable table and [workflow contract Environment](workflow-contract.md#environment) for inheritance and `PATH`. `PF_ROUND` is the step's round — `1` on the step's first entry, advanced by a rewind's re-entry (and, for the gate whose
verdict routed the rewind, by that verdict); a resume, a crash
re-dispatch and an owner's answer stay in the round. `PF_STEP` and
`PF_SPAWN` name the dispatch itself — the step id and the spawn ordinal
(the spawn journal's `spawn_n`); `PF_COMMIT_TRAILER` is the signature
line its commits end with, naming the model it runs on. Every step also carries its work
item's Cell facts: `PF_CELL` is the Cell's name (`default` for the Host's
own, else the named Cell's profile), `PF_CELL_SERVER` is that Cell's
server as configured, and `PF_DEPLOY_ENV` is the deploy configuration
file that Cell's deploys read (`deploy.env` for the default Cell,
`deploy-<profile>.env` for a named one, in the Host configuration
directory — [release.md](release.md), the deploy configuration section).
The variables are
set by the daemon; a step's own copy never reaches the step.

### Writing `cli.toml` — `pf config`

`pf config` is the one supported writer of `cli.toml` and of every
`cli-<profile>.toml` (the loader, the daemon, `pf doctor` and this command
share one validator). Its scope:

| invocation | file | keys it accepts |
|---|---|---|
| `pf config …` (no profile resolved, or `default`) | `cli.toml` | the default Cell's keys and the Host-only keys (one file, two scopes) |
| `pf [--profile NAME] config …` resolving a named Cell (flag, `PF_PROFILE`, cwd) | `cli-<profile>.toml` | Cell keys only — a Host-only key is refused naming the file and the `--host` route; nothing is written |
| `pf config … --host` | `cli.toml` | Host-only keys only — a Cell key is refused naming its scope; `--host` with `--profile` is a contradictory scope |
| `pf --config PATH config …` | exactly `PATH` | the file's role comes from its name (`cli-<profile>.toml` = a named Cell); it never selects a Cell |

In a directory several Cells map, the cwd names no Cell by itself: a
`steps.<project>.…` or `memory_policy.<project>.…` key selects the Cell
mapping that project; every other key (`memory_policy.default.…`, a
`[workspace]` section, a flat or `[daemon]` key) and `list`
need `--profile` (or `--host` for a Host-only key), else `DAEMON-400`
names the candidate Cells. `validate` is unaffected.

`pf config validate` (no `--config`) validates the whole Host set: the Host
file and each named Cell file on its own, printing every file's verdict and
exiting 1 when any is invalid. A write never
rewrites the file as a whole: a `set` replaces only the target line (a
whole `[workspace]` section for a section key), every other byte —
comments, blank lines, order — survives. Writes are crash-atomic (temp
file, fsync, rename; an existing mode is kept, a new file is `0600`) and
concurrent writers — `pf config` and the station's own writes for the
host page's settings, one write path — serialize on a lock directory
beside the file (`<file>.wlock`, a workspace yaml's `.polyforge.wlock`;
created atomically, it records its holder's pid, process start time and
boot id, a holder that no longer runs is stale and taken over, and it is
removed when the write ends, so nothing is left beside the file).

```
pf config get <key>              # effective value + source (flag|env|file|default)
pf config set <key> <value>      # set a flat key, a [daemon] key or a whole [workspace] section
pf config set step_tiers.default '["pi:prov/model", …]' --host   # the host default chain (a level of every step's chain)
pf config set '[workspace."/path"]' projects=a,b,c
pf config set memory_policy.<default|project>.record|skip '["a", "b"]' --workspace /path   # or --cwd <dir>
pf config unset <key>            # remove the line (or the whole section)
pf config list                   # every key with its effective value, source, reload class and schema
pf config validate               # validate without writing
```

Keys are addressed by their flat name (`server`), their `[daemon]` key
name (`max_concurrent_jobs`), the
host default chain (`step_tiers.default` — flat, machine-level and
Host-only: `--host` or the default Cell writes it, a named Cell's scope
refuses it; the value is a JSON list of `<harness>:<model>[:<effort>]`
candidates, normalized as written; `pf config set` refuses any other
`step_tiers.<name>`, which `pf config unset … --host` still removes), a
memory_policy list (`memory_policy.<default|project>.record|skip`) or as a
whole `[workspace."<path>"]` section. The `step_tiers.*`
keys are flat
machine-level keys and refuse `--workspace`/`--cwd`; a memory_policy key
needs exactly one of them (`--workspace` a mapped path, `--cwd` resolved
through the mapping) and writes only that path's entry, taking its value as
a JSON list of strings. `pf config get` refuses all three families and points at
`pf config list`, their one read face. `api_key` is write-only: pass it on stdin
(`printf '%s\n' "$KEY" | pf config set api_key`; a tty prompts with echo
off), never on argv, and no `get`/`list`/error/event ever emits the
value. `pf config set api_key` writes first and the reload then judges the
key; a key rotation (the host page's settings, and the launcher's key
binding) has the Host verify the key against the Cell's AIHub identity
first (`POST /profiles/{profile}/verify-key`,
[uds-routes](uds-routes.md)), so a refused key never reaches the file. A write whose result the shared validator refuses (an unusable
workspace, an invalid `[daemon]` value, a removal that would strand an
in-flight job, a last mapping removed while the Cell holds work) leaves
the file untouched and names the key. A write may leave a file with no
mapping — its Cell is unbound ([above](#workspacepath--the-repo-mapping)),
and the write notes it on stderr; a machine whose every Cell is unbound is
legal too, and its station runs all the same.

Reload classes (one class per key):

| Class | Keys | What a reload does |
| --- | --- | --- |
| live | `max_concurrent_jobs`, `max_concurrent_tasks`, `max_concurrent_bars`, `bar_load_threshold`, `command_path`, `step_timeout`, `stall_window`, `agent_language`, `claude_bin`, `transient_error_patterns`, `model_error_patterns`, `slow_model_median_latency`, `slow_model_p90_latency`, `step_tiers.default` | applied in the running daemon (the failure-classification lists reach the next text classification and the slow-model bounds reach the next tick's judgement; every dispatch's composition reads the `[step_tiers]` `default` row, the host default chain — no other row is read, polyforge#316 — so a Host reload swaps the live snapshot and the next dispatch uses the new chain with no restart; a named Cell's reload never writes it, and the readers (`pf doctor`, `pf config list`, `pf workflows`) take the new value too) |
| next-claim | the `[workspace]` mapping; the whole `[memory_policy]` family | mapping additions usable at the next dispatch (a removal/re-route with an in-flight job is refused and the work items are listed; removing the Cell's last mapping closes its execution plane at once — refused while the Cell holds work — and the first mapping opens it again, the `[workspace]` outcome's `detail` saying which; a mapping that would conflict with another serving Cell's live mapping is refused `DAEMON-409`, nothing applied — [Host and Cells](#host-and-cells--clitoml-and-cli-profiletoml)); the claim that follows writes the new effective memory policy into its capsule, a running job keeps the one its claim wrote |
| connection-change | `server`, `api_key` | identity-stable: a changed `server` of a named Cell is taken only as another address of the same AIHub — the new address must answer `GET /api/v1/me` for the Cell's effective key with the Hub user `identity.json` records; another AIHub or user, an address that does not answer, an address another serving Cell uses, the default Cell (its address is the Host's own; refused with the new-profile route), a `server` and `api_key` changed together, or a change while an `api_key` rotation drains is refused (nothing applied; another AIHub or user takes a new profile). A verified address change is reported `pending-drain` and drains as a key rotation does (new submits and automatic claims refused `DAEMON-409`, `GET /profiles` `pending_change` naming the address) until the Cell is safe-idle — there is no forced switch, since running capsules hold `<server>/git` remotes — then `identity.json` takes the new address and the Host restarts the Cell from its file: the mapping, key, ceiling and timeouts are the file's and stay. The change is persisted as `pending_server` in `effective-connection.json` before the file names it (the host page's set-server op calls `POST /profiles/{profile}/prepare-server` first); a start that finds the file on that address and `identity.json` not yet on it starts on the recorded address and drains again, one that finds `identity.json` already on it (or the file never written) drops the record's leftover; a reload with the file back on the current address drops the change. A changed `api_key` is verified with one heartbeat first — a different Hub user is refused, an unverifiable key is not taken for the same user (refused, retry later); a verified same-identity rotation is reported `pending-drain`: the Cell refuses new submits and automatic claims (`DAEMON-409` naming the pending connection rotation; nothing is queued — an analysis request waits queued) until it is safe-idle (no job record of any state, nothing queued or in flight, no running one-off task), then switches by itself with no second reload — or at once, whatever the Cell holds, when the AIHub refuses the effective key: `GET /api/v1/me` answers it with the typed `AUTH-401` and the pending key with 200 (probed at the Cell's start before its records are reconciled, and while a rotation waits on held work at most every 10 s; any other answer keeps the wait), since no work can drain on a refused key. That switch writes `reverify_held: true` into `effective-connection.json`; the runtime then verifies every held record once against the AIHub, and a work item that AIHub answers `CORE-404` for (its store was replaced, e.g. the built-in AIHub's data deleted) is released: its tree killed, its capsule quarantined (`<capsule>.quarantined.<time>`), the record dropped with a `work_item_gone` event, nothing sent to the AIHub; a match, an outage or another refusal changes nothing. The mark goes once that check ran; a start that finds it reconciles a `CORE-404` record the same way, and so does every other start and the periodic session revalidation (polyforge#305: a `CORE-404` is never parked; the mark only words the release as the rotation's). Each admission's pending check and its enqueue or slot reservation are one step against the switch's idle decision, so an admission is either refused or seen by the switch, which then waits. The effective and pending credential are persisted in the Cell's `effective-connection.json` (0600, never echoed); the record is written at the Cell's first start. Every assembly (Host start, a Cell added or repaired in the host page's settings) checks the file's normalized `server` against the Cell's recorded identity (`identity.json`): another server refuses the Cell with the new-profile route (an invalid default Cell blocks the Host start), unless it is the registered address change above. A Host restart starts on the effective key and treats a differing file `api_key` as a pending change through the same identity check — a newer file value never switches the Cell's user nor bypasses the idle gate; one that is not adopted is reported on `GET /profiles`. An `api_key` removed from the file (`pf config unset api_key`, or a hand edit) is never shadowed by the persisted copy: a reload reports it `pending-restart` and on `GET /profiles`, drops a pending rotation, and the running Cell keeps its effective key until the Host restarts; the next start deletes the record and the Cell holds no credential — a named Cell is invalid (`api_key is not set`), the default Cell reads degraded naming the missing key, claims nothing and the proxy refuses its business (`DAEMON-409`); a key of the same Hub user set later is taken at once on reload (`applied`: nothing on the Hub to drain). A heartbeat answered for another Hub user than the recorded one degrades the Cell (claims stop) and the data-plane proxy refuses business on it (`DAEMON-409`) |
| restart-only | `daemon_socket`, `harness_root`, `operator_agent_dir`, `python`, `container_engine` | reported pending; the running station keeps its value and its next start applies it |
| CLI-only | `user_id` | never read by the station |

The workspace `.polyforge.yaml` keys have the same classes: every
`steps.<project>.<step-id>.models` key is `live` (read
fresh at the next step dispatch; a running step keeps what its dispatch
read); every `steps.<project>.<step-id>.params.<name>` key is `live` too
(composed at every dispatch,
[below](#stepsprojectstep-idparams--a-steps-parameter-values)); every `steps.<project>.<step-id>.skip` key is `next-claim` (fixed
into a work item's capsule when it is first claimed; a claimed work item
keeps the set it was claimed with —
[below](#stepsprojectstep-idskip--switching-off-a-skippable-step)), and
so is every `steps.<project>.<step-id>.by` key
([below](#stepsprojectstep-idby--declaring-the-steps-work-done-by-a-person)).

### Machine-readable list, schema and CAS

`pf --json config list` is additive: every item carries `class` (the same
class table the reload path uses, including `next-claim` for a whole
`[workspace."<path>"]` section) and `schema` (the value `kind` plus only the
constraints the shared validator actually enforces — `max_concurrent_jobs`,
`max_concurrent_tasks`, `max_concurrent_bars` `{kind:"int",min:1}`, `bar_load_threshold`
`{kind:"number",min_exclusive:0}`, `step_timeout` `{kind:"duration",min_exclusive:0}`,
`stall_window` `{kind:"duration",nonzero:true,allow_negative:true}`, `command_path`
`{kind:"string"}` (the validator also requires every `:`-separated entry to be absolute),
`container_engine` `{kind:"enum",values:["docker","podman"]}`,
`agent_language` `{kind:"enum",values:["en","zh-CN"]}`,
`transient_error_patterns` / `model_error_patterns` `{kind:"regex-list"}`,
`slow_model_median_latency` / `slow_model_p90_latency` `{kind:"duration",min_exclusive:0}`
(the kind keeps its pre-dev.30 name: every item is plain text matched as a case-insensitive substring, and the validator requires only an array of non-empty strings);
`language` has no enum). Every `[step_tiers]` row answers one item
`step_tiers.<name>` too — its candidate list, `class: "live"`, schema
`{kind:"model-list"}`, `source: "file"` (absent rows are not listed; the
`--host` scope and the default Cell's list carry them, a named Cell's does
not — the table is Host-only). Only `step_tiers.default` is read; another
row is an older release's capability tier, listed as stored. The document also carries
`file:{path,sha256,exists}` for the CAS precondition and one top-level
`memory_policy` object keyed by mapped workspace path: per path the
`default` entry's effective lists (declared, else built-in) and every
mapped project's OWN declared lists (never pre-merged — a project's lists
append to `default`'s), each `{record, skip, declared}`; the family's
class is `next-claim`. Existing `value`/`source`/`set`/`section` fields are
unchanged and `api_key` stays masked.

`pf config set|unset` accepts `--expect-hash <sha256|absent>`, the
`file.sha256` of the read snapshot (dev.29 dropped the key-level state
snapshot, TS-SPLIT §9.1 K-3). The comparison runs under the writer lock
before the atomic write; a moved hash is refused with `CORE-409`, listing
the file's current values in a key-level `extra.diff` (`api_key` redacted).
`--expect-hash absent` says the target file is absent. Without
`--expect-hash` the write is unconditional.

### Workspace `.polyforge.yaml` read

The effective read of a workspace's `.polyforge.yaml` is
[`pf workflows --cwd <dir>`](#the-workflow-read-face--pf-workflows): every
mapped project's chain per step with the level it came from, and each
declared param's final value. dev.29 has no separate raw-file read of the
yaml (TS-SPLIT §9.1 K-2); the file itself is the raw form.

`pf config set|unset steps.<project>.<step-id>.models|skip|by` (and
`steps.<project>.<step-id>.params.<name>`,
[below](#stepsprojectstep-idparams--a-steps-parameter-values)) writes the
[`steps:`](#steps--model-candidates-per-project-and-step) keys with the
`--workspace <path>` or `--cwd <dir>` (exactly one; `--workspace` must name a
`[workspace."<path>"]` already mapped in cli.toml), `--expect-hash`, the
writer lock, the shared atomic writer and the strict loader's preflight
(before and under the lock). An absent file is created only when
the expectation says `absent`; an unset with no file to edit is a no-op.
A `set` of a `steps.<project>` key whose project no Cell of the Host maps
in that directory is written and prints a stderr note: the key governs
nothing until a Cell maps the project there.
`models` takes a list (`'["pi:a","claude:b"]'` or `pi:a,claude:b`; an empty
list is a declared-empty level), `skip` takes `true` or `false` (any other
value is refused) and is refused for a step no lane of the workspace's lane
set declares `skippable: true`
([below](#stepsprojectstep-idskip--switching-off-a-skippable-step)); a
param takes its value as one string and is refused when no lane of the
workspace's lane set declares the param on the step. The write is a
byte-preserving line edit: only the addressed line changes; a missing
`steps:` section, project or step entry is created in block style, and a
flow-style entry on the path is expanded once into block style keeping every
value it declares. A stale `--expect-hash` is refused with
`CORE-409`, and a malformed candidate is refused by the loader — the
file stays byte-identical. `unset …models` removes the chain line (`unset
…skip` the switch line, `unset …params.<name>` the value line and then a
`params` block left empty), then the
step entry when it declares nothing else (so the chain falls back one
level), then a project or `steps:` section the removal left empty. Before
reading the file, a step write asks the running station's `GET /status`; an
unreachable station, or one naming no workflows dir, refuses it with
`CORE-501` (its workflows dir is what the step ids are checked against).

### The workflow read face — `pf workflows`

`pf workflows [--cwd <dir>]` is the read-only face of the lanes and the
workspace yaml: the installed bundles (from the station-reported `workflows_dir`,
parsed on every call), each step's `model_candidates`, and — with
`--cwd` — every mapped project's effective chain per
step with the level it came from, resolved by the precedence chain of
[`steps:`](#steps--model-candidates-per-project-and-step), and each
param a lane declares on a step with its final value and the level it came
from — the project's yaml value or the lane default; a work item's `pf
override --param` is no part of it (the `pf override` view lists those) (the
[commands page](commands.md) has the document shape and its
degradations). Its `write_capable` is the running station's own fact
(`write_reason` names why not). Without `--profile` over a directory
several Cells map, `projects` is the union of their projects there and
`project_cells` names each project's Cell.

After a successful write `pf config` (and the host page's settings)
asks the running station to apply it (`POST /config/reload`); there is no
file watcher and no separate reload verb (cut-list M5), so a hand edit
takes effect with the next write through either writer or at the next
station start. A bad reload applies nothing, names the offending key in its
answer and never stops the station (since dev.30 no reload writes an event). The
reload entry point refuses step and task tokens
(`docs/reference/uds-routes.md`).

### `[summarize]` — accepted, never read

dev.29 removed the summarize lane (cut-list D4); since dev.30 its table is
read as nothing. A `cli.toml` that still carries `[summarize]` loads (only
the file grammar applies: one such table, line syntax), whatever its rows
say; `pf config set|unset summarize.*` refuses the key as unknown and
`pf config list` shows none. Nothing removes the table from your file.

### `[step_tiers]` — the host default chain

The host default chain (polyforge#316): the one machine-level list of
models a step runs on when nothing closer to it names its models,
defined once in the Host file so the daemon, `pf doctor`, `pf workflows`
and the host page's Settings › Harness › 默认值 all read the same
answer. Host-only and `live`: the table lives in `cli.toml`, a named
Cell's file refuses it (every Cell's steps read the Host's), and
`pf config set step_tiers.default` needs no daemon restart.

```toml
[step_tiers]
default = ["pi:prov/main-model", "claude:claude-sonnet-5-5"]
```

One table, at most once per file; its `default` row is a non-empty array
of unique `<harness>:<model>[:<effort>]` candidates, as strict as a step
entry's `models` list. The candidates are stored per harness: a model's
id differs between harnesses, and pf cannot express "apply to every
harness" — a model meant for every harness is listed once per harness
(Settings › Harness › 默认值 picks each candidate with its harness).

There is no capability tier any more: the table keeps its name so a
`cli.toml` stays readable by the release before, and another row an
older release wrote (`cheap = [...]`, `mid = [...]`) still parses and is
never read. `pf config set step_tiers.<name>` refuses such a row,
`pf config unset step_tiers.<name> --host` removes it, and `pf doctor`'s
`workspace yaml` row warns while one is left.

**Every step resolves through it**: configured once on the machine, the
chain serves every workspace that configures no list of its own.
Earlier entries win — the work item's `pf override --models` chain, then
`pf submit --models`, then the workspace yaml's
`steps.<project>.<step-id>.models`, then the lane step's own
`model_candidates` (undeclared when placeholders only), then the
workspace yaml's `steps.<project>.default.models`, then **this row**,
then the lane's `defaults.model_candidates`. The task lane (the
pre-submit analysis tasks `pf task` lists) reads
`steps.<project>.task.models`, then `steps.<project>.default.models`,
then **this row** ([its section](#stepsprojecttask--the-one-shot-task-agent)).

The whole chain, with its presence rules, is the
[`steps:` section](#steps--model-candidates-per-project-and-step)'s. The
row is read live: the daemon composes every dispatch from its
hot-reloaded snapshot, so a `pf config set step_tiers.default … --host`
governs the next dispatch of every running work item with no restart,
and `pf workflows --cwd <dir>` shows each step's resulting chain (its
`from` names `step_tiers.default` when this row governs).

At dispatch the composed chain is narrowed to what the Cell can run: a
`pi:` candidate its `step-agent/models.json` does not declare is
skipped (a `claude:` candidate is never skipped). A chain that loses
every candidate falls back to this row, narrowed the same way; when that
is empty too the step runs on its harness's own default model and the
daemon log says which step. `pf override --models` still refuses an
undeclared pi model up front, `DAEMON-400` (the
[engine section](commands.md#the-stations-engine--what-the-daemon-became-dev29)).

### `[memory_policy]` — the wrap-summary policy

What the workflow's last step puts into the work item's one
`experience.wrap` summary memory (no other step writes memories):
`record` lists what is worth remembering, `skip` what never is. A
path-keyed table family: one block per mapped workspace
path, each entry `default` or a project that path maps, with optional
`record` / `skip` arrays of non-empty, unique quoted strings (no other
key; at least one of the two):

```toml
[memory_policy."/path/to/workspace".default]   # every project of this path; an undeclared list is the built-in default's
record = [
  "pitfalls and their root cause",
  "the owner's rulings and agreements",
]
skip = ["transient state", "credential values"]

[memory_policy."/path/to/workspace".polyforge] # a project of this path: lists APPENDED to default's
record = ["environment differences around the daemon's rollout"]
```

The path is quoted and must be a mapped `[workspace."<path>"]` key; the
entry is a bare name (`[A-Za-z0-9_-]`) or quoted. An unmapped path, an
entry that is neither `default` nor a project of that path, an entry with
no list or another key, an empty, duplicated or unquoted item all refuse
the cli.toml load with the file, the line and the table named. Each
path's block applies only to claims of that path's projects; two paths'
blocks are never compared or merged. A path without a block means the
built-in default policy and never refuses a claim. The built-in default
(the block `pf init <ws>` writes into cli.toml for a mapped workspace
that has none — once, with its comment; an existing entry is never
rewritten; without `--profile` it writes the block into every Cell file
whose mapping carries the directory, each Cell's policy for it living in
its own file): record the pitfalls and root causes (symptom, cause, fix), the
environment and external-system facts not visible in code or git, and the
owner's rulings and agreements; skip the process log, step output and full
spec/plan (they live in the work item and the capsule), what code or git
shows directly, transient state, and credential values (the block carries
these lists written in Chinese; this is an English paraphrase).
`pf doctor` warns about a mapped path without a block and points at
`pf init`. The daemon serves the family from the serving Cell's loaded config
(class `next-claim`): at a claim it writes the project's effective policy
to the capsule (`runtime-state/memory-policy.json`) and the driver renders
it into the last step's wrap duty; a running job keeps the policy its
claim wrote, and a hand edit applies with the next write or station start. A step whose
workflow entry declares the input `memory: recall` (the decision and authoring steps,
never a gate like review, verification or publish) is asked to recall
first.

Step agents hold no aihub credential path: inside a step `pf step recall`
/ `pf step memory show` read through the daemon (scoped to the step's own
project); `pf step remember` sends the wrap summary synchronously to the
daemon (`POST /step/call`), which validates it (type `experience.wrap`, a
title, ≤ 2 KB, no credential value), attributes it to the step's own work
item and project and stores it with an idempotency key of the step
dispatch (a retry returns the same memory); a failure is reported and
never fails the step. Every aihub verb — `pf recall`, `pf memory` and `pf
remember` included — and `pf doctor` are refused there (DAEMON-403).

### Array values

An array value (`projects`, `models`, `record`, `skip`, a
`*_error_patterns` list) may span several
lines until its closing `]`; every item is a quoted string, a comma inside
quotes is data (the item stays whole) and one trailing comma is allowed.
The parsed list is the same as the one-line form. Every quoted value is
taken literally between its quotes. A pattern item holding a backslash, a
`"` or a non-printable character (a tab) is written between SINGLE quotes
(`'\b402\b'`, `'"code":"insufficient_quota"'`) — a literal, the only way
a backslash survives, because a double-quoted value rejects backslashes
(the grammar stays strict; `pf config set` renders the quotes itself and
refuses an item that also holds `'`: a pattern is plain text, so match a
shorter part of the message without the quote). The rest of the grammar
stays strict: escape sequences, inline tables, duplicate keys or tables,
unquoted section keys and any table outside `[workspace."<path>"]`,
`[daemon]`, `[summarize]` and `[memory_policy."<path>".<entry>]` refuse
with a line-named error.

## .polyforge.yaml

The workspace-level per-project settings file at a workspace root: the
per-step settings (`steps:`; an older release's per-project tier lists,
`tiers:`, are accepted and never read, polyforge#316). One
strict-schema loader shared by every consumer (the daemon's pre-claim
read, `pf doctor`, the candidate-precedence compose); there is no
second parser. The daemon reads and validates it BEFORE the aihub
claim: an invalid file refuses the work item with DAEMON-414 (`pf
submit` shows it; auto-pull skips that project and logs once) and
nothing is claimed, so the work item stays `ready` for other machines.
An edit takes effect at the next dispatch with no daemon restart: the file
is read fresh at every dispatch — every step start, retry and resume — and
the candidate list recomposed from it over the lane's own lists, read from
the capsule's lane snapshot (the lane the claim pinned: an edit of a lane
never reaches a work item in flight);
an in-flight dispatch is never killed, and the step's current model is
located by identity in the new list (a model the edit removed falls back to
the new list head). A file that cannot be read or validated at a dispatch
blocks the work item with the DAEMON-414 error; fix the file and `pf answer`
continues from the checkpoint. The file is validated whole, never per
project: in a directory several Cells map (polyforge#291) the one
`.polyforge.yaml` carries every Cell's projects, so a broken key under
one Cell's project refuses the other Cells' claims and dispatches there
too, until it is fixed. A manual `pf submit --models` list stays
frozen for the work item. A switch decided by a death is announced by
the existing `candidate_switched` event at that failure (cause: the death
cause); a dispatch announces only `config_changed` or a switch it makes
itself (an owner list edit read at the retry after a model wait). Two `ended_without_result` deaths on one candidate (the
turn ended cleanly, no envelope; rate-limit, upstream-transient and restart
entries neither count nor break the streak, an accepted result resets it)
rotate to the next candidate like a model error; at the chain end it counts
as a same-model retry, and the failure bound's block reason names the model
and the edit-the-yaml-then-`pf answer` escape hatch.

An ABSENT file and an EMPTY or comments-only file are both
absent-equivalent — never an error. A file that declares anything must
parse strictly: unknown keys at any level, duplicate keys, type
mismatches, empty model ids and duplicate model ids in one list are all
load errors. A `steps.<project>` key whose project
this Cell does not map in that directory is no load error (the directory
may be another Cell's workspace too): a claim reads only its own
project's keys, and the key governs nothing for this Cell; a key no Cell
of the machine maps there makes the `workspace yaml` row of `pf doctor`
warn. A per-step key that is no step id of the workspace's lane
set — the daemon's installed lanes, the workspace's own user lanes
([workflow contract](workflow-contract.md#user-lanes)) and the public
workflows its AIHub installs (read, through the station, only for
a key the other two leave stale) — nor `default` or
`task` (a removed step's, a typo, the retired `verify-judge`) is stale,
not a load error: it
governs nothing, the `workspace yaml` row of `pf doctor` warns naming each
one and the rewrite, and `pf config set` refuses to write one. The retired top-level `models:` section (the pre-#169
shape) refuses with a migration message; `projects:` /
`workflow_defaults:` are unknown keys like any other (upgrading from
the pre-#169 shape: [upgrade.md](../upgrade.md)). The retired root
`summarize:` and `memory_policy:` sections (the cli.toml
[`[summarize]`](#summarize--accepted-never-read) table and
[`[memory_policy]`](#memory_policy--the-wrap-summary-policy) family) are
unknown top-level keys like any other since dev.29 dropped their
migration (cut-list D6): the whole file is refused naming the file and the
line; move them on dev.28 before upgrading ([upgrade.md](../upgrade.md)). YAML merge keys
(`<<`) are refused — share a list with anchors,
`models: &x [...]` / `{ models: *x }`.

### `steps:` — model candidates per project and step

```yaml
# Precedence: pf override --models (the per-step overlay, polyforge#25) > pf submit --models > steps.<project>.<step-id>.models > bundle step model_candidates > steps.<project>.default.models > the host default chain (cli.toml [step_tiers] default) > bundle defaults.model_candidates
# At dispatch a pi candidate the Cell's step-agent/models.json does not declare is skipped (polyforge#316).
steps:
  polyforge:                                # a project of this workspace
    default: { models: ["pi:prov/model-a", "pi:prov/model-b"] }  # optional: steps without a list of their own
    fix: { models: ["claude:claude-opus-5-5", "pi:prov/model-c"] }  # optional: one step id (fix, code,
                                            # review, publish, ...) — the step
                                            # with that id in every bundle
    merge: { skip: true }                   # optional: switch off a step its lane
                                            # declares skippable (below)
```

**No capability tier** (polyforge#316). A step's models are its own
lists; the machine-level fallback is the host default chain, the Host
`cli.toml`'s [`[step_tiers]`](#step_tiers--the-host-default-chain)
`default` row. An older release's `tiers:` section here — and a lane
step's `model_tier` or a lane's `defaults.tiers` — is accepted and
never read; `pf doctor`'s workspace yaml row warns while one is left,
and `pf workflows check` warns `WFL-172` on a lane. To run one step on
other models, name them: `steps.<project>.<step-id>.models` here, or the
lane step's `model_candidates`. A bundle step list whose every
candidate is a placeholder (`<harness>:example-…`) is undeclared: it
never outranks the project default (`pf doctor`'s workspace yaml row
warns when a resolved step's first candidate is a placeholder).


Every candidate — here, in a bundle's `model_candidates` and in `pf
submit --models` — is `<harness>:<model>[:<effort>]` with harness `pi`
or `claude` (polyforge#175; split on the first `:`, the prefix mandatory;
no prefix, an unknown prefix or an empty model refuses). A chain may
mix harnesses; a switch onto a candidate of another harness starts a
fresh session with the previous transcript as read-only reference. When
the current capsule tree hash equals the hash recorded on the
step's latest failed attempt and the capsule is still the claim that
recorded it (a re-claim, whose fresh materialization did not restore the
ignored build directories, keeps the from-scratch reference), the
reference keeps its transcript path
but orders continuing in place (the tree is byte-identical, so completed
environment setup is not redone). A mismatch, a missing hash, a re-claim or
an unreadable tree keeps the from-scratch reference. A
step with no list (or an empty one) runs pi's own default model. The
optional effort (polyforge#176) is the last segment only when it is one
of `off minimal low medium high xhigh max` — `pi:ollama/llama3:8b`
keeps `:8b` in the model id; pi gets it as `--thinking <effort>` (all
seven), claude as `--effort <effort>` (`low`…`max`; `off`/`minimal`
refuse); no effort, no flag.

A step entry's keys are `models`, `skip`, `by` and `params`, at least one
declared (an entry declaring none is refused as empty); a leftover `attrs` is refused naming
its removal. An entry declaring only
`skip`, `by` or `params` is no level of the chain below. For a step of the claimed project
the list is, highest first: the work item's per-step **overlay**
(`pf override <id> --step <s> --models …`, polyforge#25 —
`runtime-state/step-overrides.json` in the capsule; see
[the overlay section](#pf-override--the-per-step-overlay)), else the
work item's manual `pf submit <id>
--models pi:a,claude:b` list (every step; kept by this daemon only —
across its restarts and `pf answer` — and a re-claim on another machine
uses that machine's settings), else the yaml list keyed by the step's
id, else the workflow bundle's step-level candidates, else the
project's `default`, else the host default chain (`[step_tiers]`
`default`), else the bundle's `defaults` (a declared-but-empty yaml list
governs: no switchable chain; the host row is never empty). At dispatch
the chain is narrowed to the pi models the Cell's
`step-agent/models.json` declares ([the host default
chain](#step_tiers--the-host-default-chain)). A project not listed keeps the bundle's.
`pf doctor` reports the same refusal (an unknown per-step key and a
leftover `models:` section included) before any claim. Repo lists and
clone URLs always come from the aihub project registry.

### `pf override` — the per-step overlay

A running ticket's per-step overlay (polyforge#25): the capsule file
`runtime-state/step-overrides.json` records, per step of this one work
item, a model chain, a skip switch and param values with the operator and time of each
change — written only through the daemon (`pf override`; a step agent's
process tree is refused `DAEMON-403`), never by an agent. The model chain
is the whole effective list of that step's next dispatch (its first
candidate first; a model-class failure rotates along it), over the manual
`--models` list and every yaml/bundle level above; every other step
composes exactly as before, re-reading this yaml at every dispatch. The
overlay holds for the whole ticket — a gate FAIL's rewind re-dispatch
included — until cleared (`--clear-models`; the step composes from its
usual sources again), and it travels with the capsule chain: a write on a
running ticket commits and pushes the chain at once — only the running
posture is published at once and holds on another machine's re-claim or
`pf answer`.

The overlay has no capability tier any more (polyforge#316): `--tier`
and `--clear-tier` are gone, and a tier an older release recorded in a
capsule's overlay or in this daemon's pending record is dropped as the
record is read — the step composes from its usual sources, as above. A ticket
**in preparation** has its model chain ride this daemon's local pending
override record, not an attrs key: the claim that follows on this
machine inherits it (a claim on another machine does not; set it there
instead).

Writability (polyforge#270): the model aspect — `--models`/`--clear-models` —
is accepted on any step the lane can still
dispatch again: a step that already ran (while a reachable gate's rewind
span `[on_fail target, gate)` still covers it — Q1 B's reachability over
the lane, the execution record and the effective skips) and the running current step
included. It is recorded for that step's **next dispatch**; the round
that already ran or the dispatch in flight is never changed. A step with
no next dispatch (a done step past its last rewind, an effectively skipped
one, a completed lane) refuses them `DAEMON-409` naming the reason, and the
view carries the same judgement in `can_override_models`,
`model_override_reason` and `model_effect_scope: "next_dispatch"` (the write
answer too) — the scope only on a row that can still be written: an overlay
left on a step with no next dispatch never claims one. The skip switch and a param keep the old step-status rule: a
step with a live dispatch or one that already ran refuses them. A
**paused** ticket accepts chains for every step that has not finished —
its frozen current step included, the change-before-wake window — and, as
a running one, for a done step the lane can still dispatch again; and a
**parked** ticket's change rides the daemon's local pending record into
the fresh capsule of its next `pf answer` there (the sealed scene of the
parked close is never written). A paused or parked ticket's
change **holds on this machine only**: it is not published (the answer
and the `override_set`/`override_clear` event say `published: false`)
until this machine's resume or claim publishes the capsule chain — a
paused ticket's kept scene carries it into the resume's own publishes; a
parked ticket's claim merges the pending record into the fresh capsule,
publishes it at once and deletes the record only once that publish
succeeded (a failed publish keeps it for a later claim here). The merge
compares each aspect's time: a pending chain, clear or skip applies only
when it is not earlier than the capsule's same aspect, so a newer change
the capsule carries (a later paused or running write, a running clear —
a clear records its own time) is never overwritten by an older pending
record; `pf override` and `pf watch` show a pending aspect only where it
would apply. A re-claim or `pf answer` on another machine does not see it;
aihub refuses pushes while the ticket is not running or wrapping. A parked ticket's
`--clear-models` also clears a chain the sealed scene carries (a pending
clear the claim applies). A ticket in a terminal state (done,
canceled, failed, …) refuses every override `DAEMON-409`. The pi candidates must exist in this Cell's step-agent
`models.json` (`<provider>/<id>` or a globally unique bare id); claude
candidates are not file-checked. The skip switch is the per-ticket
runtime twin of the `skip` key below: only a step the lane snapshot
declares `skippable`, only while it has not started, and a skipped
tail's wrap attrs move to the last running step the same way. Two skips
are refused `DAEMON-409` (polyforge#47): a `--unskip` of a step the
project's `skip` key switched off (fixed in the claim's
`runtime-state/skipped-steps.json`; the per-ticket overlay cannot
restore it), and a `--skip` that would move the lane's last step onto a
step that has already started (its last-step obligations were settled at
its dispatch).

A param value (`--param <name>=<value>`, polyforge#78) is the top layer of
the step's param ([below](#stepsprojectstep-idparams--a-steps-parameter-values)):
it outranks the project's yaml value and the lane default from the step's
next dispatch until cleared (`--clear-param <name>`). Only a param the
capsule's lane snapshot declares on the step is accepted (any other is
refused `DAEMON-400`, as is a value that is not one line of at most 256
bytes), one action per call, and it keeps the old step-status rule above (a
live dispatch or a step that already ran refuses it `DAEMON-409`). The view
lists the param overrides only, never the final value (`pf workflows
--cwd` shows the lane and project layers).

### `steps.<project>.<step-id>.skip` — switching off a skippable step

```yaml
steps:
  polyforge:
    merge: { skip: true }    # develop ends after publish; its PRs await a human review
```

`skip: true` switches the step off for the project's work items — only
where the step's lane declares it `skippable: true` (workflow.yaml,
[workflow contract](workflow-contract.md#step-keys)); a step not declared
skippable runs on every round of the work item (a `rewind_only`
declaration alone can hold a step's first round back). The shipped lanes
declare it on develop's and epic's `merge`.
`skip` is a bool (`true` or `false`; anything else is a load error) and
`default` and `task` take none (they are no step).

- **Class `next-claim`.** The set of skipped steps is fixed when a work item
  is first claimed: the claim writes it into the capsule
  (`runtime-state/skipped-steps.json`), and the work item keeps it through
  a re-claim and `pf answer`. Switching it changes the work items claimed
  after the change, never a running one — unlike `models`, which is read at
  every dispatch.
- **Written through `pf config set|unset steps.<project>.<step-id>.skip`**
  (the write above). A write for a step
  no lane of the workspace's lane set declares `skippable` is refused,
  naming `skippable: true` and that such a step cannot be switched off;
  nothing is written.
- **Written by hand on another step, it is ignored.** The loader has no
  lane at hand: a `skip: true` a hand edit puts on a step its lane does not
  declare skippable loads, governs nothing, and is ignored when a work item
  is claimed.
- **Per lane, by step id.** The key names a step id, as `models` does, and
  takes effect only in the lanes that declare that step skippable: with
  `steps.<project>.merge.skip: true` develop's `merge` is skipped, while
  micro's `merge`, which declares no `skippable`, runs as usual.

A develop work item whose project skips `merge` ends after `publish` with
its PRs open, awaiting a human review, and closes `done` with `integration: {state:
published, …}`, never `landed` (`workflows/develop/README.md`, "Skipping
merge"); `pf workflows --cwd` reports each step's `skippable` and the
projects that skip it ([commands](commands.md)).

### `steps.<project>.<step-id>.by` — declaring the step's work done by a person

```yaml
steps:
  polyforge:
    merge: { by: human }      # develop's PRs are reviewed and merged by a person
```

`by` declares the step's takeover mode — the one value this release knows
is `human`: the step's work is done by a person, only where the step's
lane declares it `human_mergeable: true` (workflow.yaml, [workflow
contract](workflow-contract.md#step-keys)); a step not declared
human_mergeable always runs itself. The shipped lanes declare two:
develop's and epic's `merge` — the PRs are handed to the project's
reviewer, the merge step parks the work item for that person instead of merging, and the
person's landing is taken by the human landing rules
(`workflows/develop/README.md`, "Merging by a person"; the epic lane's
merge follows the same rules its README names). `by` takes the
mode name `human` (anything else is a load error), and a step entry
declares `by` or `skip`, never both (a load error naming both). A `by` on
the bundle-less keys is a load error, as a `skip` is.

- **Class `next-claim`.** The step modes are fixed when a work item is
  first claimed: the claim writes them into the capsule
  (`runtime-state/step-modes.json`), and the work item keeps them through
  a re-claim and `pf answer`. Changing the key governs the work items
  claimed after the change, never a running one.
- **Written through `pf config set|unset steps.<project>.<step-id>.by`**
  (the value is the mode name, `human`). A write for a step no lane of
  the workspace's lane set declares `human_mergeable` is refused, naming
  `human_mergeable: true` and that such a step always runs itself;
  nothing is written.
- **Refused at the claim of a lane that carries the step undeclared.**
  The loader has no lane at hand, so a hand-written `by` loads; a claim
  of a lane that carries the step without declaring it `human_mergeable`
  — micro's — is refused naming it. A `by` on a step the lane does not
  carry governs nothing (a skip's rule): the integrate and release lanes
  carry no `merge` step, and a project declaring
  `steps.<project>.merge.by: human` still opens its batches on them.
- **Per lane, by step id.** With `steps.<project>.merge.by: human`
  develop's merge waits for the person, while micro's `merge`, which
  declares no `human_mergeable`, is refused the claim.

**The three routes of a develop work item's merge, and which of them
reaches the integration lane.** The lane's own merge (no `by`, no `skip`)
lands the work item `landed`: its merge is a landing the next batch on the
branch covers. The person's merge (`steps.<project>.merge.by: human`) lands
it `landed` the same way — the person merges on GitHub with **Create a merge
commit** (only a merge commit lands a change: a **Rebase and merge** or
**Squash and merge** landing is recognised by the patch-id fingerprint and
refused by name, and the step puts it to the owner).
The skipped merge (`steps.<project>.merge.skip: true`) ends the work item
`published` with the PRs open: nothing landed until a person merges
([workflows/develop/README.md](../../workflows/develop/README.md),
"Merging by a person" and "Skipping merge").

`pf workflows --cwd` reports each step's `human_mergeable` and the mapped
projects' declared modes ([commands](commands.md)).

### `steps.<project>.<step-id>.params` — a step's parameter values

```yaml
# Precedence (params): pf override --param > steps.<project>.<step-id>.params.<name> > the lane's default
steps:
  <project>:
    <step-id>:
      params: { <name>: <value> }   # one value per param the step's lane declares
```

For develop `build`, the daemon-owned pi worker switch is `pi_subagents`: `on` enables the worker path only when that dispatch's startup checks pass — every built-in step-agent resource (the guard included) and the Pi extension self-check (dev.29, cut-list M3; it replaced dev.28's capability probe and its fake provider): the installed pi, started with only the step agent's extensions under a private HOME, a clean environment, no session and offline, must load them and report every handshake they announce before it answers its first command, under one 10-second budget; empty or `off` keeps the main-agent path and checks nothing; any other value is refused at that dispatch with `pi_subagents_invalid`, and so is an `on` dispatch whose check fails, with its class — `pi_resources` for the built-in resources, else `pi_version`, `pi_api`, `pi_tool_registration` or `pi_timeout`. The verdict is kept in memory per pi installation (its resolved executable, inode and times) and the extensions' tree digest, so replacing pi or changing an extension checks again; concurrent dispatches share one check, a failed verdict stays until the station restarts, and a timeout is never kept.

A lane step may declare `params` in its workflow.yaml — each parameter
name (`^[a-z][a-z0-9_]{0,63}$`) to its lane default
([workflow contract](workflow-contract.md#step-keys)); a project sets its
own value of one under the step's entry here. A value is one string: one
line of at most 256 bytes (no newline; empty is legal), the one rule the
lane, this file and `pf override` share. `default` and `task` take no
`params` (they are no step; a load error).

- **Per lane, by step id.** The key names a step id, as `models` does, and
  a value applies only on a lane that declares the param on the step: on a
  lane whose step does not declare the name it governs nothing. A name no
  lane of the workspace's lane set declares on the step is stale: `pf
  doctor`'s `workspace yaml` row warns naming it.
- **Class `live`.** Unlike `skip` and `by`, a param value is never fixed at
  the claim: like `models`, it is read fresh and composed at every dispatch
  — the lane default, overridden by this file's value, overridden by the
  work item's `pf override <id> --step <step-id> --param <name>=<value>`
  ([the overlay section](#pf-override--the-per-step-overlay)). An edit
  reaches a running work item's next dispatch of the step; a running
  dispatch keeps the values it started with.
- **Written through `pf config set steps.<project>.<step-id>.params.<name> <value>`**
  and removed with `pf config unset steps.<project>.<step-id>.params.<name>`
  (the write above); a write naming a param no lane of the set declares on
  the step, or a value off the rule above, is refused and nothing is
  written.
- **What the step sees.** The final value fills the step definition's
  `{{<name>}}` placeholder (the capsule's `workflows/_rendered/<step-id>.md`
  is rewritten at each dispatch's values) and reaches the step's scripts as
  the environment variable `PF_PARAM_<NAME>` (the name upper-cased); the
  `step_started` event and the spawn journal record the dispatch's values,
  and a dispatch that continues an earlier conversation of the step after
  a value changed tells the agent so in a `## Step params changed` section.

A param is the per-project, per-ticket value of a step, unlike a lane's
`vars`, which are fixed text of the lane no project or work item changes
([bundles](../bundles.md)). `pf workflows --cwd` reports each declared
param's final value per mapped project and its level — the project's
value or the lane default ([commands](commands.md)); the file itself
carries its own values.

The first lane-declared parameter is `image` (polyforge#64): the develop
lane's `verification` step and the integrate lane's `full-gate` step
declare it, default empty. A project whose container repos need private
dependencies sets it to one prepared image for all of them —
`pf config set steps.<project>.verification.params.image <ref>` (and
`steps.<project>.full-gate.params.image <ref>`) — and a ticket overrides
it per work item with
`pf override <id> --step <step-id> --param image=<ref>`. What the image
is, who prepares it and what a missing one means:
[concepts.md](../concepts.md)'s verification-container section and
[release.md](release.md)'s test gate.

The second lane-declared parameter is `audit` (polyforge#138): the same two
steps (`verification`, `full-gate`) declare it, default `"on"` — the lane's
own dependency audit, the `audit` command the scope engine appends to every
full report. Turning it off is **the project owner's decision, not the
repository's**: a project whose owner decides against the audit sets
`pf config set steps.<project>.verification.params.audit off` (and
`steps.<project>.full-gate.params.audit off`), and a ticket overrides it
per work item with
`pf override <id> --step <step-id> --param audit=off`. Only the lower-case
`on` and `off` are values — an unset or empty value reads as `on`, and any
other value is a named error before any check or container starts
(exit 2, the fixed mark `pf-audit-param-invalid` in the summary), never a
silent on or off. With `off` the step asks the scope engine with
`--audit off`, so no full report plans the dependency audit, and the
results say so — the verification's result file and the full gate's
gate.json and green-tag record carry the merged source hint
`PF_PARAM_AUDIT=off，来自项目配置或 pf override` (which layer turned it
off, the project's config or a `pf override`, is not distinguished). No
key of a repository's `verify-scope.conf` can turn the audit off or loosen
it — see the "dependency-audit gate" section below; the switch lives on
the owner's side alone. A green tag written with the audit off hashes a
plan without the audit command, so the release's green-tag check (which
recomputes the plan with the audit on) does not accept it as a
full-audit credential on a repo the audit covers — the gate is simply run
again where an audit is required.

#### Queued work items — params before the claim (polyforge#79)

A work item in preparation has its per-ticket params ride the reserved `step_params`
attrs key of the work item (one JSON document, one entry per param:
`{"<step-id>": {"<param>": {"value": "<value>", "at": "<write time>"}}}`)
— any machine and any Cell that claims the ticket sees them, an
auto-claimed one included. The CLI face is
the same: `pf override <id> --step <step-id> --param <name>=<value>` (or
`--clear-param <name>`) on a work item in preparation writes the key through the
daemon's machine-signed attrs route, judged against the writing machine's
lane set; `pf file create --attr step_params=…` is refused (the daemon is
the one writer). At the claim the fresh capsule's own lane snapshot is the
judge: every declared, legal entry merges into the capsule's overlay
record by ITS OWN recorded write time (an entry older than the running
writes the chain carries loses to them — a residue never resurrects;
a value written after a re-queue wins), anything else is dropped with a
line — never a refused claim — and the claim merges them into the
capsule and clears the key once that publish succeeded. `pf params <id>` reads every
declared param's final value and its source back, a work item in preparation
included ([commands](commands.md)).

### `steps.<project>.task` — the one-shot task agent

```yaml
steps:
  polyforge:
    task: { models: ["pi:prov/model-a", "claude:claude-sonnet-5-5"] }
```

`task` is a recognized, **bundle-less** step id (the
re-established #40): it belongs to no workflow bundle and is never part of
a step's precedence chain — it shares only the chain's default tail. Its only key is `models`, with the same
candidate shape and strictness as any other step entry; any other key — a
budget key included, e.g. `max_tokens` — refuses as an unknown key
(DAEMON-414).

The task lane resolves its candidates, highest first: the
`steps.<project>.task.models` list when declared, else
`steps.<project>.default.models`, else the Host `cli.toml`'s
[`[step_tiers]`](#step_tiers--the-host-default-chain) `default` row,
the host default chain (the same place a workflow step's default chain
takes it; there is no lane below). When **none** is declared the task
is refused with a typed error naming all three
(`steps.<project>.task.models` / `steps.<project>.default.models` /
`step_tiers.default`); there is no hardcoded model. A declared-but-empty list is a present
level (it governs and dispatches nothing) rather than a fall-through.
The list is read live at every task start — an edit, or a Host reload of the
default chain, governs the next task with no station restart and nothing is
snapshotted. Budgets are **not**
configurable here. A project that declares
no `task` block and never runs a task is unaffected. The lane carries no
sandbox key either: a task agent's filesystem/network trust equals a
session agent's ([commands](commands.md)).

### A step's agents — under the step's own id

```yaml
steps:
  polyforge:
    verification: { models: ["pi:prov/model-a", "pi:prov/model-b"] }
```

Every step runs on its own key: the manual `pf submit --models` list,
else `steps.<project>.<step id>`, else the step's `model_candidates`,
else `steps.<project>.default.models`, else the host default chain, else
the bundle's `defaults.model_candidates`; the first candidate runs, read
fresh at every dispatch. Develop's verification runs `verify.py` on its
own key, else the project default, else the host default chain, like any
step; the integration lane's six steps (`collect`, `repair`, `review`,
`land`, `full-gate`, `close`) each run on their own key the same way; the lane's
`review` is the develop lane's step id too, so a `steps.<project>.review`
key governs both lanes' reviews — and the lane
dispatches no sub-agent (the repair step fixes in its own session). The retired `verify-judge` key is stale: it governs
nothing, and `pf doctor` names it — rename it to `verification`.

### `integrate:` — removed

The daemon no longer files integration batches on its own: a batch is
started only by a person, with `pf file create --bundle integrate --project
<p>` and `pf submit` ([commands](commands.md),
[concepts](../concepts.md#the-integration-lane)).
The `integrate:` section that switched the daemon's automatic batches
(`auto`) and set their quiet period (`quiet`) is gone. A file still
carrying it — any entry, alone or beside `steps:` — is
refused whole, like any load error (DAEMON-414 at a claim or a dispatch,
`pf doctor`'s `workspace yaml` row), the reason reading: `integrate:`
removed: the daemon no longer files integration batches on its own — a
person files a batch with `pf file create --bundle integrate --project <p>`
and `pf submit`, so `auto` and `quiet` govern nothing; delete the whole
`integrate:` section

## `.polyforge/verify-scope.conf` — the verification bar

A repository's declarative verification bar, committed in the repository and
read from its root by the release-shipped engine `workflows/_shared/scripts/verify-scope`. The
tier semantics — the analyzers, the scoped selection, the report and its JSON
form, `--run` — are in [contributing's Verification
tiers](../contributing.md#verification-tiers); this table is the key list.
The file is line-oriented: one `key=value` per line, leading whitespace
ignored, `#` comment lines and blank lines ignored, and a value runs to the
end of its line (there is no trailing comment on a value line). It is never
sourced or evaluated; an unknown key or a malformed line is diagnosed on
stderr and contributes nothing — except the keys another tool owns
(`not_runnable_rule=`, the replay judge's, and the pre-submit
analysis's `component=`, `epic_components=`, `epic_units=` and
`epic_files=`, the component tool's, and the hand-off gate's
`handoff_rule=`, `handoff_rule_off=`, `relax_path=`, `golden_path=`,
`handoff_check=` and `handoff_exempt=`): the engine reads none of them, so
it accepts their lines without the diagnostic, and an engine that
predates the keys diagnoses them as unknown and ignores them, so a conf
may declare them before the release ships the engine.

| Key | Value | Meaning |
|---|---|---|
| `stack` | `go`, `npm`, `python`, `rust` or `none` | Pins the analyzer (the first valid pin wins); it also resolves a repository holding two or more supported manifests. `none` pins no analyzer: always the full tier, the conf's commands only. |
| `go_harness` | path | The Go acceptance harness that owns its directory; the scoped selection runs it for the tests that reference a changed path. |
| `fast_gate` | command | Repeatable, ordered: an anonymous fast-phase command, named `fast-<i>` (the i-th `fast_gate` line). |
| `full_command` | command | Repeatable, ordered: an anonymous full-phase command, named `full-<i>`. |
| `group` | `<name>\|<full-N\|command>` | Repeatable (polyforge#244): binds one full-phase command — by its name (`full-<i>` or a `check` name) or by its command text, verbatim — to one of the full gate's parallel groups. A group's commands run in plan order in a container of their own, the groups side by side; a command no line binds (the engine-appended dependency audit) runs serially in the gate's own container, the commands before the grouped span first and the ones after it last. Both the integrate lane's full gate (`gate.py`) and the develop lane's verification (`verify.py`) schedule the groups side by side on the full tier (polyforge#253) — each group in a container of its own, a group's commands in plan order, the results in plan order, and verification's serial bar kept byte for byte for a repository that declares no group, one group, `full_parallel` 1 or one that runs on the host — and the gate's plan records the group and the parallelism only when a group is declared; a line naming no full-phase command, a fast-phase command or one already bound elsewhere is diagnosed and dropped, the first binding winning. |
| `full_parallel` | positive integer | The full gate's parallelism when a group is declared (polyforge#244): the default 2 runs two group commands at once, `1` runs the plan serially. An empty, zero, negative or non-numeric value is diagnosed and ignored (it answers 1, serial, unless a later valid line follows it), and the first valid declaration wins, a second one diagnosed and ignored. The value is echoed as the report's `full_parallel` only when a command is bound, so a repository that declares no group keeps its report and its gate's plan byte for byte; the gate's plan digest moves with it, and the gate id does not (the plan, not the command set). |
| `check` | `<name>\|<fast\|full>\|<command>` | Repeatable: a named command of that phase, in file order among the phase's lines. |
| `check_requires_env` | `<name>\|VAR[,VAR]` | The named command needs these variables set and non-empty. |
| `check_requires_cmd` | `<name>\|bin[,bin]` | The named command needs these executables: a bare name is looked up on `PATH`, a name containing `/` is resolved against the repository root. |
| `check_timeout` | `<name>\|<duration>` | The named command's timeout, a positive Go duration (`90s`, `20m`, `1h30m`); the first one per name wins. Without one the JSON report's `timeout` is `null` and the consumer's own default applies. |
| `audit_prod_level` | `moderate` or `low` | The one key that reaches the engine-appended dependency-audit gate, and it only tightens (polyforge#113): the npm production threshold drops from the default high to the declared level — the audit command gains `--npm-prod-level <level>` after its surfaces, and every npm surface runs a second, production-only audit whose findings at the level or above are findings, while dev dependencies stay at high. An empty value or one that does not tighten (`high`, `critical`, anything else) is diagnosed and ignored, and the first valid declaration wins (a second one is diagnosed and ignored); an engine that predates the key diagnoses it as unknown — the command is then byte-identical and the older gate judges at high. Not echoed in the JSON report; hashed into the gate id, because it moves the full plan's audit command. |
| `report` | `<name>\|junit\|<path>` | The named command writes a JUnit XML report at `<path>`, a repository-relative path or glob (never absolute, blank or `..`-escaping); the first one per name wins. Echoed on the command's JSON entry as `report: {format, path}` (`null` without one). After a failing run the verification bar reads the report files the command created or changed (stamped before it started, so a file another command sharing the glob wrote is not its report) and adds each failed testcase the output's units do not already cover as a located failure unit (named `<classname>::<name>`, its file from the XML); a report that is missing, unchanged, unparseable or names no failure leaves the output parsing as it is, noted. `junit` is the only format. |
| `rerun` | `<name>\|<template>` | The named command's unit re-run template: a `bash -c` command run from the repository root, containing `{unit}`, which the verification bar replaces with a failing unit's name (an aggregate runner's suite: `e2e/<suite>`), shell-quoted, to re-run that unit alone — the flaky re-run at HEAD and the pre-existing run on the base. It must run the unit exactly as the command does. The first one per name wins; one without `{unit}` or naming no declared command is diagnosed and dropped. Echoed on the command's JSON entry as `rerun` (`null` without one). |
| `heavy` | `<name>` | Repeatable: marks one declared command (a `check` or `release_check` name, or `fast-<i>`/`full-<i>`) as heavy. Its JSON entry carries `heavy: true` (an unmarked command, and every command of a repository that declares none, carries no key), and the command then runs holding one of the machine's heavy-test slots (`workflows/_shared/scripts/pfstep/heavy.py`): the develop lane's verification takes a lane slot, the integrate lane's full gate the slot kept for integration, so a merge gate never queues behind lane checks. A slot is a `flock` on a file under `/tmp/pf-heavy-<uid>/` (`PF_HEAVY_DIR`), released when its holder exits or is killed; the slot count is `CPUs / 8 + 1` (at least 2; `PF_HEAVY_SLOTS`) and a holder starts once the 1-minute load is below `CPUs × 1.25` (`PF_HEAVY_MAX_LOAD`). The three variables are not on the station's step allow-list, so a lane's step always uses the defaults and a session that shares its slots keeps them unset. A slot directory that cannot be used runs the command without a slot. Waiting is never a failure: a command still waiting at the run's deadline is not started, as at any deadline. A name no command carries, or a second line for one name, is diagnosed and ignored. The mark moves neither the gate id nor the gate's plan digest. The same slots serve a person or a session from the command line: `python3 -I workflows/_shared/scripts/pfstep/heavy.py [--class lane\|integrate] -- <command…>` runs the command in a slot and exits with its status, `… heavy.py status` lists the slots and their holders. |
| `host_requires` | `<name>\|<probe>\|<hint>` | Repeatable: a host prerequisite of the repository's commands — a declaration only, bound to no command, changing no tier, `--run` or `--micro` (a command missing it still fails). Split at the first two `\|`: `<name>` has the `check` name shape, `<probe>` is a bash command that exits 0 when the host has the prerequisite (it cannot contain `\|`), `<hint>` is the rest of the line, kept verbatim — the install instruction. Fewer fields, a bad name, a blank probe or hint, or a probe beginning with `$(` or a backtick is diagnosed and dropped; the first one per name wins. Echoed as `host_requires: [{name, probe, hint}]` (file order), only when one is accepted. |
| `forced_full` | glob | Repeatable: a changed path matching it forces the full tier — except on the light tier (`--light`, the develop lane's verification), where it forces nothing. |
| `module_root` | path | Repeatable: the Go spanning roots (a diff spanning two forces the full tier, except on the light tier). |
| `exclude` | glob | Repeatable: a path the full-tier triggers ignore; a matching file is never a carries suite, and a changed matching path never forces full. |
| `test_glob` | glob | Repeatable: a test-file pattern of the repository (echoed in the JSON report; the verification bar and the develop lane's build settle classify test files with it, the settle reading the conf at the change's base). |
| `not_runnable_rule` | `<toolchain>\|<rule>\|<pattern>` | Repeatable: one line of a replayed run's output by which the run is known not to have reached its tests' assertions — the repository's own toolchain text, which no lane script hardcodes. `<toolchain>` and `<rule>` are the labels the replay's verdict carries, `<pattern>` a Python regular expression, anchored as it declares, matched per line; the first matching line classifies the run `not_runnable` (it carries no red evidence). Read from the tree the run is judged on, from the conf governing the run's cwd (the nearest at or above it — a nested engine root's own conf); the stack-generic rules (a Go package that did not build or set up, a compile, import or module error) stay built in. Fewer than three non-empty fields or a pattern that does not compile is skipped. The engine reads none of the key: it accepts the line without a diagnostic (older tooling diagnosed it as unknown). |
| `base_setup` | command | Repeatable, ordered: the setup a rerun on a base tree needs first (echoed). `facts.py build --replay` runs them too, from the root of a unit's replay worktree, when its run could not run there (`not_runnable`), then replays the run once more; a failing line leaves the unit `not_runnable` (rule `base-setup`). |
| `runner` | `complete` | Declares that the conf's commands are the complete bar (echoed). |
| `e2e_runner` | command | The command that runs the carries-selected suites: the engine appends them to it, repository-relative and in stable order, as one scoped command (`e2e_runner=npm run test:e2e:all --`). In the light tier, when `e2e_start_threshold` is declared and the selected suite count is strictly greater than it, the engine prefixes this command with the declared `e2e_start_prefix=`; otherwise the command remains unprefixed and uses the runner's default mode. The file it runs — through the npm script when the value is `npm run <script> …` — is a runner, never a suite; it is not exempt from coverage: a change to it that no `carries:` declaration (or `e2e_map=` glob) covers forces the full tier like any other uncovered path. Without the key each suite gets the analyzer's default command (`node <suite>`, `pytest <suite>`, `cargo test --test <name>`). Echoed as `e2e_runner` (`null` when undeclared). |
| `e2e_start_threshold` | positive integer | Optional light-tier threshold for an `e2e_runner=` command. A selected suite count strictly greater than this value puts the declared `e2e_start_prefix=` before the runner; a count at or below it keeps the existing command. It has no effect without `e2e_runner=` or outside `--light`. An empty, zero, non-numeric or repeated declaration is diagnosed and ignored; older engines diagnose it as an unknown key and ignore it. |
| `e2e_start_prefix` | command prefix | The light-tier prefix a selection that strictly exceeds `e2e_start_threshold` gets before the `e2e_runner=` command — the value is used verbatim (`e2e_start_prefix=E2E_SERVER_MODE=start`), so the engine names no repository's own environment variable. Without the key an exceeded threshold adds no prefix. An empty value, one beginning with `$(` or a backtick (a lint diagnostic), or a repeated declaration is diagnosed and ignored; older engines diagnose the key as unknown and ignore it. Not echoed in the JSON report. |
| `suite_glob` | glob | Repeatable: replaces the analyzer's suite discovery for the repository (the undeclared-suite and selection rules then apply to the files it matches). Echoed as `suite_glob`. |
| `e2e_map` | `<glob>=<suite>` | Repeatable: declares `<glob>` as the coverage of the repository-relative `<suite>`, replacing that suite's `carries:` header outright (not merged); several lines for one suite union. A `<suite>` that is not a discovered suite forces the full tier. Echoed as `e2e_map`. |
| `smoke_suite` | suite path | Repeatable: a repository-relative suite the full-tier e2e selection always runs. Declaring at least one is the repository's opt-in: full-tier verification (`--full`) of a non-empty diff then runs the fast gates plus the carries-selected suites union the smoke suites (only the smoke suites for a documentation-only diff), lists an uncovered non-documentation path instead of forcing the full tail, and runs the full tail on a forced-full match, a change to this conf or a structural diagnostic ([contributing's Carries](../contributing.md#carries--declaring-what-an-e2e-suite-covers)). The full-phase commands stay the carried full bar delivery re-runs. The scoped tier ignores the key. Echoed as `smoke_suite`; the selection as `e2e_selection`. |
| `scoped_command` | `<glob>\|<command>` | Repeatable: one conditional command of the scoped selection (polyforge#111). A changed path an `exclude=` match has not removed that matches `<glob>` adds `<command>` to the scoped tier's report — once per declaration, in file order, after the analyzer's own scoped commands, reported as a scoped command of source `conf` (the light tier included); a nested engine root reads its own conf's lines, paths relative to itself. `--full`, `--micro` and no-analyzer reports never carry it. The value splits on its first `\|` (the command may carry more); a value without one, an empty glob or an empty command is diagnosed, naming the line, and fails the conf closed. The command is a bash command value like any other. Not echoed in the JSON report beyond the matched commands themselves. |
| `release_check` | `<name>\|<glob>[,<glob>…]\|<command>` | Repeatable: a check the repository otherwise runs only for a release, registered by the paths that reach it. A changed path an `exclude=` match has not removed that matches one of its globs adds `<command>` to a scoped report (the light tier included) once, named `<name>`, phase `scoped`, source `release`, after the `scoped_command` lines; `--full`, `--micro` and no-analyzer reports never carry it. Every JSON report of a repository that declares one echoes the whole list as `release_checks: [{name, paths, cmd}]` — the checks a release's seal covers. `<name>` has the `check` name shape and no conf command shares it, so `check_requires_env`, `check_requires_cmd` and `check_timeout` bind to it. Verification runs it on the host whatever the repository's isolation and never skips it: a declared prerequisite missing there makes its check red (`pf-release-check-unmet`); the build's own checks never run it. A malformed or repeated declaration is diagnosed, naming the line, and fails the conf closed. |
| `env_umask` | octal umask | The umask every check of the repository runs under — verification, the build's checks and the integration gate apply it to each command they run, and a repository's own release tooling may read it from `workflows/_shared/scripts/env-fingerprint --setting umask <root>`. Undeclared, each command keeps its caller's umask. A value that is not a 3- or 4-digit octal umask, or a second declaration, makes every command refused (named, never run). Read by `env-fingerprint`, never by the scope engine. |
| `env_tool` | `<name>[ <name>…]` | Repeatable: tools whose resolved path enters the environment fingerprint a check result holds for (`env.tool.<name>`), beside the umask, user, HOME and container engine `env-fingerprint` always reads. Verification reuses a green run of the build close only under an equal fingerprint. A name outside letters, digits, `.`, `_`, `+`, `-` is refused. Read by `env-fingerprint`, never by the scope engine. |
| `micro_path` | path pattern | Repeatable: a repository-relative path the `micro` lane may change. Declaring at least one is the repository's micro opt-in; a repository that declares none is refused by that lane. An absolute, `./`-prefixed, blank or `..`-escaping value is diagnosed and contributes nothing. Echoed as `micro_paths` (see the micro paragraph below). |
| `micro_check` | command | Repeatable, ordered: an extra micro-lane evidence command, named `micro-<i>`, run after the fast phase only under `--micro`. Echoed as `micro_checks`. |
| `component` | `<name>\|<path>[,<path>…]` | Repeatable: one named component of this repository, the division the pre-submit analysis counts a ticket's components by (more than 20 files or 3+ components call for a reviewed plan). `<name>` has the `check` name shape; `<path>` is a repository-relative prefix — a declared path and everything under it, overlapping declarations taking the longest prefix. A malformed line (no `\|`, a bad name, an empty, absolute or `..`-escaping path), or a second line naming an already-declared component, is diagnosed and ignored. The engine reads none of the key (it accepts the line without the unknown-key diagnostic, like `not_runnable_rule`); the component tool `components.py` parses it, and the gate id hashes none of it. |
| `epic_components` | positive integer | A component-count threshold the component tool still reports (without a declaration 3); the pre-submit analysis no longer reads it — size no longer recommends an epic, its plan-review rule is fixed (more than 20 files or 3+ components). A value that is not a positive integer, or a second declaration, is diagnosed and ignored — the first declaration wins. Like `component=`, the key is the component tool's: the engine reads none of it. The owner-confirmed split's filing steps are the routing skill's file verb's. |
| `epic_units` | positive integer | The same, a unit count (without a declaration 8); reported, not read by the analysis. |
| `epic_files` | positive integer | The same, a single-repository file count (without a declaration 30); reported, not read by the analysis. |
| `handoff_rule` | `<family>\|<name>\|<scope>\|<regex>` | Repeatable: a rule of the build hand-off gate's added-line checks (`facts.py handoff`), beside its defaults. `<family>` is `fixed_wait` (an e2e suite's fixed wait), `hermetic` (a test line that leans on the host), `swallow` (a swallowed error or skipped prerequisite) or `relax` (a relaxed gate, which stands only on a cited sign-off); `<scope>` is `tests`, `e2e`, `shell`, `all` or comma-separated globs; `<regex>` a Python regular expression searched in each line the change adds. Read from the root conf at the change's base, so a change never loosens the rules that judge it; a malformed line is reported in the result's `conf_problems` and contributes nothing. The engine reads none of these gate keys. |
| `handoff_rule_off` | rule name | Repeatable: drops a default gate rule by its name (each named in the gate's hits). Adding one is itself a relaxed gate. |
| `relax_path` | glob | Repeatable: every line a change adds to a matching file (an allowlist, an exemption list) is a relaxed gate. |
| `golden_path` | glob | Repeatable: a golden file; one a change modifies must be named by a row of the build's behavior-change table (`artifacts/build/reconcile.json`). |
| `handoff_exempt` | glob | Repeatable: no added-line rule of the gate (no lint, no relaxed-gate pattern) applies to a matching file — for the gate's own test fixtures, which spell what it refuses. Adding one is itself a relaxed gate. |
| `handoff_check` | `<name>\|<command>` | Repeatable: a project check the gate runs in the repository with `sh -c`, `PF_CHANGE_BASE` naming the change's base commit; any exit but 0 is a hit naming the check and its last output lines. Removing one is itself a relaxed gate. |

The pre-submit analysis's component definition, the one the component
tool `workflows/_shared/scripts/components.py` divides a repository by
and the analysis prompt judges on: a repository's components are its
declared `component=` ranges first (in file order); a path no declaration
covers falls to the generic division — a nested engine root (a
subdirectory with its own conf; only the root conf's declarations are
read, a nested conf only marks its subdirectory), then a manifest
subdirectory (one holding go.mod, package.json,
pyproject.toml/requirements.txt or Cargo.toml), each nest at its
outermost, then the first-level directory, with the repository's root
files forming one component; a path with a testdata, node_modules or
vendor segment is excluded from the division entirely, and a component
whose every path is documentation is listed but never counted. The
defaults 3 / 8 / 30 apply without declarations; a cross-repository ticket
counts every repository as one component.

Command values — `fast_gate`, `full_command`, the command of a `check`,
`base_setup`, the command of a `scoped_command` and of a `release_check` — are bash: `--run` executes them with `bash -c` from the
repository root, and a value that begins with `$(` or a backtick is skipped
with a lint diagnostic. A phase's conf lines, anonymous or named, replace the
analyzer's default commands of that phase. A `<name>` is letters, digits,
`.`, `_` and `-`, starts with a letter or digit, is declared once, and is
never of the form `fast-<n>`, `full-<n>`, `scoped-<n>` or `micro-<n>` (the
anonymous and analyzer commands' names), nor `audit` or `audit-<anything>`
(reserved for the engine's dependency-audit gate: such a `check` line is
diagnosed and ignored). A `check_*` or `report` line names a declared
command — a `check` name or an anonymous `fast-<i>` / `full-<i>` / `micro-<i>`
— and may precede it;
one naming no declared command is diagnosed and ignored. The carries keys and
`scoped_command=` fail closed instead: an empty `e2e_runner=` (or a second one, or one that
begins with a command substitution), an empty `suite_glob=`, an `e2e_map=`
value that is not split by exactly one `=` into two non-empty sides, a
`smoke_suite=` value that is empty or not one relative path without blanks,
and a `scoped_command=` value with no `|` or with an empty side are
diagnosed, naming the line, and force the full tier for every diff — never a
scoped tier computed as if the key were absent (for an opted-in repository the
full-tier e2e selection then falls back to the full tail). An engine that predates the
keys diagnoses them as unknown and ignores them, so a conf may declare them
before the release ships the engine. Glob values (`forced_full`, `exclude`,
`suite_glob`, `e2e_map`, `scoped_command`, `carries:`) are shell-case patterns: `*` crosses
`/`. The workflow's readiness check
(`workflows/_shared/scripts/scope_ready.py`) reads this file (never
executes it).

For example, this repository's own conf runs a tool that picks what a
change reaches as a scoped command, widens a release check to every file
its smoke runs, and repeats the pinned-text tests on the tree a release
will tag as a named full-phase check
([contributing](../contributing.md#verification-tiers), "This repository's
post-merge checks"):

```
scoped_command=*|GOWORK=off go run ./tools/affected-specs -run
release_check=test-local|apps/workstation/kiri/start.mjs,apps/workstation/service/*,apps/client/src/preload/*,apps/client/src/*/local-*.ts|bash tools/release/lib/run-check.sh test-local
check=fragments-composed|full|GOWORK=off go run ./tools/fragments composed -with webui/dist "GOWORK=off go test -count=1 ./internal/... && …"
```

The two micro keys are the `micro` lane's declaration and its own glob
grammar: a `micro_path` pattern is case-sensitive and slash-separated, `*`
matches within one path segment, `**` crosses `/` (zero or more segments), and
a pattern with no wildcard matches exactly that path. `micro_check` is a
command value like `fast_gate`. The governing declaration is the one at the
diff base (the fetched origin default branch), never one the change itself
introduces — the driver reads it there (`git show`), and `workflows/_shared/scripts/verify-scope
--micro` does the same. `AGENTS.md` and `CLAUDE.md` (any directory) are out of
bounds for the lane whatever a pattern matches. A repository that declares
neither key keeps the JSON report's key set unchanged.

No key of this file removes, replaces or weakens the dependency-audit gate the
engine appends to every full-tier report ([contributing's Verification
tiers](../contributing.md#verification-tiers)): a phase's conf lines replace
only the analyzer's commands, the reserved `audit` name cannot be declared or
bound by a `check_*` line, and `exclude=` does not narrow the audited trees.
The one key that reaches it, `audit_prod_level=`, only tightens it (the npm
production threshold, never above the default high). The gate's only
exemption is the ledger below.

## `.polyforge/audit-exemptions.conf` — dependency-audit exemptions

The per-repository exemption ledger of the dependency-audit gate
(`workflows/_shared/scripts/audit-deps`), committed in the repository and read from its root — the
top of the git work tree — on every full-tier run, a nested engine root's
included (its audit command names the file as `--ledger`, relative to that
root); its path is fixed (no key selects another file, and a file of that
name under a nested root is never read). An absent file exempts nothing.
Line-oriented like the verification conf: `#` comment lines and blank lines
are ignored, leading and trailing whitespace is ignored, and every other
line is one row:

```
exempt=<advisory>|<package>|<reason>|<owner-ruling>|<from>|<expires>
```

| Field | Value |
|---|---|
| `advisory` | the advisory id: `GHSA-xxxx-xxxx-xxxx` (npm, the GitHub Advisory Database) or `GO-YYYY-NNNN` (Go, vuln.go.dev) |
| `package` | the npm package name or the Go module path (`stdlib` for the Go standard library) the finding names |
| `reason` | why the finding is accepted for now |
| `owner-ruling` | the reference to the owner ruling on record that grants the row |
| `from` | `YYYY-MM-DD`, the day the row takes effect (not in the future) |
| `expires` | `YYYY-MM-DD`, no earlier than `from` and at most 90 days after it |

A row has exactly six `|`-separated fields, every one non-empty (a `|` inside a
value makes the row malformed). A finding is exempt only when a valid row names
its advisory and package (the tree is not part of the key: one row covers the
advisory in every tree of the repository) and today (UTC) is no later than
`expires`. A malformed row — a wrong field count, an empty field, an advisory
that is not a `GHSA-`/`GO-` id, an unparsable date, a future `from` or a
window over 90 days — is never honoured and fails the gate (`ledger-invalid:`).
A row past its expiry is never honoured (`ledger-expired:`; the finding it
covered fails the gate again). A valid row that matches no current finding is
reported `stale:` and never fails the gate — remove it. Adding a row or
extending an expiry needs an owner ruling on record; a step agent never adds or
extends one on its own initiative. The file is projected like the rest of the
tree, so `reason` and `owner-ruling` stay project-neutral.

## `.polyforge/integrate.conf` — the daemon's mechanical merges

A repository's default branch is merged into a work item's branch by the
`sync` step of develop and micro (`sync.py`, before the light verification
or micro's evidence — `merge.py` merges nothing into the branch: a moved
default branch that conflicts is the forge's refusal and a FAIL back to
`sync`). A
conflict this file declares mechanical is resolved by the command; every
other conflict is a real one — at `sync` the sync agent's (resolved in
place, then `sync.py --continue`), at `merge` a FAIL back to
`sync` ([concepts](../concepts.md#landed-awaiting-the-full-gate)). The file is read as the default branch carries it, never
from the branch being merged (a change cannot widen its own resolution); an
absent file declares nothing.

```
append_only=docs/upgrade.md
pin=<pinned path> <holder path> [projected <list path>]
list=<holder path> <comment prefix> <begin marker> <end marker>
regen=<glob>|<command>
regen_region=<glob>|<begin line>|<end line>
```

- `append_only=<path>` — a file every change only appends to. When both
  sides appended past their merge base, the resolution is the default
  branch's file followed by the branch's appended bytes (the sections land
  in merge order); a side that rewrote a byte of the base is a real
  conflict.
- `pin=<pinned> <holder> [projected <list>]` — `<holder>` carries a hash of
  `<pinned>`. Once `<pinned>` was resolved, every occurrence of either
  side's hash in the holder becomes the resolved file's — the sha256 of its
  bytes, or, `projected`, the sha256 of the file as the projection publishes
  it under `<list>`'s `## REWRITE` rows (fork-only blocks dropped, then each
  row applied in order).
- `list=<holder> <comment prefix> <begin marker> <end marker>` — `<holder>`
  keeps a list between the line `<comment prefix> <begin marker>` and the
  line `<comment prefix> <end marker>`, one whole `<comment prefix> ` line
  per entry, and each change appends one line at the end of it. The
  convention is the repository's. This repository declares no pin and no
  list: `docs/upgrade.md`'s test pins its frozen prefix, which an append
  never moves.
- `regen=<glob>|<command>` — the files matching the glob (the shell-case
  glob: `*` crosses `/`) are written by the command. A conflict in one is
  settled by taking the integration side (the default branch's, at `sync`)
  and running the command — `bash -c`, from the clone's root, the rest of
  the line, `|` included — on the merged tree, once no other conflict is
  left (with one left, the generated files stay conflicted and the sync
  record names the command). The command may change only files some
  `regen=` glob names, none may keep a conflict marker, and a failed
  command leaves them real conflicts. Several conflicted files of one
  command run it once. This repository declares its workflow goldens
  (`conformance/golden/workflows/show/*.json`, recorded with
  `PF_RECORD_GOLDEN=1`, the lane-set dump and each lane's own dump, which
  conflicts together with its show golden) and the two documents whose
  lists `tools/doclists` writes.
- `regen_region=<glob>|<begin line>|<end line>` — a `regen=` file only
  partly generated: only a conflicting hunk between a line starting with
  `<begin line>` and the line `<end line>` takes the integration side; any
  other hunk leaves the file a real conflict. Changes outside the regions
  merge as git merges them.

A pin or list holder's conflict is settled hunk by hunk, by two rules
only: a hunk whose sides differ only in the declared pins' hashes takes the
default branch's side (the pins are then recomputed), and a hunk inside a
declared list's region where both sides only inserted whole lines carrying
the list's comment prefix at the same point takes the default branch's
lines, then the branch's. Nothing is ever spliced inside a line, and no line
is taken for a comment by its look: a hunk where a side changed a line, or
inserted one outside a declared region or without its prefix, is a real
conflict.

A `regen=` command is the one line that runs a command during a merge. It
comes from the integration side's file, like every line here, but it runs
over the merged tree — the branch's code included — with the sync step's
trust, the same as the branch's own verification. A merge made by hand
(the integration branch checked out, a branch merged into it) settles the
same files with `cd workflows/_shared/scripts && python3 -m
pfstep.gitmerge.regen --side ours --repo <clone>` once its other conflicts
are resolved (exit 0: settled and staged, 1: a file left conflicted, the
reason on stderr).

A pin's inputs are untrusted: the pinned file and the list are the merge's
own versions, the branch's bytes included. No pin runs a command: the hash
is computed inside the daemon, and a `projected` list's rows are parsed
into a closed grammar of text substitutions — `[/<regex>/]s<d><regex><d><replacement><d>[g]`,
`/<regex>/d`, and `/<regex>/{s…;s…}` — and interpreted, never handed to
sed. A row outside the grammar (an `e`, `r`, `w`, `p` or `y` command or
flag, a case conversion, a backreference, …) refuses the projection: the
pin cannot be recomputed, so its holder is a real conflict, the refused
row named in the sync record. So does every form on
which the interpreter and sed would answer differently — an empty regex
(sed reuses the last one), `{,n}`, a reference to a group the regex lacks,
an equivalence class, invalid UTF-8, a POSIX class applied to a line with a
non-ASCII character the class may hold in a UTF-8 locale — and a projection
past its bounds: more than 1000 rows or commands, a row over 4 KiB, a line
growing past 64 KiB, or an output past four times the file and 1 MiB (at
most 64 MiB).

Every merge the daemon makes runs with the in-tree merge
attributes overridden (`* merge=text` in the clone's
`$GIT_DIR/info/attributes`, for that merge only: the develop lane's merges
leave the clone's own file as they found it): a branch's `.gitattributes`
naming git's built-in `union` driver never merges a real conflict. A task
repo that is a linked git worktree (its git dir is not its common dir,
whose `info/attributes` every worktree shares) is refused by `sync`.

`#` lines, blank lines and HTML comment lines are ignored. The conflict
resolver takes its model like a step, from the `sync` step's list
(`steps.<project>.sync.models`, else the step's own `model_candidates`);
the integration lane dispatches no sub-agent: its fix tickets and known
reds are its steps' own `pf step hub` writes, on the steps' lists.

## `.polyforge/landings.conf` — work item numbers in landing subjects

A landing is a commit on a target branch's first-parent chain (a merge
commit or a commit made on the branch directly). One judgement,
`workflows/_shared/scripts/pfstep/landings.py`, says whose each one is,
for a landing count and for the record a batch keeps. A landing belongs to the
work items its landing record names, else to those its message names as
`<project>#<seq>` (anywhere in the message: a forge's merge commit
carries the pull request's title in its body), else to its author,
marked **unticketed** — still counted, attributed to that author. A forge's own number ("Merge pull request #12")
is never a work item.

The file is optional and read from the target branch's own tree; it adds
patterns for numbers written without the project:

| Key | Value |
|---|---|
| `ref=` | a regular expression matched against the subject line only; every match's one group is a work item number of the project |

`#` lines and blank lines are ignored. An unknown key, a bad pattern or a
pattern without exactly one group fails the read, so a typo never turns
every landing unticketed. A count is one per distinct set of work items
(one ticket landing in several repositories counts once) plus one per
unticketed landing.

## `.polyforge/branch-sweep.conf` — deleting landed ticket branches

Read from the target branch's tree of each project repository by the
delivery lanes' `merge` step, right after every PR of the work item
landed (`merge.py`). Without the file nothing is deleted: the merge step
records the branch as kept in its result.

| Key | Value |
|---|---|
| `delete=` | `true`: the merge step deletes the work item's ticket branch once it landed (compare-and-set on the landed head, only when that head is in the target branch; a refused or failed deletion is recorded in the result and never fails the step); `false` (the default): keep it |

`#` lines and blank lines are ignored; any other line fails the read for
that repository (nothing of it is deleted, the error is in the merge
step's result).
Being on the branch it is read from, the setting changes the way any
change there does, by a landing a maintainer lets through.

## `.polyforge/butler.conf` — the lanes the butler files ready

Read by `pf file create --ready` when pf runs as the butler
(`PF_ACTOR=butler`), from the working tree of every clone of the project
under the workspace's `.repo/`. A work item on a listed lane is filed
`ready` with no person's approval; on any other lane the butler files a
draft a person approves.

| Key | Value |
|---|---|
| `ready_lanes=` | comma-separated lane names; several lines and several repositories add up. Nothing declared: the butler files nothing `ready` |

`#` lines and blank lines are ignored, and so is any other key. The check
is a guard against the butler's slips, not a boundary: AIHub files a
`butler` create `ready` on any lane.

## `.polyforge/environment.json` — the environment declaration

A repository says here what its development, gates and releases need on a
host beyond the code, so that a host can rebuild that environment from the
declaration alone: 重建环境 (the workspace menu's 「⋯ → 重建环境」, the
workstation's `GET/POST /api/host/rebuild`, see
`apps/workstation/README.md`) lists every entry of every repository under
the workspace's `.repo/`, skips what the host already has, and installs the
rest the owner ticked. A fresh host and an imported one (polyforge#319) use
the same declaration; a migration package carries only data.

Developer toolchains (Go, Node.js versions, Rust, Java…) are not in this
file and no host installs them: the owner installs them into `~/.local`
(设置 › 开发环境 › 开发工具 has the prompt to give an AI agent). A tool a
repository's commands need on the host is a `host_requires=` line of its
`.polyforge/verify-scope.conf`, which `pf doctor` (健康检查) probes. A
`tools` key here is refused like any other unknown key. A repository
without this file has nothing to rebuild.

The file is JSON, `"format": "pf-environment/1"`; every other key is
optional:

| Key | Value | What 重建环境 does |
|---|---|---|
| `systemPackages` | Debian package names (`jq`, `openssh-server`) | installs the missing ones through 系统软件包 and adds them to its list. Apart from 重建环境, the station also installs every enabled workspace's declared names in the background after it starts (with the default list and the owner's list, while 「主机启动后自动重装」 is on), without writing them to the list |
| `images` | `{ref, purpose}` plus exactly one of `pull: "<repo>@sha256:<digest>"`, `build: {context, file}` (paths in the repository) or `carry: true` with `id: "sha256:<id>"` | pulls by digest and tags `ref` (skipped when `ref` already has that digest); builds `ref` (skipped when it exists); a carried image is only checked by ID — one that is missing or differs is listed as 「需从旧主机搬」, never fetched |
| `harnesses` | `"pi"`, `"claude"` | installs a missing harness as 设置 › Harness does |
| `skills` | `{name, path}`, `path` a directory of the repository (not its root `.`) | copies it to `~/.claude/skills/<name>` and `~/.pi/agent/skills/<name>`; skipped when the content is the same; one whose files cannot be read is listed as a manual step with why |
| `piPackages` | `"npm:<name>@<version>"` | `pi install` of that exact version; skipped when Pi's settings already list it |
| `claudePlugins` | `{name, marketplace}` | listed as a manual step (`/plugin` in Claude Code); never installed by the host |
| `setup` | `{id, label, check, run}`, two shell commands | shown verbatim; when ticked, runs `check` in the repository as the host user and `run` only when `check` fails |
| `credentials` | `{name, purpose}` | listed as what to log in to or bring over by hand; never a value |

A key or a value the host does not know refuses the whole file, naming the
field: a newer shape is a new `format` string, never a field an older host
skips. No declared command runs while the list is read: `setup` checks run
only when the owner starts the rebuild, and only for the entries ticked.

An import of a migration package may leave the old host's snapshot,
`v02-import/<package>/environment-snapshot.json`
(`"format": "pf-environment-snapshot/1"`: `takenAt`, `systemPackages` —
Debian name to version, `images` — `ref`,
`id`, `repoDigests`, `harnesses` — version by harness). 重建环境 shows its
versions beside each entry for comparison; another format reads as no
snapshot.

## `.polyforge/envs/<name>.json` — environment declarations

A repository says here how each environment it can be deployed to is
deployed, checked and torn down — and nothing else. The declaration is
one of three layers: the repository holds only *how*; *where* (a host, a
path, a person's own values) is configuration local to the host and never
committed; the *keys* stay in the host's own credential store. An address
counts as sensitive even in a public repository, so a declaration names
the variable that will carry it, never the value.

The file name is the environment's name (`^[a-z][a-z0-9-]{0,39}$`, the
capability id rule) followed by `.json`; the file is JSON,
`"format": "pf-env/1"`:

| Key | Value |
|---|---|
| `format` | required, `"pf-env/1"` |
| `kind` | required: `personal` (one per developer), `shared` (one per project, one batch at a time) or `production` (declared and checked only; never deployed through a declaration) |
| `deploy` | required, `{run, timeout_minutes}`: the command (1–4000 characters) and its bound (a whole number of minutes, 1–1440) |
| `health` | optional, `{run, timeout_minutes}`: the check after a deploy |
| `teardown` | optional, `{run}` |
| `e2e` | optional, `{run, timeout_minutes}`, only in a `shared` environment |
| `vars` | required list (at most 100) of `{name, purpose}`: the values the host supplies (a target, a path) |
| `credentials` | required list (at most 100) of `{name, purpose}`: the keys the host supplies; never a value |
| `requires` | optional list of capability ids (`.polyforge/capabilities.json`) the deploying host must hold |

A `name` is `^[A-Z][A-Z0-9_]{1,63}$`, and `vars` and `credentials`
share one name space (a name declared twice refuses the file); a
`purpose` is one line of 1–200 characters. A key or a value pf-env/1 does
not know refuses the whole file, naming the field (fail closed). Every
string in the file — keys included — is scanned for a secret-shaped
literal (the same shapes a step's kept output is masked for; a
`sha256:<digest>` names content, not a key, and is skipped): one refuses
the file. An address-shaped literal — an IPv4 or IPv6 address, a URL's
host, a `user@host`, a `/home/…` or `/Users/…` path — only warns,
since a command may need one; loopback (`localhost`, the `127.` block,
`[::1]`) and the IPv4 any-address never count. Neither message repeats the literal it found.

Two readers apply the same rule (`packages/pf-core/src/workflow/envdecl.ts`
and the step scripts' `pfstep/envdecl.py`, pinned to agree by
`conformance/tables/env-decl-vectors.json`): `pf doctor`'s
`environment declarations` row (a refused file fails the row, a warning
warns), and the build hand-off gate (`facts.py handoff`, item D18), which
reads every file a change leaves under `.polyforge/envs/` — a
secret-shaped literal anywhere there, or a declaration the rule refuses,
is a hit; an address-shaped literal is a notice in `env_notices`.

An example (a project with nothing to deploy declares none):

```json
{
  "format": "pf-env/1",
  "kind": "personal",
  "deploy": {"run": "./deploy/personal.sh \"$TARGET_HOST\"", "timeout_minutes": 10},
  "health": {"run": "curl -fsS \"https://$TARGET_HOST/healthz\"", "timeout_minutes": 2},
  "vars": [{"name": "TARGET_HOST", "purpose": "the developer's own test host"}],
  "credentials": [{"name": "DEPLOY_TOKEN", "purpose": "the deploy API token"}]
}
```

### This host's values — `envs/<project>.<env>.vars` and `.credentials`

*Where* and the *keys* of a declared environment live beside `cli.toml`,
in its directory's `envs/` (`~/.config/polyforge/envs/` by default), one
pair of files per project and environment: `<project>.<env>.vars` (the
values of the declared `vars`) and `<project>.<env>.credentials` (the
values of the declared `credentials`). Each is a JSON object of
`NAME → value`, mode `0600`, owned by the user the station runs as;
a file another user could read (any group or other bit) or another
user's is refused, never read, and a deploy needing it does not run. They
are written only by `pf ops envs set <env> NAME=VALUE` and `pf ops envs
credential set <env> NAME` (the value from stdin, a no-echo prompt on a
terminal) — not by hand, not by `pf config` — and never leave the host: not
committed, not sent to the AIHub, not in a migration package (the next
host sets them again). A value is at most 16384 bytes.

`pf ops envs deploy <env>` runs a `personal` environment on this host (a
`shared` one is deployed by the integrate lane's batch, a `production`
one through the release lane): the station reads the declaration at the
commit (default: the default branch's head) from its bare copy of the
project's repositories, refuses it naming every missing variable and
credential, checks the commit out in a temporary worktree and runs
`deploy`, then `health` when declared, each under `/bin/sh` in its own
process group, killed at its `timeout_minutes`. The processes get the
capability checks' allowlist (`PATH`, `HOME`, `LANG`, `LC_ALL`, `TMPDIR`,
`USER`, `TZ`), the declared variables and credentials, and `PF_ENV`,
`PF_ENV_KIND`, `PF_ENV_PROJECT`, `PF_ENV_COMMIT` and `PF_ENV_RUN` —
never a step or task token or an AIHub key. Their output is redacted
(every credential value, then every secret shape) before it is kept or
answered. With `--wi`, the outcome is appended to the work item's attrs
`env_deploy` (the newest 20: `env`, `kind`, `commit`, `result`, `at`,
`machine` — no value, address or log path).

### In the lanes — a step's deploy

A step deploys through the station with `pf step env deploy <env>`
([commands.md](commands.md#pf-step--a-steps-one-entry-to-the-daemon)): the
same runner, the same values of the host the work item is claimed on,
the calling work item's commits, the outcome recorded on that work item.
A host without the environment's values skips it (`skipped`, the missing
names said, nothing run): the deploy is evidence, never a gate of the
develop lane. A `shared` environment runs `deploy`, `health`, then `e2e`
under the project's AIHub lease of kind `env` (300 s, renewed while the
run lasts, one holder across every host; a second batch finds it held and
waits), then `teardown` whatever came of the run. A `production`
environment is refused there too.

Two lane parameters switch it on, both empty by default (nothing deploys):
develop's `steps.<project>.build.params.env_smoke` names the personal
environment the build deploys once at its close (the build's evidence,
never its gate), and integrate's `steps.<project>.full-gate.params.e2e_env`
the shared environment the full gate deploys the batch's pins to after
every repository passed and before any green tag — an e2e that fails makes
the batch red ([workflow contract](workflow-contract.md)).
