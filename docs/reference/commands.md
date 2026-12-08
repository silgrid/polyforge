# Commands — the `pf` command reference

The index of the `pf` CLI's verbs and the pointers to the surfaces that
own each command's exact shapes. This page restates no flag table: the
authorities are `pf help` (the registry), `pf help <verb>` (one verb's
usage) and the routing skill's fragments
([`skills/polyforge/verbs/`](../../skills/polyforge/verbs/) — each verb's
success and failure shapes). The concepts behind the verbs (data plane
vs execution plane, work item, claim) are defined on the
[concepts page](../concepts.md).

## The invocation shape

```
pf [--json] [--config PATH] [--server URL] [--api-key KEY] [--socket PATH]
[--user ID] [--profile NAME] <verb> ...
```

Global flags come before the verb; `pf --version` prints the build
version (`pf --json version` adds the protocol `capabilities` list:
`cells-v1`, `config-host-cell-v1` — local, answerable with the station
down; a build stamped with its source commit — the development builds,
polyforge#136 — adds `commit`, the source commit the build was cut from, as
one more field of the same machine line, omitted on a release build whose
tag already names the commit; and `contract: {min, max}`, the workflow
contracts the build loads — `max` the one it implements, `min` the oldest
its adapters read).

**`pf` and the station (dev.29, polyforge#286).** `pf` is the command line
only: a single-file program the host's Node runs. Everything that executes —
claims, step dispatches, task agents, the Cells — runs in the host's
station, the one resident process the workstation launcher keeps alive;
`pf` talks to it over the local socket (`daemon.sock`, `PF_DAEMON_SOCKET`).
The socket's name, the `DAEMON-*` error codes and the `[daemon]` config
table keep dev.28's name for that engine, and so does this page when it
says "the daemon". There is no verb to start, stop or supervise it.

**Profile resolution.** One station (the Host) serves several Cells, one
per AIHub identity domain ([config: Host and
Cells](config.md#host-and-cells--clitoml-and-cli-profiletoml)). Every
Cell-scoped command resolves its Cell deterministically, first hit wins:
`--profile NAME` → `PF_PROFILE` → the cwd: the Cells whose effective mapped
workspace is the cwd or one of its ancestors (the Host's `GET /profiles`
index — each row a profile, a workspace and the `projects` the Cell maps
there —, symlinks resolved; none falls through) →
`default`. One directory may be a workspace of several Cells, each with
its own projects ([config: the repo
mapping](config.md#workspacepath--the-repo-mapping)); there the project
the command names picks the Cell — the one mapping that project in this
directory, else the one candidate mapping it in any workspace. The
project comes from `--project` (`file create`, `recall`, `remember`,
`queue`), from a work-item reference
`<project>#<seq>` or `<project>-<seq>` (`submit`, `answer`, `pause`,
`resume`, `wrap`, `cancel`, `file show|edit|comment|dep|analysis`,
`watch <wi> --once` and `--transcript`, `override`, `params`), from
`file create`'s inferred project, and for `config get|set|unset` from a
`steps.<project>.…` or `memory_policy.<project>.…` key; a bare `wi_…` id
names none. Without a usable project the command is refused locally
(exit 1, nothing sent):
`pf: DAEMON-400: the working directory /ws is a workspace of 2 Cells (Cell alpha maps project(s) a1, a2 in /ws; Cell beta maps project(s) b1 in /ws) and this command names no project, so the command's Cell is ambiguous and nothing was sent — name the project with --project <project> or the work item as <project>#<seq>, or name the Cell with --profile <name>`
(a project that picks none reads
`… and project "x" picks none of them, so …`). A few verbs answer over
every candidate Cell there instead: `queue` without `--project`,
`msg contacts` and `task list` (a leading CELL column, `cell` on each
`--json` row), `workflows --cwd` (the union of the projects plus
`project_cells`) and `workflows validate` (the
directory's one lane set, `cells` in its `--json` report). The
management verbs (`users`, `api-keys`, `machines`, `projects`, `backup`,
`memory show|redact`, `task show|cancel`) and `queue --readable` need
`--profile` there;
the Host-level verbs (`ops status|drain`, `doctor`) are unaffected. A
program that runs `pf` by argv passes `--profile` or `--project` / a slug
and never relies on the cwd in such a directory. No prompt, skill or
model ever infers a profile. The Host's
effective index is the only source of the cwd step — no file on disk is
consulted, so a removed or edited `cli-<profile>.toml` never demotes a
command to `default` or another Cell. When that index cannot be read, a
business command fails `DAEMON-410` naming the effective workspace index
(nothing is sent; start the station — the workstation launcher runs it —
or name the Cell with `--profile`). `pf config` alone falls back to the
on-disk files when no Host answers (source `disk`); business never routes
from them. The CLI stamps the resolved Cell as the `X-PF-Profile`
header on every Cell-scoped daemon request; an unknown profile fails
explicitly and nothing is sent to any other Cell: `pf: DAEMON-404: unknown
profile "<p>": no Cell is configured under that name — expected
<config dir>/cli-<p>.toml (add the Cell in the host page's 设置 › AIHub,
which writes that file)`. Inside a step or task the CLI sends no header and
refuses `--profile` (`DAEMON-403`): the station routes an agent to the
Cell that owns its work item or task, by the agent's token. `pf help`
prints the registry; `pf help <verb>` one verb's usage
line; `pf help extensions` the one-line index of the
[extension points](../extending.md). Exit codes: 0 success; 1
client-class (4xx, transport, local validation, and a sub-action's
flag/argument mistake); 2 server-class (5xx), an unknown verb, or a flag
error caught by the global / verb-level flag parse.

**Data plane through the station.** Every AIHub business verb — `file`,
`queue`, `cancel`, `recall`, `remember`, `memory`, `msg`, `users`,
`api-keys`, `machines`, `projects`, `backup`, and the aihub reads other verbs
make — goes to the local station, which forwards it through the resolved
Cell's effective connection (`ANY /aihub/{path...}`); the CLI holds no Hub
credential path and never dials a Hub. With the station down such a verb
fails explicitly (`DAEMON-410`, nothing sent); an unreachable Cell Hub is
`DAEMON-503` naming the Cell. `--server` and `--api-key` are refused on
every verb with the Cell-configuration route named, and so are `PF_SERVER`
and `PF_API_KEY` on every verb but the local repair verbs (`config`,
`doctor`, `init`, `version`): those run to their normal result under an
inherited variable, print one stderr line naming it (never its value) and
never dial it. Local commands — `pf config`, `pf init`,
`pf doctor` (its Hub-dependent checks are skipped), `pf version` — keep
working with the station down.

**`--project` on a bound and an unbound Cell.** On a Cell whose file maps
a workspace, the placement verbs (`file create`, `recall`, `remember`)
refuse locally a `--project` that Cell's mapping does not list
(`<verb>: project "<p>" is not mapped …; mapped here: …`, exit 1, nothing
sent). On an unbound Cell (no `[workspace]` section, polyforge#286) they
send any `--project` they are given — AIHub decides membership, and its
refusal (`CORE-404`, `MEM-403`, …) is shown as-is. Without `--project`,
an unbound Cell refuses them and `queue` locally, exit 1, nothing sent:
`<verb>: --project is required — this Cell is unbound (no [workspace]
mapping is configured in <file>), so no project is implied: pass
--project P (AIHub decides whether you may use it), or bind a workspace
with pf config set '[workspace."<path>"]' projects=...`.

**Work references across Cells.** A follow-up on one work item (`pf
answer <wi>`, `pf watch <wi> --once`) resolves its Cell like every
Cell-scoped command: `--profile`, else `PF_PROFILE`, else the cwd's mapped
Cell, else `default` — in a directory several Cells map, the Cell mapping
the reference's project (`<project>#<seq>`; a `wi_…` id there is refused
`DAEMON-400`). What needs the owner across every Cell is `pf ops status`
(each job row names its `profile`)
followed by `pf watch <wi> --once` on the one at hand; dev.29 removed the
Host-wide decision feed (cut-list D1).

**Host-scope commands.** `pf ops status`, `pf ops max` and `pf ops auto`
address the Host aggregate (the Host ceiling, every Cell's jobs and one
block per Cell; the aggregate's `tasks` counts — running, completed and the
terminal states — sum every Cell with a running engine, so the Tasks badge
and re-read trigger cover all of them); `PF_PROFILE` and the cwd never change their scope — only
an explicit `--profile NAME` targets one Cell. `pf ops drain --upgrade
[--force]` (polyforge#160) is always Host-level: it sets the Host-wide
upgrade drain — new work is refused on every Cell until the station
restarts — and takes no `--profile`; a settled `pf pause` (`pause_settled`
on its `pf ops status --json` row) does not keep the Host busy
(polyforge#286); a pause whose `session-end(paused)` failed settles when
`pf pause` is run again or at the next station restart, else drain with `--force`.

**`pf ops schedules`.** `pf ops schedules [list]` lists the routed Cell's
schedules ([schedule contract](schedule-contract.md)) — the Bundle's
built-in ones (`pull-ready`, whose switch stays `pf ops auto`,
`alerts-scan`, `branch-sweep` (below), `prep-cascade`, which moves a ready work item whose
dependency blocker failed or was canceled to needs_owner,
`integrate-trigger`, once per project: it files an
integration batch ready on a branch once enough landings came after the
branch's last batch, and is off on every host until `pf ops schedules
enable integrate-trigger` there — switched on, a branch no batch ever
covered gets one on its first look — `stall-watch`, once per project
under its lock: it returns to ready a running or wrapping work item whose
holding host has sent no heartbeat for 10 minutes — `stall-local`, which
resumes a work item this host parked because no model of its step was
usable, after a wait that grows with each automatic resume, and returns
to ready a job of this host whose step showed no sign of work past its
limit — and the release ones,
`release-ticket` and `release-gate` — see `pf file release` — and, once
per project, `followup-sweep`, which files one sweep ticket once the
follow-up ledger holds 50 unclaimed items, and `parent-wrap`, which
closes a planning ticket whose children all finished), each mapped workspace's own (`.polyforge/schedules/`) and
the schedules installed in its projects — each with its state (`active`,
`unconfirmed`: not built in and not yet confirmed on this host at its
current content, `disabled`, `invalid`), its project (`global` for a
global one), trigger and lock, and this host's last run.
`enable <name>` confirms a schedule's exact content on this host (only
then it runs; a changed file asks again) or switches a built-in one back
on; `disable <name>` takes the confirmation back or switches a built-in
one off; `run <name> [--project <p>]` runs an active one now and prints
the run's result: `fired` (with the work items it filed, and those an
earlier run had filed for the same idempotency key), `skipped` (the check
exited 1), `lock_busy` (another host holds the schedule's lock),
`limit_reached`, `check_error` or `action_error`. Every run is recorded on
this host (`<data-dir>/schedules/runs.jsonl`, the newest 2000 kept). The
schedule routes are the station's `GET /ops/schedules` and `POST
/ops/schedules/{enable,disable,run}` ([routes](uds-routes.md)); a step or
task agent reaches none of them.

**`branch-sweep`** (built in, every 30 minutes, one host per project at a
time under the project's schedule lock) looks at each project repository's
ticket branches — `polyforge/<project>-<seq>`, the delivery lanes' publish
name; no other branch — and judges each by its work item: **landed** (done,
and the branch's head is in the default branch) or **canceled** at least
`canceled_days` ago with no commit on it since. Every other one stays, with
its reason. What it does with the two is the repository's choice, read from
`.polyforge/branch-sweep.conf` on its default branch
([config.md](config.md)): without `delete=true` there it only lists them —
nothing is deleted; with it each is deleted compare-and-set on the judged
head (a push meanwhile refuses that one) and its work item gets a comment
naming the head (`git push origin <head>:refs/heads/<branch>` brings it
back). Each project's last result is `<data-dir>/branch-sweep/<project>.json`
on the host that swept it, and a line in the station log when it listed,
deleted or refused anything. `pf ops schedules disable branch-sweep` stops it
on a host.

**`pf ops envs`.** The environments the routed Cell's project declares
(`.polyforge/envs/<name>.json`, [config.md](config.md)) and this host's
values for them. `pf ops envs [list] [--project <p>]` lists each
declaration on the repositories' default branches with its kind, its
repository, each declared variable and credential as `set` or `MISSING`
(a value is never shown), a refused declaration's reasons, an
address-shaped literal's warning and this host's last deploy; `show
<env>` adds the deploy and health commands and the last run's log path.
`set <env> NAME=VALUE` sets a variable (`NAME=` removes it); `credential
set <env> NAME` sets a credential from stdin — a no-echo prompt on a
terminal, else all of stdin less one trailing newline; an empty value
removes it; a `NAME=VALUE` argument is refused — so it is in no argv or
shell history. `deploy <env> [--commit <c>] [--wi <wi>]` deploys a
`personal` environment on this host and waits for it: refused
`DAEMON-409` naming every missing variable and credential
(`env dev: missing credential DEPLOY_TOKEN (set with pf ops envs
credential set dev <NAME>, the value on stdin)`), for a `shared` or
`production` environment, for a refused declaration, or while the same
environment is deploying here; `DAEMON-404` when no repository declares
it at the commit (default: the default branch's head; a sha or a branch
name). It prints `ok`, `failed` (naming the step and its exit code) or
`timeout`, the log path and the redacted tail of the output, and exits 1
unless `ok`; `--wi` (the work item's project is used) appends the outcome
to its attrs `env_deploy`. A deploy cut by a station stop is
`interrupted` at the next start and is not run again. `--project` names
the project when the Cell maps several. The routes are the station's `GET
/ops/envs`, `GET /ops/envs/show` and `POST
/ops/envs/{set,credential,deploy}` ([routes](uds-routes.md)); a step or
task agent reaches none of them.

## The verb index

The groups and their verbs in `pf help`'s order, generated from the CLI's
command table (`go run ./tools/doclists` rewrites the block; a test fails
when it is stale):

<!-- generated by tools/doclists: verbs (do not edit by hand) -->
| `pf help` group | Verbs |
| --- | --- |
| Data-plane verbs (via the daemon to the Cell's aihub) | `file`, `queue`, `cancel`, `recall`, `remember`, `memory`, `fleet`, `feedback`, `msg` |
| Execution-plane verbs (local daemon UDS face) | `submit`, `answer`, `pause`, `resume`, `wrap`, `override`, `params`, `ops`, `watch`, `task`, `step` |
| Management face (M1–M5) | `whoami`, `users`, `api-keys`, `machines`, `projects`, `backup`, `cell`, `config`, `workflows` |
| Diagnostics | `doctor`, `version`, `init` |
| Process | `aihub` |
<!-- end generated -->

What each group's verbs cover:

| `pf help` group | Verbs |
| --- | --- |
| Data-plane verbs (via the daemon to the Cell's aihub) | `file` (`note list`, `note resolve` — the run notes, below), `queue`, `cancel`, `recall`, `remember`, `memory`, `fleet` (`live` — the fleet as AIHub sees it; `alerts`, `alerts config` — its alert records and settings, below), `feedback` (`preview`, `send`, `list` — a report to the harness maintainers' feedback intake, not the Cell's AIHub, below), `msg` (`send`, `list`, `members`, `group create`/`add`/`leave`/`delete`, `ack`, `show`, `contacts`) |
| Execution-plane verbs (local daemon UDS face) | `submit`, `watch` (snapshot, `--transcript` — a step agent's conversation, below —, `--artifact`), `answer` (your words to the current step's agent — a reply to its question, an interjection while it runs, or a message that wakes a parked work item; no question id), `pause`, `resume`, `wrap`, `override` (a work item's per-step overlay: the view; `--step` with `--models`, `--clear-models`, `--skip`, `--unskip`, `--param <name>=<value>` or `--clear-param <name>`, one per call — the model chain over every source (there is no capability tier, polyforge#316), the skip switch of a lane-declared skippable step, a step param the lane declares over its project and lane values; the parked (paused/blocked) ticket accepts model chains too, holding on this machine only — not published until this machine's resume or claim publishes the capsule chain; a work item in preparation has its params included, riding the reserved `step_params` attrs key until its claim, and its model chain riding this daemon's local pending override record; polyforge#270: a models overlay is accepted on a step that already ran or is running too — it takes effect on that step's next dispatch only (the finished round or live dispatch is unchanged, the view marks `model_effect_scope=next_dispatch`), while a step with no next dispatch and the skip/param actions keep their old refusals; a terminal ticket refuses), `params` (a work item's composed params read: every declared step param's final value and the layer it comes from — the per-ticket layer, the project's yaml or the lane default; a work item in preparation has its per-ticket layer is its `step_params` attrs key), `ops` (`status`, `auto`, `max`, `drain` — `drain --upgrade [--force]`, the Host-level upgrade drain: new submits and automatic claims are refused `DAEMON-409` (an analysis request waits queued) while running work goes on; an idle Host (settled pauses at most) answers and it is safe to upgrade, a busy one refuses until `--force`; the refusal ends with the station's restart —, and `end-session` — aihub-direct, admin/maintainer, or the holding machine's operator), `task` (`list`, `show`, `cancel` — the one-shot analysis tasks; `analysis-write`, a running analysis task's own write), `step` (inside a workflow step only: `handoff`, its one result-delivery path; `ask`, its question to the owner; `recall`, `memory show`, `remember`; `hub`, its aihub reads and pending writes; `note`, a run note of its own work item — below; outside a step only `note --wi`, a session claim's note — `pf submit --session`) |
| Management face (M1–M5) | `whoami` (the calling key's own user, below), `users` (`search`: the member picker, below), `api-keys`, `projects` (`members list`/`add`/`set-role`/`remove`, below), `machines` (`list`, `rekey`), `backup` (database snapshot, see below), `config` (the one `cli.toml` writer; the station applies each write at once — Cells themselves are added and removed in the host page's Settings › AIHub), `cell` (`list` only: the Host's Cell registry, read-only — below), `workflows` (the workflow face and, with `publish`/`clone`/`install`/`uninstall`/`delete`/`market`, the AIHub workflow registry — below) |
| Diagnostics | `doctor` (examines every Cell — the default Cell's full report, then one section per named Cell, each Cell-level read carrying its `X-PF-Profile`; `--prune-scratch` removes the stale scratch batches inside the fixed categories (`raw/` past 3 days, `tasks/` and `sessions/` past 14 days, whole run directories; entries outside the categories are only ever reported); `--prune-capsules` acts on the entries the `capsule retention` row calls reclaimable or retired — past the 14-day retention, holding no uncommitted or unpushed task-repo work: a done work item's capsule, live or set aside, is slimmed to `artifacts/` + `capsule.json`, and terminal work items' external git dirs, staged adopt chains (`pf submit --adopt-capsule`'s copy, left when no claim took it) and failed or canceled ones' set-aside scenes are removed — a commit counts as pushed when either the task clone's own or the mapped workspace's `.repo/<name>` clone's remote-tracking refs reach it; a capsule holding such work, and the work item's git dirs, are kept and named; `--prune-rebuildables` removes the rebuildable build products the `rebuildable artifacts` row counted — the directories a repository declares at its root (`.polyforge/capsule-gc.conf`, one `rebuild_dir=` line per repo-root-relative literal; read from the mapped workspace's `.repo/<name>` clone's committed default branch, the commit recorded in the report) from the `repos/*` task clones of terminal work items' capsules (done, failed or canceled, live or set aside) no daemon job holds, without waiting for the 14-day retention — only all-ignored directories with no tracked or untracked-not-ignored content and no nested repository, anchored to their clones, never touching `artifacts/`, `capsule.json`, the git directories, the local commits or the git status (a repository with unpushed commits loses its ignored build products and nothing else; a repository that declares nothing changes nothing; never while the daemon is down); its `disk watermark` row reports each mapped workspace's filesystem use and `capsules/` bytes and warns above 70% used; a directory several Cells map is judged once by the directory-level rows (layout, scratch, disk watermark, repo clones, host prerequisites), in the first Cell of the report that maps it, and the capsule rows count only each Cell's own capsules there; with `--json` a row may carry `items`, its parts one by one (`[{subject?, name, status, detail?, hint?}]`; the `host prerequisites` row one per probed declaration, the `daemon command path` row one per tool), absent when it has none, and the doctor additionally answers a top-level `cells` object — one entry per Cell of the disk set with the daemon's structured per-Cell harnesses facts (config roots, pi's step-agent auth.json as set/unset, claude's env-block keys as set/unset and its residual OAuth login as present/absent) and the Cell's execution-disabled reason, a probe_error naming why a Cell's daemon did not answer, values never appearing (polyforge#142, 85a2; the account page reads it)), `version` (the verb form of `pf --version`), `init` (a workspace's local layout; without `--profile`, `PF_PROFILE`, `--host` or `--config` it writes the default `[memory_policy]` block into every Cell file whose mapping carries the directory — `--json` adds `cells: [{profile, path, memory_policy}]`, one human line per Cell file; a directory no Cell maps keeps the routed Cell's file and its unmapped hint) |
| Process | `aihub` (run the aihub server, and its local store subcommands — `pf aihub init` the initialization entry, `pf aihub migrate` the embedded schema migrations, `pf aihub snapshot` and `pf aihub restore`, `pf aihub check` the quick integrity check, below; `pf aihub …` is handed whole to the Go AIHub binary beside `pf` in the Bundle, `station/aihub/aihub`, before any CLI dispatch — this verb serves `pf help aihub` only) |

## `pf submit` — the prechecks; `pf queue` — the interaction marks

An execution ticket (one with a bundle) on a lane that requires acceptance
(the lane's `workflow.yaml` key `acceptance`, default `required`; the shipped
`integrate` and `release` lanes declare `none`) passes two CLI prechecks
before the local daemon is contacted — each with its own bypass flag, each
refusing with exit 1 and nothing claimed:

- **the acceptance check** — at least one criterion (a top-level list item)
  under `## Acceptance` or `## 验收`; `pf submit <id> --allow-no-acceptance`
  submits the ticket anyway.
- **the analysis check (polyforge#27)** — a `## 分析` (or `## Analysis`)
  section with content; a dated 「免分析」 the session writes on the owner's
  explicit skip counts as content; `pf submit <id> --allow-no-analysis`
  submits the ticket anyway. The check never judges what the section says.
  A ticket that already made release progress — its event history carries
  a session lifecycle event or a resume — is past the check: the
  `pf ops end-session` takeover resubmits exactly such a ticket with a
  plain `pf submit`, which the check no longer blocks (polyforge#47).
- **the approval** — `pf submit <id> --approve` records a maintainer's
  approval of an AI-started ticket (source `ai`) on its move to ready,
  only when the owner has said so. Submit itself does not refuse an
  unapproved ticket: the preparation holds one in needs_owner until a
  maintainer approves it (`pf file analysis confirm --approve`, or the
  work item page).

The daemon's auto-pull skips a ticket either check would refuse: it stays
unclaimed, and `pf queue` marks it in the STATUS cell —
`ready (需要交互：缺验收)` (no acceptance criterion),
`ready (需要交互：未分析)` (no analysis section), and both marks when both
are missing. It also skips a ticket whose analysis the daemon's analysis
task wrote and the owner has not yet confirmed (the section still carries
the unconfirmed marker): `needs_owner (需要交互：分析待确认)`. The merged `--json`
document (`pf queue` without `--project`) carries
`"acceptance_missing": true`, `"analysis_missing": true` and
`"analysis_unconfirmed": true` on such items (absent on every other); the
`--project` `--json` body is the server's raw answer and carries none.
In a directory several Cells map, `pf queue` without `--project` (and
without `--profile`) lists every candidate Cell's merged queue, each
through its own connection: the header reads
`N work item(s) across Cells alpha, beta`, a leading CELL column names
each row's Cell, every `--json` item carries `cell`, and a Cell's failed
read fails the verb naming the Cell.

**The analysis mechanism (polyforge#72).** `pf file create` of an execution
ticket on a lane that requires acceptance, whose content has no `## 分析`
section, asks this machine's daemon (`POST /analysis/enqueue`) to schedule
one analysis task — after registering the ticket's analysis round at the
AIHub (below: a ticket another machine is analyzing is not scheduled): the
output names the task id, says 分析已排队 (the task lane
is full, or older requests still wait — the request is persisted, survives
a daemon restart, and dispatches in enqueue order; an analysis a daemon stop
interrupted is re-queued at most twice, one the owner ended with
`pf task cancel` is not, and an entry whose ticket the daemon can no longer
read is dropped), or says 未安排分析 with the
reason (no daemon reachable, or the daemon refused) — the ticket is filed
either way. Only `pf file create` asks: a ticket a workflow step files
(`pf step hub file`) gets no automatic analysis. A content that already carries its
`## 分析` (a session's report, or a dated 「免分析」 waiver) is decided at create
instead (`POST /analysis/enqueue` answers `{"state":"decided","outcome":…}`; the create
says 票里已有分析，主机判定：…). The analysis task follows the 9-item report format and writes
its draft with `pf task analysis-write`
(`pf task analysis-write --content <text|@file|->`), which replaces only
the analyzed ticket's `## 分析` section (a compare-and-swap on the ticket's
`updated_at`, retried on a concurrent edit) and marks it unconfirmed; it is
the one write a task may make. A draft with a line that would end the section (one that,
trimmed, starts with `# ` or `## ` — a code-block comment included) is
refused `DAEMON-400` and the ticket is unchanged: items use `###` headings. A task carries its idle and tool windows like
a step: a silent or stuck candidate is killed and the next candidate model
starts from the ticket as it stands; a stopped analysis leaves a comment
naming the cause and the last item written. A finished analysis task that
left the draft ticket with no report item runs once more under the same
round; a second such run sends the ticket to needs_owner, its comment
naming the two empty runs and the last run's final words. Before the
decision the daemon writes the facts the report states — item 1's
`组件：` names (`<repo>:<component>`) and its `底层：是|否` line — into the
ticket's reserved attrs `components` and `foundational`
(`PUT /work-items/{id}/analysis-facts`, on the round's machine-signed
client); a report without both lines writes neither, and the daemon
logs why. Before each candidate's run the daemon clones every repository
of the ticket from the workspace's `.repo/<repo>` into the task's
`scratch/tasks/<task id>/head/<repo>` (`git clone --shared`, detached at
the clone's `origin/<default branch>`, else its HEAD) and names the clones
in the prompt: the analysis reads the code a change would start from,
whatever branch the workspace clone is on; a repository that cannot be
cloned is logged and left out. The report's item 4 compares the ticket,
one by one, with the work items `pf task queue` lists and ends with one
line `依赖：after #N[, after #M]` (or `依赖：无`); when the ticket is made
ready — by the daemon's decision or by `pf file analysis confirm` — each
`after #N` becomes the edge "#N blocks this ticket", written before the
ready move so the claim waits for it (an existing edge is no change; the
daemon logs a refused edge and decides on, while `confirm` stops with the
refusal and writes nothing more). A finished analysis task is
decided by the daemon, mechanically from the report (items 1, 2, 7, 8 and 9):
questions that name a trigger (与已有裁定冲突、改变产品行为、删除数据或对外写入、
凭据或权限、验收写不清), an acceptance criterion with no command and observable
result, a malformed report, a failed or canceled blocker,
`confirm_plan: true`, an AI-started ticket (source `ai`) no maintainer
approved, a bound lane whose `fits` (`workflow.yaml`) the expected paths
(item 1's `涉及路径：<repo>:<path>` lines) or file count break, or a
ticket filed without a lane (its suggestion to confirm) → draft → needs_owner, the marker kept, the questions in one
comment; a change of more than 20 files or 3+ components → an independent
plan review task over the same analysis round, which writes the ticket's
`## 方案审查` section (`结论：通过|改后通过|退回`) through the same
`pf task analysis-write`; not passed → an update round and a second review,
then needs_owner; else → draft → ready with the marker stripped, in one
write fenced by the round. `pf file analysis confirm`
(`pf file analysis confirm <id> [--approve] [--bundle <lane>]`) strips the marker, writes each question's
recommendation into `## 已定` and moves needs_owner → ready — on a
ticket filed with `--suggest-lane` it binds the lane the analysis
suggests, or the `--bundle` named, in that same write (one with neither
is refused, nothing written). A draft is refused too: its analysis is
still running or not decided, and the analysis task's writes never move
the ticket — only the decision after the task ends does;
`pf file analysis answer <id> --content <text|@file|-> [--approve] [--bundle <lane>]` writes
the answers into `## 已定`, moves needs_owner → draft and asks the daemon
for an update round (`POST /analysis/redo` with `"mode":"update"`: the
draft is revised in place, nothing archived). On an AI-started ticket both
refuse without `--approve` (a maintainer's approval, recorded by the
AIHub); `pf submit --approve` records it on the submit's own move. Only
a ticket's reporter, a project maintainer or an admin moves it on from
needs_owner: the AIHub's `CORE-403` is reported as such, and a ticket
another write moved first (`CORE-409 STATUS_CHANGED`) as moved on
meanwhile, nothing written either way. The prompt the task runs on carries the component
division of the ticket's repositories: the daemon runs
`workflows/_shared/scripts/components.py` (the shared scripts of its
lane checkout) over the repositories the ticket will clone — its frozen
repo_inventory, else the project's every repository — at the mapped
workspace's `.repo/<name>` clones, bounded, and attaches the tool's
line report between the template and the ticket — item 1 counts the
components by it; a missing clone, a failing or stuck run answers one
fallback line and the dispatch proceeds, the components then counted by
top-level module.

**Re-scheduling a stale analysis (polyforge#233).** `pf file analysis redo <id>`
re-schedules the pre-submit analysis of an execution ticket in preparation or parked
on an acceptance lane — for an analysis in the old format, written against a
stale base, or after a materially changed scope. The daemon first copies the
active `## 分析` section verbatim (its heading included) into the ticket's
`## 历次分析` area, appended after the active section, and prefixes the
active section with a pending redo marker in the same content CAS; the
request is persisted before that CAS, so a restart continues the same round.
The scheduled analysis task runs the same prompt a create-time analysis
runs, writes through the existing narrow path, and the ticket is decided
again when it finishes (an earlier `## 方案审查` is dropped with the redo).
A running,
paused or terminal ticket, one with a local execution job, a running
analysis task or a pending analysis request is refused with the reason and
the ticket unchanged; a confirm before the task writes abandons that round,
and the task's later write is still refused.

**One analysis round per ticket across machines (polyforge#246).** Every
machine sharing one AIHub sees the same rounds: a ticket has at most one
analysis round at a time, held at the AIHub as the ticket's `analysis` lease
(the request id is the round id — the redo request id, or `ana_…` for a
create-time analysis). A redo and a create-time analysis register the round
before anything is queued, spawned or written; a ticket another machine's
round holds is refused `DAEMON-409` naming it — `analysis round <round> of
<ticket> is held by machine <machine> until <time>` — the redo leaving the
ticket unchanged and the create saying 未安排分析 with that reason. The daemon
renews its round every 60 s while the ticket has a request queued, a redo
being prepared or an analysis task running there, and releases it when none
remains (a task that ends, a request dropped); a round whose machine stops
renewing it — the machine crashed or lost the AIHub — lapses after 5 minutes
on the AIHub's clock and the next redo registers. The redo marker and every
`pf task analysis-write` carry the round as the write's fence: a round that
lapsed, was released or another machine took over is refused (the task's
write answers `DAEMON-409`, the ticket byte-identical, never retried). A
restarted daemon releases the rounds it can no longer renew and registers a
replayed request again (one another machine registered meanwhile is dropped,
logged). An AIHub that predates analysis rounds refuses the registration:
redo and the create-time analysis answer that the AIHub must be upgraded
first. So upgrade the AIHub before the machines; a machine still on the
previous release registers no round and its writes carry no fence, so the
guarantee holds once every machine runs this release.

A third mark is lane-independent (polyforge#77): a bundle-bound parent waits
for each child that is not done (aihub's `waiting_for` entries with
`via: "child"`, shown in WAITING-FOR as `<slug> (child, <status>)`), and a
parent waiting for a failed or canceled child — which never releases
it — has `<status> (需要交互：子票失败)` beside any other mark; the merged
`--json` document carries `"child_failed": true` on it. The way out is
detaching the child, `pf file edit <child> --parent ""` (a running child is
refused `CHILD_RUNNING`); a refused `pf submit` of such a parent names the
same command beside `pf file dep rm` for an edge.
A row whose dependency blocker (an entry without `via`) is parked, waiting
for a person, has `<status> (前置被搁置)`: nothing runs the blocker until
someone resumes it, so the row waits too; the merged `--json` document
carries `"blocker_parked": true`. It is only a mark — the row moves on by
itself once the blocker finishes.

### `pf submit --adopt-capsule` — continue an exported capsule chain

`pf submit <id> --adopt-capsule <chain.bundle> [--priority …] [--models …]`
continues an exported capsule chain — a `git bundle create --all` of a work
item's hub repo (`refs/heads/main`, `refs/pf-task/*`, `refs/pf-wip/*`), which
the v0.2 workstation export writes for an unfinished, paused work item — as the
registration ticket `<id>` in preparation (filed with `pf file create` and no
`--bundle`, never claimed). The acceptance and analysis checks above do not
apply: the chain carries the run they guard. In order:

1. Inside a workflow step (or a task) the flag is refused `DAEMON-403` before
   anything happens.
2. The caller-key precheck of a plain submit (`CORE-404`; a terminal ticket
   is refused).
3. The local daemon stages the bundle (`POST /jobs/{wi}/adopt`, the path made
   absolute): it verifies and imports it into the daemon's data dir and
   judges this daemon's lane against it. Refusals stage nothing:
   `DAEMON-400` (not an importable capsule chain), `DAEMON-409` with
   `extra.reason` `ADOPT_NOT_IN_PREPARATION` (the ticket is not in preparation, or this daemon
   holds it), `ADOPT_LANE_MISMATCH` (the ticket is bound to another lane than
   the chain's), `ADOPT_LANE_UNFIT` (the lane cannot continue the chain: not
   installed or not loading, a recorded step it lacks — `extra.missing_steps`
   —, or a lane snapshot of another workflow contract — `extra.contract`; keep
   the ticket a registration ticket).
4. A ticket with no lane is bound to the chain's lane with the caller's own
   key (the write `pf file edit --bundle` makes).
5. The plain claim, answered like any submit.

The claim grafts the staged chain into the ticket's empty hub repo: the chain
head is checked out, the execution record is rewritten to the new work item's
identity, the capsule is published, the carrier and WIP refs are pushed
(non-forced), and the staged copy leaves its place by one rename — the
graft's commit point; its removal follows, and the daemon's start sweeps one a
crash cut short. From there it is an ordinary re-claim — the task repos restore
from the carriers with the uncommitted work on top, and the driver continues
from the recorded step (finished steps are not run again). The publish and each
carrier push run under the claim's own context with the chain and carrier
lanes' per-call bounds. A claim cut anywhere in the graft redoes or finishes it
the next time. A claim whose lane is no longer the chain's (the ticket re-bound
since the staging) is refused `DAEMON-409` `ADOPT_LANE_MISMATCH` and the ticket
ends parked, nothing published. When the claim waits on the queue (the answer
is `state: queued`: no free slot), the ticket sits at aihub `ready` and already
bound to the lane: on a shared AIHub another machine's auto-pull may take it
there and start it from step 1, after which this machine's claim refuses
`ADOPT_CHAIN_NOT_EMPTY`. A staged chain no claim took — the ticket canceled first — is
removed by `pf doctor --prune-capsules` once the work item is terminal past the
retention (the `capsule retention` row). A hub chain that already holds other history is refused
`DAEMON-409` `ADOPT_CHAIN_NOT_EMPTY` and the ticket ends parked (never
overwritten; cancel it and adopt into a new registration ticket); a failed
publish or carrier push leaves it parked too, and `pf resume <id>` retries.
The adoption is recorded as the `capsule_adopted` event.

The human output adds one line before the submit answer, exactly
`adopted capsule <head12> of <source_work_item> into <slug>: lane <lane>, resumes at step <current_step>[, done: <steps>][, task repos: <repos>][, uncommitted work: <repos>]` — the head's first 12 hex digits, each bracketed part only
when non-empty, and `resumes at the first step` in place of
`resumes at step <current_step>` when the chain carries no execution record —
and `--json` adds an `adopt` object to the submit answer:
`work_item_id`, `source_work_item`, `lane`, `head`, `current_step`,
`workflow_status`, `steps_done`, `task_refs`, `wip_refs` and `lane_bound`
(whether this command bound the lane). Exit 0 once submitted, 1 on a refusal,
2 on a 5xx-class error. The ticket's project must list every repo the chain's
`capsule.json` records, or the claim refuses `DAEMON-507` and the ticket ends
parked.

### `pf submit --session` — a work item worked by hand in a session

`pf submit <id> --session [--allow-no-acceptance] [--allow-no-analysis]`
takes the work item to running for the session that asked, when the owner
chose to work it by hand there instead of having a lane run it. It runs the
same acceptance and analysis checks as a plain submit, then the local
station moves a work item still in preparation (`draft`, `needs_owner`) to
`ready` and claims it through AIHub's one claim door (ready and on a lane
only). The station holds the claim and runs nothing for it: no capsule, no
step. Its current step at AIHub reads `session`, which `pf watch` and the
page show, and the station's auto-pull leaves it alone. `--models` and
`--adopt-capsule` are refused with it (no lane runs), and a step may not use
it (`DAEMON-403`).

While the session holds it:

- `pf step note --wi <id> --kind … --title … [<reason>]` and `pf step note
  list --wi <id>` write and read its run notes through the same AIHub route a
  step's notes take (the station stamps the time; the step reads `session`).
  The notes are marked when it closes; `pf step note mark` stays a step's.
- the landing commit's message names the work item as `<project>#<seq>`,
  so the landing counts as its (`.polyforge/landings.conf`,
  [config.md](config.md)); a landing that names none is counted all the
  same, as unticketed, under its author.
- `pf pause <id>` pauses it with the session kept (`clean_pause`); `pf
  resume <id>` attaches it again.
- `pf wrap <id>` closes it: `wrapping`, the open run notes marked by kind,
  then `done`; it answers `wrapped <slug>: the session claim closed …`. A
  paused one is refused until resumed (`DAEMON-409`); there is no `--fail`
  for a session claim (`DAEMON-409`): abandon it with `pf pause` then `pf
  cancel`.

The claim's secret is kept in the Cell's data directory
(`session-claims.json`, 0600); a station restart finishes a claim whose
answer was lost and a wrap past `wrapping`, and drops a claim AIHub no
longer holds (a maintainer's `pf ops end-session`) with a log line.

### The landing-lock projection (`pf queue` / `pf watch`)

A ticket that waits for the server landing lock (polyforge#245 epic 3/3)
carries the read-only `landing_lock` field on its aihub record:
`{state, observed_at, as_of, age_ms?, keys:[{repo, branch, position,
since}]}`. `state` is `waiting` (a live queue entry), `none` (a fresh
snapshot with no entry), `stale` (a cached snapshot older than the 15 s
window) or `unavailable` (no readable evidence). `position` is the 1-based
rank among the live waiters of that key; the holder is not a position, and
each key this ticket actually queued on is listed. `pf queue` renders the
LANDING column with `等待合入锁 #N` (several keys: `#1,#3`), a stale row
keeps its last position marked `（陈旧）`, and an unavailable snapshot shows
`锁状态不可用` with no position. `pf watch --once` renders the same words
on its `landing:` line with the keys (`repo (branch)`), and a stale value
with no key shows no landing line (never a fabricated `#?`); a lock-only
remote snapshot adds `progress:   不可用（<code>）`. Only this ticket's
queue state is projected: the holding 持有者 (holder), a token, a machine
id, a request id and other tickets never appear. `landing_lock` is optional on the wire, so
an old reader ignores it and keeps its old shape; a terminal hub status
outranks a leftover waiting projection.

## `pf file create` / `pf queue` — one `--attr` shape

`pf file create --attr <path>=json-value` writes a dotted path nested
— `--attr split.origin=X` stores `attrs` `{"split":{"origin":"X"}}`
— and `pf queue --attr <path>=<value>` filters on the same dot path
(`?attr=<path>:<value>`, repeatable, all must hold). One shape, write
and read: a create never stores a flat dotted key — aihub refuses it
`CORE-400`, and the `detail` spells the nested object to send (the CLI
nests dotted `--attr` paths itself; a `--stdin` body carries the
nested object). The flag texts, the epic-split procedure that files
`split.origin`/`split.unit` markers and the error table live in the
skills: [verbs/file.md](../../skills/polyforge/verbs/file.md) (create,
the split), [verbs/queue.md](../../skills/polyforge/verbs/queue.md)
(the filter).

## `pf queue --summary` / `--after` — the list without the ticket bodies, in pages

`pf queue [--project P] … --summary` (polyforge#286) reads aihub's
summary list, `GET /api/v1/work-items/summary`, in place of `GET
/api/v1/work-items`: the same filters (`--status`, `--bundle`, `--attr`,
`--limit`), read gate, order and limit, each row cut to the fields a list
shows — `id`, `slug`, `seq`, `project`, `goal`, `status`, `priority`,
`parent_id`, `reporter`, `assignee` (`null` when none), `bundle_name`,
`created_at`, `updated_at`, `closed_at`, and when present
`session_fingerprint`, `session_machine`, `session_started_at`,
`landing_lock` and `waiting_for` (an AIHub before dev.31 sends no
`reporter`, `assignee`, `session_machine` or `session_started_at`) —
plus `content_facts` `{acceptance, analysis, analysis_unconfirmed}`, what
the omitted content carries, and `child_count`, how many work items name
the row their parent (any status; a row with children is an epic). No `content`, `attrs`, `labels`, `comments`
or `repo_inventory` is sent. The human table is the
plain queue's, its marks (需要交互：缺验收 / 未分析 / 分析待确认 / 子票失败, 前置被搁置)
read off `content_facts`; `--json` with `--project` is the server's raw
page, `{items, total, next_cursor}`, without it the merged document whose
items are summary rows (`child_count` kept) carrying the same `acceptance_missing` /
`analysis_missing` / `analysis_unconfirmed` / `child_failed` / `blocker_parked` / `cell` keys
as the plain merged document. It is the list mode's flag: with `--ready`
it is refused, nothing sent. An AIHub that predates the route reads `summary` as a work-item
reference and answers `CORE-404`; the verb then fails `CORE-404 queue
--summary: this AIHub has no work-item summary list …` naming the cause —
it never reads the full list instead. Read one ticket's body with `pf file
show`.

`pf file show <id> --events` also reads the ticket's AIHub event history
(`GET /api/v1/work-items/{id}?include=events`): `--json` prints the body as
AIHub answers it, the history in `attrs.events` (each row `id`,
`created_at`, `actor`, `type`, `payload`); the human face appends one line
per event after the dependency block — time, type, actor (`-` when none)
and the payload as compact JSON unless it is empty. A step agent cannot run
it: `file` is a data-plane verb the step guard refuses.

Both list routes answer one page, `{items, total, next_cursor}`: newest
first by `created_at`, then `id`; at most `--limit` rows (omitted: the
server's 500, at most 1000); `total` is the page's row count; `next_cursor`
is always present — the next page's cursor, `""` on the last page.
`--after <cursor>` (`?after=`) continues the walk with the same filters,
`--limit` and `--summary`; it needs `--project` (a cursor continues one
project's list; the merged form does not page) or `--readable` (one list,
below) and is refused with `--ready`, nothing sent. Without `--status`, `--bundle` or `--attr`, every
work item that existed when the walk began is listed exactly once even when
it changes status or is edited meanwhile (the creation stamp, which nothing
moves, is the order); one created during the walk sorts before the cursor
and leads the next walk. With one of those filters each page applies it as
it is read: a work item that leaves the filter before the walk reaches it,
or enters it after the walk passed its place, is not listed (none is listed
twice) — walk without the filter when every row must appear. A cursor the
AIHub did not issue is `CORE-400 invalid cursor`; an AIHub that predates
paging answers no `next_cursor`, and `pf queue --after` then fails `queue
--after: this AIHub does not page the work-item list …` rather than show
the first page again. Without `--after` the verb is unchanged. The human
table ends with `more work items: --after <cursor>` when a next page
exists.

## `pf queue --readable` — every project the key may read, in one query

`pf queue --readable [--status S] [--bundle L] [--attr <path>=<value>]...
[--limit N] [--summary] [--after <cursor>]` (polyforge#286 dev.30) sends
one list query naming no project — `GET /api/v1/work-items`, or
`/summary` with `--summary`, without `?project=` — to the AIHub of the
Cell the invocation routes to (`--profile` / `PF_PROFILE` / the cwd's
Cell / `default`). AIHub narrows the list to the caller before the limit:
an admin key with no project scope reads every project, any other key the
projects its user is a member of, a project-scoped key that one project; a
deactivated project's work items are listed like the rest. The
`[workspace]` mapping does not choose the rows (it still resolves the
lanes behind the human table's marks, as with `--project`). The filters,
`--limit`, `--summary` and `--after` work as above; `--after` needs no
`--project` here — the cursor continues this one list. The output is the
`--project` form's: `--json` the server's page as is, `{items, total,
next_cursor}`; the human table with its PROJECT column and marks, ending
with `more work items: --after <cursor>` when a next page exists. Beside
`--project` or `--ready` it is refused, exit 1, nothing sent (`queue:
--readable cannot be combined with --project …` / `… with --ready …`). In
a directory several Cells map it reads one AIHub, so the Cell is named
with `--profile` (else `DAEMON-400`). Inside a workflow step or a task
agent it is refused `DAEMON-403` like every data-plane verb, and the
station's `/aihub` proxy refuses a step or task token.

## `pf queue --mine` — only my work items

`pf queue … --mine any|reported|assigned|ran` (polyforge#286 dev.31)
sends `?mine=<value>` with the list query, in every list form —
`--project P`, `--readable`, and the merged mapping (each project's query
carries it) — beside `--status`, `--bundle`, `--attr`, `--limit`,
`--summary` and `--after` as above. AIHub keeps the work items of the
key's user: `reported` — they filed it (`reporter`); `assigned` — it is
assigned to them (`assignee`; a claim assigns the claiming machine's
operator); `ran` — its current session is on a machine they operate (a
session's machine is cleared when it ends, so only running, paused or
wrapping work items); `any` — one of the three. The condition holds together with the
read gate and the other filters. The answer echoes the value it applied,
`{items, total, next_cursor, mine}` (`--json` shows it as is). An AIHub
before dev.31 ignores the unknown parameter and answers every work item
without `mine`; the verb then fails, exit 1, nothing on stdout — `queue
--mine: this AIHub does not filter the list by owner (its answer does not
echo mine=<value>: the AIHub predates the filter) — upgrade the AIHub, or
list without --mine` — and never shows that list as the caller's. Another
value, an empty one, or `--ready` beside it is refused before anything is
sent (`queue: --mine must be any, reported, assigned or ran (got "x")`,
`queue: --mine cannot be combined with --ready …`); `--mine` without a
value is a flag error (exit 2). Inside a workflow step or a task agent it
is refused `DAEMON-403` like every data-plane verb. The host page's AIHub
dashboard reads 只看我的 this way (`--mine any`).

## Work-item statuses and the verbs that move them

A work item is in one of ten statuses (polyforge#346): `draft` (being
written, not handed over), `needs_owner` (waits for the maintainer: an
unconfirmed analysis, a gate; waits on `owner`), `ready` (claimable),
`running`, `paused`, `parked` (the run stopped and waits for a person;
waits on `owner`), `wrapping` (finished, the wrap-up still holds the
session), then the terminal `done`, `canceled` and `failed`. AIHub judges
every move against one table (`conformance/tables/wi-status.json`) and
refuses any other with `CORE-409` reason `ILLEGAL_TRANSITION`. The old
words `queued`, `blocked` and `wrapped` are refused (`CORE-400`) wherever
a status is named (`pf queue --status`, the list filter).

- `pf file create` files `draft`; with `--bundle` on a lane that needs no
  acceptance (or `pf file edit --bundle` on a draft) the CLI also moves it
  to `ready` through the preparation door (`POST
  /api/v1/work-items/{id}/transition` `{from, to, note}`, compare-and-set
  on `from`; `CORE-409 STATUS_CHANGED` when the status moved first); on
  any other lane the station's decision of its analysis moves it on. With
  `--suggest-lane` (not with `--bundle`) it files no lane, the attribute
  `prep_lane: suggest`, and asks for the analysis, which names a lane in
  its item 9; such a ticket always waits on a person (`needs_owner`), and
  `pf file analysis confirm` binds the suggestion (`--bundle <lane>`
  another) in the same write that moves it to `ready`. `pf submit` moves a ticket in preparation that passes its checks
  to `ready` and claims it; AIHub claims `ready` only.
- `pf file create --relation KIND:ID` (repeatable) writes an edge from ID
  to the new work item in the create's transaction (KIND `blocks`,
  `fixes`, `follows_up`, `supersedes` or `related`; a bad entry creates
  nothing); `pf file dep add|rm <a> <b> --kind KIND` (default `blocks`)
  names the same kinds. Only `blocks` holds the second side back.
- `pf queue --source human|ai|schedule|schedule:<name>` filters by who
  filed the work item (`?source=`; list mode only, refused with
  `--ready`). The station stamps `source`: a create the page makes is
  `human`; a create through the station's `/aihub` proxy is `ai` (a
  `pf file create` too, run by a person in a terminal, a session agent
  or a script); a workflow step's `ai`, a step whose `hub.attrs` lists
  `claim_for` keeps its scheduled work item's `schedule:<name>`; AIHub
  trusts a body's `source` only on a machine-signed create, and only a
  `schedule:<name>` create with a lane may be filed `ready`.
- A run's end moves to `wrapping` (the session kept) and then `done`;
  `pf ops end-session` takes a `running`, `paused` or `wrapping` work item
  back to `ready`.
- `pf resume <id>` on a `parked` work item opens `POST
  /api/v1/work-items/{id}/resume-parked` `{to: ready}` and claims it;
  `pf resume <id> --replan` sends `{to: draft}` instead (the parked seal
  cleared, the branch kept, nothing claimed; not with
  `--accept-lost-work`), then asks this machine's station for a replan
  analysis round (`POST /analysis/redo` with `"mode":"replan"`; a refusal
  is a stderr notice); the next claim runs the lane from its first step.
  `CORE-409 NOT_PARKED` when it is no longer parked.
- A running work item whose goal or acceptance section changes (`pf file
  edit`, which says so on stderr) goes back to draft at its next step
  boundary: the driver compares them with the claim's copy before every
  dispatch, releases the landing lock, rewinds the lane to its first step
  and closes the session to `draft` (T10); the station that ran it asks
  for a replan analysis round, and the next claim starts the lane over on
  the kept branch. Priority, labels and milestone take effect at once.
- `pf cancel` takes `draft`, `needs_owner`, `ready`, `paused` and `parked`;
  `pf wrap` closes a work item with no bundle that is in preparation or
  parked as `done`; it takes no failed verdict (`failed` is a run's own).

Every `/api/v1/` answer of at least 1 KiB is gzip-compressed for a client
whose `Accept-Encoding` takes gzip (`Vary: Accept-Encoding` on each); pf's
aihub client and the daemon's data-plane proxy ask for it through Go's
default transport, which decompresses, so the daemon hands the CLI plain
JSON and an older pf benefits unchanged. The inbox long-poll, a handler
that flushes, a body that is neither JSON nor text, the git mount and the
web console are never compressed.

## `pf file edit --assignee` / `pf machines primary` — whose host runs a work item

A work item runs on its **executor's primary host** only. The executor is
its `assignee`; with none, the user its `attrs.claim_for` names; with
neither, its reporter. A user's primary host is the first machine they
registered, until they name another. Any other host's claim — its
auto-pull or `pf submit` — is refused `CORE-409 CLAIM_HELD` ("waits for
the primary host <m> of its executor <name> (<usr>)"), and while the
primary host is offline the work item waits. A user who registered no
machine holds nothing: their work items go to any host.

- `pf file edit <id> --assignee <usr_id>` makes that user the executor;
  `--assignee ""` clears it (back to the reporter). AIHub takes it only on
  a work item in preparation (`draft`, `needs_owner`, `ready`) and refuses
  an unknown user `CORE-400`; a claim sets the assignee to the claimant.
- `pf machines primary` prints your primary host; `pf machines primary
  <machine>` names a machine you operate (`PUT
  /api/v1/machines/{id}/primary`; another operator's machine is
  `AUTH-403`, an unknown one `CORE-404`). `--json` is the `pf whoami`
  body.

## `pf file note` — run notes, read and concluded

```
pf file note list [<id>] [--project P] [--milestone M] [--state S | --unresolved] [--related]
pf file note resolve <note> --agree [--reason R]
pf file note resolve <note> --defer (--milestone M | --wi W) [--reason R]
pf file note resolve <note> --disagree "<one sentence>"
```

A run note is what a step recorded while it ran (`pf step note`, above in
`pf step`): its kind, a one-line title, the reason, the evidence, the step,
round and dispatch, the session's machine and the host's stamp
(`noted_at`). Its `state` holds three stages: `open`; the wrap's mark —
`handled`, `pending`, `follow_up`, `dropped`; a person's conclusion of a
pending note — `agreed`, `disagreed` (with the follow-up work item it
filed) or `deferred` (to a milestone or a work item).

`list` with an id prints that work item's notes; without one, the notes of
the projects the key reads, oldest first, narrowed by `--project`,
`--milestone` (the work items' milestone), `--state`, or `--unresolved` —
the notes waiting for a person: pending, or open on a work item that
stopped (parked, done, failed or canceled) without its wrap marking them;
with `--milestone`, also the notes deferred to that milestone wherever
their work item is (a release's check reads exactly this). `--related`
keeps the notes you may conclude. The list reads every page aihub answers
into one document; `--json` prints it (`{notes, tickets}`, each note with
`noted_at`, `created_at`, `marked_at` and `resolved_at` where set).

`pf watch <wi> --once` ends with the same work item's notes, one line
each (id, kind, state, title) under `notes:` with how many are pending;
nothing when it has none, and `notes: unavailable (<reason>)` when its
AIHub cannot answer (an AIHub without run notes included) — the snapshot
above it still stands and the exit is 0. `--json` prints the station's
snapshot alone. The host page's work item detail lists them read-only
under 「运行记录」.

`resolve` concludes one note: `--agree`, or `--defer` to exactly one of a
milestone and a work item of the same project. It is the work item's
reporter's, a project maintainer's or an admin's (else `AUTH-403`); aihub
records who and in which role (`resolved_basis`: `admin`, else
`maintainer`, else `reporter`), and repeating a conclusion answers the
note unchanged. `--disagree` files the follow-up work item — draft, in the
note's project, its goal `<slug> 不同意：<title>`, its body the sentence and
the note quoted, a `follows_up` of the note's work item — and concludes the
note `disagreed` in that same create (`resolves_note` on `POST
/work-items`): both exist or neither; a retry finds the note concluded
(`CORE-409 NOTE_RESOLVED` naming the follow-up) and prints that follow-up
instead of filing a second. A note still open on a work item that will run again, a
note marked handled, follow-up or dropped, or one already agreed or
disagreed with is `CORE-409`. Inside a workflow step or a task agent the
verb is refused `DAEMON-403` like every data-plane verb, and the station's
`/aihub` proxy refuses a step or task token.

## `pf feedback` — a report to the harness maintainers

`pf feedback preview [--wi WI] [--step S] [--log FILE]... [--include
chat,code] [--error-code CODE] [--kind bug|suggestion] [--client-version
V]` prints a draft (JSON): `versions` (`pf`, the station's when it
answers, `client` when given), the system and container engine, with
`--wi` the work item's state, steps and recent events, with `--log` each
file's last 200 lines (32 KB at most). The step agent conversation
(`--include chat`, needs `--wi`) and the current directory's `git diff
HEAD` (`--include code`) are left out unless asked for. The user fills
`summary` (what happened) and `expected`, deletes items or sets their
`keep` to false.

`pf feedback send --from FILE|- [--screenshot FILE] [--endpoint URL]`
checks the draft — a secret-shaped text refuses `CORE-422` naming the
item, and nothing is stored —, writes the report into the Host's outbox
(`<data-dir>/feedback/outbox/<id>.json`, 0600) and sends it at once to
`POST /api/v1/feedback` of the intake, signed by this install's own
Ed25519 feedback key (`<data-dir>/feedback/install.key`, made on first
use, never the Cell's machine key). Accepted: the report moves to
`feedback/sent` and the answer names the work item (`filed as <slug>`,
or `added to the earlier report <slug>` when the intake merged it by
error code and pf version). Not reachable, intake closed (404), `401`,
`429` or `5xx`: it stays queued and the station resends it (one look a
minute, a report retried after 5, 10, 20, 40, then every 60 minutes;
every try carries the same report id, which the intake answers with its
first acceptance). `400`, `413` or `422` from the intake are final: the
report moves to `feedback/rejected` and send exits 1. A screenshot is a
PNG or JPEG of at most 1 MB. The intake is `--endpoint`, else
`PF_FEEDBACK_ENDPOINT`, else the one the build carries
(`PF_BUILD_FEEDBACK_ENDPOINT` at build time); with none the report waits
in the outbox. Each report keeps the endpoint it was sent to.

`pf feedback list [--json]` shows every report of this install: `queued`
(last error, next try), `rejected`, and the sent ones with the state the
intake reports now (`GET /api/v1/feedback`: `received`, `fixing`,
`fixed` with the release when known, `wontfix` with its reason).

`pf feedback` is refused inside a workflow step and a task agent (the
kernel's step and task guards, before any work), so a step agent cannot
send a report; the install key is not in any capsule either.

## `pf fleet live` — the fleet as AIHub sees it

`pf fleet live [--project P] [--mine any|reported|assigned|ran] [--machine
M] [--json]` (polyforge#286 dev.31) reads AIHub's live view of the fleet,
`GET /api/v1/fleet/live`, through the station's `/aihub` proxy of the Cell
the invocation routes to. `pf ops` manages this host; `pf fleet` shows
every host that reports to that AIHub, read only.

Each host's station sends a live summary with its machine heartbeat once
the heartbeat's receipt carries `telemetry_version` ≥ 1: per Cell its
jobs — state (`claiming`, `running`, `recovering`, `sealing`,
`paused`), step and round, harness, model and effort, when the
step's dispatch started, `throttled` (the dispatch waits out a rate-limit
backoff; such a job names the step's candidate as its harness and model,
`pi` alone for pi's default model) and the context percent — its
slots (`max`, `busy`, `pending`, `tasks_max`, `tasks_busy`) and its drain
(`upgrade`, `connection` while an API key rotation drains it, or empty).
The summary is the station's `GET /status` jobs projected, no separate
state. It goes every 60 s, and a change of a job's state or step
sends the next beat early: 5 s after the change and never sooner than 5 s
after the previous beat, so a Cell beats at most 130 times per 600 s. An
AIHub whose receipt carries no `telemetry_version` (one that predates it)
never gets the summary. AIHub keeps the summaries in memory only (no
`deploy/sql`): a summary older than 120 s is marked `stale`, one older
than 5 minutes is dropped, and after an AIHub restart the next beats
refill the view within a minute.

AIHub lists only the jobs of work items on that AIHub in a project the key
may read (the work-item list's set). An AIHub admin's key with no project
scope gets `admin_view: true`: every reporting machine, idle ones
included, with its operator, slots and drain. Any other key — a
project-scoped admin key included — sees only the machines running a job
it may see, each with its id and the summary's age. `--project` keeps one
project's jobs (name or id), `--machine` one machine's. `--mine` keeps the
jobs of work items you filed (`reported`), that are assigned to you
(`assigned`), that run on a machine you operate (`ran`, the current
session's machine), or any of them (`any`); another value is refused
before anything is sent (`fleet live: --mine "<v>" is not one of
any|reported|assigned|ran`).

`--json` prints AIHub's answer as is: `{as_of, mine?, stale_after_seconds,
drop_after_seconds, admin_view, machines: [{machine_id, operator_id?,
received_at, as_of, age_seconds, stale, slots?, drain?, jobs: [{wi, state,
step?, round?, spawn_n?, harness?, model?, effort?, step_started_at?,
throttled, context_pct?, project, slug}]}]}`. The human face is
a header line (the stamp, the counts, which view), the machine table in
the admin view (`MACHINE OPERATOR SLOTS PENDING TASKS DRAIN AGE`) and one
row per job (`WORK ITEM PROJECT MACHINE STATE STEP MODEL STEP AGE NOTE`;
the note names `throttled` and a stale machine).

An AIHub that predates the view answers `CORE-404` and the verb fails
`fleet live: this AIHub has no live fleet view (…: the AIHub predates it)
— upgrade the AIHub`; with `--mine`, an answer that does not echo it (an
older AIHub ignores the parameter) is refused, exit 1, rather than shown
unfiltered (`fleet live --mine: this AIHub does not filter by "mine" …`).
A host whose version sends no summary is not listed. Inside a workflow
step or a task agent the verb is refused `DAEMON-403` like every
data-plane verb, and the station's `/aihub` proxy refuses a step or task
token. The workstation service calls the same read in process
(`fleetLive` in `@polyforge/pf-cli/verbs/fleet`).

## `pf fleet alerts` — alert records and settings

`pf fleet alerts [--all] [--json]` (polyforge#296) lists AIHub's alert
records, `GET /api/v1/alerts[?state=all]`, through the station's `/aihub`
proxy: the open ones, newest first, or with `--all` the cleared ones of
the last 30 days too. Every key sees the rate-limit records; a
machine-lost record shows only to AIHub admins and the machine's operator.
The human face is one row per record (`KIND SUBJECT OPENED CLEARED
DETAIL`; kind `主机失联` or `模型限流`) or `no open alert` / `no alert in
the last 30 days`; `--json` prints AIHub's answer as is: `{alerts: [{id,
key, kind, subject, detail, opened_at, opened_by, cleared_at?,
cleared_by?}]}`.

Who raises them: each Cell's station on a host whose AIHub key is an
admin's looks at its AIHub every 60 s (settings, `GET /machines`, the
admin view of `GET /fleet/live`, the open records) and judges two
conditions on the host:

- `machine_lost` (subject: the machine id) — the machine's last heartbeat
  is at least the machine-lost minutes old (default 10), younger than
  7 days, and held a work item (`live_wi_ids`); it clears once the
  machine's heartbeat is younger than 120 s, or the machine is gone from
  the table.
- `rate_limit` (subject: `<harness>/<model>`) — a fresh live summary
  shows a job of that model `throttled` at every look for the rate-limit
  minutes (default 5; a look without one starts the window again); it
  clears after 10 minutes without one. The windows live in the station's
  memory: a restart starts them again.

AIHub keeps at most one open record per `kind:subject`; an open is atomic
and a clear conditional, so with several admin hosts looking at once one
of them changes a record, and only that request posts its team message —
`【告警】…` or `【已恢复】…` — to the settings' group, in the same
transaction (no group, a deleted group or a patrolling admin not in it:
the record still changes, the station logs why no message went). A host
whose key is not an admin's (`AUTH-403`) or whose AIHub answers the
router's 404 stops looking for an hour, with one log line; another failed
look is logged once until a look succeeds. When every admin host is down
— or a team's only host is the silent one — nobody raises
`machine_lost`.

`pf fleet alerts config [--group G] [--machine-lost-minutes N]
[--rate-limit-minutes N] [--json]` prints the settings (`GET
/api/v1/alerts/settings`: the group, each kind's minutes or `off`, who
wrote them last). Any flag writes them (`PUT`, an AIHub admin only,
else `AUTH-403`), keeping the fields not given: `--group` takes a group
conversation id (`conv_…`) or the exact name of one group among your
conversations (`fleet alerts config: no group named "<g>" among your
conversations`, or several, sends nothing), `--group ""` stops the team
messages; AIHub takes only a group the writer is in. Machine-lost minutes
are 3–1440, rate-limit minutes 1–120, and 0 turns a kind off (`CORE-400`
otherwise). The group's name is answered only to its members.

An AIHub that predates alerts answers the router's plain-text 404 and the
verb fails `HTTP-404: fleet alerts: this AIHub has no alerts (its alert
route answered 404: it predates them) — upgrade the AIHub`. Inside a
workflow step or a task agent the verb is refused `DAEMON-403` like every
data-plane verb. The ops are `alertsList` and `alertsConfig` in
`@polyforge/pf-cli/verbs/fleet`.

## `pf file release` — version tickets, the release gate, the confirmation

```
pf file release new --project P --milestone M [--branch B] [--cutoff T] [--next N]
pf file release plan <id> [--branch B] [--cutoff T] [--next N]
pf file release check <id>
pf file release confirm <id>
pf file release waive <fix-id> --reason R --until T
pf file create … --milestone M [--after-cutoff]
pf file edit <id> --milestone M [--after-cutoff]
```

A milestone is a version; its **version ticket** is the work item that
releases it: attrs `release.milestone` (and `release.frozen_at`, the host's
mark of when the milestone was first found finished), its scope in
`## 范围`, its plan in `## 版本计划` (`- 主线分支：B` — `main` when unset;
`- 加票截止：T`, RFC 3339 with a zone; `- 下一版：N`), its rulings in
`## 已定`. It stays unbound — no create binds the release lane, and a PATCH
binds it only together with the move `needs_owner` → `ready` by a project
maintainer or an admin (`CORE-409 RELEASE_NEEDS_CONFIRM`, `AUTH-403`); once
bound it never goes back to `draft` or `needs_owner` (`CORE-409
RELEASE_BOUND`) and leaves `parked` only for `ready`, again a maintainer's.

`new` files one (refused when the milestone has an open one); the host's
built-in schedule `release-ticket` files one by itself, every ten minutes,
for each milestone an open work item names and no version ticket covers
yet (a finished or canceled one counts), in a project one of whose
repositories carries `.polyforge/release.sh` in its local clone — once per
milestone under the idempotency key `schedule:release-ticket:<milestone>`.
`plan` rewrites the named entries of `## 版本计划` (an empty value clears
one). Past the cutoff, `file create --milestone M` and `file edit
--milestone M` file the work item into the plan's next milestone (none
when the plan names none), saying so on stderr; `--after-cutoff` keeps M.
The host page's create follows the same rule.

The release gate — run by the built-in schedule `release-gate` on every
version ticket in `draft` or `needs_owner` every ten minutes, and by
`check` and `confirm` — judges five items, each to its details:

1. every other work item of the milestone is done, canceled or failed (one
   that is not is listed and, by the schedule, raised to `high` once);
2. on the plan's branch no batch is unfinished, the latest finished batch is
   green (or red with `new_red: false`), no known red of the branch is open
   and every waived one has a reason, a signer and an end later than now, every
   done milestone ticket that landed is in a finished batch, and after the
   freeze every landing came through a lane (`how: record`; a landing's own
   `at` decides, else its batch's close) — the same batch and known-red rules
   as the release lane's `release.py`; and, on a branch that carries any
   rehearsal record (attrs `rehearsal.branch`), the latest finished
   rehearsal is green and covers the batch's pin — the pin is listed in its
   repo's `covers`, the rehearsed head and the first-parent commits before it
   back to the newest that changed a release path
   (`PF-RELEASE-REHEARSAL_NOT_GREEN`: none finished, or the latest is not
   green; `PF-RELEASE-REHEARSAL_STALE`: it names no repo of the batch, or
   does not list the pin — a record without `covers` lists none). A branch
   with no rehearsal record requires none, and the report says so;
3. the milestone has no unresolved run note (`pf file note list
   --milestone M --unresolved`) other than the manual checks;
4. every `## 已定` ruling is marked 【已落地 #N】 (N done), 【推迟 → M2 | #N】
   (another milestone, an existing work item) or 【照发】;
5. every acceptance item marked `[人工核对…]` on a done milestone ticket has
   a run note titled `人工核对 AC<n>` that is concluded.

Item 6 is the maintainer's confirmation. The schedule rewrites the
ticket's `## 发版门禁` section when the findings change, moves `draft` →
`needs_owner` when items 1–5 hold and back when they stop holding, writes
`release.frozen_at` the first time item 1 holds, and keeps
`release_gate: {pass, blockers, raised}` in the attrs. Hosts judging at
once change a ticket once. `check` prints the judgement and exits 1 while
it fails, writing nothing; `confirm` judges again and, when items 1–5 hold
and the ticket is `needs_owner`, sends the binding PATCH.

`waive` writes `known_red.waived = {reason, until, by, at}` on a fix ticket
whose known red is open or already waived (`POST
/api/v1/work-items/{id}/known-red/waive`; a project maintainer or an admin;
`CORE-409 NO_KNOWN_RED` otherwise, an empty reason or a past end
`CORE-400`); the red stays known, the waiver counts for a release only.
It moves the record's state to `waived` (a fixed or not-fixed red is
settled: a not-fixed one's test rides a new fix ticket). No other write sets the waiver: a create, an
attrs write (a step's included) or a done session end whose `known_red`
carries a `waived` other than the stored one is refused `CORE-400
KNOWN_RED_WAIVER_RESERVED`, and a lane rewriting its known red keeps the
stored waiver.
Inside a workflow step or a task agent the verb is refused `DAEMON-403`
like every data-plane verb.

## `pf file followup` — the follow-up ledger

The follow-up ledger (polyforge#357) is an AIHub table of the items
delivered work items leave for later, one row per item of a project:
items whose title has the same fingerprint (the ordered rule in
`skills/polyforge/verbs/followup.md`) are one item, and every work item
that reported it is one of its sources. A row is `unclaimed`, `claimed`
by a work item of its project, or `dismissed` with a reason; a claim whose
work item was canceled or failed reads as `unclaimed`, and an item
reported again after its claiming work item finished goes back to
`unclaimed`. Every action goes through the station's `/aihub` proxy:

- `pf file followup list --project P [--state unclaimed|claimed|dismissed|all]
  [--area A] [--source <id>] [--limit N] [--after <fu_id>]` — `GET
  /api/v1/followups`, any reader of the project; `unclaimed` by default,
  oldest first, 50 a page (at most 200). The human face is one row per
  item (`ID STATE AREA SEVERITY SEEN SOURCE CLAIM TITLE`), then `<n> of
  <total>` and `next: --after <fu_id>` while more pages remain, or `no
  follow-up`; `--json` prints AIHub's answer as is (`{followups, total,
  next?}`, each item with its `sources` and `occurrences`).
- `pf file followup add <id> --title T [--body TEXT|-|@file] [--area A]
  [--severity S] [--note <note id>] [--recurs <fu_id>]` — `POST
  /api/v1/followups`: reports an item for work item `<id>`, which you must
  be able to decide on (its reporter, a project maintainer or an admin;
  `AUTH-403` otherwise). The title is one line of at most 200 bytes with at
  least one word to fingerprint (`CORE-400`); `--recurs` names an existing
  item this one is judged the same as. It prints `added`, `already in the
  ledger: added this work item as a source` or `already reported by this
  work item`, then the item.
- `pf file followup claim <fu_id> --ticket <id>` — a project writer ties
  the item to a work item of its project; the same claim again changes
  nothing; an item another work item claimed is `CORE-409`
  `FOLLOWUP_CLAIMED`, a dismissed one `FOLLOWUP_DISMISSED`.
- `pf file followup dismiss <fu_id> --reason TEXT` — a reporter of one of
  the item's source work items, a project maintainer or an admin; a claimed
  item is `CORE-409` `FOLLOWUP_CLAIMED`; a dismissed one answers as it
  stands.
- `pf file followup import-memories --project P [--dry-run]` — copies the
  memory ledger kept before the table (`doc.track` memories tagged
  `followup`, titled `follow-up ledger: <project>#<seq>`; each title's
  newest record) into the table: owning rows with their state, claim and
  dismissal reason first, then pointer rows as one more source of the item
  they point to. Running it again adds nothing; the memories are not
  changed. A row it cannot write is named on stderr (`not imported: …`)
  and the command exits 1 after writing the rest. It goes with the v0.3.0
  release.

A work item create may claim items in its own transaction
(`claims_followups` in `POST /api/v1/work-items`): one that is not
unclaimed refuses the whole create. A workflow step reports through the
station only (`POST /api/v1/work-items/{id}/followups`, signed by the
machine holding the work item's session while it wraps up; `CORE-409`
`NOT_SESSION_MACHINE` / `NOT_WRAPPING` otherwise). An AIHub that predates
the ledger answers the router's 404 and the verb fails `HTTP-404: file
followup <action>: this AIHub has no follow-up ledger (its route answered
404: it predates it) — upgrade the AIHub`. Inside a workflow step or a task
agent the verb is refused `DAEMON-403` like every data-plane verb.

## `pf msg` — user-to-user messages

`pf msg send (--to <user> | --conversation <id>) --text <text> [--about-wi <wi>] [--reply-to <msg>]`
posts one message to exactly one address (both or neither is a local
refusal): `--to` a human user — the first message to a user creates the
one 1:1 conversation, and every later message reuses it — or
`--conversation` a conversation the caller is a member of (a group's one
address; a direct conversation's id works too), where a non-member,
an admin included, is `AUTH-403` and an unknown id `CORE-404`. `pf msg list
[--conversation <id>] [--after <seq>] [--before <seq>] [--limit N]` lists
the conversations the caller may see (its own; an admin also every direct
conversation, as before, but never a group it is not in) or one
conversation's permanent history; `--after`
pages forward and `--before` pages backward (the page immediately below the
cursor, ascending). Each conversation row in the `--json` list payload
carries `member_names`, the display-name mapping for exactly that
conversation's members, passed through unchanged from the server; `kind`
tells a `direct` row from a `group` row, and a group row adds `name` and
`created_by` (the human list prints a group's `name=`). Groups (polyforge#288):
`pf msg group create --name <name> --member <user> [--member <user> ...]`
creates a named group of the caller (its creator) and the listed human
users (a one-line name of at most 128 bytes, at least one member besides
the creator, at most 64 members in all; a blank or multi-line name or no
other member is `CORE-400`, an over-bound name or group `CORE-413`, a
secret-shaped name `CORE-422`, a member that is no human user
`CORE-404`); `pf msg group add <conversation> --member <user> ...` adds
members — the creator alone, while still a member (another member or a
non-member, an admin included, `AUTH-403`; a direct conversation
`CORE-400`; an existing member is skipped; past 64 members `CORE-413`)
— and a newcomer's read and delivery cursors start at the group's
newest message, so it has no unread backlog but reads the whole
history; `pf msg group leave <conversation>` deletes the caller's member
row (a non-member, an admin included, `AUTH-403`; a direct conversation
cannot be left, `CORE-400`), after which it neither reads nor writes
the group — the creator may leave too, and the group then takes no new
members and is deleted by nobody; `pf msg group delete <conversation>`
deletes the group for good — its messages, member rows and row — and
only its creator may (another member or a non-member, an admin
included, `AUTH-403`; a direct conversation `CORE-400`; an unknown id
`CORE-404`). `pf msg members <conversation>` reads one conversation row
the caller may see (one `<id>  <name>` line per member, the creator
marked). A group is read by its members only: an admin who is not one
gets `AUTH-403` from `members`, `list --conversation` and `show`, and
its `list` leaves the group out (a direct conversation stays readable to
an admin, as before). The create, add and `members` `--json` are the
conversation row, `leave`'s and `delete`'s `{"ok":true}`. Unread counts
the other members' messages above the caller's own read cursor, in a
group as in a direct conversation. `pf msg ack <conversation>
[--seq N]` advances only the caller's read cursor — without `--seq` it reads
the newest sequence first, a repeated/backward ack is a no-op, and `0`/
negative or past-the-newest is `CORE-400`. `pf msg show <id>` reads one
message (dev.29 removed the task-lane analyze and prompt actions, cut-list
D2: the session reads the message itself). `pf msg contacts` lists the people the caller can message: the
union, deduplicated by user id (first display name wins, mapping
declaration order), of the aihub project member face
(`GET /api/v1/projects/{id}/members`: human co-members other than the
caller, id + display name only, gated by the project read) over every
project the routed Cell's `[workspace.*]` mapping names (cli.toml for
the default Cell, `cli-<profile>.toml` for a named one), read at call time (no
daemon restart). It issues one read per project, at most 4 at once, 15 s
each, no retry; an unreadable project contributes nothing and the verb
still exits 0, and no mapping answers `{"contacts":[]}`. Its `--json` is
that assembled `{"contacts":[{"id","display_name"}]}`. In a directory
several Cells map (no `--profile`) it lists every candidate Cell's
contacts, each through its own connection, as a CELL/ID/NAME table, and
each `--json` contact carries `cell` — a user id is one Hub's, so the
same id under two Cells is two people; every other `msg` verb names no
project and needs `--profile` there.
Send/list/members/group/ack/show/contacts are data-plane verbs and are refused inside a
workflow step; `analyze` is an execution-plane daemon POST and is refused
there too. The daemon advances the operator's separate delivery cursor as it
delivers (group messages included); delivery never clears unread, and none
of the ack, the delivery, the group routes (create, read one conversation,
add, leave, delete) or the project member route is reachable by a step agent (a
step holds no aihub key and the daemon's proxy refuses agent callers). `--json` is the server/daemon payload passthrough (assembled by pf for `contacts`). Messages
address a human user or a conversation the sender belongs to only — a WI,
machine or broadcast is not an address; secret-shaped content is refused before storing (`CORE-422`), text
over 4096 bytes is `CORE-413`, and the per-sender flood cap is `CORE-429`.
An AIHub older than v0.3.0 has no groups: there `group create` answers
`HTTP-405`, `members` and `group add|leave|delete` `HTTP-404`, and
`send --conversation` `CORE-400` (`unknown field "conversation_id"`) —
exit 1, nothing written — while `send --to`, `list` (with
`--conversation` too), `ack` and `show` work as before. pf has no
fallback for it: groups need the AIHub upgraded.

`pf machines primary [<machine>]` shows or names your primary host (any
key; see `pf file edit --assignee` / `pf machines primary` above).
`pf machines rekey <machine> [--public-key <base64>|--key-file <path>]`
(admin only) rebinds a machine's Ed25519 public key; without a source it
reads the local `<data-dir>/machine-key` seed (`pf machines list` shows ROLE
and LAUNCHER).

`pf backup` writes a consistent snapshot of the database (`VACUUM INTO`)
under the server's data dir `backups/`, on the same disk. Memories live
entirely in the database, so the snapshot holds every memory; it does
NOT include the git repos (`git/`). For a full backup take the sqlite
backup-API snapshot of `aihub.db` (not a plain file copy of a live WAL
database) and rsync `git/` alongside it, as `deploy.sh` does. There is
no backup-only mode: `deploy.sh`'s online backup (snapshot, rsync
catch-up, consistency check, off-host copy) runs only as part of a
deploy, so an ad-hoc full backup is these manual steps (or a copy of the
whole data dir while aihub is stopped). The server keeps only the newest
three `aihub-<time>.db` snapshots in `backups/` (`pf aihub --backup-keep`,
[below](#pf-aihub-upkeep--the-repos-weekly-gc-and-the-snapshot-retention)):
copy one off the server to keep it longer.

`pf projects delete <id-or-name> [--yes]` (`DELETE /api/v1/projects/{id}`,
admin only) hard-deletes a project and everything it owns — work items, events,
comments, dependency edges, memories, memberships, its schedule installs
(the workflows themselves and the AIHub's lane installs stay),
revoked project-scoped api keys and the per-WI bare git repos on the server —
in one transaction. It is refused
(CORE-409) while any work item is not terminal (done|failed|canceled) or any
unrevoked api key is scoped to the project; an admin key scoped to another
project is refused (AUTH-403), an unknown project answers CORE-404. The
delete is irreversible and takes no automatic backup: run `pf backup` first
(and copy the server's `git/` directory if the bare repos must be kept — the
backup does not include it), then revoke any project-scoped key. Each
performed deletion is recorded in the `admin_audit` table (actor, time,
project id/name, the deleted work-item ids), which survives the cascade and
has no read API — inspect it with sqlite directly. On a terminal the CLI
prompts for the project name after a dry-run preview; without `--yes` on a
pipe it refuses outright.

`pf projects deactivate <id-or-name>` and `pf projects restore <id-or-name>`
(`POST /api/v1/projects/{id}/deactivate|restore`) move a project's global
state: deactivated, the whole project is read-only on the server (creating or
modifying work items, comments, submits and claims — the daemon's auto-claim
included — resume execution, dependency writes and memory writes answer
`CORE-403 PROJECT_DEACTIVATED`; reads keep answering under the existing
permissions) and every default list hides it. Neither door deletes anything;
only `pf projects delete` below removes data. Deactivation is refused
(`CORE-409 NON_TERMINAL_WORK_ITEMS`, every blocker listed) while the project
still has work items that are not terminal (in preparation, running, paused, parked or wrapping) — settle the work
first. Both doors need a project maintainer or an admin; the console's
project picker restores in place from the marked row, and the CLI is
`pf projects restore <id-or-name>` (the host page's Settings › AIHub ›
Projects lists a deactivated project with its marker and offers no restore).
`pf projects list [--show-deactivated]` (`GET /api/v1/projects`, any key —
polyforge#290) lists the caller's readable projects: every project for an
admin key, otherwise the projects the key's user is a member of (any role:
viewer, writer or maintainer); a project-scoped key — an admin's included —
lists at most its own project, and a user in no project gets an empty list. It lists the active
line by default; the flag adds the deactivated projects with their marker.
Its `--json` (`pf --json projects list`) is the server body unchanged:
`{"items":[<project>…],"total":N}`, each item the whole project the
`pf projects get` read answers (`id`, `name`, `description`, `status`,
`repos`, `members` — every member's `user_id`, `role`, `display_name` and
`user_type` — `created_at`,
`updated_at`); one page of the oldest 200, `total` counting every project
in the caller's set, deactivated ones included. No key is `AUTH-401`. Like
every `pf projects` action it is refused inside a workflow step, and the
daemon's proxy refuses a step or task agent, so no step agent reaches it.

`pf projects patch <id-or-name> [--repos name=url[,name=url…] | --repos-json
<json|@file|->]` (`PATCH /api/v1/projects/{id}`, a maintainer of the
project or an admin) replaces the project's task-repo inventory
(`projects.repos`, the repos a claim clones into `repos/<name>`) as a
whole; without either flag nothing changes. `--repos` takes `name=url`
pairs, comma-separated, each side trimmed (`--repos ""` clears); it has no
spelling for a repo's description, so a write through it leaves every repo
without one. `--repos-json` takes a JSON array of `{"name","url",
"description"}` objects (`description` optional; `[]` clears): the value
itself, `@path` for a file or `-` for stdin. Each name and url must be a
non-blank string (trimmed like `--repos`), any other key is refused, and
nothing is sent on a refusal; the two flags are exclusive. `pf --json
projects get <p>` shows the list with its descriptions, the shape
`--repos-json` takes back. Its `--json` is the whole project after the
write.

`pf projects create --name N [--description D]` (`POST /api/v1/projects`,
polyforge#286) is open to an admin and to any human user's unscoped key;
the creator becomes the project's maintainer in the same write (an admin's
project included). A machine user's key and a project-scoped key (neither
an admin's) are refused `AUTH-403` with nothing created; a taken name is
`CORE-409`. Its `--json` is the created project.

Users are still created by an admin only. `pf users create --display-name
N --email E` creates a human user (the default `--user-type`; a human
without an email is `CORE-400`, a `--user-type machine` user needs none),
and `pf api-keys create --user <id> [--name N]` mints that user's api key
— its plaintext (`plain` in the answer) is shown exactly once; hand it to
the user over a private channel. The user enters it, with the AIHub
address, as a new AIHub connection on its host (a Cell added in
the host page's Settings › AIHub). A user cannot mint a key of its own
(`POST /api/v1/api-keys` is admin-only).

`pf projects members list <id-or-name>` reads the project (`GET
/api/v1/projects/{id}`: any member or an admin; a non-member gets the
concealed `CORE-404`) and prints one row per member — user id, type, role,
display name. Its `--json` is the project's membership rows in the list
envelope, `{"items":[{"user_id","role","display_name","user_type"}…],"total":N}`,
ordered by display name; every project answer (`get`, `list`, `create`
and the member writes) carries the same rows. The member writes are the
project `PATCH` (a maintainer of that project or an admin, else
`AUTH-403`), and their `--json` is the whole project after the write:

- `pf projects members add <id-or-name> --user U [--role R]` upserts one
  member (`viewer`, `writer` — the default — or `maintainer`; on an
  existing member it changes the role);
- `pf projects members set-role <id-or-name> --user U --role R` changes an
  existing member's role: it reads the project first and refuses a
  non-member (exit 1, nothing written; add them with `members add`);
- `pf projects members remove <id-or-name> --user U [--user U …]` removes
  members.

A write that would leave a project that has a maintainer with none —
removing or demoting its last maintainer — is refused `CORE-409` with
reason `LAST_MAINTAINER` and writes nothing, for an admin too: make
another member maintainer first.

`pf users search <text>` (`GET /api/v1/users/search`, polyforge#286) is
the member picker: an admin, or a human user maintaining an active
project (a scoped key: its one project), lists the human users whose
display name contains the text (case-insensitive for ASCII letters); a
machine user's key, a maintainer of deactivated projects only and anyone
else is `AUTH-403`, and a blank text is refused before any request. A row
is id, type and display name — never the email, role or keys; machine
users never match. One page of 20; its `--json` is
`{"items":[{"id","display_name","user_type"}…],"total":N}`, `total`
counting every match (refine the text when it exceeds the page).

`pf whoami` (`GET /api/v1/me`, any key) prints the calling key's user.
Its `--json` is `{"id","display_name","user_type","role","project_scope","primary_machine_id"}`:
`role` is the global role (`admin` or `writer`), `project_scope` the
key's one project id, absent for an unscoped key, and `primary_machine_id`
the user's primary host, absent while they have registered no machine. Against an AIHub older
than polyforge#286, `pf whoami` fails `HTTP-404`, `pf users search` is
`AUTH-403` for a non-admin (an admin's reads as the unknown user
`CORE-404`), and a non-admin's `projects create` stays `AUTH-403`; `pf`
has no fallback. Like every management verb, these are refused inside a
workflow step and the daemon's proxy refuses a step or task agent.


Human moves: continue = `pf resume <id>` (a paused or parked
work item; `--replan` sends a parked one back to draft), abandon = `pf cancel <id>`
(draft, needs_owner, ready, paused or parked); to send
the work back to an earlier step or waive a gate's FAIL, tell the step's
agent (`pf answer`, below), which hands off `rewind` or `waive` citing your
words (there are no owner rewind or waive verbs),
done on a live run = `pf wrap <id>` (refused on a parked work item; there is
no owner's failed verdict — `failed` is a run's own), done for a work item
with no bundle (design, decision, tracking) = `pf wrap <id> [--note …]`
(aihub records it; no daemon needed). These run with the human's own api key: aihub's
door checks the work item's reporter, a project maintainer or an admin;
on a **parked** work item, `pf resume` and `pf cancel` also admit the
current operator of the machine that last held it, as a project writer or
maintainer (paused resume and `wrap` are not widened). "Resume is a human verb" is a code
convention — only `pf resume` and the wake of `pf answer` (below) call
the parked door, both with the caller's own key; the daemon never does —
with no hub-side check. On a Cell whose execution is disabled,
`pf resume` of a paused work item and every `pf answer` are refused
`DAEMON-409` with the Cell's reason (held work cannot
bypass the disabled state); the refused resume changes nothing — `pf resume`
reads the Cell's `execution_disabled` from `GET /status` before the hub's
`clean_pause` is touched, so the work item stays paused. A `clean_pause`
cleared without the Cell's admission (`pf resume` while the Host was down,
or from another machine) does not start it either: the disabled Cell's
restart keeps the operator-paused record paused (no attach, no run) until
`pf resume` is run again once the Cell admits it. Reads, `pf cancel`,
`pf pause` and work already running (or recovering from a crash mid-run)
are unaffected.
`pf resume <id> --lane-version vN` (polyforge#286 dev.31) first moves a
**parked** work item's public-workflow lane pin to version `vN` of that
workflow — AIHub's `POST /api/v1/work-items/<id>/repin` with the caller's
own key, the same people as the parked door; it records a
`lane_repinned` event (old version → new) — and then resumes it as above,
so the re-claim runs `vN`. Refused before anything is sent for a work item
that is not parked (its pin unchanged); AIHub refuses a pin that is not
public (`CORE-409`), a version that does not exist (`CORE-404`) or equals
the current one (`CORE-409`); an AIHub without the workflow registry is
refused with the registry verbs' sentence for it (its program predates
public workflows, or its database awaits the registry upgrade — see
`pf workflows`). It is the one way to move a claimed work item's pin (the
first claim freezes it); a step agent cannot reach it — the repin goes
through the station's `/aihub` proxy, which refuses a step or task token
(`DAEMON-403`).
The shapes are the verbs' own fragments.

## `pf task` — one-shot task agents (the re-established #40)

```
pf task list [--json]
pf task show <id> [--json]
pf task cancel <id>
pf task analysis-write --content <text|@file|->   (a running analysis task only)
pf task queue [--q <keyword>] [--json]   (a running task only)
```

A task is ONE fresh harness agent started from a prompt (no session
reuse, no resume), id `task_` + 16 hex. It walks the project's
task candidates by the step's own rule: a transient failure (a rate
limit, an unavailable upstream — the step's classification, the Host's
added patterns included) runs the same candidate again after 1 s, then
2 s, and the third in a row moves to the next candidate; a stuck verdict,
a model-class or any other failure moves on at once; on the last
candidate a transient failure keeps backing off until the wall budget
ends — `capped` with the error naming the outage, and an analysis capped
so is re-queued once. `task show` lists each ended run: `stuck:` for a
stuck verdict, `failed:` for a transient one. dev.29 starts tasks only
for the station's own analysis requests — the pre-submit analysis
(polyforge#72, `pf submit` above) and its redo (polyforge#233); the
user-started errand is gone (cut-list D10: a session runs an errand on its
own sub-agents). A task runs in the background; `pf task show <id>`
(`--json` re-emits the station's route document unchanged: the metadata plus
the report) reads it. The `--json` documents of `task list` and `task show` carry
durations as integer **nanoseconds** in `max_duration_ns` and
`wall_consumed_ns`; the field name states the unit, while the human output
keeps Go durations (`20m0s`). While a task runs, `wall_consumed_ns` (and
`show`'s `wall:` line) is the time since its start, read anew at every
`list` and `show`; a finished task keeps the value its end recorded. Each `task list --json` row carries
`prompt_summary` — the prompt's first non-empty line, at most 120 code points
(empty for an empty prompt) — and no full prompt or report; `task show`
carries both. Each row also carries `reporter` and
`report_tail`: `reporter` is the display-name snapshot a dev.28
user-started task stored for its caller as a human member of the task's
project, else `machine` — every task dev.29 starts reads `machine`, and
`list` never asks aihub; `report_tail`
is the report's last non-empty line, trimmed, at most 200 code points (a
longer line is `…` followed by its last 199), `""` while the task runs or for
an empty report — never the error text and not masked. The text table keeps
its four columns; in a directory several Cells map, `task list` without
`--profile` lists every candidate Cell's tasks under a leading CELL
column (CELL/ID/PROJECT/STATE/AGE) and each `--json` task carries `cell`,
and `show`/`cancel` need `--profile`. A **running** task's `task list --json` row and its
`task show --json` document also carry `context` (polyforge#230): `tokens`
— the conversation's fill, counted from the attempt's own stream with the
same transcript fold the step lane's `context` uses (a pi `message_end`'s
finished message, wrapped as the transcript's `message` record, or claude's
`assistant`/`system` records stamped with their receive time; the last valid
reply's usage plus the chars/4 estimate of what follows it) —, `model`,
`as_of` (the record's time) and, only when the harness reported that model's
window (claude's `result.modelUsage`; a pi stream reports none), `window` and
`percent`. The fields are numbers, the model id and a timestamp: no
transcript text. The station clears `context` at the terminal transition (a
finished task never carries it) and at a candidate switch until the next
attempt reports its own; it is never persisted. The human `pf task show`
text output is unchanged — `context` is a `--json` field. It is not
`tokens_consumed`: that is the cumulative fresh budget spend, while
`context` is the fill of the current conversation.

`pf task queue` is a running task's one read of its project's work items
(`GET /task/work-items`, `docs/reference/uds-routes.md`): every unfinished
work item, and every one finished since the project's last release or 30
days ago, whichever is earlier — the window's start is the header line's
`since`; each with its status, goal, the analysis facts (`components`,
`foundational`; `unknown` when not recorded) and its analysis's expected
paths, and for a work item this machine runs, its current step and the
files its capsule repos changed (`running here:`). `--q <keyword>` searches
the work items finished before the window instead (slug, goal and content,
case-insensitive, at most 20). `--json` re-emits the station's answer. The
task's own ticket is not listed, and the project is always the task's own:
outside a running task the station refuses it `DAEMON-403`.

- **Trust: the same as a session agent's.** A task agent runs with the
  station user's own filesystem and network reach — there is no OS-level
  sandbox, no read-only mount, no masked home (owner ruling 2026-10-26; the
  platform-level non-root design that would cover every agent class is).
  The harness runs in the selected project's workspace
  directory, so its clones are right there; it may read and write anything a
  human's session may. Its prompt opens with the prohibited-actions list every
  step carries (the daemon's data and config, Claude settings,
  hooks and command-running git config, other work items' capsules and
  worktrees, processes it did not start), scoped to that directory and
  excepting only what the task itself explicitly requires, then the concise
  output-discipline rule (`harness.ConciseRule`, the same bytes every step
  dispatch carries), then `# Task` and the task's prompt, and — since the
  scratch layout (polyforge#121) — a closing `# Scratch` section naming
  the task's own scratch directories — a soft rule the agent keeps, not a
  boundary;
  `list` and `show` keep the prompt as given. The harness tool allowlist
  (read/search, Bash and the web tools) is the lane's own scope, not a
  security boundary. A claude task runs a claude step's profile in every
  auth mode (`claude -p --safe-mode --setting-sources user` with the
  AGENTS.md plugin off, no cross-session messaging inbox), so the tools it
  has are exactly that allowlist.
- **The one capability gate is the write-verb guard.** The task process is
  spawned with `PF_TASK_ID`, `PF_DAEMON_ID`, its own token `PF_TASK_TOKEN`
  (`pftk_…`, `pf` sends it as `Authorization: Bearer`), `PF_SCRATCH_DIR` and
  `PF_SCRATCH_RAW_DIR`: the station creates `scratch/tasks/<task id>/` and
  the task's own raw batch `scratch/raw/<yyyy-mm-dd-hhmmss>-<task id>-<unique
  suffix>/` (UTC) before the dispatch. By the token the station refuses it
  `DAEMON-403` on EVERY mutating request to its socket (cancelling a task,
  `/step/call`, job lifecycle included) and
  `pf` refuses it every write verb locally before any config read or network
  call. The one exception is `pf task analysis-write` from a running analysis
  task: `POST /task/analysis-write` replaces only its own ticket's `## 分析`
  section (`docs/reference/uds-routes.md`). Its reads stay open: `pf recall` and `pf memory show` go through the
  daemon's `/task/memories` face, scoped to the task's own project, so that
  face needs no aihub key. The aihub-direct verbs (`file create/edit/dep`,
  `remember`, `msg send`) never reach the daemon: the spawn env carries no
  aihub key, and `pf` clears the key in task mode and refuses those verbs
  locally. That local refusal is an **accident guard, not a boundary** —
  `HOME` is inherited, so `cli.toml` (and its `api_key`) stays readable
  under it, and a task process that reads the operator's config or speaks to
  aihub directly is outside what this lane claims. Like the step guard, it
  keys on what the process carries — its token and `PF_TASK_ID` — so a
  process started with `env -i` leaves it: it stops a model's ordinary
  mistakes, not a determined attacker.
- **Models.** `steps.<project>.task.models` (the only key under `task`), else
  `steps.<project>.default.models`, else the host default chain (the Host
  `[step_tiers]` `default` row), else the task is refused naming those keys.
- **Budgets.** Wall clock 40m and 1000000 tokens by default,
  hard-killed on crossing. No yaml key changes them. The token budget counts
  **fresh tokens** per model call — uncached input, cache creation/write and
  output. Context the harness re-sends and the provider serves from its prompt
  cache (a cache read) was already paid for once and is not charged again, so
  the budget tracks the work a task does, not the turns x context it resends.
  A pi call's authoritative usage is the finished message's
  `message_end.message.usage` (polyforge#230): the per-call
  `message_update` top-level usage is the in-flight value and only stands in
  when the finished message carries none, so a pi stream that reports usage
  only at `message_end` is no longer undercounted.
- **Stuck detection.** Every task runs under the step lane's silence and
  tool-hang rules that apply to a task (rules 0, 2 and 3), with the
  daemon's supervision windows as thresholds. A candidate judged stuck is
  killed and the next candidate runs inside the remaining budget; each ended
  candidate is an `attempts` entry (`candidate`, `cause`, `evidence`) in
  `task show --json` and one `stuck: <candidate> (<cause>): <evidence>` line in
  the human `task show`.
- **States.** `running`, then exactly one of `completed`, `capped` (a budget was
  hit; the partial report is kept and marked `truncated`), `failed` (every
  candidate errored) or `interrupted` (`cancel` or a station restart; never
  resumed).
- **Limit.** At most `max_concurrent_tasks` tasks run per Host
  (`[daemon]`, default 2, live on reload — every Cell's tasks share it).
  An analysis request beyond it — or on a Cell whose execution is disabled,
  or whose connection rotation is pending — is queued: the station persists
  the request and dispatches it when it can, and re-queues an analysis a
  restart interrupted at most twice. Tasks take no
  `max_concurrent_jobs` slot (polyforge#74).
- **Reports** live only on the machine (`<data-dir>/task-reports/`): the newest
  50 and the last 7 days. Nothing is sent to aihub or memory, and a
  finished task is read through `pf task list|show` (dev.29 records no
  decision-feed entry for it, cut-list D1).
- Inside a task, `pf recall`, `pf memory show`, `pf watch <wi> --once`,
  `pf task queue` and, for a running analysis task, `pf task analysis-write`
  work; every other
  `pf` verb is refused with `DAEMON-403`. The refusal is an
  accident guard, not a boundary: no aihub key is placed in the spawn env and
  `pf` clears it in task mode, but the shared `HOME` keeps `cli.toml` (and
  its `api_key`) readable.
- `pf ops status` carries one line: `tasks: <running>/2 running (completed N,
  capped N, failed N, interrupted N)`.

## The verification bar — `verify.py`'s mechanical run

`verify.py` — the workflow script `workflows/_shared/scripts/verify.py`
(the step command `pf-verify` before it), which the develop
lane's verification step runs from its lane snapshot as the verify skill
writes it, `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/verify.py" --tier auto
--unit-runs artifacts/build/units.json --analysis artifacts/build/change-analysis.json
--reuse artifacts/build/scoped-close --json --out
artifacts/verify/result.json` (docs/reference/workflow-contract.md,
"Scripts"; `--help` is its full reference) — runs the light tier for every
ticket, an integration batch's fix ticket too — over the
the task repos as the sync step left them: no fetch, no merge — a merge in progress
(`MERGE_HEAD`) or an unresolvable base branch makes the run incomplete
— and it skips a repo with no commit beyond its base branch (the capsule's
fixed target branch when it carries one, `merge-base HEAD origin/<target>`
then, else the default branch; a fixed target that cannot be named is
incomplete naming why, never a fall-back). The
step's `image` parameter (or `--image`; the flag wins and the result's
`image` record names the value and where it came from) names a prepared
image every touched repo's bar then runs in, Dockerfile or not — never
built, never pulled; a machine without it is not judged (exit 2, the
fixed mark `pf-verify-image-missing` in the summary, the
image named). The step's `audit`
parameter (the dispatch's `PF_PARAM_AUDIT`, default `on`; only the
lower-case `on` and `off`, empty or unset reads as `on`) turns the
dependency audit off: with `off` every scope-engine invocation is handed
`--audit off`, no full report plans the `audit` command, and the step's
result names the closure — the run's document and the result file's
details carry `audit_disabled` with the merged source hint
(`PF_PARAM_AUDIT=off，来自项目配置或 pf override`), the summary and the
mechanical report say the audit was off. Any other value is a named error
before any check or container starts (exit 2, the fixed mark
`pf-audit-param-invalid` in the summary, the value named). The union
with the build's change analysis is add-only: the change analysis's listed
tests run beside the plan, add-only, under the analysis's supplement cap —
a listed test that does not exist fails its check naming it, and the
entries past the cap are cut in listed order and named in the result.
The analysis's machine selection records (`selected`, one per task repo,
which the build close's `fast_checks.py --close-scoped` writes) are
judged by the same shared validator: a record of another tree is stale —
except that a sync's merge commits between its head and the verified HEAD
leave it valid, the change's own tree being what it was computed at — and
a record whose selection is not green or whose selected commands carry no
green evidence fails its `<repo>:selected` check; the records are never
subject to the supplement cap. `--reuse artifacts/build/scoped-close`
names the build close's result files: a plan command the close itself ran
green (not one it reused, confirmed whole, skipped or saw a unit fail in)
is recorded passing with the close's log (`reused_from`) instead of running
again, when the close was green, its `reuse_basis` names this HEAD and
this working tree (the sync merged nothing and nothing was written since)
and its environment equals the bar's — `scripts/env-fingerprint`'s lines
(umask, user, HOME, container engine, the tools the repository declares
with `env_tool=`) probed where the bar runs, the same isolation and image;
each repo's `reuse` record in `result.json` names what was reused or why
nothing was. A command the engine selected from a `release_check=`
declaration runs on the host whatever the repo's isolation; a declared
prerequisite missing there makes it red with the fixed mark
`pf-release-check-unmet`, never a skip, and its red is not judged on the
baseline. (The
daemon's `verify` action, which ran the same bar in-process after fetching
and merging the default branch itself, left with the daemon actions.)
For each touched repo it asks the
scope engine (`--engine`, default the shared tree's
`$PF_SHARED_DIR/scripts/verify-scope`) for its plan and runs the WHOLE
plan through
`bash -c`, never stopping at the first failure; a command whose declared
prerequisite is missing is skipped (a required command naming a path, such
as `./bin/tool`, is looked up in the repo, any other name on `PATH`). Each
command runs with a private
`TMPDIR` and a timeout (the plan's, else 20m); a
command's process group dies with it. The private `TMPDIR` is a short
`/tmp/pfv-…`, the same name on the host and in the verification container
(never under the step's own `$TMPDIR`), so a unix socket a Go test binds
under `t.TempDir()` stays within the 107 bytes `sun_path` allows. Each
command's private `TMPDIR` is named, with its length in bytes, under its
repo's plan in `report-mechanical.md`, and carried as `tmp_dir` in
`result.json`'s `repos[].commands[]` and in the result file's
`details.checks[]`, to check the path and length behind the `<tmp>` the
failure output shows (failure signatures keep `<tmp>`). Every progress
line is said on stderr and, inside a step, appended to the step's progress
file (`pfstep.progress`, docs/reference/workflow-contract.md "Scripts";
follow it with `tail -f` in the host's terminal while a command has not
ended): each plan
command opens with `[i/n] <name> (<phase>): <cmd>` and closes with
`PASS (<duration>)`, `FAIL - exit <n> (<duration>), log <path>`,
`SKIP - <why>` or `not started - <why>` — gate.py's format. Failing tests are re-run at HEAD with
the command's own flags (a pass there is recorded `flaky n/m`); a failure
that exists on the base and fails there the same way on every base run, in
a throwaway worktree outside the capsule, is pre-existing. A command whose
every failure was explained that way passes only when, re-run whole once
in its skip form, it exits 0 — or, for the repo's declared Go harness
run directly (`sh <go_harness>`), when its own trailer counts every listed
test as run or excluded; a command with neither (a Makefile target, an
`&&` chain carrying a pre-existing failure, a runner without a skip
switch) stays failed. Neither relaxation reaches the engine's
dependency-audit gate (the full-phase command named `audit`): it declares
no prerequisite, so a missing audit tool fails it instead of skipping it,
and it reports no test unit, so a finding the base carries too is never
pre-existing — the gate's only exemption is the repository's ledger. A Go package whose test binary did not finish
normally (a panic, a timeout, an `os.Exit`, `-failfast`) is a failure of
its own beside its failed tests. A command the conf gives a unit re-run
template (`rerun=<name>|<template>`, docs/contributing.md) re-runs each of
its failing units by that template — one suite of an aggregate e2e command
alone — at HEAD and on the base (never past the data-race guard: in a run
that reported a race, a template without `-race` is no re-run); an aggregate
e2e runner's closing summary (every settled suite listed, the tally matching
it and the suite count the runner announced, `e2e/all: <N> suite(s)`) proves
its command complete the way the harness trailer does. The light tier
(`verify.py --tier auto`: light over every ticket but an integration batch's
fix, which runs the full bar) is the develop lane's
light verification: the engine is asked `--light` in each
touched
repo and in every nested engine root the diff reaches (a subdirectory with
its own tracked `.polyforge/verify-scope.conf`, whose commands run behind
`cd <root> &&`, named `<root>/<name>`; a nested root whose own light report
falls back to the full tier runs its full plan, and the run's tier is then
`full`, a `reasons` entry naming the root and why); a failing unit is re-run once; a
unit still red runs once on the baseline — the default branch's commit the
tested tree carries, `merge-base HEAD origin/<default>` (`baseline_ref`
`merge-base`; `merge_outcomes.<repo>.baseline` / `baseline_ref`); a command
proven
complete needs no skip form for a pre-existing failure (the light tier
carries no bar to a re-run); and every failing unit
records its file's `carries:` globs, repository-relative (`units[].carries`).
Every unit that failed its first run — still red, flaky or pre-existing —
carries `units[].failure` (also under `details.checks[].units[]`):
`browser_crash` when that run's output for it shows Chromium's renderer
crash (`Target crashed` / `Page crashed`, a suite's `ABORT` line inside its
block included), else `assertion`; `report-mechanical.md`
marks the crashes.
A repository whose conf declares parallel `group=` lines runs its full
tier's declared groups side by side (polyforge#253, polyforge#244's
declaration): each group in a container of its own (its container's own
notes under `<log dir>/group-<n>/`), a group's commands in plan order, the
fast gates before the grouped span and the dependency audit after it
serially in the repository's container; the commands, the checks, the units
and the command logs stay in plan order, the group containers are removed
when the bar ends, and the build's unit runs, the analysis's supplements,
the base runs and the confirming re-runs follow in the repository's
container. A repository that declares no group, one group, `full_parallel=1`,
or one that runs on the host keeps the serial bar byte for byte.
A wall budget (20m) bounds when those re-runs and base runs may still
start; a unit or command they no longer reach stays a failure — a failed
unit whose re-run never started (the budget spent, the deadline passed)
carries `units[].not_rerun: true` (also under `details.checks[].units[]`),
and `report-mechanical.md` lists those units by check under `Not re-run`.
The whole
run is bounded by `verify.py --deadline` (default: two minutes under the
step's tool window): no command runs past it — a command it cuts short or
that can no longer start is recorded failed — and the result is written
before it (`result.json` records it as `deadline`). A private `TMPDIR` left
by a run
that was killed too hard to clean up is reclaimed by the next run.

A command whose plan entry declares a JUnit report (the conf's `report=`)
is also located by that report after a failing run. The report path's
files are stamped (mtime, size, inode) before the command starts; only a
file the command created or changed is its report, never one another
command sharing the glob or an earlier run left. Each failed testcase there
is a unit (`<classname>::<name>`, kind `junit`, not re-runnable) unless a
failing unit the output located with a targeted re-run already covers it
(the same file, or the testcase named under it), which stays and is re-run
as before; a failing output unit without a re-run gives way to the
testcases that cover it. A missing, unchanged, unparseable or
failure-free report changes nothing, noted on the command's `report`
entry.

`--unit-runs <units.json>` (the develop build's
`artifacts/build/units.json`) also runs each unit's recorded run as
written — its `argv` as is, from its `cwd` inside its repo, where the
repo's bar runs — beside the plan, one check `<repo>:unit-run:<id>` each
(`argv`, `cwd`, `exit`, `log`; its unit under `units[]`, kind
`unit_run`): it passes on exit 0 with an output line its `marker`
matches — a Python regular expression (`re.ASCII`, searched in each line)
— a failing first run is re-run once (a pass records it flaky), and it is
never pre-existing. A unit's run is bounded by its self-reported `timeout`
in units.json, else the shared 10m default — a run its limit kills is an
evidence problem, the why naming the limit. A run naming a repo the capsule does not carry, an
empty argv, a cwd outside the repo or missing at HEAD, an empty or blank
marker, or one that is no regular expression or matches the empty string
(`.*`, `^`, `a*`) fails its check unrun; an unreadable or malformed file
is the invocation's (exit 2). `verify.py`'s exit codes: 0 every check
passed (a tree with no commit beyond its default branch passes); 1 a check
failed; 2 not judged (no engine, a merge in progress, an unresolvable
default branch, a container that could not be had or was lost, the
deadline, an interrupt) or the invocation unusable.

It writes `result.json` (envelope-ready `checks`, `pre_existing_failures`,
the merge outcomes and the parsed units;
each `repos[]` entry of an
opted-in repository — one whose conf declares `smoke_suite=` — also carries
the engine's full-tier `e2e_selection` `{mode, suites, uncovered_paths,
full_commands}`, which `report-mechanical.md` renders under its plan; and
`tier` `{requested, effective, reasons}`, whose `reasons`
— set only when a requested light run proved the full tier — has one
`repos/<name>: <why>` entry per repo and fallback reason, each rendered as
its own line of `report-mechanical.md`: each of the engine's full-tier
fallback diagnostics (those saying `falling back to the full tier`, e.g. a
failed `go list` with its command, exit and first output line,
or a changed stack config file such as `go.mod`; the
informational `--light` diagnostics are not reasons); a
repository whose tree carries `.polyforge/Dockerfile.verify` — or whose
step parameter `image` names a prepared image — runs its bar in a
container (docs/concepts.md), and that repository's `repos[]` entry then
carries `container` `{image, built, build_log, name, cpus, memory,
pids, lost}` (and, in the prepared-image mode, `digest` and `repo_digests`
— the image's local ID and its RepoDigests, `build_log` never); the limits are the script's: CPUs min(8,
cores), memory 16g, pids 4096) and `report-mechanical.md` into its run
directory (`verify.py --log-dir`, else `logs/` beside `--out`, else
`runtime-state/verify/<n>/`); the
command logs stay there too, behind a `.gitignore` that keeps the tree out
of the capsule chain. A red bar is data; when the tree could not be judged
(a merge in progress, an unresolvable default branch) the result records
`incomplete: <reason>`, never a verdict.

## The full test gate — `gate.py`

`gate.py` — the workflow script `workflows/_shared/scripts/gate.py`
(the step command `pf-gate` before it) — is the full test
gate: the scope-engine plan — the engine the gated tree carries
(`workflows/_shared/scripts/verify-scope`), else the lane's own copy —
with every command, the engine included, in the container of
the tree's `.polyforge/Dockerfile.verify`. The integrate lane's full-gate
step runs it from its lane snapshot as its skill writes it, `"$PF_PYTHON"
"$PF_SHARED_DIR/scripts/gate.py" --isolation container --keep-going --capsule . --pins
…` — the lane's gate runs every command, never stopping at the first
failing one, so a red batch records every failing command at once (its
triage, and the regate a fully flaky one triggers, the same); `.polyforge/release.sh` and `tools/green-tag` run the tree's own with
`python3` (docs/reference/release.md, "The test gate"; `--help` is the
script's full reference). `--isolation container` is required and the only
isolation a gate has: a tree without the Dockerfile at HEAD — and no
prepared image named — or a machine whose container engine does not answer
(the selected backend, `[daemon] container_engine`),
is not judged (exit 2, the reason said). The step's `image` parameter (a
dispatch's `PF_PARAM_IMAGE`, else `--image`, which wins and is recorded as
the value's source) names a prepared image every gated repo runs in — one
image for the project, Dockerfile or not, resolved to its local ID, never
built, never pulled; a machine without it is not judged either (exit 2,
the fixed mark `pf-verify-image-missing` in the summary). The step's
`audit` parameter (the dispatch's
`PF_PARAM_AUDIT`, default `on`; only the lower-case `on` and `off`, empty
or unset reads as `on`) turns the dependency audit off: with `off` the
engine is handed `--audit off`, no full report plans the `audit` command,
the result (gate.json) carries `audit_off` with the merged source hint
(`PF_PARAM_AUDIT=off，来自项目配置或 pf override`) and so does a green
tag's record — a tag of the other audit state is never reused, and a tree
whose own scope engine predates the `--audit` option is blocked by name
before any container starts. Any other value is a named error before any
container or check starts (exit 2, the fixed mark `pf-audit-param-invalid`
in the summary). The container's
limits are the script's flags (`--cpus` / `--memory` / `--pids`, default
min(8, cores) / `16g` / 4096; design r2 D7). `--parallel <N>` is the full
gate's parallelism, overriding the repository's declared `full_parallel`
(polyforge#244): a positive integer, `1` running the plan serially — the
parallel comparison's serial baseline and the manual override; any other
value is a usage error before any container starts. A repository that
declares no group runs serially whatever the flag says, and the plan a run
records names the parallelism it ran at.

- On the clone at the working directory (the release's run): progress and,
  with `--mark-green --summary <text>`, the green tag's name on stdout;
  exit 0 pass, 1 a command failed, 2 not judged, 3 passed but the tag was
  not written; `--plan-only` prints the plan alone and is no step result.
- With `--capsule <dir> --pins <file>` on every gated repo's pinned head in
  a batch capsule's clones (the pins: `land.py`'s or `integrate.py
  collect`'s result — its `heads`, its details' `gated` and `branches`, each
  repo's target branch fetched; `--mark-green` tags each head once every
  repo passed, with the lane's own identity).
- With `--triage --gate <file> --batch <file> [--flaky-runs N]` it triages
  the red repos of that gate result instead, over collect's batch: a
  failing unit that is one of the branch's active known reds is left out
  (`known_red`); every other one re-runs at the red head and is flaky only
  when N isolated re-runs (default 3) pass and its whole command, run again
  under the gate's own parallelism, passes too — never when an earlier
  batch on the branch judged it flaky; still-red units run at the baseline
  — the batch's start, else the newest green tag merged into the head —
  and are pre-existing only by the verification's own rule, the rest
  attributed to the batch's landings by file, `carries:`, Go package and
  the scope engine's selection, else bisected over the branch's
  first-parent commits since the baseline; the details class each unit
  `known_red | flaky | pre_existing | attributed | unattributed` with its
  landing (`item` its key, `commit`) and evidence, `new_red` says whether a
  unit is neither known nor flaky, and `gate_run` names the gate run
  triaged (the sha256 of the `--gate` file's bytes). Every unit flaky runs
  the full gate once more (exit 0 when it passes, with `--mark-green`
  tagged); else exit 1. `integrate.py handoff` turns the outcome into the
  batch's fix tickets and known-red writes.

Its result files name the script — `command` `gate.py` (`integrate.py
close` reads only these), `version` `pfstep/1` — and keep the step
command's details: `{mode, pins, gated, repos{head, branch, result, tag,
tag_error}, tags, failed, incomplete, log_dir, machine}` (`machine` the
step's `PF_DAEMON_ID`, absent on a hand run) and the triage's; a run in a prepared
image records `image_digest`, `image_source` and `repo_digests` in its
`result` (the image's local ID, which named it — `flag` or `param` — and
its RepoDigests). A green
tag's `runner` is `gate.py`, its `runner_version` `2`.

## `pf step` — a step's one entry to the daemon

```
pf step handoff --status <done|fixup|fail|blocked|cancel|waive|rewind> --body @file
                [--evidence <path>]... [--to <step>] [--per-owner <at>] [--reason "<one line>"]
                [--park question|human-gate|approval|env] [--accepts <result file>]...
pf step recall [--type T] [--tags a,b] [--limit N] [--any] <query>
pf step memory show <id>
pf step remember --type experience.wrap --title S [--tags a,b] <content | - | @file>
pf step lock-check --repo <claim repo name>
pf step heavy [--] <command> [args]...
pf step env deploy <env>
pf step hub get <wi>
pf step hub list [--status S] [--bundle L] [--attr <path>=<value>]... [--limit N]
pf step hub file --key K --lane L --goal G --content <text | @file> [--priority P] [--label X]... [--relation KIND:ID]...
pf step hub attrs <wi | key:K> --set <key> <json | @file> [--if <path>=<value>]... [--per-owner <at>]
pf step hub wrap-attrs <name> <json | @file>
pf step hub batch <@ops.json | ->
pf step note --kind <decision|question|notice|out-of-scope|risk> --title "<one line>"
             [--evidence "<command → exit code, file:line>"]... [<reason> | - | @file]
pf step note list
pf step note mark <id> --as <handled|pending|follow-up|dropped> [--reason "<one line>"]
pf step followup --title "<one line>" [--area A] [--severity S] [--note <note id>]
                 [--recurs <follow-up id>] [<text> | - | @file]
pf step followup list [--mine] [--state <unclaimed|claimed|dismissed|all>] [--area A]
pf step note --wi <id> --kind <…> --title "<one line>" [...]   # outside a step: a session claim's note
pf step note list --wi <id>
```

`pf step handoff --accepts <result file>` (repeatable) goes with
`--per-owner` on `done` or `waive`: the owner's message releases the reds
the result files name for the whole work item, so a later step cites the
same message over exactly the same reds instead of asking again (any other
set is refused `DAEMON-400`, naming the reds added or gone). The workflow
contract's checks at the call say which result files are read and where
the release is recorded.

`pf step followup` is the lane's wrap step's report of one item its work
item leaves for later to the project's follow-up ledger (`pf file
followup`): the daemon takes the work item from the token and reaches
AIHub's signed report on its machine key; any other step is refused
`DAEMON-403`, a work item, step or project named in the arguments
`DAEMON-400`. It prints `reported`, `already in the ledger, now seen
again` or `already reported`, the item's id and how often it was seen; an
unclaimed item seen a second time files a draft work item to encode it as
a check (source `ai`, following up this work item, claiming the item in
the same create) and the line names it. `followup list` reads the
project's items (`--mine`: those this work item reported). An AIHub
without the ledger, or one that does not answer, is `DAEMON-503`.
`pf step remember` stores one wrap summary per work item and step: a
later dispatch of the same step (a retry, a restart, another machine's
re-claim) gets the stored summary back, and a different body is refused
`DAEMON-409`.

`pf step lock-check --repo <name>` is the one before-merge check: the
daemon renews the calling ticket's landing lease of that claim repository
and answers 0 only while it still holds it. Every refusal — no lease, a
lost lease, a token the server rejects, a missing command or a network
error — means no merge may run; the answer carries no token.
`merge.py` and `land.py` run it before every real `gh pr merge`.

`pf step heavy [--] <command> [args]...` runs one heavy command — a test
run, a replay, a build — under a slot of the Host's heavy-run queue, the
queue a step declaring `resources: { admission: heavy }` waits in (the same
slots, load gate and order; `pf watch` shows the position). It asks the
daemon (`heavy.enter`, then `heavy.wait` while queued), runs the command
once granted with its output relayed, renews the slot every 30 s
(`heavy.renew`) and releases it after (`heavy.release`); its exit status
is the command's (128+n on signal n, 127 when it cannot start). A
dispatch that already holds a slot — its step's own admission, or an
enclosing `pf step heavy`, whose slot rides in `PF_HEAVY_LEASE` — runs
the command at once. The wait stays inside half the step's shell-call
bound (`BASH_MAX_TIMEOUT_MS`, `PF_TOOL_WINDOW_MS`, at most 10 minutes):
past it the verb exits **75** with nothing run, and the same line run
again keeps its place for 90 s. The command sees both bounds shortened
by the time it waited. A killed verb's slot ends 90 s after its last
renewal; every slot of a dispatch ends with its accepted hand-off.

`pf step env deploy <env>` (`env.deploy`) has the daemon deploy one
environment the project's repositories declare (`.polyforge/envs/<env>.json`,
[config.md](config.md#environment-declarations)) at the calling work
item's commits — each capsule clone's HEAD, a repository the capsule does
not hold at its default branch's head — and record the outcome on the work
item (attrs `env_deploy`). The work item is the token's; the step names the
environment and nothing else, and gets back the outcome and the redacted
tail of the output: never a variable's or a credential's value, an address
or a host path (the values stay in this host's files and reach only the
deploy's own processes). A `personal` environment runs deploy and health; a
`shared` one runs deploy, health and e2e under the project's AIHub lease of
kind `env` — one run at a time across every host — and then its teardown,
whatever came of the run (a teardown's failure is noted in the detail, never
the result). A `production` environment is refused `DAEMON-409`. It prints
`env <env> (<kind>) at <commit>: <result>: <detail>`, the evidence line and
the tail. Exit **0** on `ok` and on `skipped` (this host holds no values for
the environment: the detail names the missing ones, nothing ran, nothing is
recorded), **1** on `failed` or `timeout`; a shared environment another run
holds (`busy`, the holder named) is asked again every 10 s until half the
step's shell-call bound, then exit **75**, and the same line run again asks
anew. Reach: step agents only — a step deploys only for its own work item
and never reads or sets a value (`pf ops envs` is the operator's face).

Inside a workflow step only: the step's one way to
reach the daemon, and through it aihub. Outside a step (no `PF_WI_ID` +
`PF_DAEMON_ID`) it refuses with exit 1 before any request. Every
subcommand that sends is one `POST /step/call` to the daemon
([uds-routes.md](uds-routes.md)) carrying the dispatch's token
(`PF_STEP_TOKEN` as `Authorization: Bearer`); the station resolves the
calling step from that token, refuses any other caller `DAEMON-403`, and
appends the call
to the capsule's call ledger `runtime-state/step-calls.jsonl` **before** it
runs it, then what it came to (ok, refused or failed). The statuses, the
reactions, the hub verbs and the ledger are the [workflow
contract](workflow-contract.md#the-step-interface)'s; this section is the
command's face.

- `handoff` ends the dispatch, once. The daemon checks on the spot and
  refuses non-zero with nothing written: a second hand-off of the
  dispatch; `fail` from a step that is no gate (hand off `blocked`), or
  without `--per-owner` once the budget the FAIL's reason spends is
  spent — the lane-declared uncounted class's own cap
  (`uncounted_rewinds`) when the reason falls in that class, else the
  lane's `max_rewinds` (ask the
  owner first); `waive` from a gate the lane does not declare waivable;
  `rewind` without `--to` (a step at or before this one; this step's own
  id re-runs it); `cancel`, `waive` and `rewind` without `--per-owner` —
  the stamp (`at`) of an owner message to this step in its current round
  in `runtime-state/asks.jsonl` (the daemon checks it exists and copies
  it, never reads it); a body lacking a heading for any of the seven
  template sections in the language the dispatch was told (English:
  Conclusion, The question this step answers, What was done, Decisions and
  why, Verification, Problems and risks found, For downstream, and what is
  open; Simplified Chinese: 结论, 这一步要回答什么, 做了什么, 关键决定和理由,
  验证, 发现的问题和风险, 给下游与未决), or on a re-run of the step Reply to
  the previous round / 回应上一轮; a
  body over 6,000 characters (Unicode code points, counted over the
  entire body); an `--evidence` path that is not an existing
  file inside the capsule; `done` while a `wrap_attrs` name the lane
  declares for this step has no `pf step hub wrap-attrs <name>` of this
  round; `done` while the lane declares `fast_check_proof` and a task repo
  this round changed — its HEAD moved past the round's start, or the round
  recorded no start, and HEAD carries a commit no remote-tracking ref does
  — lacks a `pf-step-result/1` result at the declared path whose `verdict`
  is `pass` and whose `heads` carries the repo at its HEAD (the refusal
  names each such repo, the failing check and the declared command to
  re-run); a `done` that cites an owner message of the round with
  `--per-owner` is the owner's release of such a red and is accepted, the
  section's header recording the cited message; `done` while the lane
  declares `facts_proof` and a task repo this round changed lacks a
  `pf-step-result/1` result at the declared path whose `verdict` is `pass`
  and whose `heads` carries the repo at its HEAD (the refusal returns each
  hit the result lists, one line each, the tail named by count). Accepted, the daemon appends one section to
  `artifacts/handoff.md`: a header it stamps from its own records (step,
  round, dispatch, start, end and duration, model, status, the round's
  events, the owner's messages to the step this round and the cited one
  verbatim, each task repo's start and end commits with the diff stat, the
  evidence) over the body verbatim, then reacts to the status. The ledger
  records the accepted hand-off; editing `handoff.md` changes nothing
  recorded.
- `recall`, `memory show` and `remember` are the calling step's own
  project's memories through the daemon (the step holds no aihub key);
  `remember` is the wrap-summary write — stamped with the dispatch's
  writer (kind `step`, its work item / step / attempt / model), and a
  record that cannot prove the calling dispatch is its current one
  refuses `DAEMON-400` and nothing is stored.
- `hub get` and `hub list` read aihub work items of the step's own project
  through the daemon; each `--attr <path>=<value>` keeps the work items
  whose attr at the dot path (e.g. `integration.state`) is that string.
  `hub file`, `attrs`, `wrap-attrs` and `batch` (a JSON array of writes,
  each `{"verb": "file" | "attrs" | "wrap-attrs", ...}`) write nothing when
  called: they are recorded pending, to be written in order only when the
  dispatch hands off `done` (a `file` idempotent by its `--key`; `key:<K>`
  names the work item a `file` of the same dispatch files) and dropped on
  any other status. Each `--relation KIND:ID` of a `file` (a batch write's
  `relations: [{kind, from}]`) is an edge from work item ID (an id, a slug
  or `key:<K>`) to the filed ticket, KIND `blocks`, `supersedes`,
  `related`, `fixes` or `follows_up`, written with its create. `hub attrs` replaces one top-level attrs key of a work
  item whole with the JSON value (`null` deletes it); each `--if` fences it
  — the write is made only while the attr at the path is that string, else
  aihub refuses it `CORE-409` and nothing is written; `--per-owner` names
  the owner message to this step in this round the write carries out, and
  the daemon records its words, writer and stamp with the write at aihub.
  A step may call only the hub verbs its step's `hub.verbs` names (`attrs`
  when its `hub.attrs` names a key, and only those keys); with none, every
  hub verb is refused.
- `note` records a run note on the step's own work item — a revocable
  choice it made (`decision`), a doubt it went past on the safest default
  (`question`), something to watch (`notice`), a finding outside the work
  item (`out-of-scope`), a `risk`; the kinds also take their Chinese names
  自行决定, 待确认, 注意点, 范围外, 风险. Every step may call it, with no
  `hub` declaration: the daemon takes the work item from the step's token
  and the time from the call ledger's stamp, and refuses `DAEMON-400` a
  call whose args name a work item or a time. The note is made at once
  through aihub's signed note route on the station's machine key — aihub
  checks that this machine holds the work item's session — and is kept
  whatever status the dispatch hands off with; the same note re-sent in
  the same dispatch is stored once. An aihub without the note routes, or
  one that does not answer, is `DAEMON-503` naming which (nothing is
  stored; run it again). `note list` prints the work item's notes (id,
  kind, state, title); `note mark <id> --as …` sets the wrap's mark
  (`handled`, `pending`, `follow-up`, `dropped`, or 已处理, 待确认, 尾巴,
  不处理). When the run wraps, the daemon gives every note still open its
  kind's default mark before it ends the session — a decision, question or
  risk waits as `pending` for the owner, a notice or out-of-scope finding
  becomes a `follow_up`; a mark it cannot make only logs. People read and
  conclude the notes with `pf file note` (below).

A step that needs a person's decision hands off `blocked` with the park
that names it (`--park question`, `approval`, `human-gate` or `env`): the
work item parks and its slot and resources are free; the owner's `pf
answer` wakes it (below). A process that exits without a hand-off is
resumed in the same session and reminded to end with `pf step handoff`;
the third time in a row parks the work item (hub status `parked`).

## `pf watch <wi> --transcript` — a step agent's conversation

```
pf watch <wi> --transcript [--step <id>] [--round N] [--spawn N] [--after N] [--limit N] [--max-chars N] [--json]
```

Reads one step agent's conversation — the user's and the agent's
messages, the agent's tool calls with their arguments, the tool results,
model errors and context compactions, in order — from the work item's
capsule on **this** machine, through the local daemon
(`GET /jobs/{wi}/transcript`, [UDS routes](uds-routes.md)). Both step
harnesses' session formats (pi's and Claude Code's) map onto the one
shape below. The capsule may belong to a running work item (its held job)
or a finished one (the capsule its aihub record names under the
project's mapped workspace); a work item with no capsule here — it ran
on another machine, or `pf doctor --prune-capsules` slimmed its capsule
to `artifacts/` — answers no entries (`CORE-404`, or a capsule with no
spawn journal: an empty `dispatches`).

- **Selection.** The capsule's spawn journal lists every dispatch (one
  step process: spawn number, step, round, harness). `--step` with
  `--round` selects one step's round — every dispatch of that step that
  ran in that round, a crash re-dispatch or an owner message's resume
  included; without `--round` the step's latest round, without `--step`
  the latest dispatch's step. `--spawn N` selects that one dispatch
  instead (not with `--step` or `--round`). A step that was sent back and
  ran again has one round per run. A journal line written before the
  round was recorded carries none: select its dispatches by `--spawn`.
- **Paging.** Entries are numbered `seq` from 1 within the selection; a
  page holds at most `--limit` entries (default 200, at most 1000; and at
  most 4 MiB of text) with `seq` above `--after`. `next_after` is the
  cursor of the next page, `more` whether one exists now, `total` the
  selection's size.
- **Truncation.** Every text and every tool input longer than
  `--max-chars` code points (default 4000, at most 65536) is cut to that
  many and marked `truncated`, with its whole length in `full_chars`.
- **A running step.** The work item's latest dispatch is read from its
  harness's live session file — what the harness has written to disk so
  far, a line it is still writing left out — and is marked `running`
  while its step process is alive; poll with `--after <next_after>` to get
  what it appended since. Every other dispatch is read from its copy in
  the capsule's `session/` directory. A conversation that continues
  across dispatches (a resume) is split at each resumed dispatch's start,
  so a dispatch shows only its own part and a round shows each entry once.

`--json` prints the daemon's answer verbatim; the text form prints the
selection, one line per entry (seq, time, `role/kind`, the tool, the
first line of the text or input) and, when there is more, the next
page's command. The answer:

```json
{
  "work_item": "wi_yin8t3hvIKiq",
  "slug": "polyforge#287",
  "dispatches": [
    {"spawn": 1, "step": "build", "round": 1, "harness": "pi", "started_at": "2026-11-30T10:00:00.12Z"},
    {"spawn": 2, "step": "review", "round": 1, "harness": "claude", "started_at": "2026-11-30T10:20:00.4Z"},
    {"spawn": 3, "step": "build", "round": 2, "harness": "pi", "resume": true, "started_at": "2026-11-30T10:31:00.7Z", "running": true}
  ],
  "selection": {"step": "build", "round": 2, "spawns": [3]},
  "entries": [
    {"seq": 1, "spawn": 3, "at": "2026-11-30T10:31:00.912Z", "role": "user", "kind": "text", "text": "# This dispatch\n\nYou are resuming step `build` …", "truncated": true, "full_chars": 9120},
    {"seq": 2, "spawn": 3, "at": "2026-11-30T10:31:04.001Z", "role": "assistant", "kind": "thinking", "text": "The review failed on …"},
    {"seq": 3, "spawn": 3, "at": "2026-11-30T10:31:04.001Z", "role": "assistant", "kind": "tool_call", "tool": "bash", "tool_call_id": "call_49883e", "input": "{\"command\":\"go test ./internal/...\"}"},
    {"seq": 4, "spawn": 3, "at": "2026-11-30T10:31:19.310Z", "role": "tool", "kind": "tool_result", "tool": "bash", "tool_call_id": "call_49883e", "text": "--- FAIL: TestX …", "is_error": true}
  ],
  "total": 4,
  "after": 0,
  "next_after": 4,
  "more": false
}
```

`role` is `user`, `assistant`, `tool` or `system`; `kind` is `text`,
`thinking`, `tool_call` (the arguments in `input`, compact JSON text),
`tool_result` (paired to its call by `tool_call_id`), `error` (a model or
API error) or `compaction`. `at` is the transcript record's own
timestamp. A dispatch whose transcript is not on this machine is marked
`missing`. An entry carries only these fields — never a record's working
directory, environment snapshot, request shape or a credential — while a
tool's output is shown as the tool printed it (cut).

Errors: `DAEMON-400` — `--spawn` beside `--step`/`--round`, or a value out
of range (the CLI refuses these, and a selection flag without
`--transcript`, before asking); `CORE-404` — no capsule of the work item on
this machine, or the work item is unknown at aihub and holds no job here;
`DAEMON-403` — the caller is a step process. A step agent cannot read it
(refused by its token, like `--artifact`); any other caller — a human
session, the workstation, a task agent — can.

## `pf answer` — speak to the current step's agent

```
pf answer <wi> --text "<your words>" [--by <user>]
```

At any time while a step's agent is running, or while the work item is
parked, the words go to that agent
(the owner-message relay; it also wakes a parked
work item, below). The daemon reads none
of them (P0): no option, no reserved word (`cancel` here is just a word;
`pf cancel` cancels). It records them first, then delivers them.

- **Recorded first.** One line appended to the capsule's
  `runtime-state/asks.jsonl`, keyed by its own `at`: `{at, step, spawn,
  kind: "message", text, by}`; `step` and `spawn` are the step addressed
  and the dispatch current when you wrote. The `owner_message` event
  (`at`, `step`, `spawn_n`, `kind`, `by`, `text` — the words verbatim)
  follows the line. `--by` defaults to the configured user.
- **Delivered next.** The step process is alive: the message goes into
  that process through its harness's own channel (claude: a stream-json
  user message; pi: a `prompt` command with `steer`), framed as `Owner
  message from <by>:`, then the words verbatim, then the delivery marker
  `[pf-msg:<at>]` on its own last line. The first line never starts with
  `/`, which pi would otherwise read as an extension command (and refuse
  on its steer path): an owner's `/foo` reaches the model as words.
  Idle, the message opens the agent's next turn at once (`started`);
  mid-turn, the harness queues it and hands it to the model at the turn's
  next boundary (`queued`: claude right after the current tool call, pi
  after the current assistant turn). The process is gone — it crashed,
  the daemon restarted, the step handed off `blocked`: the step's next
  dispatch resumes the same session (claude `--resume`, pi `--session`)
  — a new `spawn_n`, the identity its hand-off is stamped with — whose
  first message is the undelivered owner messages: alone, when the
  conversation ended with its `blocked` hand-off (it holds the prompt
  already); as the `# Owner messages` section of the full prompt
  when the session cannot be resumed (another harness, a gone session, a
  retry after a death, a daemon restart).
- **Delivered means observed.** A message counts as delivered only once
  its marker is seen in the harness's own stream — claude: the
  `command_lifecycle` `started` record of the message; pi: the user
  message carrying the marker; a resumed session: its first turn
  starting — never on the harness's "queued" acknowledgement, which does
  not guarantee the queue survives. Then one more line `{at, step, spawn,
  kind: "delivered", msg_at}` and the `delivered` event (`msg_at`, `step`,
  `spawn_n` — the dispatch that took it —, `kind`, `disposition`: started
  / queued / prompt, `confirmed_by`: lifecycle_started / user_message /
  turn_started, `command_id`). A daemon restart replays exactly the message
  lines no delivered line names, into the step's next
  dispatch; a message whose step is over is never delivered.
- **What it prints.** `message recorded for step <s> (dispatch <n>, at
  <at>): delivered to the step's agent` — or `… queued by the step
  process (a turn is running); delivered at the turn's next boundary`,
  `… no step process is alive; the step's next dispatch carries it`,
  `… the step process did not take it (<why>); the step's next dispatch
  carries it`. The command waits at most 3 s for the delivery proof.
  `--json` answers the daemon's ack: `{status, at, kind, step, spawn_n,
  delivered, disposition?, note?}`.
- **Wakes a parked work item.** A work item parked or paused is
  no longer refused: the message wakes the step concerned — the step's own
  session when it handed off `blocked`; the step that failed after two
  timeouts or three exits without a hand-off; after a failed pending
  write, the writes are replayed first and the lane goes on; after a
  `cleanup_failed` park (polyforge#200), the step-end process sweep
  re-runs first and the lane continues the way the park's reason says —
  a kept hand-off settles without re-running the step (no dispatch reads
  the words), a failed dispatch retries (its dispatch carries them); after a pause,
  the current step. The daemon never reads the words to decide. The
  wake is the owner's door: the command first asks the daemon, which names
  the park (`{status: parked, park, wake}`) and records nothing; then it
  opens, with your own key, the door `pf resume` opens (a parked work
  item's resume-parked route at aihub, with `to: ready`; a paused one's `clean_pause`
  cleared) — a refused door is printed verbatim and nothing is recorded;
  then the daemon records the message like any other and claims the work
  item, and the step's next dispatch carries it. It prints `… recorded
  for step <s> (dispatch <n>, at <at>): the parked work item is woken —
  <how it continues>`. A work item no agent can start (no usable model, a
  candidate composition that failed, a snapshot of another contract or
  with keys this pf does not know)
  stays parked: `DAEMON-409` with reason `WAKE_CANNOT_START`, nothing
  recorded, naming why and the `pf resume` / `pf cancel` lines to run.
- **Refused, nothing written.** No step agent to talk to — the workflow
  is terminal, or the daemon does not hold the work item — `DAEMON-409`;
  empty words, or over 64 KiB
  (`DAEMON-400`); a request with any other field (`DAEMON-400`); a
  disabled Cell
  (`DAEMON-409`).
- **The decision stays the agent's.** The daemon never judges what your
  words mean: the agent reads them in its next turn and goes
  on, parks again, or hands off what you asked for — a
  cancel, a waiver or a send-back, citing your message (`--per-owner`).
  `pf watch <wi> --once` lists
  `owner_message` and `delivered` among the events.
- **Reach.** The daemon's `POST /jobs/{wi}/answer`
  (docs/reference/uds-routes.md): the owner's `pf`; a step or task token is refused `DAEMON-403`.

## The commands a step runs — the workflow's scripts

Every command a workflow step's skill runs verbatim and routes on by exit
code is a script of the workflow itself, never `pf`: verify ("The
verification bar" above), sync, merge, land, run and published
([Step scripts](#step-scripts--syncpy-mergepy-landpy-runpy)), facts and
integrate ([Workflow scripts](#workflow-scripts--factspy-integratepy)),
gate ("The full test gate" above) and fast_checks
([Build's checks](#builds-checks--fast_checkspy) below), run from the lane snapshot as
`"$PF_PYTHON" "$PF_SHARED_DIR/scripts/<name>.py" …`. Their conventions —
the step environment they read, the result file, the shared library
`pfstep`, the container labels — are the
[workflow contract's Scripts section](workflow-contract.md#scripts), and
each script's `--help` is its full reference. pf has no step command of its
own and answers to no `pf-<name>`.

Every script takes `--json --out <path>`: the result file (schema
`pf-step-result/1`) is written atomically and the same JSON printed on
stdout — `command` (the script's file name), `version`, `argv`, `round`
(`PF_ROUND`), `started_at`, `ended_at`, `exit_code`, `verdict`, `heads`
(each repo's HEAD), `summary`, `details` and `logs`. The verdict follows
the exit code alone: 0 `pass`, 1 `fail`, 2 `error`, 3 `partial`. Their
commands run under the step's own `PATH` (with `[daemon] command_path`
set, the daemon's `pf` directory, the harness binary's and the key's
value; else the PATH the station hands its engine, mise's shims first),
their deadline is derived two
minutes under the step's tool window (`--deadline` overrides), and their
containers carry the script's owner label and a fresh boot, a
`pf.verify.expires` deadline and a bounded keep-alive, so a container a
killed step left ends by itself and is removed by the next script's start.

## Step scripts — `sync.py`, `merge.py`, `land.py`, `run.py`

The workflow's own scripts sync, merge, land and run, and
`published.py` and `branch_push.py`
(`workflows/_shared/scripts/<name>.py`; the conventions are
the [workflow contract's Scripts section](workflow-contract.md#scripts)): a
skill runs each as `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/<name>.py" --flag
value …`, written out in full, and names it in `commands:` by its file
name; `--help` is each one's full reference. They change with the lane
snapshot, never with a pf release, and the daemon never runs or reads
them. Their result file is every script's (`pf-step-result/1`, `--json
--out <path>`, the verdict the exit code's), its `command` the script's
file name and its `version` the shared library's (`pfstep/1`); a step
after one checks the result file's `argv` against the line its skill
writes. They connect to no aihub and hold no credential: `merge.py` and
`land.py` run the machine's own git and gh on the step's PATH, every
git call hardened (`pfstep.git`: no hooks, no fsmonitor) and committing as
the lane's own identity.

- `run.py --isolation container|host --repo <name> -- '<line>'` runs one
  line (`bash -c`, from the clone's root); `--plan-from <file>` runs a plan
  — a JSON array `[{"repo", "line"}]` — in order, stopping at the first
  failure. `--isolation` is required: `container` runs each line in the
  repo's verification container (a repo without
  `.polyforge/Dockerfile.verify` at HEAD is exit 2, never the host;
  limits CPUs min(8, cores), memory 16g, pids 4096), `host` on the host
  under the step's own environment. Details: `plan, deadline, runs[{repo, line, exit_code,
  duration_ms, timed_out, not_started, log, output_tail, image,
  container}], not_run[]`. Exit 0: every line exited 0; 1: a line failed,
  was killed at the deadline or never started past it, or the plan names
  no line; 2: a line could not be run as asked (no engine, an image or
  container not had, no Dockerfile in a container run, no such repo), the
  plan is unreadable, the invocation unusable.
- `sync.py [--continue | --abort]` merges origin's default branch into every
  task repo of the capsule, in place, in name order — or, when the
  capsule's fixed target branch is set (`runtime-state/target-branch.json`,
  a sub-ticket's), that branch in the default branch's place: only
  `origin/<target>` is fetched and merged, the record's
  `default_branch`/`default_head` fields carry it, and a file that is
  there but cannot be read, or a branch missing on origin, is not judged
  (exit 2) naming why, never a fall-back to the default branch. A
  branch with no
  commit of its own is fast-forwarded; the conflicts the merged branch's
  `.polyforge/integrate.conf` makes mechanical are resolved (a `regen=`
  file taken from the default branch and written again by its command on
  the merged tree, once nothing else conflicts) and the merge
  committed; a real conflict is left in progress and its files listed —
  the agent resolves them in place and runs `sync.py --continue`, which
  refuses a residual conflict marker, an unmerged or unstaged path, a
  changed mechanical resolution and a resolved text file that drops a line
  both parents (`HEAD` and `MERGE_HEAD`) carry, commits each merge and rewrites the same
  result file (`conflicts` emptied, `resolved` filled, `after` the merge
  commit). `sync.py --abort` abandons the run — what the sync agent runs
  before it hands off `rewind` or `cancel` on the owner's word: every
  merge the record left in progress is aborted (nothing reset; a merge the
  run already committed stays), the record is removed and the result is
  written marked `aborted` (a pending repo keeps its `conflicts` and an
  empty `after`), exit 0 also when nothing is in progress. The run's
  record, `syncing.json` beside the result, carries the step round it ran
  in (`PF_ROUND`) and makes a crash re-entrant: a plain `sync.py` that finds
  a record of another round supersedes it (its leftover merge aborted, the
  sync started over from HEAD, nothing reset); one that finds a record of
  its own round aborts a leftover merge, refuses a repo whose branch or
  origin moved, refuses (exit 2, nothing reset) a HEAD that moved past
  `before` with commits that are not the sync's own merge, resets any other
  HEAD that is neither `before` nor a recorded merge back to `before` (the
  commit kept under `refs/polyforge/discarded/pf-sync/<UTC time to the
  nanosecond>`, the namespace pf-sync used) and merges
  again; the record is removed when the run settles. Details: `round,
  aborted, repos[{name, branch, before, after, default_branch,
  default_head, fast_forwarded, mechanical[], conflicts[], resolved[],
  notes[], incoming[], discarded[], aborted}]`. Exit 0: every repo synced
  (or `--abort` done); 1: a real conflict is pending (or `--continue` found
  one still unresolved); 2: not judged (no task repo, a linked worktree, a
  fetch that failed, work committed on top of the run's record,
  `--continue` with nothing to continue).
- `merge.py --publish <publish.json> --verified <result.json>
  [--landing-out <file>]` merges the
  published PRs (`{repos: [{name, branch, pr_url, head, skipped_reason}]}`)
  at the heads the verification's result file carries, `gh pr merge
  --merge --match-head-commit <verified head>`, every repo judged before
  anything merges: a PR MERGED already is taken by the landing rules
  (its branch side is the verified head, `how:
  merged`; or, merged outside the lane, its merge commit is on the default
  branch and contains the verified head, `how: merged_elsewhere`); an open
  one must target the default branch, head the published branch and stand
  at the verified head, and origin's default branch must still be at the
  base the verification result records (`details.repos[].base`, when it
  records one) — the capsule's fixed target branch, when it carries one
  (`runtime-state/target-branch.json`, a sub-ticket's), is the default
  branch's stand-in in every one of these places, and a FAIL over it
  carries the same moved-base substring. No PR branch is updated with the default branch: a default
  branch that advanced after verification, or a forge refusal, is the sync
  step's again. Details: `repos[{name, pr_url, branch, head,
  published, merge_commit, how, branch_side, by_this_run, why}]`,
  `merge_commits`. In the human-merge mode (the work item's frozen step
  modes, `runtime-state/step-modes.json`, name this step `human` — the
  project declared `steps.<project>.merge.by: human`) the script asks the
  forge for nothing and never judges the default branch's freshness: a
  MERGED PR is taken by the human landing rules — only a merge commit
  carrying the verified head as its branch side lands it, as `how:
  merged_by_human`; a PR merged by rebase or squash (recognised by the
  patch-id fingerprint: every commit of the branch replayed, or its whole
  diff in one commit) is refused by name — only a merge commit lands a
  change, the summary saying to revert it and merge again with a merge
  commit — and it, a PR closed without merging, one merged with content
  that does not match the verified change, or one still open is exit 3 — the step parks the work item, never a FAIL back to `sync`,
  and the landed set is not taken. Exit 0: every PR landed; 1 (never in
  the human mode): a PR moved, is closed or
  retargeted, was merged elsewhere off the verified head, the default
  branch advanced after the verified version (origin's default branch is no
  longer the verified base), or the forge refused (the later PRs stay open; the merged ones are landed and a
  re-run takes them); 3 (the human mode only): a PR is not landed and the
  owner is asked; 2: not judged (an unreadable file, a published repo
  the verification names no head for, gh or git unreachable). On exit 0
  `--landing-out` gets the landing record (`{state: landed, repos[{repo,
  pr, head, light_verified_head, merge_commit, accepted}],
  merge_commits}` — or, the capsule's fixed target branch set, `{state:
  landed_on_target, target, …}`, a state no `integration.state=landed`
  filter takes: the verified head as the head and the light-verified
  one; a `merged_elsewhere` repo's head its branch side, `accepted:
  true`) — `merge_commits` naming, per repo, the commit set the change
  landed as, oldest first, each `{sha, merge}` (every landing it takes is
  a merge commit; the integration lane reads it to name the work item a
  landing commit belongs to) — which the merge skill registers with `pf step hub wrap-attrs
  integration`; on any other exit a stale one is removed.
- `published.py --publish <publish.json> --verified <result.json>
  [--record-out <file>]` records the published PRs of a work item whose
  lane does not merge them — develop's `publish` runs it when its project
  skips `merge` (the lane's last step then). It reads both files as
  `merge.py` does and checks each published repo's head against its
  verified head; it asks the forge nothing and merges nothing. Details:
  `publish, verified, repos[{name, pr_url, branch, head, published, why}]`.
  Exit 0: every published head is the verified one; 1: a published head is
  not (the PR moved after the verification); 2: not judged (an unreadable
  publish or verified file, a published repo the verification names no
  head for, a task repo missing). On exit 0 `--record-out` gets the
  published record (`{state: published, repos[{repo, pr, head,
  light_verified_head}]}`: the landing record's shape without a merge, the
  verified head as both heads), which the publish skill registers with
  `pf step hub wrap-attrs integration`; on any other exit a stale one is
  removed. A published work item has landed nothing, so no batch counts it
  until a person merges.
- `branch_push.py [--unit <id>]` pushes the work item's feature branch
  (`polyforge/<capsule directory name>`, the one publish opens its PR from)
  at HEAD for every task repo carrying a commit no origin ref holds —
  develop's build runs it after each verified unit and at its close. Origin
  lacking the branch or holding an ancestor of HEAD: pushed; at HEAD already:
  no push; anything else: nothing pushed, never forced. A commit to push
  without the dispatch's signature line (`PF_COMMIT_TRAILER`; not judged when
  unset) stops that repo's push, state `unsigned`, the shas in `unsigned`.
  Each repo pushed or at
  HEAD appends `{repo, branch, sha, unit, at}` to
  `artifacts/build/pushes.jsonl`, the record `facts.py handoff` reads.
  Details: `branch, unit, repos[{name, head, state, remote?, unsigned?, why?}]`. Exit 0:
  every such repo on origin at HEAD; 1: an origin branch diverged or a commit
  to push is unsigned; 2: not
  judged (origin unreadable, a push failed).
- `land.py --batch <batch.json> [--repair <repair-plan.json>]` lands an
  integration batch's repair branches: the batch is the collect step's
  result file (its `heads` the pins, its `details.gated` the gated repos,
  its `details.repos.<repo>.branch` each repo's target branch); each entry
  of the repair step's plan (`{brief_round, repos: [{name, branch, base,
  head, units, items}]}`; a missing file is a step that never ran) is
  pushed, its PR opened and merged onto the repo's target branch matching
  the pushed head, each merge preceded by `pf step lock-check`, and the
  clone checked out at the merge. The plan record (`--plan`; default
  `land-plan.json` beside the result) makes it resumable: a merged PR of
  this very head is read back, a refused merge keeps its PR. Details:
  `fixes[{name, branch, units, items, head, pr, merge, why}]`, `branches`,
  `heads` (the pins, each landed repo's its fix's merge — also the
  result's `heads`) and `gated` (the batch's and every repo a fix landed
  in). Exit 0: every planned fix landed (or none was planned); 1: a fix
  did not land (the forge refused it), kept in the plan; 2: not judged (an
  unreadable batch, plan or repair plan, a missing clone, git or gh
  unreachable).

## Workflow scripts — `facts.py`, `integrate.py`

Two of the commands a step's skill runs are the workflow's own scripts,
not `pf`'s: `workflows/_shared/scripts/facts.py` and `integrate.py`
(they replaced `pf-facts` and `pf-integrate`). They ship
in the lane snapshot (docs/reference/workflow-contract.md, "Scripts"), so
they change with the workflow, never with a pf release; a skill runs them
as `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" <kind> …` and names
them in `commands:` by file name, as develop's verification runs
`verify.py` ("The verification bar" above). `--help` is each one's full
reference. They write the same result file every script writes (`pf-step-result/1`,
its `command` the script's file name, `facts.py` / `integrate.py`, as
`verify.py`'s is: the files' readers check it), connect to no aihub and
hold no credential.

- `facts.py <kind>` computes the facts a review reads about a build's
  delivered tree: `plan-conformance` (the plan's `## Units` declarations
  against the diff both ways, and the plan's `## 已定对照` mapping against
  the work item's decided rulings — every section of its content opening
  `## 已定`: each item, numbered across the sections, mapped to a unit or
  a `none` reason; an unmapped ruling is red, named with its number and
  text; a ticket without such a section asks for no mapping section, an
  unmaterialized work item reads as no ruling and a corrupt one is not
  judged; a declared path is repository-root relative, and a path relative
  to a nested project root — a directory carrying its own tracked
  `.polyforge/verify-scope.conf` — names that root's file when the change
  base's or HEAD's committed tree holds it under exactly one such root: a
  repository-root path wins and an ambiguous relative path stays
  undeclared), `build` (each unit resolved, its commit
  pair test-first — a docs-only ticket, every criterion covered `doc` in the
  plan's `## Coverage` and every changed path under `docs/` or a `*.md` file,
  reports no unit and passes, `details.docs_only`, while any other change
  with no unit is red and the summary says why it is no docs-only ticket — its `test_weakened` hunks and, with `--replay`, its run
  replayed on the tree of its test commit — a unit declared `pre_existing_red`
  (its reproduction test already exists and is red before the change, so it
  reports no `test_commit`) replays on the tree of the change's base: red
  there is its red evidence, and a run that exited 0 there fails the unit;
  each replay is bounded by its own limit — the unit's self-reported
  `timeout` in units.json, else `--unit-timeout` (10m) — and a run its own
  limit kills carries no red evidence: an evidence problem, exit 1, the
  problem naming the unit and its limit (a red-state run must exit
  non-zero within its limit, never hang), while only a kill by the whole
  run's deadline stays not judged —
  where it replays: `--isolation host` on the
  host under the step's `PATH`, `--isolation container` in the
  repo's verification container (exit 2 when its HEAD carries no
  `.polyforge/Dockerfile.verify`), neither: the container when HEAD
  carries one, else the host; a replay is red only when its run failed
  on its assertions — one that could not run there, a build, setup,
  compile or import error, a missing module, or a line the repository
  itself declares as its toolchain's own (`not_runnable_rule=` in the
  `.polyforge/verify-scope.conf` governing the replayed run's cwd — its
  browser preflight's text, for example), in its output, is reported
  `not_runnable`, a difference to class (exit 1), never red), `carries` (every e2e suite the build added
  or changed declares a `carries:` that covers it), `analysis` (the change analysis's own
  close check — the same shared validator verification's `--analysis` check calls: every
  listed entry judged statically — its repo, its run's shape, its file at HEAD, its name
  inside it — and each taken one's run executed once at HEAD and judged by its marker,
  the cut tail named over the supplement cap; a red names the entry and the rule it
  violates, and the build must fix it before its hand-off; the machine selection records the
  analysis carries (`selected`) are judged statically by the same shared validator — a stale
  head, a non-green selection or a command without green evidence is red, never under the
  supplement cap — while a touched repo carrying none is the build step's own rule to demand
  and review's to judge) and `micro-bounds
  --plan <evidence.json>` (every changed path inside the repo's
  `micro_path=` at the change's base; the credential plan), and `handoff`
  (the mechanical facts develop's build `done` gate reads, `facts_proof`:
  `build --replay`, `plan-conformance`, `carries` and `analysis` judged
  in-process, then the close's own records and the change's added lines —
  `artifacts/build/reconcile.json`'s acceptance table (every criterion of the
  judged list once, with its check and a `pass`, or `manual` with a reason,
  result; a behavior-changing one naming units the replay saw red) and its
  behavior-change table (or `{"none": "<why>"}`, every changed `golden_path=`
  file named); the plan's `## Pinned tests` (or a stated none), each one in the
  change analysis; every unit's test-quality lines (`Observes:`, `Expected
  from:`, `Catches:`, `Stays green on:`); a fixed wait added to an e2e suite; an
  added test line that is not hermetic (a host home path, the real home
  directory, a fixed port, a write under `/etc`, the default locale); an added
  swallowed error or skipped prerequisite (`|| true`, `|| exit 0`, `set +e`, a
  pipe in a shell file without `pipefail`, `command -v x || …`, an empty catch);
  a relaxed gate — an added skip or xfail, a raised timeout or budget, a lint
  suppression or downgrade, a removed check or loosened selection key of
  `.polyforge/verify-scope.conf` (a removed `release_check`, `env_umask` or
  `env_tool` line among them), an added line of a `relax_path=` file — or a
  lint exception, each standing only on a `pf-relax: <reason>; until=<date>;
  by=<approver>; approval=decided:<n>|note:<id>` line whose approval is a
  decided ruling of the work item or a run note in state `agreed` (`pf step
  note list`), every one listed in `details.relaxations`; the feature branch on
  origin at HEAD with every unit's implementation commit inside a push
  `branch_push.py` recorded; and each `handoff_check=` the repository declares,
  run in the repo with `PF_CHANGE_BASE` set; a `handoff_exempt=` file takes no
  added-line rule; and every file the change leaves under `.polyforge/envs/`
  (D18): a secret-shaped literal anywhere there, or an environment
  declaration `pf-env/1` refuses, is a hit, an address-shaped literal a
  notice in `details.env_notices`
  ([config](config.md#polyforgeenvsnamejson--environment-declarations));
  and every commit of the change (no merge, none the daemon authored) ending
  with a signature line of `PF_COMMIT_TRAILER`'s shape (D19; not judged
  when the variable is unset — `fixup` judges the fix's commits the same
  way, X5, and `branch_push.py` refuses to push an unsigned one). A sub-item it cannot judge is a
  hit; the rules and their conf keys are read at the change's base,
  [config](config.md#polyforgeverify-scopeconf--the-verification-bar)). Exit 0: the
  facts hold; 1: a difference to class (`handoff`: a hit); 2: not judged.
- `integrate.py collect [--pool <file>]` pins each task repo's target
  branch (the batch's attrs `integrate.branch`, else each repo's default
  branch) and takes the range from the end of the branch's newest finished
  batch (else the newest green tag in it) to the head now: every
  first-parent commit a landing (`pfstep/landings.py`: the work item a
  landing record or the message names, else unticketed with its author),
  each repo with a landing gated; it also reads the branch's active known
  reds and the tests earlier batches judged flaky; another unfinished
  batch on the branch refuses it. `integrate.py handoff --batch <file>
  --land <file> --gate <file> [--triage <file>] [--lane <lane>] --ops-out
  <file> --decision-out <file>` settles a gate's outcome: the result
  (`green`, `red` — `new_red` false when only active known reds failed — or
  `empty`, written to the decision file),
  one urgent fix ticket per culprit landing (relation `fixes` to the
  culprit's work item, attrs `claim_for` its reporter and `known_red` its
  reds), one for the reds no landing is blamed for, and the active known
  reds settled `fixed` or `not_fixed` — all as hub writes (`[]` when none).
  `integrate.py close --batch <file> --decision <file> [--land <file>]
  [--gate <file>] [--triage <file>] [--handoff <file>] [--calls <file>]
  --record-out <file>` checks the decision against the gate files (the
  triage of this very gate run — its `gate_run` the gate result file's
  sha256 — whose regate ran is the gate's result) and assembles the
  batch's record `integration_batch` (`result`, `new_red`, `branch`, `from`,
  `main` — the batch's end per repo —, `tags` on a green batch, `landings`
  `[{repo, sha, ticket, tickets, how, at}]`,
  `landing_count`, `items`, `fixes`, `fix_tickets`, `culprits`,
  `known_red`, `flaky`, `refused`/`empty`, `closed_at`, and `gates`: per
  gated repo the deciding gate run — the regate when the triage ran one —
  as `{commit, passed, run, incomplete, commands: [{name, phase, exit,
  timed_out, unmet, not_run, log}]}`, each `log` the gate's machine label
  and the path inside the capsule, `<machine>:artifacts/…`, never a host
  path; a log outside the capsule is left out). collect reads the
  hub through the step's own reads (`pf --json step hub list` / `get` on
  the `pf` of the step's `PATH`, for the capsule's `capsule.json` project
  and lane); `--pool <file>` names a file of work items instead. Exit 0
  when computed (refused and empty are facts of the details), 2 when an
  input is unreadable, a fetch failed, the gate step's decision disagrees
  with the gate files, or every judged repo passed and one carries no
  green tag. `integrate.py count --branch <b> --project <p> --repo
  <name>=<clone>… [--from <file>] [--landings N] [--frozen]` counts the
  landings a branch saw since its last batch over fetched clones: exit 0 when the landings since
  `--from` (else the newest green tag; none at all: one landing fires once
  to set a start) reach N (default 3; 1 when frozen), 1 when not, 2 when
  unreadable.
- `scope_ready.py [--repo <clone>]… [--engine <path>]` (the workflow's
  script, no result `command` of a former step command) is the
  scoped-gates readiness check (`pf doctor`'s row until the engine moved
  into the workflow): whether the engine is there and each clone is
  scoped-ready — its manifests and `.polyforge/verify-scope.conf`, read
  only. Exit 0 ready, 1 not ready (each problem named), 2 when no clone is
  named or one is not a git clone.
- `components.py --repo DIR [--rev REV] [--json]` (the workflow's tool) is
  the epic-upgrade analysis's component division: each named clone's
  origin/HEAD (else HEAD) commit tree — never the work tree, never a
  fetch — read for the conf's `component=` declarations and `epic_*`
  thresholds and the generic division, answered as one block per
  repository (a line report, or schema 1 with `--json`): the components
  with their path ranges and sources, the commit read, the effective
  thresholds with their sources, and a per-repository error entry when a
  clone cannot be read. Exit 0 whatever an entry says (each named), 2
  when no `--repo` is named.
- `release.py --capsule DIR [--batches FILE] [--known-red FILE] [--now
  STAMP] [--pre-release FILE] [--pins-out FILE]` (the release lane's
  script) is the release step's release-object resolver: the release
  object is the latest finished integrate batch on the owner repo's
  default branch — its pinned commits, never a branch head — and only
  while it is releasable. It resolves the owner (the one repo of the
  capsule carrying `.polyforge/release.sh`) and its default branch,
  reads the project's integrate batches (any status) and the branch's
  known reds (`--attr known_red.branch=<branch>`) through the step's hub
  (`pf --json step hub list`, held to the release step's `hub` verbs;
  `--batches` and `--known-red` name snapshot files instead), and
  answers what the lane does: exit 0, verdict pass and decision `fresh`
  (the owner pin carries no release tag) or `resume` with its `version`
  (the owner pin carries exactly one `v*` tag — the same release
  resumed, whoever claimed it, never a second version of one commit),
  writing the pins file `--pins-out` names — `{batch, repos: {<repo>:
  <sha>}}` — the procedure's whole input (`--pins`); exit 1, verdict
  fail, a named refusal whose summary begins with the code:
  `PF-RELEASE-NO_GREEN_BATCH` (no batch of the branch ever finished; a
  record without a `branch` predates branch lines and counts for none),
  `PF-RELEASE-BATCH_RUNNING` (a batch of the branch is not finished),
  `PF-RELEASE-LATEST_NOT_GREEN` (the latest finished batch is red, or
  pins nothing), `PF-RELEASE-KNOWN_RED` (a known red of the branch is
  neither fixed nor waived with a reason, a signer and an end later
  than now — `--now` replaces the clock; a red batch with `new_red: false`,
  where only known reds failed, releases exactly when every one is waived so),
  `PF-RELEASE-ALREADY_RELEASED` (two or more release tags on the owner
  pin, or a release tag the recorded pre-release list lacks on a commit
  that is not the owner pin), `PF-RELEASE-PIN_OFF_DEFAULT` (a batch pin
  no longer on its repo's origin default branch),
  `PF-RELEASE-UNPINNED_OWNER` (the batch's main names no commit for the
  owner), `PF-RELEASE-AMBIGUOUS_OWNER` (two or more owner candidates);
  exit 2, not judged: an unreadable input — the hub, a batch record
  whose `closed_at` is no RFC 3339 time, whose `main` names a repo no
  clone is of or whose shas are not full commit ids, a fetch, an origin
  default branch that cannot be resolved. The batch and known-red rules
  are the release gate's too (`conformance/tables/release-gate.json`
  holds the vectors both replay). A capsule repo the batch does not
  cover is not part of the release (named in the details), and the
  pre-release list (`--pre-release`, default
  `<capsule>/artifacts/pre-release-tags.txt`) is only read, for its
  guard; `verify`'s immutability check keeps it.

The verification-scope engine is the workflow's too:
`workflows/_shared/scripts/verify-scope`, with its dependency-audit helper
`audit-deps` beside it. A step finds it in its lane snapshot,
`$PF_SHARED_DIR/scripts/verify-scope` (read-only there: `python3 <path>`) —
`verify.py`'s only engine when `--engine` names none; a hand run uses the
release checkout's copy.

## Build's checks — `fast_checks.py`

Build's per-unit bar and its on-the-spot unit check are one written
command, `workflows/_shared/scripts/fast_checks.py`, run from the lane
snapshot as `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/fast_checks.py" …` and
named in the skill's `commands:` by file name. It ships in the snapshot,
so it changes with the workflow, never with a pf release; `--help` is its
full reference.

- `--repo <name>` is the per-unit bar: it runs the scope engine's
  `--json` report — the default report, the one the model ran by hand —
  in the repo clone and executes the commands whose `phase` is `fast` or
  `scoped` group by group — a command's group is the group its report
  bound it to (polyforge#244) else its report's root, the groups side by
  side at most `--parallel N` at once (the report's declared
  `full_parallel`, else default 2; one group, or `--parallel 1`, is the
  serial plan), each group's own commands in the plan's order — each in
  its report's `root` (a nested
  root the changed paths reach is a repository of its own: its report
  runs in that subdirectory), with each entry's own declared `timeout`;
  a command missing a declared `requires_env`/`requires_cmd`
  prerequisite is skipped and its reason recorded; the full phase never
  runs, and the run never stops at a failure. `--phase fast` narrows the
  run to the fast commands alone (the per-unit bar's own shape: the
  scoped selection is the close's, never the per-unit's), and a
  repeatable `--root <dir>` to the named engine roots — `.` the
  repository's own root, a nested root its directory, a name that is
  neither a usage error naming the roots there are — the roots a
  narrowed run never asks keeping their green entries carried in the
  result file; without the flags every root the change reaches runs,
  exactly as before. A green command whose key — its text, its root's
  subtree tree hash of the working tree (tracked modifications plus
  untracked, unignored files; the repository root's key counts the whole
  tree, nested roots included), its sorted declared prerequisites — the
  previous run in the same result file already proved is recorded
  `reused` and not executed, its evidence (the original log path,
  `exit_code: 0`) kept; a red, timed-out or flaky-confirmed result, or
  any changed key dimension, runs again, and a previous result file
  that is missing, unreadable or not a usable result is no cache: every
  command runs, never a usage error. A red command's failing
  units are located from its output and each re-run once by its derived
  targeted re-run (verification's own rules, `pfstep/rerun` and
  `pfstep/flaky`), and a pass is recorded flaky; a red command every
  failing unit of which re-ran flaky is then confirmed the way
  verification confirms its bar — by its first-run output's completion
  proof (`pfstep/completion`) or by one whole re-run exiting 0 — and
  only such a command turns green. A unit still red after its one
  re-run is judged on the change's baseline — the same judgment
  verification's pre-existing phase runs (`pfstep/preexisting.py`, one
  entry): a throwaway worktree of the merge-base, the report's declared
  base setup, then the unit's own targeted re-run there. The classes:
  `pre_existing` (the base fails the same way, its signature and the
  baseline commit recorded — not this change's red, the run may pass),
  `this_change` (the base lacks the test, or it passes there) and
  `undetermined` (anything the base runs could not settle — fail
  closed, the red rules hold). A pre-existing failure is excluded from
  its command's confirming re-run by the skip form
  verification uses (go `-skip`, `E2E_SKIP`, pytest `--deselect`); a
  command that cannot exclude it keeps a residual whole-command
  failure. Details: `repo, engine,
  reports[{root, mode, commands}], commands[{name, phase, root, cmd,
  exit_code, timed_out, not_started, duration_ms, log, skipped,
  skip_reason, tree, prereq_key, reused, carried, units[{kind, name,
  file, status, flaky, detail, class, signature, head_signature,
  base_detail, rerun_log, not_rerun}], confirmed, complete,
  not_confirmed}], baseline{commit, ref, setup, ran, note}, reds[{command,
  unit, kind, file, class, signature, base, detail}]`. Exit 0: every
  command that ran exited 0 or turned green through its flaky re-runs
  and confirmation, was reused, or carries only reds the baseline
  proved pre-existing; 1: a command stayed red after the flaky phase,
  its baseline triage or its confirmation — a red classified this
  change's or undetermined — or
  was killed at its timeout; 2: not judged (no such repo, the
  engine missing or failing, an unreadable report, a repo the engine
  planned no command for).
- `--repo <name> --close-scoped` (with `--reuse <file>`, repeatable, and
  `--unit-runs <units.json>`) is
  the build close's own mode: it plans the same light-tier selection verification's light tier
  plans (one shared implementation — the same engine
  `--json --light --base <merge-base>` request, the same choice, the same
  nested roots) over the repo's final tree and executes it in the
  repository's declared verification image when its HEAD carries
  `.polyforge/Dockerfile.verify` — the same isolation and image/tool-cache
  machinery verification's boxes use (the image built from the committed
  Dockerfile's bytes, reused while they are unchanged), one container per
  group for the selected commands (a container's reap kills every process
  in it after a command, so commands sharing one container would kill
  each other), the close's own container for the engine asks, the re-runs
  and the baseline's base worktree —
  and on the host otherwise, the result file recording
  which isolation ran (`details.isolation` `host`/`container`, with the
  container's own record in `details.container` when one ran), the
  per-unit `--repo` run always on the host; a container the close cannot
  build, start or keep is the run's error (exit 2, never a red of the
  change's, never a host stand-in); a command a `release_check=`
  declaration selected is never run by fast_checks.py in either mode
  (verification runs it on the host; the close names what it left in
  `details.release_checks_left`), and the close records
  `details.reuse_basis` — the head and working tree its commands ran over
  and the environment they ran in, the input of verification's `--reuse`;
  the close's order is fixed: the scoped selection green, then the facts,
  then the self-review, then the hand-off, and once the scoped selection
  has run a step that changes no code does not re-run it (the reuse key is
  the command text, the root's subtree tree hash and the declared
  prerequisites, so changing artifacts alone is not a code change) while a
  changed tree re-runs only itself and on a host close reuses the untouched roots by `--reuse` (a boxed close consumes none), and a
  red is reported from the result file's own baseline record
  (`details.baseline` and its `reds[]` classification), never reproduced by
  hand on the base worktree;
  once per touched repo, after its fast checks; a command whose reuse
  key — the same key the `--repo` run reuses by: its root, its text as
  its own report gave it, its root's subtree tree hash of the working
  tree, its declared prerequisites — a green-in-one-run entry in a
  `--reuse` result file of this repo already proved (never a red or
  flaky-confirmed one, never an entry an older run wrote without its
  key fields) is reused, not re-run — on the host close alone: a boxed
  close consumes no `--reuse` green evidence (the same-tree host run
  proves nothing inside the image), keeping the image and tool caches
  shared and an unusable `--reuse` file the error it always was — and a red command keeps the per-unit
  bar's one
  targeted re-run, its baseline triage and whole-command confirmation,
  the selected commands in each group's own container when one was
  declared, the engine asks, the re-runs, the baseline triage and the
  whole-command confirmation in the close's own container;
  `--parallel <N>` overrides the plan's parallelism (a positive integer;
  1 runs the plan serially — the comparison baseline and the manual
  override), for the per-unit and the close run alike;
  `--unit-runs` names the build's `units.json`: the files its test
  commits touched are protected, never pre-existing (a test this change
  authored is this change's red), an unusable file is exit 2; a selection the engine
  answers with the full tier, or a selected command that cannot run,
  records `incomplete` with the reason kept and exits non-zero, claiming
  nothing (the full bar stays `verification`'s; the owner decides a
  full-tier fallback) — except a root or nested root whose conf pins
  `stack=none` with no fallback diagnostic: its full answer is its
  declared bar, run and recorded like a light selection. The result's `details.selected` is the change
  analysis's machine selection record — the repo's head, tree, base and
  default branch, the engine invocations, the conf's identity, the
  selection's paths and suites, every command with its evidence (or its
  reuse source), and the status: `green`, `pre_existing` (every red the
  baseline triage kept is pre-existing — nothing this change's, exit 0,
  the shared validator's green-equivalent evidence; `details.baseline`
  and `details.reds[]` record the judgment, same shape as the `--repo`
  run's), `red` or `incomplete` with its
  reason. Exit 0: every selected command green (reused or run), or its
  only reds pre-existing on the baseline; 1: a
  command stayed red after the flaky phase, its baseline triage or its
  confirmation, or the selection is red or
  incomplete; 2: not judged (no such repo, the engine missing or failing,
  an unreadable report, a repo the engine planned no command for, an
  unusable `--reuse` file, an unusable `--unit-runs` file, a declared
  verification container not built, started or kept).
- `--check-units <units.json> [--unit <id>]` is the on-the-spot unit
  check at record time: it re-runs the build's recorded unit runs as
  written (each unit's own `argv` in its own `cwd` of its own
  `repos/<repo>`) and judges each by `verify.py`'s own marker rules
  (`pfstep/unitruns`, the one implementation): a unit passes when it
  exits 0 and one output line matches its marker; a marker problem, a
  red run or no matching line — a marker wrong by one `$` against a
  suffixed output line — is red on the spot, the result naming the unit,
  its marker and the closest output line. A unit's run is bounded by its
  self-reported `timeout` in units.json, else the shared 10m default —
  a run its limit kills is an evidence problem, the why naming the
  limit (a red-state run must exit non-zero within its limit, never
  hang). A red unit declared `pre_existing_red` is re-run once, and a
  pass records it flaky with both logs; a unit the lane just wrote is
  never re-run — red it stays. Details: `units_file, units[{id,
  check, repo, cwd, argv, marker, passed, flaky, why, exit_code, log,
  rerun_log, closest_line}]`. Exit 0: every checked unit passed; 1: a
  unit is red; 2: not judged (an unusable units.json — an invalid
  self-reported `timeout` included — `--unit` naming no unit, a file
  naming no unit).

The logs of both modes go to `<log-dir>/<n>/<repo>/<seq>/command.log`,
one directory `<n>` per run (a later run's executions never overwrite a
reused entry's original log), the log dir being `--log-dir`, else `logs/`
beside `--out`, else the capsule's next `runtime-state/fast-checks/<n>`
(a .gitignore keeps them out of the capsule chain).

## `pf config` — cli.toml and hot reload

`pf config` is the one supported writer of `cli.toml` and the per-Cell
`cli-<profile>.toml` files. It is Cell-scoped through the profile resolver
(`default` → `cli.toml`, a named Cell → `cli-<profile>.toml`, where a
Host-only key is refused); `--host` (anywhere after `config`) selects the
Host scope — `cli.toml`'s Host-only keys — and is refused together with
`--profile`; `--config PATH` addresses that one file only. Every write asks
the running station to apply the file right after it lands (`POST
/config/reload`; dev.29 has no separate `reload` subcommand, cut-list M5 — the
host page's settings write through the same path). A changed connection
drains: the reload reports a
same-identity `api_key` rotation `pending-drain` (the Cell refuses new
submits and automatic claims `DAEMON-409` naming the pending
connection rotation — nothing is queued; an analysis request waits queued —
until idle: no job record, nothing
queued and no running one-off task; held work blocks the switch, and no
admission can race it; then it switches by itself — `GET /profiles` shows
`draining`), and refuses a changed `server` or another user's key
("create a new profile"). An `api_key` removed from the file
(`unset api_key`) is reported `pending-restart` and on `GET /profiles`: the
Cell keeps its effective key until the Host restarts, then holds none and
refuses AIHub business naming the missing key (a named Cell's file without
one is invalid); a same-user key set later is `applied` at once. The verbs:
`get <key>` (effective value + source `flag|env|file|default`),
`set <key> <value>`, `unset <key>`, `list` and `validate` (no
write); dev.29 dropped `workspace` (TS-SPLIT §9.1 K-2: `pf workflows --cwd`
is the read of a workspace's chains), `reload` (M5) and `migrate`
(cut-list D6), each now an unknown subcommand. A key is a flat name
(`server`, `claude_bin`, …), a `[daemon]` key (`max_concurrent_jobs`, …), a
the host default chain
(`step_tiers.default '<JSON list of <harness>:<model>[:<effort>] candidates>'`
— flat, machine-level and Host-only: `--host` or the default Cell writes
it, a named Cell's scope refuses it; `set` refuses any other
`step_tiers.<name>`, an older release's capability tier that is never
read, polyforge#316), a memory_policy list
(`memory_policy.<default|project>.record|skip '<JSON list>'`, which needs
`--workspace <mapped path>` or `--cwd <dir>` and writes only that path's
entry) or a whole `[workspace."<path>"]` section (`projects=a,b,c`).
`unset` may remove a Cell's last section: the Cell is **unbound** — its
data plane serves, its execution plane closes at once (`execution_disabled`
on `GET /status` / `GET /profiles`, stderr notes it), refused `DAEMON-409`
naming the work while the Cell holds any (a job record of any state, a
queued or claiming submit, a submit still writing its queue entry, a
running task) — and the next section opens it
with no restart ([config](config.md#workspacepath--the-repo-mapping)).
Every Cell of the machine may be unbound: the station runs all the same
and it serves every Cell's reads. A
`set` that maps a project another section of the Cell already maps is
refused `project "<p>" is already mapped to workspace <dir> in this Cell`,
nothing written: moving a project is two writes, unmap then map.
`pf config list` is the one read face of the
per-path memory_policy blocks and the `[step_tiers]` table; `get` refuses
them pointing at it. Writes preserve every
other byte, are crash-atomic, keep the mode (a new file is `0600`) and
pass the same validator the loader, station and doctor use, and serialize
with every other writer of the file (the station's own included) on a lock
directory beside it (`<file>.wlock`, removed when the write ends); a
refused write leaves the file untouched. `api_key` is write-only: stdin only,
never argv, never emitted.

In a directory several Cells map, a `steps.<project>.…` or
`memory_policy.<project>.…` key selects the Cell mapping that project;
`memory_policy.default.…`, a `[workspace]` section, a flat key and
`list` need `--profile` (or `--host` for a Host-only key), else
`DAEMON-400`; `validate` is unaffected. A `set` of a `steps.<project>` key no Cell maps
in that directory is written with a stderr note that it governs nothing.
A `set` or `unset` of a `[workspace."<path>"]` section — in any Cell's
file — is judged against the other Cells' files on disk before it is
written: a write that would add a conflict (one directory where both
Cells map a project, or a workspace strictly inside another Cell's) is
refused `DAEMON-409`, exit 1, and the file is untouched —
`config: the [workspace] mapping of <file> (Cell <profile>) would conflict with another Cell — Cell <other>: <reason>; nothing was written: …`;
a conflict already on disk does not block a write that keeps it or
removes part of it. The station's reload of any Cell's file whose new
mapping would conflict with another serving Cell's live mapping (a hand
edit, say) is refused `DAEMON-409` and applies nothing:
`config reload: the [workspace] mapping conflicts with a serving Cell — Cell <profile>: <reason>; nothing was applied: …`.

The running station applies live keys on the write (`max_concurrent_jobs`,
`cell_max_concurrent_jobs`, `step_timeout`, `stall_window`, `agent_language`, `claude_bin`,
the host default chain — reported `applied` as one `[step_tiers]`
outcome; the Host's reload swaps the live snapshot every dispatch's
composition reads, so the next dispatch takes it, polyforge#286), takes the
`[memory_policy]` family at the next claim, takes a `[workspace]`
mapping addition at the next claim (a removal/re-route with an in-flight
job is refused and the work items are listed) and reports `server`,
`api_key`, `daemon_socket`, `harness_root`, `operator_agent_dir` and
`python` as pending restart. `pf ops status` shows what is pending or overridden by
an explicit flag of the engine's launch. The exact keys, classes and outputs are on the
[config page](config.md); the reload route and its refused caller class
are on the [UDS routes page](uds-routes.md).

`set`/`unset` also accept `--expect-hash` and, for the workspace
`.polyforge.yaml` keys —
`steps.<project>.<step-id>.models` and `steps.<project>.<step-id>.skip`
(`true|false`, refused for a step no lane of the workspace declares
`skippable`; class `next-claim`: fixed when a work item is first claimed)
and `steps.<project>.<step-id>.params.<name>` (a value of one line of at
most 256 bytes, refused when no lane of the workspace's lane set declares
the param on the step; class `live`: composed at every dispatch)
— and the memory_policy keys,
`--workspace`/`--cwd`; the CAS comparison runs under the writer lock, and
a step-key write needs the running station and the workflows dir it names
(`CORE-501` otherwise; see the [config page](config.md)).

**Cells.** A Cell is added, repaired, given a new key, moved to another
address of its AIHub and removed in
the host page's Settings › AIHub, which writes its `cli-<profile>.toml` through the
same writer and validator and has the Host apply it (`POST /profiles`;
a key is verified against the Cell's AIHub identity first, `POST
/profiles/{profile}/verify-key`; a new address is checked and registered
first, `POST /profiles/{profile}/prepare-server`, and a refused apply puts
the old address back — [UDS routes](uds-routes.md)). A new address is taken
only for a named Cell and only when it answers the Cell's key with the Hub
user its `identity.json` records; the mapping, key and settings stay, and
the Cell switches once idle (the [config page](config.md), connection-change).
On a phone the address is read only. The Cell
lifecycle has no `pf` verb (cut-list O1): the api key never passes through
a command line or a model. `pf ops status` shows each Cell's state.

**`pf cell list` — the Host's Cell registry, read-only.** The one action
of the `cell` verb: it reads the Host's `GET /profiles` (the Host face: no
Cell is resolved and `--profile` does not route it) and prints, with `--json`, the
station's answer as is — `{dir, profiles: [{profile, file, state, valid,
reason, server, …}], index: [{profile, workspace, projects}]}`, the
[UDS routes](uds-routes.md) row's shape, never an api key — else one line
per Cell: profile, state and server, then the reason and a closed execution
plane (`[execution disabled: …]`) when there is one. It needs the running
station (no station is the socket's dial error, exit 1) and, like every
management verb, is refused inside a step or task (`DAEMON-403`). Any other
action is refused before anything is read or sent:
`pf: cell: unknown action "add" (only list: Cells are added, changed and removed in the host page's 设置 › AIHub)`
(exit 1). The v0.2 → v0.3 migration scripts read the registry with it.

## `pf workflows` — the installed lanes, read-only; `validate`

`pf workflows [--cwd <dir>] [--installs] [--public]` prints one JSON document (with or without
`--json`) read fresh from the installed bundle files on every call: the
station-reported `workflows_dir`, `daemon_reachable`, `reason`, and per
bundle (sorted; `_shared` is no bundle) its `source` (`builtin`; with
`--cwd`, the workspace's own user lanes are listed too, `workspace`), its
`description`, `max_rewinds` (the lane's rewind budget) and `resume_reset`
(an epic lane's reset step; each absent when the lane declares none), its
`defaults.model_candidates`
and its steps in declared order, each with its `model_candidates` (absent
when it declares none), `skippable` (`true` when the lane declares the
step `skippable: true`, else absent), and `gate`, `on_fail` (the
`on_fail.target` step a FAIL rewinds to) and `rewind_only` as the lane
declares them, each absent when undeclared. A bundle the one lane loader refuses is listed only in
`bundle_errors` (`bundle`, `reason`: every `WFC-*` defect); the rest still render. With `--cwd`
inside a mapped workspace it adds `workspace`, `projects` (the mapping's
projects, in order — the `[workspace]` mapping of the Cell the invocation
routes to: cli.toml for the default Cell, `cli-<profile>.toml` for a named
one) and, per step, `effective.<project>` — the effective
chain (`models`) and the level it came from (`from`), resolved by the same
precedence chain a dispatch uses — the host default chain (the Host
`cli.toml`'s `[step_tiers]` `default` row) included, read from the file on
each call (`from` names `step_tiers.default` when that row governs; a Host
file that does not load is the `reason` and no chain), absent when no level
governs (the harness default runs), and `skip` — `{<project>: true}` for each project that
switches the step off (`steps.<project>.<step-id>.skip: true` on a step the
lane declares skippable — the judgment a claim fixes; a skip on any other
step never shows; absent when no project skips it), and
`params.<project>.<name>` — `{value, from}` for each param the lane
declares on the step: its final value over the lane default and the
project's value, and the level it came from (`from` names `steps.<project>.<step-id>.params.<name>` for the project's
yaml value, else `bundle <lane> step <step-id> params.<name>` for the lane
default; a project value of a param the lane does not declare never shows,
and a work item's `pf override --param` is no part of it — its view lists
those); `defaults.effective.<project>` is the bundle's
project-level fallback and `task.<project>` the task lane's list (both
end on the catalog's `default` row when the yaml names no list).
`write_capable` / `write_reason` state whether a step-key write can land
now (the running station answers and names its workflows dir, which the
written step id is checked against). Every degradation is a
field and the verb exits 0: an unreachable station answers
`daemon_reachable: false`, a reason and no bundles; an invalid
`.polyforge.yaml` keeps the bundles and puts the loader's refusal in
`reason`. Without `--profile` over a directory several Cells map,
`projects` is the union of every such Cell's projects there and
`project_cells` maps each project to its Cell. With `--public` it adds
`catalog` — the AIHub's workflows by name, each with its `latest`
version, `publisher_user_id`, `derived_from` and `status` — and with
`--installs` it adds `installed` (the AIHub's lane installs: each
install's `name`, `kind`, `version`, `content_hash`, `status` and the
workflow's `latest_version`; a `latest_version` above `version` is a
newer version, a `status` of `deleted` an author-deleted workflow).
Only these two flags
make the listing read AIHub; without them it is unchanged. A registry
read that fails (an AIHub without the registry, an unreachable station)
is the `registry_reason` field and the verb still exits 0. The step-key grammar is the [config page](config.md)'s. It is a
management verb: a step agent is refused, and it adds no station route.

### `pf workflows validate` — judge lanes against the workflow contract

`pf [--json] workflows validate [--workspace <dir>] [<lane-dir>…]` reads
each lane — its `workflow.yaml` — through the daemon's own loader and
prints every defect with its `WFC-*` code, file:line and YAML path
([workflow contract reference](workflow-contract.md)); any defect exits 1.
A lane that is still a `workflow.md` (the lane file of the earlier releases) is `WFC-101` with its
rewrite. A lane of the previous contract loads through its adapter; an
older one is `WFC-102`, a newer one `WFC-101`. With no lane
directory it judges the lane set of the workspace — `--workspace`, else the
mapped workspace holding the working directory, through the `[workspace]`
mapping of the Cell the invocation routes to (cli.toml for the default
Cell, `cli-<profile>.toml` for a named one; none: the built-in lanes
alone): the built-in lanes the station runs work items on (the workflows
dir it names; a station that does not answer or names none is refused `no
lane set — the station does not answer or names no workflows dir; start the
station (the workstation launcher runs it)`, TS-SPLIT §9.1 C-4) and the
workspace's user lanes (`.polyforge/workflows/<lane>/`, [User
lanes](workflow-contract.md#user-lanes); a user lane named like a built-in
one is `WFC-122`). A lane directory inside a workspace's
`.polyforge/workflows/` is judged as that workspace's user lane; one there
that is no lane of the set — a typo, a `_`-prefixed directory such as a
`_shared` (a workspace has no shared tree) — is `WFC-110` and exits 1. The global
`--json`, placed before the verb (`pf --json workflows validate …`), emits
`{ok, contract, workspace?, lane_set?, user_lanes?, lanes: [{name,
dir, source?, ok, errors: [{code, file, line, path, message}]}]}`. In a
directory several Cells map, the working directory's ambiguity is no
refusal here: the directory's one lane set is judged and the report adds
`cells` (every Cell mapping it). It
reads files and the daemon's `GET /status` only; it adds no daemon route. `pf
doctor`'s `workflow lanes` row runs the same judgement over every mapped
workspace and lists the work items in preparation bound to a lane their
workspace's lane set does not carry (`WFC-123`). A lane directory's
judgement reads its path's shape alone: the host page's Workflows view keeps
each revision of a custom lane's draft in a mirror of a workspace
(`<drafts>/<id>/rev/<n>/ws/.polyforge/workflows/<lane>/`, a workspace no
Cell maps), and validate judges it as the user lane it will become
(polyforge#286).

A directory holding a `schedule.yaml` is judged as a schedule instead, by
the schedule loader, its defects with `SCH-*` codes ([schedule
contract](schedule-contract.md)); with no directory the lane set's
built-in schedules (`<workflows dir>/_schedules/`) and the workspace's own
(`.polyforge/schedules/<name>/`) are judged beside the lanes. They report
under `schedules` in `--json` (the lane report's fields; absent when none
was judged), print `(schedule)`, `(built-in schedule)` or `(workspace
schedule)` after the directory, and a defect exits 1 (`workflows validate:
schedules with contract errors` when every lane is clean).

A path ending in `rehearsal.json` — a repository's
`.polyforge/rehearsal.json` — is judged as a release rehearsal declaration
by the rehearsal loader, its defects with `RHS-*` codes and JSON paths
([Release rehearsal](workflow-contract.md#release-rehearsal)). It reports
under `rehearsals` in `--json` (the lane report's fields, the file as
`dir`; absent when none was judged), prints `rehearsal` and the file, and a
defect exits 1 (`workflows validate: rehearsal declarations with contract
errors` when every lane and schedule is clean).

### `pf workflows show` — one lane as the loader read it

`pf workflows show <lane> [--cwd <dir>]` prints one JSON document (with or
without `--json`): the lane as the one lane loader read it, so a reader
never parses a `workflow.yaml` itself. `pf workflows show <name>@v<N>`
reads a public version instead (a deleted workflow's too): fetched from
AIHub by its content hash, judged by this host's loader the way a claiming
host reads it (a user lane over the built-in shared tree), `source:
public`, `dir` empty and every path lane-relative, plus `public` — the
registry's facts (`name`, `version`, `content_hash`, `status`, `scope`,
`project`, `latest_version`, `publisher_user_id`, `publisher_name`, `derived_from`,
`published_at`, `built_against`, `policy_summary`); `--cwd` is refused
with it. `<lane>` is a lane name — resolved
in the lane set of the `--cwd` workspace (the built-in lanes first, then
that workspace's user lanes; the built-in lanes alone without `--cwd`) —
or a lane directory (an argument holding a `/` or opening with a `.`),
judged like `pf workflows validate` judges one (a draft mirror included).
The document carries the lane's identity (`name`, `dir`, `source`,
`shared` — the shared tree its definitions fall back on —, `workflows_dir`),
`ok` and the loader's `errors` (a lane with contract errors still prints),
every lane key (`description`, `acceptance` — `required` when undeclared —,
`exclusive`, `max_rewinds`, `uncounted_rewinds`, `landing_lock`, `epic`,
`children_branch`, `resume_reset`, `defaults`), its steps in declared order
with every step key (`gate`, `on_fail`, `waivable`, `skippable`,
`rewind_only`, `human_mergeable`,
`model_candidates`, `budget`, `resources`,
`hub` with the daemon's `allowed` whitelist, `wrap_attrs`,
`fast_check_proof`, `facts_proof`, `params`, `vars`), where each step's
definition and skill resolved (`from`: `lane`, `shared` or `missing`; the
skill's `description` and `commands`), and every file of the lane directory
(`files`: `path`, `kind`, `size`, `sha256`; a symlink is listed, never
followed). `host_effective` is each step's chain on this machine without a
workspace (the lane step's own non-placeholder list, then the host
default chain, then the lane's `defaults.model_candidates`; not narrowed to the Cell's `step-agent/models.json`, which only a
dispatch does); with `--cwd` inside a mapped workspace it adds
`workspace`, `projects` and per step `effective`, `skip`, `by` and
`param_values` — the listing's own resolution. Every field is present (an
empty list, map or string when undeclared; `null` for an undeclared
object) but `access`: each step's composed `access` (its own keys, else
`defaults.access`'s) and `defaults.access` print only where a layer
declares a key, each of `files`, `network` and `deny` only when declared,
so a lane without the key prints as before. A lane directory whose `workflow.yaml` is missing, empty or no
YAML still prints: `ok: false` with its `WFC-110`, no steps and its files.
A lane name the set does not carry, a directory that does not exist and a
`--cwd` that is no directory exit 1 with no document. A file's `kind` is
`step`, `skill`, `fragment` or `test` one level under `steps/`, `skills/`,
`fragments/` or `tests/` (deeper is `other`) and `script` anywhere under
`scripts/`. It reads files and the daemon's `GET /status` only; it adds
no daemon route.

### `pf workflows check` — the authoring lint of a custom lane

`pf [--json] workflows check <lane-dir> [--scenarios <dir>] [--cwd <dir>]`
lints one lane directory with the authoring rules (`profile: authoring`):
rules stricter than the workflow contract for a lane written for a
workspace, which only lint — no lane's load or claim changes. Its codes
(`WFL-*`) are outside the contract. A lane the loader refuses is one
`WFL-100` and no other rule runs; a lane of the previous contract, which
loads through its adapter, is one `WFL-101` warning per adapter note. The
rules: the rewind bound
`max_rewinds` puts on the longest rewind range (`WFL-140`), overlapping
rewind ranges (`WFL-141`), a gate without `on_fail` (`WFL-142`), `on_fail`
under `max_rewinds: 0` (`WFL-143`); a lane whose every step may be skipped
(`WFL-150`); the test scenarios (`--scenarios`, else the lane's `tests/`)
— each a valid scenario of the lane (`WFL-163`) and, on a lane that
requires acceptance, each criterion of its work item naming a first-round
step of the lane as its carrier (`WFL-160`, `WFL-161`, `WFL-162`; no
scenario at all is `WFL-164`); a step that resolves on this machine to
placeholder models only or to no model at all — through the host
default chain (the Host `[step_tiers]` `default` row), the `--cwd`
workspace's yaml for each of its projects, or a lane list of real models
(`WFL-170`; a configuration that does not load, `WFL-171`); a lane or
step that still declares the retired `defaults.tiers` or `model_tier`
(`WFL-172`, a warning: accepted and never read, polyforge#316); `exclusive`
(`WFL-180`);
the epic keys a custom lane may not declare (`WFL-190`), a step without
`budget.wall_minutes` (`WFL-191`), a file outside the authoring layout —
`workflow.yaml`, `README.md`, `steps/*.md`, `skills/*.md`,
`fragments/*.md`, `tests/*.yaml`, `scripts/*.py` (`WFL-192`) —, a symlink
(`WFL-193`), a script no step references (`WFL-194`) and a lane's own
definition overriding the shared one (`WFL-195`). `--json` emits
validate's document plus `profile` and, per lane, `scenarios` and
`review`, each finding carrying `severity` (`error`, `warning`, `info`)
and `rule`: `{ok, contract, profile, workspace?, lanes: [{name, dir,
source?, ok, errors: [{code, file, line?, path?, message, severity,
rule}], review, scenarios}]}`. `review` is the list a person reads before
the lane is published: every script under `scripts/` (`kind: script`,
`path`, `sha256`, `size`, `referenced_by`: each step naming it in its
skill's `commands`, a `*_proof.command`, its definition or its skill text)
and every high-risk key (`kind: key`: `hub.verbs`, `hub.attrs`,
`resources.locks`, `exclusive`, `landing_lock`, `human_mergeable`,
`waivable`, `fast_check_proof.command`, `facts_proof.command`, and an
`access` value looser than the built-in default — `access.network: open`,
one per step it applies to, at the layer declaring it (the step's own
`access`, else `defaults.access`) —, with its file:line, YAML path and
value). An error-level finding exits 1; a
directory that is no lane exits 1 with no document. It reads files only
and runs no lane script.

### `pf workflows simulate` — run a lane's test scenarios

`pf workflows simulate <lane-dir> [--scenario <file|dir>] [--auto]` runs
test scenarios on one lane directory (judged like validate judges it; a
lane that does not load exits 1 with no document) and prints one JSON
document (with or without `--json`). `--scenario` names a scenario file
or a directory of them (`*.yaml`, by name); `--auto` adds the generated
scenarios — all green, each gate failing once, each gate with `on_fail`
failing until the rewind budget is spent (the fail parks the work item), each skippable step skipped, each human-mergeable step done by a
person (`by: human`); at least one of the two is required. Each scenario
runs through the real execution driver over in-process stub steps in a
temporary capsule removed afterwards: no daemon starts, no aihub is
reached, no repository is touched, and no lane script, proof or command
runs — a step's result is the scenario's word, done when it says nothing.
The `pf step handoff` rules the daemon applies are kept: a fail is a
gate's, a fail on a spent rewind budget parks the run (`blocked`), a waive is a
waivable gate's. The document is `{ok, contract, lane, dir, source,
scenarios: [{name, file, auto, ok, error, final, steps, rewinds,
timeline, expect, mismatches}]}`: `final` is `completed`, `failed_gate`,
`cancelled`, `blocked` or `limit` (200 dispatches or 30 s without a
stop); `timeline` is the run's record — `step_start`, `handoff` (a
`blocked` one names its `park`: `human-gate` for a step a person does,
`by: human`), `rewind`, `landing_lock`, `skipped`, `wrap`, `stop`. A fail on a spent
rewind budget rewinds once more and stops the run `blocked`. A scenario is
invalid when it names a step the lane lacks, a fail on a non-gate, a skip,
`by` or param the step does not declare, or an unknown key. A scenario that is invalid, hits a bound
or whose `expect` does not hold fails, and the verb exits 1 with the
document printed. The scenario format is the [bundle-authoring
chapter](../bundles.md#checking-and-simulating-a-custom-lane)'s. It adds
no daemon or aihub route; a step agent is refused it like every management
verb.

### `pf workflows publish|clone|install|uninstall|delete|market` — the AIHub workflow registry

AIHub keeps the workflows users publish: a name unique across the AIHub
(the lane name rule, `^[a-z][a-z0-9-]{0,39}$`) that every key of the
AIHub sees, versions that never change once published, and one install
per lane for the whole AIHub — every project of it may choose an
installed lane. A host Bundle ships no lane, only the official set naming
the versions its release made: a host installs those from a market
(`market --init`). The name, its versions and the install live in AIHub, the
pin lives on the work item (`lane_pin`, written when it binds its lane,
frozen at its first claim) and the run happens on the claiming host,
which fetches the pinned version by its content hash
([concepts](../concepts.md), [bundles](../bundles.md#publishing-and-installing-a-workflow)).
Each subcommand reads the Host's `cli.toml` and goes through the routed
Cell's AIHub (the station's `/aihub` proxy); `--json`, before the verb,
prints the document named below.

| Subcommand | Flags | What it does |
|---|---|---|
| `publish <lane-dir>` | a new workflow: `--install`, `--derived-from <record>`; a new version: `--base v<N>`; `--dry-run` | Judges the directory the way a claiming host will — the one lane loader over this host's built-in shared tree, then `pf workflows check` — holds its files to the registry's layout (`workflow.yaml`, `README.md`, `steps/`, `skills/`, `fragments/<file>.md`, `tests/<file>.yaml`, `scripts/<file>.py`, no symlink) and limits (≤ 200 files, ≤ 256 KiB each, ≤ 1 MiB together), encodes the version archive (its sha256 is the lane's content hash) and uploads it with the per-step access summary (`policy_summary`, AIHub stores it and never parses it) and `built_against` (the station's version). The name is the lane's name. A new workflow takes no `--base`; with `--install` AIHub installs its v1 for every project in the same transaction (the lane install's right: an admin or a project maintainer; without it `AUTH-403` and nothing is written). A new version names the newest version it was reviewed against (`--base v<N>`, the optimistic lock; `--install` with it is refused). It prints the review — the whole diff against the newest version (every file for a new workflow), check's review list (every script, every high-risk key), the looser access keys — and refuses (exit 1, nothing sent) a lane that does not load, an error-level check finding, a built-in lane's name on this host, a name already published without `--base`, a stale base, a deleted workflow, content equal to an existing version, a malformed `--derived-from` or one with `--base`. `--dry-run` prints the review and sends nothing. `--json`: `{plan, published}` — the plan's `name`, `base`, `version`, `exists`, `status`, `publisher`, `latest`, `install`, `content_hash`, `files`, `derived_from`, `policy_summary`, `validate`, `check`, `diff` (`path`, `status`, `patch`, `added`, `removed`) and `blockers`; `published` the version AIHub answered (null when nothing was sent). |
| `clone <name>[@v<N>]` | `--as <new-name>`, `--out <dir>` (both required), `--yes` | Writes a built-in lane of this host (`<name>` naming one, no version) or a public version (`<name>@v<N>`, else the newest; a deleted workflow's versions too) as `<dir>/<new-name>/`, workflow.yaml's `name` changed — a new workflow of the cloner's; nothing is written to AIHub. It prints the next command: the `publish` carrying the derivation record (`builtin:<name>@<release>#sha256:<hex>` or `<name>@v<N>`; a copy from another AIHub's market records `market:<origin>/<name>@v<N>#sha256:<hex>`). Refused before anything lands: a bad `--as`, a built-in lane's name, a name AIHub already has (a deleted one's too), an existing target, a version that does not exist, an archive whose hash is not its content hash, a lane this host's loader cannot read (its access cannot be judged here), and access looser than the default without `--yes`. A public version's looser keys confirmed with `--yes` are recorded on this host (`<data-dir>/lane-confirmations.json`, never AIHub), as an install's are. The lane is staged under `<dir>/_pf-clone-<random>/` and renamed into place. `--json`: `{name, dir, source, derived_from, files, looser, publish}`. |
| `install <name>[@v<N>]` | `--no-repin`, `--yes`, `--dry-run` (a schedule: `--project <p>`, below) | Makes a lane's version (the newest when none is named) choosable by every project's new work items; the same command upgrades or moves the install. The version is fetched and judged here first (this host's loader; its access summary recomputed, never trusted from AIHub); the install names the judged version, so one published meanwhile is never installed unjudged. By default the work items pinned to another version of it and never claimed are re-pinned in the same AIHub transaction (`--no-repin` keeps them) — in every project for an admin, in the projects a maintainer maintains otherwise; a claimed one keeps its pin. Refused (exit 1, nothing written): `--project` on a lane, a deleted workflow, a version this host cannot load, access looser than the default without `--yes` — unless the version's content hash is in this host Bundle's official set (`workflows/_official.json`), which needs no `--yes` and prints `official: released with <release>; nothing to confirm`. Looser keys confirmed with `--yes` (or official) are recorded on this host (`<data-dir>/lane-confirmations.json`, never AIHub): a work item pinned to that version then runs here instead of stopping parked. It prints the change (`install`, `upgrade` or `move`, with the files an upgrade changes) and the re-pinned work items. `--json`: `{plan, result}` — the plan's `from` (the install it replaces), `looser`, `official` (`{name, release}`, only when official), `review`, `diff`, `repin_unclaimed`, `blockers`; `result` `{install, repinned}`. No automatic upgrade exists. |
| `uninstall <name>` | (a schedule: `--project <p>`) | Removes the lane's install: a new work item can no longer choose it; its pinned work items keep running it. `--json`: the removed install. |
| `delete <name>` | `--yes` (required) | Tombstones the workflow (its publisher or an admin, with an unscoped key): out of the catalog, no new install, no new pin, its name never reused; every version stays readable and pinned work items still run. `--json`: the workflow. |
| `market` | `--open` or `--close` (an admin); neither reads | This AIHub's workflow market switch (`GET`/`PUT /api/v1/market`). Open, anyone who reaches the AIHub reads its active lanes without a key (`GET /api/v1/market/workflows[/{name}[/versions/{n}]]`, `/api/v1/market/archives/{hash}`; a schedule or a tombstone is never listed); closed (the default) those reads answer `CORE-404` with `extra.reason` `MARKET_CLOSED`. The host page's 工作流市场 lists another AIHub's open market and copies a lane of it into this AIHub after its review, and shows each mapped AIHub's switch (an admin's, the same `PUT`). `--json`: `{open}`. |
| `market --init` | `[--url <market>]` (default the public AIHub); excludes `--open`/`--close` | A host's first lanes: every official lane its Bundle's `workflows/_official.json` names and its workflows dir does not ship is copied from that market at the version the set names into this AIHub (the publish path, installed for every project; the official hash needs no item-by-item confirmation) — a lane this AIHub already installs is left as it is (`present`), one it carries uninstalled at that version is installed (`installed`), another lane of that name is reported (`conflict`), one the market lacks or a closed market `unavailable`, any other refusal `failed`. One line per lane, `<name> <state> [v<N>] [— <reason>]`; `--json`: `{lanes: [{name, state, version, reason?}]}`. Exit 1 when any lane is `conflict`, `unavailable` or `failed`; `--url` without `--init` is refused. The host page's 初始化车道 runs the same. |

**Schedules.** The registry keeps schedules ([schedule
contract](schedule-contract.md)) beside the lanes: one name space, the
same subcommands, the kind read from the directory (`schedule.yaml`) or
from the registry (the workflow's `kind`); a schedule installs per project
(`install` and `uninstall` take `--project <p>`, required).
`publish <dir>` judges a
schedule with the schedule loader, holds its files to its layout
(`schedule.yaml`, `README.md`, `scripts/<file>.py|.sh`), refuses a built-in
schedule's name of this host, and its review prints the trigger, the lock,
the check command, every action, the idempotency key, the limits and every
script with its sha256; the request carries `kind: schedule`. `clone`
takes a built-in schedule of this host that declares a check (one that
runs the station's own handler has nothing to clone) or a public schedule
version. `install` prints the same review and is refused without `--yes`
(the check runs commands on the hosts that serve the project; `--no-repin`
is refused: no work item is pinned to a schedule); confirmed, it writes the
project's install and records this host's confirmation of the version's
hash (`<data-dir>/schedule-confirmations.json`, never AIHub) — every other
host runs it once its own operator confirmed it (`pf ops schedules
enable`). `--json` for a schedule: publish `{plan, published}` (the plan's
`kind`, `review`, `errors`, `diff`, `blockers`…), clone `{kind, name, dir,
source, derived_from, files, publish}`, install `{plan, result, confirmed}`.
Every registry read pf makes for a schedule asks `?kind=schedule`; an
AIHub whose answer does not echo the kind keeps no schedules, and pf
refuses it `CORE-404` with `extra.reason` `SCHEDULES_ABSENT` before
anything is sent. A lane's install of a schedule's name (the host page's)
is refused naming the kind.

Who may: reading (the catalog, a workflow, a version, an archive, the
lane installs) needs any key; publishing needs a human user's key not
scoped to a project, and a new version its original publisher (an admin
cannot publish for another); deleting the publisher or a global admin;
installing and uninstalling a lane an admin or the maintainer of any
project, with a key not scoped to one project (a writer gets
`AUTH-403`: what every member's host runs is a maintainer's choice), a
schedule the project's maintainer or an admin. Errors keep AIHub's code
with the next move added: `CORE-404` (no such workflow, version or
install), `CORE-409` with `extra.reason` `WORKFLOW_BASE_STALE`,
`WORKFLOW_NAME_TAKEN`, `WORKFLOW_DELETED` or `WORKFLOW_SAME_CONTENT`,
`CORE-400` (`WORKFLOW_HASH_MISMATCH`, a bad name, a body naming a field
the registry does not take — a `scope` or `project` among them), `CORE-413` (over a limit), `AUTH-403`, `CORE-403
PROJECT_DEACTIVATED`, `CORE-409 WORKFLOW_KIND_MISMATCH` (a lane installed
into one project, a schedule installed for the whole AIHub, or a later
version of another kind than the workflow's). An AIHub without the registry (an older one, or one
whose store lacks the v0.3.1 schema) answers each registry route the
router's plain-text 404, and pf then probes `GET /api/v1/fleet/live`
(registered whatever the store, shipped with the registry) once per
invocation to say which: every subcommand is refused `HTTP-404` with the
probe's `extra.reason` — `REGISTRY_ABSENT` (the probe is the router's
plain-text 404 too: `this
AIHub's program predates public workflows (its administrator upgrades
it); local lanes and drafts still work in this workspace`),
`REGISTRY_NOT_MIGRATED` (the probe answers: `this AIHub has not enabled
public workflows yet (its database awaits the registry upgrade); local
lanes and drafts still work in this workspace`) or `REGISTRY_UNCONFIRMED`
(any other failure of the probe — a typed `CORE-404`, a refused key
`AUTH-401`/`AUTH-403`, an unreachable AIHub: `this AIHub has no public workflows (its
program predates them, or its database awaits the registry upgrade);
local lanes and drafts still work in this workspace`). The probe goes with
the store's v0.3.1 check, in the release after both shared AIHubs carry
v0.3.1. Exit codes: 0 done (a dry run
included), 1 a local refusal, a blocker or a 4xx answer, 2 a 5xx answer
or a flag parse error.

They are management verbs: a step or task agent is refused them
(`DAEMON-403`) before anything is sent — a step process holds no AIHub
key, the station's `/aihub` proxy refuses a step or task token, and
`pf step hub`'s route whitelist carries no registry route. They add no
station route.

## `pf aihub init` — the local initialization entry

A subcommand of `pf aihub` (not a CLI verb of its own): it opens the
aihub data dir's SQLite store in process — no network listener, no
HTTP route — and establishes one identity in one transaction: the user
`--email` names (found by it, or created with `--display-name` and
`--role admin|writer`), the project `--project` names with that user as
its maintainer (an empty `--project` creates none), and one fresh API
key named `--key-name`. The defaults are the retired dist workstation's
identity — `workstation@polyforge.local`, display name `workstation`,
role `writer`, project `workstation`, key `workstation-first-boot`.
It refuses to run inside a step or task environment, beside a running
server (the single-active lock) and on a store whose `schema.json` does
not match this binary's migrations (the server's start gate, below), and
the issued key's plaintext lands only in the 0600 file its `--key-out`
flag names — never on stdout. `--data-dir` names the store (the server's
own default). On an initialized store the user is found by its email,
never duplicated (its stored name and role are kept), and the
same-named key is revoked and reissued. It records the store's
`<data-dir>/schema.json` (0600) when the store has none: a new store —
no database yet — records every embedded schema version from `v0.3.0`
on before the database is created, so an init that fails afterwards
still leaves a recorded store (a `schema.json` without a database is
replaced); an existing store without one records the embedded versions
whose probe answers 0, and an existing store's `schema.json` is left as
it is.
`--user-id U` (a `usr_` id) pins the user's id: a user the email does
not find is created with exactly `U`, and one found with another id — or
`U` held by another email — is refused `aihub-identity-mismatch` (exit
1) with nothing written; a malformed `U` is a usage error (exit 2). The
host's built-in AIHub passes its administrator's id, so the empty store a
delete builds keeps the user the daemon's default Cell is bound to (a
Cell never changes its user in place).
The host's built-in AIHub runs the subcommand with its own identity
(polyforge#286); its in-process caller in the retired workstation image,
the `first-boot` verb, left pf in v0.3.0.

## `pf aihub migrate` — the embedded schema migrations

`pf aihub migrate --data-dir D [--check]` applies the `deploy/sql/<version>/`
migrations embedded in the pf binary to a store `pf aihub init` created —
the same files `.polyforge/deploy.sh` applies to a deployed AIHub in its
switch window, with the same semantics. The store's `schema.json` records
the SET of versions it carries; the binary's set is its embedded versions
from `v0.3.0` on (the earlier and the retired `v2.x` directories stay
`deploy.sh`'s; a directory name of neither line fails the migrate and the
start gate rather than being skipped). Each pending version, ascending, runs under the
single-active lock on a connection with `foreign_keys` off: its
`probe.sql` first (0 = already present, recorded without running), then
`upgrade.sql` as ONE transaction, after which the probe must answer 0
and a declared `expected_deltas` must match each table's row-count change
exactly — else nothing of the version commits. The record is written
ahead, each write atomic: before its `upgrade.sql` runs the version joins
`schema.json` marked `"applying": "<version>"`, and the mark is dropped
once it committed. A version that failed is taken out again only when it
cannot be in the store — its probe answered nonzero and nothing
committed, or `schema.json` did not carry it before the run and the run
reached no commit; a version an earlier run left marked (a kill after
its commit leaves it applied) and one whose commit itself erred stay
marked, the failure line saying so — so an applied version is never
missing from the record. A store left with the mark lists that version
pending (`--check`, the start gate's `aihub-schema-pending`) until the
next run's probe settles it: 0 drops the mark without running the script
(`recorded <version>`), else it is applied; a pf that does not embed the
version reads it recorded and refuses the store `aihub-schema-newer`. An
earlier v0.3.0 dev build, which predates the mark and reads the versions
alone, reads a marked `v0.3.0` as applied and starts on the store; only a
store `pf aihub init` recorded without `v0.3.0` (a v0.2 store) can be
left that way, and this pf's next `pf aihub migrate` settles it.
`--check` lists the pending versions (`pending <version>`, one per line)
and changes nothing. Exit status: 0 up to date (or no store at `D` —
nothing to migrate, nothing created), 3 versions pending (`--check`
only), 1 a refusal or a failed version, 2 usage. A store recording a
version this binary does not embed is refused `aihub-schema-newer`,
nothing changed; a store without `schema.json` is refused (a deployed
AIHub migrates in the deploy's window). It refuses a step or task
environment.

**The server's start gate.** `pf aihub` refuses to start on a store whose
`schema.json` records a version this binary does not embed
(`aihub-schema-newer`: the store is newer than the binary — start the pf
that migrated it, or restore the snapshot taken before) or misses one it
embeds (`aihub-schema-pending`: run `pf aihub migrate` first). A store with
no `schema.json` — a deployed AIHub, the dist workstation's store — starts
exactly as before.

## `pf aihub snapshot` and `pf aihub restore` — the store's safety net

`pf aihub snapshot --data-dir D --out S` copies the store into the new
directory `S` (refused when `S` exists, or when `S` and `D` nest): the
database by `VACUUM INTO` — a consistent copy that carries a killed
server's committed WAL frames — whose `integrity_check` must answer `ok`
(else `aihub-integrity-failed`, no snapshot left), the bare repos'
immutable git objects (loose objects and `pack-*.pack/.idx/.rev/.bitmap/.mtimes`)
as hard links, every other file of `D` but the lock and the live
database files as a copy. `S/manifest.json` records the database's size,
sha256 and integrity, every table's row count, the store's schema set
and the pf version; the tree is built under `S.partial`, fsynced and
renamed to `S`.

`pf aihub restore --data-dir D --from S --aside Q` checks the snapshot
(its manifest, the copied database's sha256, `integrity_check` and every
row count — else `aihub-snapshot-invalid`, nothing moved; a manifest
whose schema set records a version this binary does not embed — a
snapshot from a newer pf — is refused `aihub-schema-newer` before `D` is
touched, nothing moved and no `Q` or `D.restore` created), builds
`D.restore` from it (`S` is kept, usable again), then renames `D` to `Q`
(the current data kept aside, never deleted; `Q` must not exist and must
be on `D`'s file system) and `D.restore` to `D`. The same command
re-entered after a crash at any point finishes the restore: a
`D.restore` left before `D` moved aside is rebuilt, `D` gone with
`D.restore` present takes the last rename, and a restore already
completed answers `already restored`. Both hold the single-active lock
(never beside a running server) and refuse a step or task environment.
The two renames run under the swap lock — an exclusive `flock` on `D`'s
parent directory, held for those few syscalls only — which every opener
of the store (the server, `pf aihub init`, `migrate`, `snapshot`) also
takes while it finds or creates `D` and takes `service.lock`: no opener
ever sees `D` gone between the renames (one that comes meanwhile waits,
then finds the restored `D` locked). An opener that finds `D` gone with
`D.restore` present — a restore killed between the renames — is refused
`aihub-restore-interrupted` and creates nothing at `D` (it never starts on
a new empty store there); the same `pf aihub restore` command finishes it.

## `pf aihub check` — the quick integrity check

`pf aihub check --data-dir D` runs SQLite's `PRAGMA quick_check` on a
stopped store. The database opens read-write, so a WAL a killed server
left is recovered first (as the server's own open would); no row
changes. Exit status: 0 the store answered `ok`; 4 damaged — stderr
names `aihub-integrity-failed` and SQLite's first lines; 1 no store at
`D` (nothing is created), the single-active lock held (a running
server) or a refusal; 2 usage. It refuses a step or task environment
and holds the single-active lock for its whole run. The host's built-in
AIHub runs it before it migrates or serves a store whose last server did
not stop cleanly (its launcher's `running.json` marker,
`apps/workstation/launcher/README.md`).

## `pf aihub` upkeep — the repos' weekly gc and the snapshot retention

A running AIHub server looks after two things on its own disk:

- **The bare repos' gc.** Every work item's bare repo (`git/<wi>.git`)
  gets a full `git gc` at least once a week. The janitor runs a pass every
  `--git-janitor-period` (default `1h`); each pass takes the repos whose
  last full gc is about a week old, or that never had one, oldest first —
  at most the share of all repos that brings every one round within the
  week (757 repos at the hourly default: five a pass) — and gc's them one
  at a time. A gc running past 10 minutes is killed (its whole process
  group), logged and skipped; a later pass retries it after the repos
  still waiting their turn. A repo where git's own gc is already running
  (a push can start one) is not forced: it is skipped the same way. Each
  gc logs one line with the repo's size on disk before and after
  (`git janitor: full gc <wi>.git: <before> -> <after> bytes in <time>`).
  The time of a repo's last full gc is the `pf-last-full-gc` file inside
  it; git ignores the file, and gc changes no ref's value. Pushes go on
  during a gc under git's own locks. A server stopping kills a gc in
  flight.
- **The database snapshot retention.** After each `pf backup`
  (`POST /api/v1/admin/backup`) has written its new
  `backups/aihub-<time>.db`, the server removes the older snapshots of
  that name shape beyond the newest `--backup-keep` (default `3`), by the
  time in their names; the snapshot just written always stays. Nothing
  is removed at start-up or when a snapshot fails to write, and no other
  file under `backups/` is touched. `--backup-keep` below 1 is refused
  (exit 2).

**The feedback intake** is closed unless the server starts with
`--feedback-project <project>` (a project that does not exist stops the
start). Open, an install of polyforge may send a problem report without
an account, signed with its own feedback key (`POST /api/v1/feedback`),
and read the state of the reports it sent (`GET /api/v1/feedback`). Each
report becomes a draft work item in that project — reporter
`usr_feedback`, source `human`, label `feedback`, `attrs.feedback` — or,
while a report with the same error code and pf version has a work item
that is not canceled, a comment on it. The server bounds senders in
memory (3 reports per install per 10 minutes and 20 per day, 50 per
address per day, 1000 per day in all: `CORE-429`), refuses a report over
256 KiB of text or a 1 MiB screenshot (`CORE-413`) or carrying a
secret-shaped value (`CORE-422`), and stores nothing for a refused one. A
step agent cannot send: the install key lives in the station's data dir.

## The station's engine — what the daemon became (dev.29)

The execution engine — runtime, driver and supervisor behind the local
socket, what dev.28 ran as its own Go daemon process — runs inside the
host's station since dev.29 (polyforge#286). The workstation launcher
starts the station and restarts it when it dies; no other supervisor
exists, and no `pf` verb starts, stops or supervises the engine. Its
launch flags (the Flag column of the [config page's `[daemon]`
table](config.md)) are a tests/dev vocabulary; production reads the
`[daemon]` table. This section carries the behavior around them.

**A refusal to start** that only an operator can fix — configuration, the
recorded daemon id, the workspace mapping or a workspace directory,
unreadable on-disk state, a failed restart reconciliation — ends the
engine with exit status 78 and names the cause in the station's log; fix
the cause and the engine starts with the station again. A data dir with
the pre-Cell layout is such a refusal: dev.29 carries no migration of it
([upgrade.md](../upgrade.md)).

**Git on the work machine.** The daemon's git calls that talk to aihub
with the session credential — the capsule chain push, the capsule clone
and the carrier ls-remote/fetch/push — run with no system or global git
config (`GIT_CONFIG_NOSYSTEM=1`,
`GIT_CONFIG_GLOBAL=<data-dir>/git/empty.config` — a daemon-owned empty
file, mode 0444, checked before each use and rebuilt when it is not an
empty regular file, so a `/dev/null` that is no longer the null device
cannot break these calls) and with
every inherited `GIT_*` variable stripped. So `http.proxy`,
`http.sslCAInfo`, `url.*.insteadOf` and `credential.helper` from
`~/.gitconfig` do NOT apply to them: give the daemon a proxy through
`https_proxy` / `HTTPS_PROXY` in its environment, and since
`GIT_SSL_CAINFO` is stripped too, an aihub behind an internal CA needs
that CA in the system trust store. The capsule commit itself still
reads the global config, so `user.name` / `user.email` must be set for
the station's user; task-repo git (inside `repos/<name>`) also still uses
the global config.

**A step's environment** is an explicit allow-list of the station's own
environment (defined once, `daemonEnvNames` in
`packages/pf-engine/src/runtime/proc/env.ts`): `PATH`, `HOME`, `USER`,
`LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TZ`, `TMPDIR`, `PWD`, the proxy
variables (`http_proxy`, `https_proxy`, `no_proxy`, `all_proxy`, upper
and lower case), `SSL_CERT_FILE`, `SSL_CERT_DIR`, `npm_config_registry`,
the XDG base dirs, the Go toolchain variables (`GOPATH`, `GOROOT`,
`GOPROXY`, `GOPRIVATE`,
`GONOSUMDB`, `GONOPROXY`, `GOFLAGS`, `GOTOOLCHAIN`, `GO111MODULE`,
`GOCACHE`, `GOMODCACHE`, `GOCOVERDIR`), the task-repo Git low-speed
thresholds (`GIT_HTTP_LOW_SPEED_LIMIT`, `GIT_HTTP_LOW_SPEED_TIME`), the
docker client's own routing variables (`DOCKER_HOST`, `DOCKER_CONTEXT`,
`DOCKER_CONFIG`, `DOCKER_CERT_PATH`, `DOCKER_TLS_VERIFY`): wherever a
docker client runs — a step command's own docker calls, and the
verification container's engine when the daemon selected the docker
backend (`[daemon] container_engine`; the rootful podman backend needs
none of them) — it reaches the same engine the operator's shell, and
`pf doctor`, do), `BUILDAH_ISOLATION`, and mise's directories and trusted
workspace root (`MISE_DATA_DIR`, `MISE_CONFIG_DIR`, `MISE_CACHE_DIR`,
`MISE_STATE_DIR`, `MISE_TRUSTED_CONFIG_PATHS`: a mise shim on the step's
`PATH` finds its version through them); then the step's own `PF_*`
names ([workflow contract](workflow-contract.md#environment)) and its
token. Nothing else gets through: no `ANTHROPIC_*`, no other `PF_*` or
`POLYFORGE_*`, no stale API key, never the station's own secrets. A proxy
or CA a step needs must therefore be in the station's environment.
Step
agents see only this environment: claude steps additionally drop every
inherited `ANTHROPIC_*` and `CLAUDE_CONFIG_DIR` (they run on the
operator's `~/.claude`: their credential and endpoint come only from its
`settings.json` env block or its OAuth login); pi steps need their
provider keys in `auth.json` or as literals in `models.json` — a
`$NAME` there, or a provider `*_API_KEY`, that is not on the list never
reaches them. The host default chain (cli.toml's `[step_tiers]`
`default` row, polyforge#316) is a level of every step's model chain:
a step runs on it wherever neither its lane nor the workspace yaml names
a list of its own (the precedence: config.md's `steps:` section), the
daemon reading the live snapshot at every dispatch. A pi candidate's
admission is the Cell's `step-agent/models.json`: `pf override --models`
answers `DAEMON-400` for a model it does not declare, and a dispatch
skips such a candidate in a composed chain — falling back to the host
default chain, else the harness's own default model, with a daemon log
line (claude candidates are not file-checked).

**Production knobs** come from the `cli.toml` `[daemon]` table: the
[config reference](config.md) owns every key. The engine reads
`POLYFORGE_DATA_DIR` (the `--data-dir` default) and `PF_DAEMON_SOCKET`
(the socket default) from the station's environment; the retired
`POLYFORGE_MACHINE_ID`, `POLYFORGE_DISPLAY_NAME`, `POLYFORGE_HARNESS_ROOT`,
`POLYFORGE_OPERATOR_AGENT_DIR` and `POLYFORGE_RECALL_TOPK` fallbacks are
gone; a value in the environment is ignored.

**Integration:** an integration batch is a work item on the `integrate`
lane over one target branch (its attrs `integrate.branch`, none: the
default branch), filed by a person like any work item — `pf file create --bundle
integrate --project <p> --goal <text>`, then `pf submit <batch>`. The local
daemon runs `collect` → `repair` → `review` → `land` → `full-gate` →
`close` (`workflows/integrate/README.md`,
[concepts](../concepts.md#the-integration-lane)), none of which asks
anyone: it takes every landing on the branch since its last batch, gates
the pinned heads once and tags a green one — and when the gate's new red is
fixable by touching only tests or documentation, the batch repairs it in
place (the middle two steps, `rewind_only`, fix the red units on one branch
per repo and `land` lands it under the merge lock); otherwise it hands the
red over as urgent fix tickets, one per culprit landing, registering the
reds as known reds that later batches leave out of their verdict until they
settle. One unfinished batch per branch: a second batch on the same branch
refuses itself at `collect`. A batch with nothing landed since the last
one gates nothing and ends `empty`. A batch is followed like any work item
(`pf watch <batch> --once`).

**Model health** — dev.28's read-only model profile and its warnings — is
deferred in dev.29 (cut-list Y1): no command reads it, and since dev.30
`pf ops status` no longer prints the line that said so. It was advisory
telemetry only; no dispatch ever depended on it.

**Job cap:** `pf ops max N` applies at once and lasts until the station
restarts; every start takes the configured cap (an explicit
`--max-concurrent-jobs`, else the `[daemon]` table, else the host's
default — CPUs − 2, at most one per 2.5 GiB of memory, [config.md](config.md)). A reload
that **changes** `max_concurrent_jobs` also overrides a temporary
`pf ops max` (last action wins), while an unrelated reload leaves the
temporary value in force. The cap is never persisted; `pf ops max` and
`pf ops status` show the one in force.

**A Hub failure degrades only its Cell:** an unreachable Hub or a refused
credential marks that Cell `degraded` (the reason on `pf ops status`'s
`cells[]`), stops its automatic claims and answers its
business commands with an explicit error (`DAEMON-503`, or the Hub's own
`401`) — never an empty result; a side-effecting request whose outcome is
unknown is reported so and never resent. Running work keeps the existing
recovery; the next successful Hub round trip clears the mark; every other
Cell keeps serving.

**Two-level concurrency:** that cap is the **Host ceiling** over the sum of
every Cell's running work-item jobs and claims in flight; a Cell's optional
`cell_max_concurrent_jobs` lowers its own share — a
reload applies a changed value at once, clamped to the Host ceiling, and
unset falls back to it (while a connection rotation
is pending, an analysis request waits queued and a running task keeps the Cell
from switching) (a Host-wide `pf ops max`
never lifts a Cell above it). When several Cells have startable work they
start round-robin in profile order — no weights, no preemption; a Cell
with nothing queued holds no slot; a lowered ceiling only stops new starts
and kills nothing; a paused job (waiting for a human, no live process)
holds no slot. One-off tasks (`pf task`) take NO job slot here
(polyforge#74): `max_concurrent_jobs` and `cell_max_concurrent_jobs`
bound work-item jobs only, and every Cell's tasks share their own Host
bound — `[daemon] max_concurrent_tasks` (default 2, live on reload) —
beyond which an analysis request waits queued: the Host aggregate of `pf ops status` (`GET /status`)
reports `queue.max_concurrent` (the Host ceiling), `queue.running`/
`queue.pending` summed over Cells, `background_model_calls: {bound,
running}`, and per Cell (`cells[]`) its `cell_max_concurrent_jobs`
(persisted), `max_concurrent` (effective), `running` and `pending`.

What the daemon does after each failure class — resume the same session,
switch candidate, back off, double the limit, park — is the workflow
contract's supervision table ([workflow
contract](workflow-contract.md#the-daemons-reactions)); the bounds below
detect them.

**Supervision bounds** are Go duration strings (e.g. `700ms`, `5m`); a
flag omitted or passed `0` keeps the default. Each bound's verdict names the failure it
detects: X (`--silence-window`, test/dev-only) ends a dispatch as
`harness_silent` when no real work signal arrives after it, or
`model_hung` when no model output arrives while waiting for the model
(UI chatter never counts as work); Y (`--tool-window`, test/dev-only)
ends a turn as `tool_hung` when one tool runs longer than it — a
sub-agent call (Claude's `Agent` tool, pi's `subagent` tool) when it
has been silent that long since its sub-agent's last record, however
long it has run in total (a harness heartbeat for a running call is no
such record); T
(`--step-timeout`) ends a step as `step_timeout_long_task` (the same
session resumed once with T doubled; a second timeout parks) or — only
when the dispatch that hit T itself ran at least half of it and at least
five of its COMPLETED model calls were individually slow: the median over
`[daemon] slow_model_median_latency` (default 60s) or the p90 over
`slow_model_p90_latency` (default 180s); the call in progress counts
nowhere — `step_timeout_slow_model` (model class: the next candidate, T
doubled). A dispatch of many fast calls — single-call median 6s, p90 15s,
polyforge#25's 652-call session — is a long task however long it waited:
the waiting share alone decides nothing; N (`--stall-window`) ends the driver between
steps as `driver_stalled`. While a dispatch of a step
declaring `resources: { admission: heavy }` waits for the heavy-run
admission (`max_concurrent_bars`, `bar_load_threshold`) no
clock runs at all — N included — and no job slot is held. `pf ops status` then shows a
`VERIFY` column (`queued #2: <the holding gate>`). A turn that ends without `pf step
handoff` inside `--model-error-grace` (test/dev-only) is `model_error`
when it ended on a model error — model class with `model_hung`,
`step_timeout_slow_model` and an exit naming a model, allowance or auth
problem: the next candidate at once, and none left parks the work item
(no agent can start) — or `ended_without_result` when it ended normally:
the same session resumes with the reminder to end with a hand-off, and
the third in a row parks. `rate_limited` and `upstream_transient` retry
the same model after a backoff of 1 s, doubling to at most 3 min, never
counted — until the third such death in a row on one model, which
switches to the next candidate at once, in a new conversation whose
prompt names the switch (`switch_model`, `candidate_switched`); the
backoff restarts at 1 s on the new model, and the last candidate keeps
retrying on its own ladder, never spending the list (polyforge#286
dev.30; the one rule a task follows too). The classification is configurable on the Host (polyforge#51):
the `[daemon] transient_error_patterns` and `model_error_patterns` lists
hold additional plain texts, each matched as a case-insensitive
substring, judged after the allowance/auth row (which
also covers the bare 402 and `payment required`) and before the other
built-in rows, on an exited dispatch's text and on a live error turn
alike — never on the driver's own error; no added pattern can pull an
allowance or auth failure (402/401, quota, insufficient balance) out of
model class. Both lists are live on reload and edited with `pf config
set` (the host page's settings do not edit them). The transient texts the classification
recognizes include the
throttles (429 / rate limit / `overloaded` / the gateways' `server
overload. Please retry later.` and concurrency texts) and the upstream
transients: a response stream that ended or was interrupted before
completion, an upstream/gateway named `temporarily unavailable`, a
gateway's `Service temporarily unavailable` (the service subject directly
before the phrase, polyforge#210), a
gateway's `no available accounts`, and the upstream model reporting an
error after output had started (the output so far is partial). Every
`step_failed` event records which rule judged its text
(`classified_by`: `builtin`, `added` or `fallback` — no rule named it) and
the raw text under `error_text` (dev.29 defers the list of fallback texts,
cut-list Y2; the events keep both fields, so a rollback's dev.28 rebuilds
it); `tool_hung` resumes the same session once with Y doubled (a
second timeout parks); any other exit (`exit_other`, `exit_host_class`,
`harness_silent`) resumes once, and the second in a row parks. A
restarted station serves only what is left of a backoff, and `pf ops
status` shows it as `retry in 45s: <cause>` (whole minutes from a
minute on). In production only T
(`--step-timeout`) and N (`--stall-window`) are settable, through the
`cli.toml` `[daemon]` table; the other bounds are test/dev-only. Their
running values are observable as `supervision.{step_timeout,stall_window}`
in `pf ops status --json`, so a live reload of either key is visible
without a restart. A tick that arrives far later than its cadence declares
the supervisor's own pause (a host or station freeze): the span it did not
watch is not charged to the step — neither to the running dispatch's
bounds nor to the step's cumulative runtime the next dispatch inherits
under T — and is recorded as one `supervisor_paused` event. The
only per-step override in `workflow.yaml` is `budget.wall_minutes` (an
estimate: T becomes `max(3 x wall_minutes, --step-timeout)`); the former
`silence_minutes` / `tool_minutes` keys were deleted (polyforge#147)
and an old bundle that still carries them has them silently ignored.

**Wait calls** are counted and surfaced, never judged: a bash tool call
that spends the step's clock on a wait nothing can end early, in one of
two forms, each call counted once. Form `sleep`: the command starts with
`sleep N` (N over 3 seconds; a `sleep` inside a condition loop, or after
another command, is not one), and its seconds are N. Form `wait`:
otherwise, the command runs the shell's `wait` builtin at command
position (as a call that backgrounds jobs with `&` and then awaits them
does; a quoted `wait`, an argument or a flag such as `--wait` is not
one), and its seconds are the call's measured wall time — taken when the
call ends, or when its dispatch ends for a call still blocked then — and
it counts only when that time is over 3 seconds. No bound reads either
form and nothing is killed for it. Each is recorded as one `wait_call`
event (its `form`, `sleep` or `wait`, its seconds, a command excerpt of
at most 120 characters, the tool call id and its dispatch's running
totals, which restart at every dispatch), and the
current step's total — every dispatch of the step the daemon watched —
shows as the `wait calls: n (Ns)` line of `pf watch <wi> --once` and as
`wait_calls` / `wait_seconds` on the job in `pf ops status --json`.

## `pf recall` — memory search

`pf help recall` prints the usage; the flags, the `--project` mapping
check and the failure codes are in
[skills/polyforge/verbs/recall.md](../../skills/polyforge/verbs/recall.md),
the fragment that owns the verb's shapes. What memory is and how
recalls reach a step: the [concepts page](../concepts.md).

## `pf memory` and `pf remember` — memory reads, writes and redaction

`pf help memory` and `pf help remember` print the usage; the shapes and
failure codes are in
[skills/polyforge/verbs/memory.md](../../skills/polyforge/verbs/memory.md)
and [skills/polyforge/verbs/remember.md](../../skills/polyforge/verbs/remember.md).

- `pf memory show <id>` reads one memory, metadata and body. `pf memory
  redact <id>` soft-deletes one through aihub's
  `POST /api/v1/memories/{id}/redact`: the author or an admin only
  (`MEM-403` otherwise), irreversible — afterwards no read or search
  serves it, and an unknown, invisible or already-redacted id answers
  `MEM-404` alike. Of two redacts of one memory at once, the later may
  get `MEM-409` (`memory is redacted`): it is redacted, treat it as done.
  It prints `redacted <id>` (`--json`: the server's
  `{"id":…,"status":"redacted"}`).
- `pf remember --related id,...` stores the ids of related memories
  (each must be a `mem_…` id with no whitespace, checked locally; aihub
  stores them unchecked). `--idempotency-key K` makes a write safe to retry: the same
  key by the same author in the same project answers the original memory
  and writes nothing, a key another author or project holds is `MEM-409`
  (`IDEMPOTENCY_KEY_REUSED`), and a key whose memory was redacted is
  `MEM-404` — writing again needs a new key.
- Reach: a human session only. Inside a workflow step all of `pf memory`
  and `pf remember` is refused `DAEMON-403` (a step uses `pf step memory
  show` and `pf step remember`); inside a task agent `pf memory show`
  reads through `/task/memories`, while `pf memory redact` and `pf
  remember` are refused `DAEMON-403` before any request; and the daemon's
  `/aihub` proxy refuses an agent process on its own.
