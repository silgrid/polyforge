# Config — host, connections, workspaces and repository conventions

Use Settings for the host, its AIHub connections and workspaces. The station
calls the owning services directly. For one ticket use [the override
command](commands.md#pf-override--ticket-settings-and-parameter-sources).
A ticket change does not write project defaults. See [concepts](../concepts.md)
for the difference between a host, an AIHub and a workspace.

## config.toml

The single host configuration is `~/.config/polyforge/config.toml` under the
service account's home (`$XDG_CONFIG_HOME/polyforge/config.toml` when that
base is absolute). `POLYFORGE_CONFIG_DIR` overrides both: with it set, the
configuration is `$POLYFORGE_CONFIG_DIR/config.toml`. The resolution order
is `POLYFORGE_CONFIG_DIR`, then an absolute `XDG_CONFIG_HOME`, then the home
default. Its data-side counterpart `POLYFORGE_DATA_DIR` names the engine
data directory (default `~/.local/share/polyforge`), where the daemon
socket, cells and harness directories live. A native host sets both in its
`station.env` to the state directory's `engine` and `config` subdirectories
(`<state>` is `/var/lib/polyforge/station` for root, otherwise
`~/.local/state/polyforge/station`), so its `config.toml` is
`<state>/config/config.toml`; the installed `pf` wrapper exports the same
two variables. Start with an empty configuration. Register an existing
workspace directory rather than importing the old station's state. No
conversion runs at install or startup.

The following example shows the structure, not credentials. Set the connection
key privately in Settings. Replace the example server and model with ones
available on the host before using this project.

```toml
[host]
max_jobs = 4
max_tasks = 2
heavy_slots = 1
step_timeout = "3h"
stall_window = "30m"
command_path = ["/usr/local/bin", "/usr/bin", "/bin"]
agent_language = "en"

[hub.default]
server = "https://aihub.example"
heartbeat_every = "30s"

[workspace."/work/demo"]
name = "Demo"
disabled = false

[workspace."/work/demo".project.demo]
hub = "default"
```

### Reading and saving

The settings service uses `settings.configFile`. It validates the whole
configuration, rejecting unknown fields, bad values, duplicate mappings and
references to missing connections. Public reads omit `api_key`. An authorized
runtime resolves the connection internally. Do not copy a private file into
an issue, a session transcript or an example.

Updates take a file lock, compare the selected section's version (CAS), and
replace the file atomically with permissions `0600`. The unit of conflict is
`host`, one named hub or one workspace, **not** a single field. A workspace's
project table is replaced as a whole; preserve sibling projects. On conflict
refresh and reapply the intended edit to the new values. Registration and
binding are separate operations: refresh the workspace list after registering
before binding. The service reloads affected connections. Check `pf watch --host`
and `pf doctor` for pending, disabled or overridden settings. Project edits
apply to newly claimed tickets. Changing a default does not rewrite the
snapshot of an already claimed ticket.

### Host settings

`[host]` applies to every connection. Counts are positive integers. A duration
uses units such as `ms`, `s`, `m` or `h`, e.g. `1h30m`. Paths for the socket
and harness directories can start with `~/` or `/`.

| Key | Meaning |
| --- | --- |
| `socket` | Station socket; default `daemon.sock` in the host data directory. The CLI also accepts `PF_DAEMON_SOCKET` or `--socket`. |
| `max_jobs` | Host-wide job capacity. The default depends on host resources. |
| `max_tasks` | Host-wide task slots, default 2. |
| `heavy_slots` | Concurrent heavy commands across hubs. A step takes a slot with `pf step run --heavy`. A command run alone (`--exclusive`, `pf ops exclusive`) is no part of this count. |
| `default_models` | Ordered fallback list of harness/model candidates. |
| `step_timeout` | Wall-clock budget when the lane omits a step budget; default `3h`. |
| `stall_window` | Session stall detection interval, default `30m`. |
| `command_path` | Nonempty array of absolute directories for tools. Do not assume the service reads interactive shell profiles. |
| `claude_bin` | Claude Code executable. |
| `agent_language` | `en` or `zh`. |
| `harness_root` | Host harness directory, by default `harness` in the data directory. |
| `operator_agent_dir` | Operator's Pi agent directory; default `~/.pi/agent`. |
| `transient_error_patterns` | Additional patterns for retryable session failures. |
| `model_error_patterns` | Additional patterns for failures of a model candidate. |
| `slow_model_median` | Median-latency threshold for session supervision. |
| `slow_model_p90` | 90th-percentile latency threshold. |
| `container_engine` | Container engine selection: `docker` or `podman`. |

### AIHub connections

One `[hub."<name>"]` section per connection. The default profile is
`default`; an empty default has no configured key or mapping. A missing
named profile is an error. Select a hub in Settings › AIHub, or use
`--profile NAME` on a scoped command. The name `Cell` remains in wire
fields and some health reports. It means an AIHub connection, not a host.

| Key | Meaning |
| --- | --- |
| `server` | Required HTTP or HTTPS origin, without a path, query or fragment. |
| `api_key` | Private connection credential. Write only through the authenticated settings surface; never returned by a public config read. |
| `user_id` | User identity on this server. |
| `machine_id` | Bootstrap identity when the machine ID file does not exist. When omitted and no file exists, a default `m-` plus 12 lowercase letters or digits is generated once and persisted. A config edit does not rename an established machine, and the display name/hostname stays separate. |
| `heartbeat_every` | Positive duration between heartbeats. |
| `max_jobs` | Connection-specific limit within host capacity, not a reservation. |

Verify a replacement key or server for the intended hub before switching.
Wait for held work to finish and detach mappings before removing a named
connection. The default connection is not removable. A disconnected hub
can retain pending writes; changing another hub is not a repair for it.

### Cross-machine face: no new key

Machine registration and signed heartbeats use the connection's machine
identity. Cross-machine progress and answers need no extra host switch.
Keep the machine's private state local. Selecting a primary machine for a
user is an AIHub operation, not a change to `machine_id`.

### `[workspace."<path>"]` — the repo mapping

Register an existing writable directory in Settings › Workspaces. The path
is canonical and absolute, with no empty, `.` or `..` segments. Workspace
roots may not nest. The section requires a nonempty `name`. Optional
`disabled = true` keeps mappings and history but excludes the directory
from new sessions and execution. Deregistration removes the entire section,
including its mappings, **not** the directory or its contents.

Registration sets up the layout: workspace notes (`AGENTS.md`, else
`CLAUDE.md`), `.repo/`, `capsules/`, `scratch/` and `www/`. Retry layout
initialization from the workspace page if it fails after registration.
Workflow lanes are the host's, not a workspace's: see
[the workflow contract](workflow-contract.md#user-lanes).

### Project binding

`[workspace."<path>".project.<project>]` binds one project to a connection;
`hub` is its only configuration key. The same `(hub, project)` cannot be
mapped twice; different projects in one workspace can use different hubs.
Change the binding through workspace management. A hub with no enabled
mappings is unbound: it serves reads but executes no tickets. In particular,
a machine whose every Cell is unbound is legal too, and its station runs all
the same. A project uses the serving Cell's loaded config, not another hub's mapping.

| Key | Meaning |
| --- | --- |
| `hub` | The profile that owns this project mapping. |

No other key is accepted in a project table; project settings in
`config.toml` are refused with an error naming Settings › AIHub › 项目 and
the project's own file, described next.

### Project settings

Project settings are this host's own, project by project: another host of the
same project keeps its own, and a key you do not set takes its default. Each
project has one file in the directory of `config.toml`,
`projects/<hub>/<project>.json`: for example
`/var/lib/polyforge/station/config/projects/default/demo.json` for project
`demo` of the connection `default` on a root host. No file means defaults
throughout. AIHub keeps what a project shares: its name, description,
repositories, members, memories and `max_running`.

```json
{
  "default_workflow": "develop",
  "butler": { "auto_run": true },
  "workflows": { "develop": { "step": { "merge": { "by": "human" } } } }
}
```

Change them in Settings › AIHub › 项目, in the parts marked 「仅此主机」; that
needs the host's login, not a maintainer of the project. The page uses
`GET`/`PUT /api/projects/{hub}/{project}/settings` on the station. A file
edited by hand needs no reload: every claim and plan review reads it anew, and
`butler.auto_run` and the filing rules follow within 60 seconds. The host's
account must be able to read the file.

The file goes by the names of the connection and the project alone. It stays
when the project is taken out of its workspace, moves to another one or its
connection is removed, and applies again when the project is mapped again; it
can be written before the project is mapped. Delete it to start over from the
defaults.

A file that is not JSON, has an unknown key or a bad value is `DAEMON-414`
naming the file: that project claims no ticket until the file is right again,
while running tickets and other projects go on. The 运行态 panel keeps the
project's tab and names the reason and the file; Settings › AIHub › 项目 lists
the unknown keys and removes them on request (the rest is written back
unchanged).

| Key | Meaning |
| --- | --- |
| `default_workflow` | Workflow bound to a ticket that names none when its plan review passes or is waived on this host (`pf file review`). A non-empty workflow name; omit the key for the built-in `develop` (empty or invalid values are refused). A ticket's own workflow wins, and changing the setting does not move an already bound ticket. |
| `memory_policy.record`, `memory_policy.skip` | Lists of memory types for wrap policy. Use distinct entries in each list. An absent policy uses the built-in default. |
| `butler.auto_run` | Whether ready tickets start automatically on this project. Off, the default, only submitted ones start. A ticket being claimed for a session (`pf submit --session`), or one the main session works (its workflow is `session`), is left alone. |
| `butler.file` | Filing rules, none by default, each with a `lane`, `goal`, nonempty `count` argument list, positive `min` and `every_minutes`. The host runs `count` on that interval, on the user's primary machine only, and files a `ready` ticket when it reaches `min`. The lane must be listed in the repository's [`.polyforge/butler.conf`](#polyforgebutlerconf--the-lanes-a-filing-rule-files-ready). |
| `butler.ticket.models` | Candidate chain for a ticket butler, falling back to `host.default_models`, then Pi. A change applies to the next ticket and to a butler restarted by hand; an open conversation keeps its model. |
| `workflows.<lane>.step.<id>.models` | Candidate chain for the named session step in that workflow, falling back to `host.default_models`. Use `verify` for develop and epic verification. |
| `workflows.<lane>.step.<id>.params` | String parameters keyed by names declared in the lane, which also gives their defaults. |
| `workflows.<lane>.step.<id>.skip` | Boolean project skip. Cannot be combined with `by`. |
| `workflows.<lane>.step.<id>.by` | `"human"` for a person's merge. Omit for the normal lane route, an automatic merge. |

Only the keys in the table are accepted; a project carrying the removed
top-level `models` or `task` keys fails validation as a whole.

Step settings are grouped by workflow name, then by step id; the same step id
in two workflows has independent settings. The settings page omits empty
`step` maps and workflow entries when saving. A top-level `step` key is
refused.

A passed or waived `pf file review` binds a ticket with no workflow to the
`default_workflow` this host sets for the project, or the built-in `develop`
when the key is omitted. Unreadable or invalid project settings, or a workflow
this host does not have, refuse the review without changing the ticket.
`pf submit` binds nothing.

A project's `max_running` stays a project column changed with `PATCH
/api/v1/projects/{id}`: it caps the project's running tickets over all hosts,
and only AIHub can count those.

#### Models and parameters

Candidates name the harness, model and optional effort (`<harness>:<model>[:<effort>]`).
Every row of a model chain in the project settings and the host default chain can
choose its Harness, model and effort; effort is optional, and choosing 「默认」 writes
the candidate without an effort segment. Effort choices come from the levels the
model catalog reports; the stored effort stays as text when the catalog is unread or does not list that model.
The registered harness ids and their accepted effort levels come from the
single facts table (`harnessFacts` in `@polyforge/contract`); currently
`pi`, `claude` and `antigravity` are registered, and an unknown prefix or an
effort the harness does not accept is refused. One-shot tasks use the host
default chain and skip candidates whose harness cannot run tasks
(Antigravity); a chain with no usable candidate refuses the task. Shared
model chains keep Antigravity for the uses it supports.
Antigravity candidates are
`antigravity:<model>` with no separate effort: a strength ID such as
`gemini-4-neon-low` stays whole in the model name. Keep the order and do not repeat
candidates. A step uses the `workflows.<lane>.step.<id>.models` this host sets
for the project and the ticket's workflow, otherwise
`host.default_models`. A ticket butler uses `butler.ticket.models`, otherwise
`host.default_models`, otherwise the Pi default model. An explicitly empty chain is kept
and does not fall back to the next chain; when it ends empty, the butler uses
the Pi default model.

The harness accounts (`GET /api/settings/accounts/{harness}`, `GET`/`POST` of its `/sign-in`;
Antigravity's owner-only), Antigravity's installer (`POST /api/harnesses` with `harness: antigravity`) and Harness settings are
not configuration keys. Which of its accounts Claude Code or Antigravity runs on is no
configuration key either: it is picked on the Harness page and kept in the host's state.
Antigravity's account path queries `agy login --status`, signs out with `agy logout`,
never reads credential files, shows only the official sign-in URL and sends the pasted code only
to child stdin; a paired device is refused and sends no Antigravity account, sign-in, install or
update request. Managed agy commands, sessions, steps and tasks append
`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and `AGY_CLI_DISABLE_AUTO_UPDATE=1` without changing the
daemon allow-list or Pi/Claude environments. Interactive sessions, the butler
and steps run on the Antigravity account in use without copying tokens, and the shared
HOME exposes `~/.gemini/AGENTS.md` and `~/.agents/skills` to steps too. One-shot tasks stay off (`task:false`) until
tool restriction is verified.
How often the host queries an account's quota (`GET`/`POST` of its `/quota`: off, 30 or
60 minutes, for each harness on each host) is no configuration key either: it is picked under
the account on the Harness page and kept in the host's state. Antigravity starts at 60 minutes,
Claude Code off.
`pf submit --models` replaces the step models for that ticket.
A ticket's explicit `pf override` model list wins for the named step's
next dispatch. It does not change the model of a running conversation.

A step entry's keys are `models`, `skip`, `by` and `params`. Parameter
precedence is lane default < project < work item. Keys start with
a lowercase letter, followed by lowercase letters, digits or underscores,
up to 64 characters. Each value is one line of at most 256 bytes in UTF-8. Empty strings are allowed, empty parameter tables are not. Use
`pf override <wi>` to inspect values and sources. Use
`pf override <wi> --step <id> --param <name>=<value>` to change one
(for example `workflows.develop.step.verify.params = { audit = "off" }`),
`--clear-param <name>` to reveal the underlying value. Neither changes
other tickets. The session receives the effective `PF_PARAM_<NAME>`.

The top-level `step_params` attribute is reserved:
`pf file create --attr step_params=…` is refused. To change a parameter
for one ticket, use `pf override` on the host that holds its capsule.

Only set a parameter the lane declares. For example, `audit` controls the
planner's dependency audit where declared. Disabling it is the project
owner's decision, not the repository's. With explicit approval,
`pf override <id> --step <step-id> --param audit=off` changes one ticket;
it does not waive release checks.

#### Merge and skip

The ticket workflow's project step settings are frozen on first claim. A re-claim or
`pf answer` keeps the snapshot, and so does a run another host continues: it
keeps the settings of the host that claimed it first. The station refuses a step setting with
both `skip` and `by`, even when skip is false. A ticket cannot undo a
project-level skip. A tool step is not a session whose skip can be toggled
by `pf override`.

In develop, the default is automatic merge of the verified head. With
`workflows.develop.step.merge.by = "human"`, wait for **Create a merge commit**: only a merge
commit lands a change. **Rebase and merge** and **Squash and merge** fail
the verified second-parent check. A confirmed human merge, like an automatic
one, is `landed` and enters the next integration batch. With
`workflows.develop.step.merge.skip = true` the butler goes from publish to wrap. The result
is `published`; an open PR never enters an integration batch. For other
lanes, consult the frozen lane's instructions and step IDs.
See [merge policy](workflow-contract.md#merge-policy).

### Independent settings

The supervisor reads `station.env` separately (and `aihub.env` for the
built-in AIHub). Host installation metadata in `host.json` also stays
separate. Session defaults,
harness environments and registration, subagent settings, client state,
GitHub login and model connections keep their own files. Repository
`.polyforge/*.conf` and environment declarations remain in their repositories.
Environment values remain host-local, outside the public settings read.
The deploy configuration file is named `deploy.env` for the default Cell and
`deploy-<profile>.env` for a named one. `PF_CELL` is the Cell's name and
`PF_DEPLOY_ENV` is the deploy configuration file that Cell's deploys read.

## Native Linux station

Run the release's `runtime/bin/node` with `station/station.mjs` and no engine
arguments. The station opens `web/`, `workflows/` and `bin/pf` in that release,
independent of the service's working directory. The engine's data directory
and the configuration live under the state directory: `station.env` carries
`POLYFORGE_DATA_DIR=<state>/engine` and `POLYFORGE_CONFIG_DIR=<state>/config`
(hostop writes them at install), so `config.toml` is
`<state>/config/config.toml` and the daemon socket defaults to
`<state>/engine/daemon.sock`; a step process is handed the same config
directory and socket with its dispatch (`POLYFORGE_CONFIG_DIR`,
`PF_DAEMON_SOCKET`), so the `pf` a step runs reads the host's own
configuration, never the account's; the service account's ordinary `HOME`
still serves the operator's own files.

| Setting | Native station |
| --- | --- |
| `PF_STATION_STATE` | Station state, default `~/.local/state/polyforge/station`; a root installation sets `/var/lib/polyforge/station`. |
| `PF_STATION_PORT` | Page listener on port `P`, default `30141`, range 1–65534. The preview listener uses port `P+1`. Host installation records `P` in `host.json`: the desktop preflight picks the first free adjacent pair in `8443`–`8500` (the AIHub port never colliding with it) and passes it to the install with the external address; a port you name yourself (`1024`–`65534`) is used as given — a taken pair fails the check instead of being swapped — and an already configured pair is reused, a later operation naming another port being refused. |
| `PF_STATION_ORIGIN` | Origin served on the page listener in addition to its loopback origin; defaults to the loopback origin. On a native host hostop writes the install's `--address` origin here — `https://<对外地址>[:<P>]`, the certificate's name; on a Mac local host the app rewrites it to the node's `https://…ts.net` origin after the Tailscale login. Set the HTTPS origin with no path. |
| `PF_STATION_PREVIEW_ORIGIN` | Preview origin for that page, with the same scheme and host but a different port. Defaults to the loopback preview origin for a loopback page, or port 8443 of the configured page origin. |
| `PF_STATION_AIHUB_PORT` | The built-in AIHub's loopback port, default `8420`. The desktop preflight picks the first free port in `8420`–`8459` (never the page or preview port) and host installation writes it into `station.env`; the preview deny list and the built-in connection check (`packages/hub/src/host-aihub.ts`) read it, and `host.json`'s `aihubPort` records it. |

A native Linux host runs no systemd units: the host Bundle's own
supervisor process runs the built-in AIHub, then the station — ordered
after the AIHub, whose readiness it wants (`GET /api/v1/me` answering 401
with `AUTH-401`). The desktop client starts the supervisor over SSH from
`<install>/current`; it does not start at boot. The supervisor launches
`current/bin/pf aihub --data-dir <state>/aihub/data --listen ${PF_AIHUB_LISTEN}`
(the variable comes from `<state>/host/aihub.env`, default the loopback
address at `aihubPort`) and `current/runtime/bin/node
current/station/station.mjs`, with only `HOME` and the service's env file
in the environment; AIHub adds `PF_AIHUB_BUILTIN=1`, station runs with
`umask 0022` and nofile 65536 and AIHub with `umask 0077`. Stop sends
SIGTERM, then SIGKILL after 95 s for station and 20 s for AIHub. A step
process left behind by a station crash (it runs in its own session) is not
ended by the supervisor.

The supervisor keeps its files under `<state>/host/` (owned by the install
account, directory `0700`, files `0600`):

| File | Contract |
| --- | --- |
| `supervisor.json` | Written atomically (tmp + rename): `v: 1`, `pid`, `bootId`, `pidStart`, `startedAt`, `version` (the legal release `current` pointed at when the supervisor started) and `services` (`{}` or per-service `{pid, pidStart, startedAt}` for `aihub` and `station`). Liveness reuses the host operation owner check: the supervisor's `pid` + `pidStart` + the current `bootId`, and each service's `pid` + `pidStart` + the record's `bootId`. Left in place if the supervisor is killed. |
| `supervisor.lock` | Non-blocking exclusive `flock` held on one descriptor for the supervisor's whole life; a second `supervise` that cannot take it exits 0 without writing `supervisor.json`, touching services or writing a start marker. |
| `hold` | Present: the supervisor stops station and AIHub (dependents first) and starts nothing new; removed: it starts them again from the `current` at that moment. `start-host` never creates or removes `hold`; there is no restart control file. |
| `logs/supervisor.log`, `logs/station.log`, `logs/aihub.log` | `0600`, rotated at 10 MiB with one `.1` file. `station.log` and `aihub.log` receive `--- polyforge start <ISO> ---` before every (re)launch; a start issue is the last station issue line after the last marker. `supervisor.log` carries the supervisor's own output. |

Whether the station serves plain HTTP on loopback or HTTPS on every
interface is decided by its own certificate pair under the state
directory, `<state>/host/tls/server.crt` with `server.key`: both files
present and it binds every interface and answers `https://` on the loopback
pair too; neither present and it stays on plain `http://` on the loopback
interface. Exactly one of the two files is a broken setup the boot refuses
to guess. The install signs the pair with the host's `openssl` (the
preflight checks for it) for the external address, 800 days, no CA and no
chain; `hostop readdress` rewrites the origins — optionally signing a
fresh pair first, which replaces the old one only once signed — and
restarts the station. A readdress that fails is over, never stuck: run it
again. The station's readiness probes
follow the mode the files decide. On a Mac local host `host.json`'s
`tailscaleEnabled` (default on) says whether the app's supervisor runs its
built-in `tailscaled` for the phones; a Linux host runs no Tailscale node
at all (the bundle still ships the programs).

Native station reads the host login key from the first line of
`<state>/host/host-key`, not from an environment variable.
The existence of `<state>/host/host-op.json` starts the engine paused,
except a readdress's record, which holds back no work;
`pf resume --host` changes only the running engine. See the
[service README](../../apps/station/service.md) for readiness probes.

The service account's `HOME` is its default session directory, not a
boundary for registered workspaces. The filesystem root, `HOME` itself,
protected installation and state directories and the config and data trees
are not selectable. See the [workspace API](../../apps/station/service.md#workspaces).

For a fresh built-in AIHub, hostop reads `[hub.default]` in the installation
account's `~/.config/polyforge/config.toml` before `pf aihub init`. It writes
the numerical loopback `server`, `api_key` and `user_id` together using that
section's CAS before starting services. Recreating the store uses `user_id`
from the same section to retain the administrator. The key is not passed
in command arguments or printed. There is no automatic import of an old store.

## `.polyforge/verify-scope.conf` — the verification bar

The planner reads `.polyforge/verify-scope.conf` relative to each project
root. A nested root can declare its own checks. The file is line-oriented;
see [Verification tiers](../contributing.md#verification-tiers) and
[Carries](../contributing.md#carries--declaring-what-an-e2e-suite-covers).
`pf step plan` reports commands and diagnostics; the step runs each command
with `pf step run`. A declaration alone is not evidence of execution.

| Key | Value | Meaning |
|---|---|---|
| `stack` | `go`, `npm`, `python`, `rust` or `none` | Pins the analyzer (the first valid pin wins); it also resolves a repository holding two or more supported manifests. `none` pins no analyzer: always the full tier, the conf's commands only. |
| `go_harness` | path | The Go acceptance harness that owns its directory; the scoped selection runs it for the tests that reference a changed path. |
| `fast_gate` | command | Repeatable, ordered: an anonymous fast-phase command, named `fast-<i>` (the i-th `fast_gate` line). |
| `full_command` | command | Repeatable, ordered: an anonymous full-phase command, named `full-<i>`. |
| `group` | `<name>\|<full-N\|command>` | Bind a full-phase command to a named group. Scheduling metadata does not change the evidence owed. |
| `full_parallel` | positive integer | Requested parallelism for declared groups; use 1 for serial execution. |
| `check` | `<name>\|<fast\|full>\|<command>` | Repeatable: a named command of that phase, in file order among the phase's lines. |
| `check_requires_env` | `<name>\|VAR[,VAR]` | Declares environment variables for the named command; echoed on the named command in the plan as `requiresEnv`, not evaluated by the planner. |
| `check_requires_cmd` | `<name>\|bin[,bin]` | Declares executables for the named command; echoed on the named command in the plan as `requiresCmd`, not evaluated by the planner. |
| `check_capability` | `<name>\|<capability>[,<capability>…]` | Binds a `release_check` to the host capabilities it needs, declared in the repository root's `.polyforge/capabilities.json` (`pf-capabilities/1`). Only `release_check` names are accepted; a line for another check, an undeclared capability, a missing or invalid capabilities file, or a second line for the same check is diagnosed as `invalid declaration: check_capability` and fails the conf closed. Only selected release checks are probed: each capability's check runs in the repository root with the host capability allowlist and timeout. A check missing any capability is left out of `commands` and listed in `deferred` as `{name, repo, missing}` (always present, empty when none); a check whose capabilities are met still turns red when it fails. The full tier lists no release checks and has an empty `deferred`. |
| `check_timeout` | `<name>\|<duration>` | Timeout declared for one named command. |
| `audit_prod_level` | `moderate` or `low` | The one key that reaches the engine-appended dependency-audit gate, and it only tightens (polyforge#113): the npm production threshold drops from the default high to the declared level — the audit command gains `--npm-prod-level <level>` after its surfaces, and every npm surface runs a second, production-only audit whose findings at the level or above are findings, while dev dependencies stay at high. An empty value or one that does not tighten (`high`, `critical`, anything else) is diagnosed and ignored, and the first valid declaration wins (a second one is diagnosed and ignored); an engine that predates the key diagnoses it as unknown — the command is then byte-identical and the older gate judges at high. Not echoed in the JSON report; hashed into the gate id, because it moves the full plan's audit command. |
| `report` | `<name>\|junit\|<path>` | Repository convention for a check report. |
| `rerun` | `<name>\|<template>` | Repository convention for rerunning a check. |
| `heavy` | `<name>` | Mark a named command heavy; run it with `pf step run --heavy`. |
| `exclusive` | `<name>` | Mark a named command, such as a whole gate, to run alone on the host; the plan carries `exclusive: true`, and it runs with `pf step run --exclusive`. |
| `host` | `<name>` | Run the named command on the host in the repository checkout instead of wrapping it in the verification container; a plan with no container command adds no image build. |
| `host_requires` | `<name>\|<probe>\|<hint>` | Repeatable: a host prerequisite of the repository's commands — a declaration only, bound to no command, changing no tier or lane selection (a command missing it still fails). Split at the first two `\|`: `<name>` has the `check` name shape, `<probe>` is a bash command that exits 0 when the host has the prerequisite (it cannot contain `\|`), `<hint>` is the rest of the line, kept verbatim — the install instruction. Fewer fields, a bad name, a blank probe or hint, or a probe beginning with `$(` or a backtick is diagnosed and dropped; the first one per name wins. Echoed as `host_requires: [{name, probe, hint}]` (file order), only when one is accepted. |
| `forced_full` | glob | Repeatable: a changed path matching it forces the full tier — except on the light tier (`--tier light`, the develop lane's verification), where it forces nothing. |
| `module_root` | path | Repeatable: the Go spanning roots (a diff spanning two forces the full tier, except on the light tier). |
| `exclude` | glob | Repeatable: a path the full-tier triggers ignore; a matching file is never a carries suite, and a changed matching path never forces full. The automatic scoped tests leave out a matching Go package or Python test file too; the full commands still run it. |
| `test_glob` | glob | Repeatable: a test-file pattern of the repository (echoed in the JSON report; the verification bar and the develop lane's build settle classify test files with it, the settle reading the conf at the change's base). |
| `not_runnable_rule` | `<toolchain>\|<rule>\|<pattern>` | Repository convention for classifying an unavailable test prerequisite. |
| `base_setup` | command | Ordered setup commands for checking a baseline. |
| `runner` | `complete` | Declares that the conf's commands are the complete bar (echoed). |
| `e2e_runner` | command | The command that runs the carries-selected suites: the engine appends them to it, repository-relative and in stable order, as one scoped command (`e2e_runner=npm run test:e2e:all --`). In the light tier, when `e2e_start_threshold` is declared and the selected suite count is strictly greater than it, the engine prefixes this command with the declared `e2e_start_prefix=`; otherwise the command remains unprefixed and uses the runner's default mode. The file it runs — through the npm script when the value is `npm run <script> …` — is a runner, never a suite; it is not exempt from coverage: a change to it that no `carries:` declaration (or `e2e_map=` glob) covers forces the full tier like any other uncovered path. Without the key each suite gets the analyzer's default command (`node <suite>`, `pytest <suite>`, `cargo test --test <name>`). Echoed as `e2e_runner` (`null` when undeclared). |
| `e2e_start_threshold` | positive integer | Optional light-tier threshold for an `e2e_runner=` command. A selected suite count strictly greater than this value puts the declared `e2e_start_prefix=` before the runner; a count at or below it keeps the existing command. It has no effect without `e2e_runner=` or outside `--tier light`. An empty, zero, non-numeric or repeated declaration is diagnosed and ignored; older engines diagnose it as an unknown key and ignore it. |
| `e2e_start_prefix` | command prefix | The light-tier prefix a selection that strictly exceeds `e2e_start_threshold` gets before the `e2e_runner=` command — the value is used verbatim (`e2e_start_prefix=E2E_SERVER_MODE=start`), so the engine names no repository's own environment variable. Without the key an exceeded threshold adds no prefix. An empty value, one beginning with `$(` or a backtick (a lint diagnostic), or a repeated declaration is diagnosed and ignored; older engines diagnose the key as unknown and ignore it. Not echoed in the JSON report. |
| `suite_glob` | glob | Repeatable: replaces the analyzer's suite discovery for the repository (the undeclared-suite and selection rules then apply to the files it matches). Echoed as `suite_glob`. |
| `e2e_map` | `<glob>=<suite>` | Repeatable: declares `<glob>` as the coverage of the repository-relative `<suite>`, replacing that suite's `carries:` header outright (not merged); several lines for one suite union. A `<suite>` that is not a discovered suite forces the full tier. Echoed as `e2e_map`. |
| `smoke_suite` | suite path | Repeatable: a repository-relative suite the full-tier e2e selection always runs. Declaring at least one is the repository's opt-in: full-tier verification (`--tier full`) of a non-empty diff then runs the fast gates plus the carries-selected suites union the smoke suites (only the smoke suites for a documentation-only diff), lists an uncovered non-documentation path instead of forcing the full tail, and runs the full tail on a forced-full match, a change to this conf or a structural diagnostic ([contributing's Carries](../contributing.md#carries--declaring-what-an-e2e-suite-covers)). The full-phase commands stay the carried full bar delivery re-runs. The scoped tier ignores the key. Echoed as `smoke_suite`; the selection as `e2e_selection`. |
| `scoped_command` | `<glob>[,<glob>…]\|<command>` | Repeatable: one conditional command of the scoped selection (polyforge#111). A changed path an `exclude=` match has not removed that matches one of its globs adds `<command>` to the scoped tier's report — once per declaration, in file order, after the analyzer's own scoped commands, reported as a scoped command of source `conf` (the light tier included); a nested engine root reads its own conf's lines, paths relative to itself. This is a scoped check, not an addition to the full tail. The value splits on its first `\|` (the command may carry more); a value without one, an empty glob or an empty command is diagnosed, naming the line, and fails the conf closed. The command is a bash command value like any other. Not echoed in the JSON report beyond the matched commands themselves. |
| `release_check` | `<name>\|<glob>[,<glob>…]\|<command>` | Repeatable: a check the repository otherwise runs only for a release, registered by the paths that reach it. A changed path an `exclude=` match has not removed that matches one of its globs adds `<command>` to a scoped report (the light tier included) once, named `<name>`, phase `scoped`, source `release`, after the `scoped_command` lines; This is a scoped check; the release kit also checks its declared inputs. `<name>` has the `check` name shape and no conf command shares it, so `check_requires_env`, `check_requires_cmd` and `check_timeout` bind to it. It runs on the host in the repository checkout, not wrapped in the verification container; a plan with no container command adds no image build. `check_capability` binds it to host capabilities: the planner probes the selected checks' capabilities, leaves a check missing any out of `commands`, and lists it in `deferred` (`{name, repo, missing}`) instead of marking it red; a check whose capabilities are met runs and is red when it fails. A malformed or repeated declaration is diagnosed, naming the line, and fails the conf closed. |
| `env_umask` | octal umask | Repository convention for the verification environment. |
| `env_tool` | `<name>[ <name>…]` | Tool name to record when comparing environments. |
| `component` | `<name>\|<path>[,<path>…]` | Named component and repository paths; a ticket's `组件：` line takes its names from here. |
| `epic_components` | positive integer | Component threshold; the plan review does not read it. The owner-confirmed split's filing steps are the routing skill's file verb's. |
| `epic_units` | positive integer | Unit-count threshold; not an automatic split. |
| `epic_files` | positive integer | File-count threshold; not an automatic split. |
| `handoff_rule` | `<family>\|<name>\|<scope>\|<regex>` | Repository review convention. This is not a format 1 handoff validator. |
| `handoff_rule_off` | rule name | Repeatable: drops a default gate rule by its name (each named in the gate's hits). Adding one is itself a relaxed gate. |
| `relax_path` | glob | Repeatable: every line a change adds to a matching file (an allowlist, an exemption list) is a relaxed gate. |
| `golden_path` | glob | Repeatable: a golden file; one a change modifies must be named by a row of the build's behavior-change table (`artifacts/build/reconcile.json`). |
| `handoff_exempt` | glob | Repeatable: no added-line rule of the gate (no lint, no relaxed-gate pattern) applies to a matching file — for the gate's own test fixtures, which spell what it refuses. Adding one is itself a relaxed gate. |
| `handoff_check` | `<name>\|<command>` | Repeatable: a project check the gate runs in the repository with `sh -c`, `PF_CHANGE_BASE` naming the change's base commit; any exit but 0 is a hit naming the check and its last output lines. Removing one is itself a relaxed gate. |

For each `component`, `epic_components`, `epic_units` or `epic_files`
declaration, the verification planner accepts the line without the unknown-key diagnostic.
These keys do not select verification commands.

A custom key named by a lane's `fits.conf_paths` (for example `docs_path`)
still works for lane selection, but the verification planner reports
`conf ignores unknown key <key>` for it and continues with the remaining
declarations.

Repository conventions for component grouping, base setup and review do not
add steps or transition rules to the format 1 header. A component match uses
the longest prefix; on ties the first declaration wins. A nested engine root
counts as a unit (each nest at its outermost); otherwise group by first-level
directory, root files forming one component. Ignore testdata, node_modules or
vendor. Documentation is listed but never counted for size. The historical
thresholds 3 / 8 / 30 do not trigger an automatic epic split.

## `.polyforge/audit-exemptions.conf` — dependency-audit exemptions

The per-repository exemption ledger of the dependency-audit gate
(`tools/audit-deps`), committed in the repository and read from its root — the
top of the git work tree — on every full-tier run, a nested engine root's
included (its audit command names the file as `--ledger`, relative to that
root); its path is fixed (no key selects another file, and a file of that
name under a nested root is never read). An absent file exempts nothing.
The planner appends the audit only in a repository that carries
`tools/audit-deps` at its root.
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

`pf run sync` brings the target into the ticket branch before verification.
The station can combine append-only changes or report a regeneration command
for the conflict session. Resolve other conflicts in the session and call
`pf run sync <wi> --continue`. A moved base requires fresh verification.

```
append_only=docs/upgrade.md
regen=<glob>|<command>
```

- `append_only=<path>` — when both sides appended past their merge base,
  the resolution is the default
  branch's file followed by the branch's appended bytes (the sections land
  in merge order); a side that rewrote a byte of the base is a real
  conflict.
- `regen=<glob>|<command>` — regenerate the matching output in the step
  shell, record the command and inspect the result before continuing.

## `.polyforge/landings.conf` — work item numbers in landing subjects

A landing is a commit on a target branch's first-parent chain (a merge
commit or a commit made on the branch directly). One judgement,
`pf run landings`, says whose each one is,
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
landed. Without the file nothing is deleted: the merge step
records the branch as kept in its result.

| Key | Value |
|---|---|
| `delete=` | `true`: the merge step deletes the work item's ticket branch once it landed (compare-and-set on the landed head, only when that head is in the target branch; a refused or failed deletion is recorded in the result and never fails the step); `false` (the default): keep it |

`#` lines and blank lines are ignored; any other line fails the read for
that repository (nothing of it is deleted, the error is in the merge
step's result).
Being on the branch it is read from, the setting changes the way any
change there does, by a landing a maintainer lets through.

## `.polyforge/butler.conf` — the lanes a filing rule files ready

Read by the host when a filing rule of the project (`butler.file`) is due,
from the working tree of every clone of the project under the workspace's
`.repo/`. A rule on a listed lane files its work item `ready` with no person's
approval; a rule on any other lane files nothing and the host logs why. No
ticket butler files a ready work item, on any lane.

| Key | Value |
|---|---|
| `ready_lanes=` | comma-separated lane names; several lines and several repositories add up. Nothing declared: no rule files anything |

`#` lines and blank lines are ignored, and so is any other key. The check
is a guard against slips, not a boundary: AIHub files a
`butler` create `ready` on any lane.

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

`pf doctor` checks declarations without executing them. Resolve invalid
fields and remove secret literals from tracked declarations. Keep private
values on the host.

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

*Where* and the *keys* of a declared environment live beside `config.toml`,
in its directory's `envs/` (`~/.config/polyforge/envs/` by default), one
pair of files per project and environment: `<project>.<env>.vars` (the
values of the declared `vars`) and `<project>.<env>.credentials` (the
values of the declared `credentials`). Each is a JSON object of
`NAME → value`, mode `0600`, owned by the user the station runs as;
a file another user could read (any group or other bit) or another
user's is refused, never read, and a deploy needing it does not run. They
are written only by `pf ops envs set <env> NAME=VALUE` and `pf ops envs
credential set <env> NAME` (the value from stdin, a no-echo prompt on a
terminal) — not by hand or through the settings editor — and never leave the host: not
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
