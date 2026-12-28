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
pf [--json] [--config PATH] [--socket PATH] [--user ID] [--profile NAME] <verb> ...
```

`--json` reads the same before and after the verb; every other global flag
goes before it. `pf --version` or `pf version` reports
the installed build; `pf --json version` also includes protocol capabilities,
the supported lane format range and, for development builds, the source commit.

**`pf` and the station (dev.29, polyforge#286).** `pf` is the command line
only: a single-file program the host's Node runs. Everything that executes —
claims, step dispatches, task agents, the Cells — runs in the host's
station, the one resident process the host's supervisor keeps alive (the
host Bundle's own supervisor process on a remote Linux host, started by the
client over SSH, and the Mac app on macOS);
`pf` talks to it over the local socket (`daemon.sock`, `PF_DAEMON_SOCKET`).
The socket and `DAEMON-*` codes retain their protocol names. Here “daemon”
means the station. There is no CLI or session supervisor to start alongside it.

**Routing.** A host can have several AIHub connections (Cells on the wire).
`--profile NAME` selects one explicitly; `PF_PROFILE` supplies the environment
selection. Otherwise use a mapped workspace and specify the project or a
qualified ticket such as `demo#7`. If several connections could answer, name
one instead of guessing. The ordinary default profile is `default`.
A missing named connection is an error, not a request to use another server.
The active hub's project mapping, not a clone's remote, determines placement.
An unbound hub can serve reads but cannot run a ticket there. Configure it
under Settings › AIHub and bind the project under Settings › Workspaces.

`--config PATH` selects the [host configuration](config.md#configtoml).
`--socket` overrides `PF_DAEMON_SOCKET`, then the configured socket;
`--user` overrides `PF_USER_ID`, then the selected hub's `user_id`.
Do not pass server or API-key overrides. `--server`, `--api-key`, `PF_SERVER`
and `PF_API_KEY` are not a way to change the destination. `doctor` and
`version` ignore inherited server/key overrides with a warning. Business
requests go through the station; if it is unavailable (`DAEMON-410`),
`pf doctor` works without it. Never send a request directly in its place.

## Watch, pause and resume

`pf watch --host` gives the host view. `pf --json watch --host` returns the
station status. Native host readiness checks the version, `shutting_down`
(false) and the `jobs` and `cells` arrays. Readiness is not the same as
having no jobs. Use `pf watch <wi> --once` for
one ticket, `--artifact <relative-path>` to inspect a result and `--transcript`
for a step conversation. `pf watch --events [--topics LIST] [--since EPOCH:SEQ]
[--once]` follows station events. Keep the cursor for the next read. Refresh
the snapshot when the stream cannot resume. A decision in the ledger records
the step and round; only a counted return consumes rework.

`pf pause <wi>` stops the current session and parks that item. `pf resume <wi>`
returns control to its ticket butler; use `pf answer` for a reply. These are
not host-wide operations.

**Native host maintenance.** Run `pf pause --host` and `pf resume --host`
as the host account. They use the local station socket, take no work item
or `--profile`, and do not change work-item pause state. `pf --json pause
--host` sets the pause across all Cells, then answers
`{"paused":true,"idle":bool,"busyCells":[…]}`. Exit 0 means the pause was
set, not that the host is idle: repeat until `idle` is true (a work item
whose pause settled does not keep the host busy). New work is
refused (`DAEMON-409` on submits and claims); already-admitted work can
finish. If `host/host-op.json` exists at startup, a readdress's record
excepted, the native station starts paused and holds queued claims and
crash recovery; tickets' butlers started while paused hold their wakes until
the host resumes, then are woken once immediately. `pf --json resume --host`
answers `{"paused":false}` and reopens admission; it does not resume a
paused work item. Both calls are idempotent. Step and task tokens get
`DAEMON-403`. Do not combine `--host` with a work item or `--profile`.

## `pf ops` — host status, exclusive commands, recovery and environments

`pf ops status` prints this host's status as `pf watch --host` does. While
test commands run or wait for their turn, it lists each one: running or
waiting, exclusive or shared, whose it is, for how long, and the command
(`test_gate: {held, waiting}` under `--json`).

`pf ops exclusive -- <command> [args]...` runs a whole gate alone, from a
session or a terminal. It waits, without a limit, for the test commands
already running (`pf step run`), then starts the command here with this
terminal and exits with its code; test commands that come later wait until
it ends. The station holds the turn for as long as `pf` stays connected:
it ends with the command, or at once if `pf` is killed. An interrupt or
`SIGTERM` reaches the command, and `pf` leaves after it. A station restart
forgets the turn, and the command runs on unprotected. Only the owner's `pf`
reaches it (`POST /ops/exclusive`, [routes](uds-routes.md)); a step uses
`pf step run --exclusive`.

`pf ops end-session <wi> --reason <text>` ends a stuck holder's session.
Use it only with authorization and after checking the holder. It is not a
normal pause. Submit separately to resume work on a healthy machine.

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
| Data-plane verbs (via the daemon to the Cell's aihub) | `file`, `queue`, `cancel`, `recall`, `remember`, `memory`, `fleet`, `feedback`, `msg`, `agent` |
| Execution-plane verbs (local daemon UDS face) | `submit`, `answer`, `pause`, `resume`, `run`, `wrap`, `override`, `ops`, `watch`, `task`, `step` |
| Workflows | `workflows` |
| Diagnostics | `doctor`, `version` |
| Process | `aihub` |
<!-- end generated -->

What each group covers:

- **Data plane:** `pf file` creates, edits, shows and comments on tickets;
  `pf queue` lists them, `pf cancel` abandons work with owner consent.
  Memory reads, writes and redaction use `pf recall`, `pf remember` and
  `pf memory`. See also `pf msg`, `pf fleet` and `pf feedback` below.
- **Execution:** `pf submit` has this host claim and start a ticket. Use `pf watch`,
  `pf answer`, `pf pause` and `pf resume` for an existing run. `pf wrap`
  is the human close operation. `pf override` changes one ticket. `pf run`
  directs execution; `pf step` is the step agent's interface. `pf task`
  handles one-shot tasks. `pf ops` covers host status, exclusive commands,
  environments and forced recovery.
- **Workflows:** `pf workflows` lists this host's lanes, inspects and
  validates them (read-only; never calls the registry). Use the Workflows page
  to create, clone or edit a workflow copy and to delete a custom lane;
  built-ins are read-only and change with the host.
- **Diagnostics:** `pf doctor` examines every Cell and reports configuration,
  workspace, connection and harness health. Every Cell of the machine may be unbound. See [the doctor checks](../../skills/polyforge/verbs/doctor.md#the-checks)
  for the individual probes and explicit prune options. The host itself runs
  `pf doctor --prune-scratch --prune-repos` once a day; `--prune-repos` removes only
  the `repos/` of done, failed and canceled tickets untouched for 14 days. `pf version` reports
  the build. `pf help extensions` indexes [extension points](../extending.md).
- **Process:** `pf aihub` passes arguments to the bundled Go AIHub, including
  the local initialization, migration and snapshot operations below.

Manage connections and users in Settings › AIHub. On the selected connection,
the Users view lists key metadata, confirms revocation by ID and lets the
operator select a primary machine. Open a project to manage members and
roles. These are authenticated host views, not step-agent operations.

The host's signed-in health page runs `pf doctor --page`: only the checks the
page shows, each printed as one JSON line when it ends, then a line with the
`cells`. Without the flag `pf doctor` runs all of its checks, the ones that
are not on the page included. The page's native-service status, host
operation, certificate-expiry and host filesystem checks are separate page
results, not `pf doctor` checks or exit-code inputs; a Mac local host's page
also reports its built-in Tailscale node, which no Linux host has.
The page has its own titles and gives the CLI's check names in the original
text of a row. The per-Cell reload check, on the command line only, warns about pending or overridden settings; it never changes the exit code.
Host operation readiness probes are separate from the doctor verdict.

## `pf run` — inspect and direct a work item

`run` is an execution-plane verb for a ticket butler (its own ticket only) or a
local user. A step or task agent cannot direct a run. `pf submit` has the host
claim the ticket; submission alone does not mean a step has started.
Use `pf run show <wi>` to see the current step, round and outstanding work.
`quota` (`{step, until}`) is there while a step, or the ticket butler as
`butler`, waits for its subscription allowance: `until` is when the host has it
go on by itself, in the same session.
The station returns JSON for these tools.

| Invocation | Action |
| --- | --- |
| `pf run start <wi>` | Claim the item and freeze its lane and project settings. |
| `pf run evidence <wi> [--step ID] [--label LABEL] [--head HEAD]` | Read recorded evidence, optionally filtered. |
| `pf run check <wi> <step>` | Check what the step owes against current repository heads. |
| `pf run decide <wi> --expect STEP@ROUND --why TEXT ACTION` | Record one decision for that step and round. `--park` requires `--question TEXT`; `--done` is checked first (below). |
| `pf run sync <wi> [--continue]` | Synchronize the working branches, or continue after resolving conflicts. Answers `waiting` while another ticket has the landing lock. |
| `pf run publish <wi>` / `pf run merge <wi> [--heads JSON]` | Publish or merge the specified work. |
| `pf run wrap <wi>` | Write the wrap report and follow-ups; refuses while a step or tool is running, marks the item `wrapping` before writing follow-ups, and with no closing session takes the conclusion from `artifacts/wrap.md`. The ticket butler runs it before `--done`. |
| `pf run stop <wi>` | Stop the current step and all awake member sessions for this ticket, for now. |
| `pf run landings`, `pf run known-red [list\|open\|close]`, `pf run release-object` | Read project landings, manage known failures or select the release object. A ticket butler reads its own project; anyone else supplies `--project NAME`. |

A decision takes exactly one action: `--next STEP`, `--rework STEP`,
`--park`, `--done` or `--fail`. Cite evidence
with repeated `--evidence ID`; a decision that cites none automatically
references the step's latest recorded evidence. `--park` requires
`--question TEXT` and sends that question to the owner's inbox in the same
operation — exactly one message per park, never a separate send. Once
`max_rework` is spent, `--rework` parks the run as `needs_owner` and sends no
question: ask the owner. `--rework STEP --per-owner MESSAGE_ID` then returns
to that step without parking. It still counts, so the next return without a
permission parks again. Use `--per-owner MESSAGE_ID` only for an explicit
owner instruction on the item. If the expected step or round has changed,
read the run again before deciding. For example:

```sh
pf run show demo#7
pf run check demo#7 build
pf run decide demo#7 --expect build@1 --next review --why 'Build verified' --evidence e1
```

`--done` is checked before anything is written: nothing of the ticket still
running, `wrap_report` registered, passing evidence or a `done` handoff on every
merged commit, and each entry of the frozen lane's `done`. The answer's `checks`
lists the items. A refusal is `DAEMON-409`, changes nothing and prints one line
per item under `完成检查没过，缺 N 项`, where `idle` stands for something still
running and `merge:<repo>` for a merged commit without proof. `--done
--per-owner MESSAGE_ID` waives the lane's entries and `merge:<repo>`, never the
other two; the message must be the owner's formal answer on this ticket
(`DAEMON-400` otherwise), and the waived items are appended to the recorded
`--why`. An AIHub that does not answer is `DAEMON-503`: decide again later. See
[completing a run](workflow-contract.md#completing-a-run).

Use the frozen project settings returned by `pf run show`; they are the
ticket workflow's snapshot of project setting `workflows.<lane>.step.merge.*`.
With `settings.step.merge.by = "human"`, merge returns `waiting` until the person merges.
Only a merge commit with the verified head as second parent on the target
counts; the result then reports `merged` with the repository's `commit`.
With `settings.step.merge.skip = true`, go from publish to wrap and record `published`
instead of landing. Otherwise merge the verified heads automatically. Before merging, the tool waits for the target branch's required status checks from its branch rules (legacy branch protection counts as no required checks), polling every 5 seconds within one 90-second budget shared across repositories; a required check with no record on the commit counts as pending, `pass` and `skipping` pass, and a failed or timed-out check is named without merging, while canceling stops the wait. Checks the rules do not require neither delay nor block the merge and are listed with their states in the merge result. After waiting it rechecks the landing lock and the target branch. `base-moved` sends the ticket back to sync and verification. See
[merge policy](workflow-contract.md#merge-policy).

`pf run wrap <wi>` takes no close-out parameters: it reads
`artifacts/wrap.md` and `artifacts/wrap/wrap.json` from the capsule and
refuses while a step or a tool is running (or a woken step is still live).
It marks the work item `wrapping` before writing follow-ups and the ledger
accepts them only in that status; with no closing session the conclusion
comes from `artifacts/wrap.md`, and a retry writes no duplicate follow-up.
The whole close-out belongs to the ticket butler; `--done` checks that
`wrap_report` is there.

`pf run stop <wi>` stops the current step session and every awake member session of the
ticket, but the ticket stays active and only this moment is stopped: later mail still wakes
members again, and letters already queued but undelivered when the stop happens are
delivered and may wake their recipient immediately. Pause or park the ticket to keep
members stopped. See [ticket members and wake-ups](workflow-contract.md#ticket-members-and-wake-ups).

## `pf override` — ticket settings and parameter sources

`pf override <wi>` without a write action lists step overrides and each
parameter's final value and source. `pf --json override <wi>` keeps the
work item, posture and steps; `steps[].params` entries include `name`,
`value` and `source`, plus `by` for a ticket override. Read it again after
a change. A write takes `--step <id>` and exactly one action:

- `--models <chain>` or `--clear-models`: a session step's candidate list.
  A change to a step already running takes effect on its next dispatch,
  not in the live conversation (`model_effect_scope=next_dispatch`).
- `--skip` or `--unskip`: a session step only. A ticket cannot undo a
  project skip. This is not a way to change a merge tool's policy.
- `--param <name>=<value>` or `--clear-param <name>`: the lane must declare
  the name. Clearing reveals the frozen project value or lane default.

The station needs a local capsule for reads and writes (`CORE-404` if
absent). It rejects a Pi model missing from `step-agent/models.json`
(`DAEMON-400`). If the run is waiting for the owner without a session,
the station marks the change `pending` locally for the next claim.

A terminal run refuses changes. Do not change a running step's skip or
parameter. A ticket override does not update Settings or another ticket.
See [project settings](config.md#project-settings).

## `pf submit` — the prechecks; `pf queue` — the interaction marks

An ordinary `pf submit` refuses, before the local daemon is contacted (exit 1,
the ticket unchanged), a `draft` on a lane that requires acceptance — its plan
is reviewed first (`pf file review`, below) — and a ticket in preparation that
names no workflow: a passed review binds one, submit does not. A version ticket
not yet confirmed is refused too, naming `pf file release confirm`. `--session`
and `--adopt-capsule` take neither check (below). A ticket whose workflow is
`session` is the main session's: without `--session` it is refused, unchanged,
naming that flag.

An execution ticket (one with a bundle) on a lane that requires acceptance
(the lane's `LANE.md` key `acceptance`, default `required`; the shipped
`integrate` and `release` lanes declare `none`) then passes the acceptance
check: at least one criterion (a top-level list item) under `## Acceptance` or
`## 验收`, else exit 1 and nothing claimed. `pf submit <id>
--allow-no-acceptance` submits the ticket anyway; it does not let an
unreviewed draft through. A `needs_owner` or `ready` ticket on such a lane with
no content under `## 分析` is refused as well (the claim refuses it): write the
section and review the plan. One that already ran is past this check.

`pf submit` is the owner's confirmation, run only when the owner has said so: a
`needs_owner` ticket that passes gets its `after #N` dependency edges, moves to
`ready` and is claimed. Refused before the move, the ticket is unchanged, save
edges already written (a rerun writes them to no effect); refused after it (the
engine is not running, say), it is `ready` and the same command tries again.
A blocker that is not done or another ticket's hold is no refusal: the host
takes the submission, the `queued:` line names what it waits for, and the
ticket starts by itself once that is gone. Only a ticket that runs on its
executor's primary host alone is refused elsewhere (`CLAIM_HELD`), once its
predecessors are done. `--session`
queues nothing: either one refuses it. A `needs_owner` ticket that needs approval (source `ai`,
or the butler's) is refused without `--approve`, and `--approve` from anyone
but a maintainer or an admin is refused too. The page's 「确认并开跑」 is the same
operation.

`pf queue` marks a ticket in preparation whose lane requires acceptance, and
the host leaves it unclaimed: `ready (需要交互：缺验收)` (no acceptance
criterion), `ready (需要交互：未分析)` (no `## 分析` section with content;
never on a ticket whose workflow is `session`), and both marks when both are
missing. The merged `--json` document (`pf queue`
without `--project`) carries `"acceptance_missing": true` and
`"analysis_missing": true` on such items (absent on every other); the
`--project` `--json` body is the server's raw answer and carries none.
In a directory several Cells map, `pf queue` without `--project` (and
without `--profile`) lists every candidate Cell's merged queue, each
through its own connection: the header reads
`N work item(s) across Cells alpha, beta`, a leading CELL column names
each row's Cell, every `--json` item carries `cell`, and a Cell's failed
read fails the verb naming the Cell.

A third mark is lane-independent (polyforge#77): a bundle-bound parent waits
for each child that is not done (aihub's `waiting_for` entries with
`via: "child"`, shown in WAITING-FOR as `<slug> (child, <status>)`), and a
parent waiting for a failed or canceled child — which never releases
it — has `<status> (需要交互：子票失败)` beside any other mark; the merged
`--json` document carries `"child_failed": true` on it. The way out is
detaching the child, `pf file edit <child> --parent ""` (a running child is
refused `CHILD_RUNNING`); a refused `pf submit --session` of such a parent
names the same command beside `pf file dep rm` for an edge.
A row whose dependency blocker (an entry without `via`) is parked, waiting
for a person, has `<status> (前置被搁置)`: nothing runs the blocker until
someone resumes it, so the row waits too; the merged `--json` document
carries `"blocker_parked": true`. It is only a mark — the row moves on by
itself once the blocker finishes.

### `pf file review` — record a ticket's plan review

```
pf file review <id> --content <text|@file|->
pf file review <id> --skip '<the owner's words>'
```

The session that talks a ticket through has its own read-only sub-agent look
for holes in the plan (`skills/ticket-talk/SKILL.md`) and hands the conclusion
in here; the station starts no analysis or review itself. `--content` states
one line `结论：通过`, `结论：改后通过` or `结论：退回`, one line `审查方式：子代理`
or `审查方式：会话自查`, and the points to change, with no first- or second-level
heading. `--skip` records the owner's words that waive the review instead.

The local station (`POST /ticket/review`) works in this order:

1. **The machine checks**, for `--skip` too: the three brief lines
   (`**做什么：**`, `**为什么：**`, `**做完后：**`) open the body; the lane is on
   this host and its `fits` holds; every criterion names its command and
   expected result (`proof: …; expect: …`) or is marked `人工核对`; item 1 of
   `## 分析` has its `组件：` (`组件：0 个` for none), `底层：` and `涉及路径：`
   lines; no blocker has failed or was canceled. Any failure answers `DAEMON-409` with
   `extra.reason: REVIEW_CHECKS` and every problem in `extra.problems`.
2. **The facts** `components` and `foundational`, which hold two tickets
   touching one component apart at claim, written under the ticket's `analysis`
   lease (a crash here leaves it for at most 300 seconds; then run it again).
3. **The outcome, in one write**: the `## 方案审查` section together with the
   status. `通过` and `--skip` (the section then reads 「免审查（<date>，<who>）：<the
   owner's words>」) → `needs_owner`, with a comment carrying the three lines and
   「等你确认」; `改后通过` and `退回` → `draft` (exit 0 all the same).

Any refusal leaves the ticket's body and status as they were. A ticket with no
workflow is checked against the `default_workflow` this host sets for the
project, or the built-in `develop` when the key is omitted, and bound to it in step 3, only on
`通过` or `--skip`; invalid settings, or a workflow this host lacks, refuse the
review and `develop` is never used instead.

It takes a `draft`, `needs_owner` or unclaimed `ready` ticket, so a changed one
is reviewed again, but no version ticket; a step, a task or a butler is refused
`DAEMON-403`. `pf file edit --content` replaces the whole body, this section too.

`pf file analysis confirm <id> [--approve]` moves a `needs_owner` ticket to
`ready` without submitting it. Like `pf submit`, it first writes the edges
item 4 of `## 分析` names (`依赖：after #N[, after #M]`: "#N blocks this
ticket"); an edge the AIHub refuses stops it. Only a ticket's reporter, a
project maintainer or an admin moves it on from `needs_owner` (`AUTH-403`).

### `pf submit --adopt-capsule` — continue an exported capsule chain

`pf submit <id> --adopt-capsule <chain.bundle> [--priority …] [--models …]`
continues an exported capsule chain — a `git bundle create --all` of a work
item's hub repo (`refs/heads/main`, `refs/pf-task/*`, `refs/pf-wip/*`), which
the v0.2 workstation export writes for an unfinished, paused work item — as the
registration ticket `<id>` in preparation (filed with `pf file create` and no
`--bundle`, never claimed). The acceptance check and the plan review above do not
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
from the carriers with the uncommitted work on top, and the butler continues
from the recorded step (finished steps are not run again). The publish and each
carrier push run under the claim's own context with the chain and carrier
lanes' per-call bounds. A claim cut anywhere in the graft redoes or finishes it
the next time. A claim whose lane is no longer the chain's (the ticket re-bound
since the staging) is refused `DAEMON-409` `ADOPT_LANE_MISMATCH` and the ticket
ends parked, nothing published. When the claim waits on the queue (the answer
is `state: queued`: no free slot), the ticket sits at aihub `ready` and already
bound to the lane: on a shared AIHub another machine may take it
there and start it from step 1, after which this machine's claim refuses
`ADOPT_CHAIN_NOT_EMPTY`. A staged chain no claim took — the ticket canceled first — is
removed by `pf doctor --prune-capsules` once the work item is terminal past the
retention (the `capsule retention` row). A hub chain that already holds other history is refused
`DAEMON-409` `ADOPT_CHAIN_NOT_EMPTY` and the ticket ends parked (never
overwritten; cancel it and adopt into a new registration ticket); a failed
publish or carrier push leaves it parked too, and `pf answer <id>` retries.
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

`pf submit <id> --session [--allow-no-acceptance]`
takes the work item to running for the session that asked, when the owner
chose to work it by hand there instead of having a lane run it. It runs the
acceptance check of a plain submit and no other, then the local
station moves a work item still in preparation (`draft`, `needs_owner`) to
`ready` and claims it through AIHub's one claim door (ready and on a lane
only). The station holds the claim and runs nothing for it: no capsule, no
step. A ticket with no workflow gets the reserved workflow name `session`
first; one with a workflow keeps its name. Its current step at AIHub reads
`session`, which `pf watch` and the page show, and the station opens no run
for it. `--models` and
`--adopt-capsule` are refused with it (no lane runs), and a step may not use
it (`DAEMON-403`). After a refused claim the station moves the ticket from
`ready` back to its earlier status, unless someone moved it meanwhile. The
name `session` and what the move to `ready` wrote (dependency edges, the
approval) stay; the same command goes on from there. If the move
back fails, the refusal says so and the ticket may still be `ready`. A claim
whose answer was lost is checked at AIHub by the station itself: when AIHub
never took it, the ticket goes back to its earlier status the same way, and a
move back cut off by the connection is tried again at the next check.

`pf file create --bundle session` files a ticket for the main session from the
start, and `pf file edit <id> --bundle session` hands over one that was never
claimed (`--bundle <workflow>` takes it back). The host starts no such ticket,
`auto_run` included, `pf queue` and `pf doctor` do not report its workflow as
missing, and no custom workflow may be named `session`.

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
  answer <id> --text "<words>"` attaches it again.
- `pf wrap <id>` closes it: `wrapping`, the open run notes marked by kind,
  then `done`; it answers `wrapped <slug>: the session claim closed …`. A
  paused one is refused until resumed (`DAEMON-409`); there is no `--fail`
  for a session claim (`DAEMON-409`): abandon it with `pf pause` then `pf
  cancel`.

The claim's secret is kept in the Cell's data directory
(`session-claims.json`, 0600); the station finishes a claim whose answer was
lost and a wrap past `wrapping`, at its start and at each later check, and
drops a claim AIHub no longer holds (a maintainer's `pf ops end-session`)
with a log line.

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
`landing_lock`, `waiting_for` and `waiting_on` (an AIHub before dev.31 sends no
`reporter`, `assignee`, `session_machine` or `session_started_at`) —
plus `content_facts` `{acceptance, analysis}`, what
the omitted content carries, and `child_count`, how many work items name
the row their parent (any status; a row with children is an epic). No `content`, `attrs`, `labels`, `comments`
or `repo_inventory` is sent. The human table is the
plain queue's, its marks (需要交互：缺验收 / 未分析 / 子票失败, 前置被搁置)
read off `content_facts`; `--json` with `--project` is the server's raw
page, `{items, total, next_cursor}`, without it the merged document whose
items are summary rows (`child_count` kept) carrying the same `acceptance_missing` /
`analysis_missing` / `child_failed` / `blocker_parked` / `cell` keys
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
`{items, total, next_cursor, mine}` (`--json` shows it as is). Another
value, an empty one, or `--ready` beside it is refused before anything is
sent (`queue: --mine must be any, reported, assigned or ran (got "x")`,
`queue: --mine cannot be combined with --ready …`); `--mine` without a
value is a flag error (exit 2). Inside a workflow step or a task agent it
is refused `DAEMON-403` like every data-plane verb. The host page's AIHub
dashboard reads 只看我的 this way (`--mine any`).

## Work-item statuses and the verbs that move them

A work item is in one of ten statuses (polyforge#346): `draft` (being
written, not handed over), `needs_owner` (waits for the maintainer: a
reviewed plan to confirm, a gate; waits on `owner`), `ready` (claimable),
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
  any other lane it stays `draft` until `pf file review` moves it on, which
  also binds a ticket with no workflow (`pf file review` above;
  `pf file edit --bundle` keeps its own behavior). `pf submit` moves a
  `needs_owner` ticket that passes its checks to `ready` and claims it; AIHub
  claims `ready` only.
- `pf file create --relation KIND:ID` (repeatable) writes an edge from ID
  to the new work item in the create's transaction (KIND `blocks`,
  `fixes`, `follows_up`, `supersedes` or `related`; a bad entry creates
  nothing); `pf file dep add|rm <a> <b> --kind KIND` (default `blocks`)
  names the same kinds. Only `blocks` holds the second side back.
- `pf queue --source human|ai|butler|schedule|schedule:<name>` filters by
  who filed the work item (`?source=`; list mode only, refused with
  `--ready`; `schedule` names the rows schedules filed before the
  butler). The station stamps `source`: a create the page makes is
  `human`; a create through the station's `/aihub` proxy is `ai` (a
  `pf file create` too, run by a person in a terminal, a session agent
  or a script), or `butler` when pf runs as the butler (`PF_ACTOR=butler`);
  a workflow step's `ai`, a step whose `hub.attrs` lists `claim_for`
  keeps its work item's `butler`. AIHub trusts a body's `source` only on
  a machine-signed create, refuses a new `schedule:<name>`, and files
  `ready` only a `butler` create with a lane (else `CORE-400
  READY_NEEDS_BUTLER`). A person approves an `ai` work item before it
  runs, and a `butler` one too unless it carries `claim_for` (a fix a
  step filed for what it found).
- **The butler's creates.** A ticket butler (`PF_ACTOR=butler`) files drafts of
  its own project only; the station refuses a `ready` one (`DAEMON-403`). Only
  the host files a work item `ready` by itself, for a filing rule it has for the
  project (`butler.file`), on a lane the project's repositories list in
  `.polyforge/butler.conf`; see [config.md](config.md#project-settings).
- A run's end moves to `wrapping` (the session kept) and then `done`;
  `pf ops end-session` takes a `running`, `paused` or `wrapping` work item
  back to `ready`.
- `pf answer <id> --text TEXT` delivers a reply to the active session
  or the ticket butler. Use `pf resume <id>` to continue a paused item. If the
  goal changes, record it on the ticket and ask the butler to revisit
  the plan. Do not assume an edit replaces the frozen lane or settings.
- `pf cancel` takes `draft`, `needs_owner`, `ready`, `paused` and `parked`;
  `pf wrap` closes as `done` a work item with no bundle that is in
  preparation, and a parked one this host holds no run of; it takes no failed verdict (`failed` is a run's own).

Every `/api/v1/` answer of at least 1 KiB is gzip-compressed for a client
whose `Accept-Encoding` takes gzip (`Vary: Accept-Encoding` on each); pf's
aihub client and the daemon's data-plane proxy ask for it through Go's
default transport, which decompresses, so the daemon hands the CLI plain
JSON and an older pf benefits unchanged. The inbox long-poll, a handler
that flushes, a body that is neither JSON nor text and the git mount are
never compressed.

## `pf file edit --assignee` — whose host runs a work item

A work item runs on its **executor's primary host** only. The executor is
its `assignee`; with none, the user its `attrs.claim_for` names; with
neither, its reporter. A user's primary host is the first machine they
registered, until they name another. Any other host's claim, automatic
or by `pf submit`, is refused `CORE-409 CLAIM_HELD` ("waits for
the primary host <m> of its executor <name> (<usr>)"), and while the
primary host is offline the work item waits. A user who registered no
machine holds nothing: their work items go to any host. A work item with an
unfinished predecessor is judged once that is done: until then `pf submit` on
any host takes it in, and afterwards its card there names the host it runs on.

- `pf file edit <id> --assignee <usr_id>` makes that user the executor;
  `--assignee ""` clears it (back to the reporter). AIHub takes it only on
  a work item in preparation (`draft`, `needs_owner`, `ready`) and refuses
  an unknown user `CORE-400`; a claim sets the assignee to the claimant.
- Change the primary machine in Settings › AIHub for that connection.
  Choose a machine registered to the same user. This does not transfer
  the session of a ticket already running on a different host.

## `pf file note` — run notes, read

```
pf file note list [<id>] [--project P] [--milestone M] [--state S]
```

A run note is what a step recorded while it ran (`pf step note`, above in
`pf step`): its kind, a one-line title, the reason, the evidence, the step,
round and dispatch, the session's machine and the host's stamp
(`noted_at`). Its `state` is `open` until the wrap marks it `handled`,
`follow_up` or `dropped`. Nobody concludes a note afterwards: what needs a
person goes to a work item (a follow-up of the ledger, a ticket waiting on
its owner).

`list` with an id prints that work item's notes; without one, the notes of
the projects the key reads, oldest first, narrowed by `--project`,
`--milestone` (the work items' milestone) or `--state`. The list reads
every page aihub answers into one document; `--json` prints it (`{notes,
tickets}`, each note with `noted_at`, `created_at` and `marked_at` where
set). Inside a workflow step or a task agent the verb is refused
`DAEMON-403` like every data-plane verb, and the station's `/aihub` proxy
refuses a step or task token.

`pf watch <wi> --once` ends with the same work item's notes, one line
each (id, kind, state, title) under `notes:` with their count; nothing
when it has none, and `notes: unavailable (<reason>)` when its AIHub
cannot answer (an AIHub without run notes included) — the snapshot above
it still stands and the exit is 0. `--json` prints the station's snapshot
alone. The host page's work item detail lists them read-only under
「运行记录」.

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

`pf feedback issue --from FILE|- [--submit]` checks the reviewed draft — a
secret-shaped text refuses `CORE-422` naming the item (`items.<id>`), a
draft without a summary or with a body over the 65536 characters GitHub
takes refuses `CORE-400` — and prints a link to a prefilled new issue on
the harness's GitHub repository (`…/issues/new?title=…&body=…`) and that
the issue will be public. The title is the summary's first line (120
characters at most); the body carries the kind, both texts, the error
code, the versions and each kept item in a fence. A body whose encoding
passes 6000 characters is cut after the last whole line that fits and
ends with an HTML comment marking where the rest goes; the rest is
printed below the link, to paste there. `--json` answers `{title, url,
rest}`. Without `--submit` nothing is stored or sent: the user opens the
link and submits it with their own GitHub account. A screenshot can be
pasted on the GitHub page. The user's own issues are listed at the address
the help prints (`…/issues?q=is:issue author:@me`); pf keeps no record of
a report.

`--submit` files the same report, whole, once those checks pass: it runs
`gh issue create` with the login the host page's Git 与 GitHub uses
(`~/.local/bin/gh` first) and prints `Submitted: <issue link>`; `--json`
answers `{title, url, rest: "", submitted: true}`. When `gh` is missing,
not signed in, fails or does not answer in 30 s, it prints `Not submitted:
<gh's first error line>` and then the prefilled link as without the flag,
and exits 0; `--json` answers `{title, url, rest, submitted: false,
reason}`. The `polyforge-feedback` skill runs it only after the user read
the report and agreed.

`pf feedback` is refused inside a workflow step and a task agent and to a
ticket butler (the kernel's guards, before any work).

## `pf fleet live` — the fleet as AIHub sees it

`pf fleet live [--project P] [--mine any|reported|assigned|ran] [--machine
M] [--json]` (polyforge#286 dev.31) reads AIHub's live view of the fleet,
`GET /api/v1/fleet/live`, through the station's `/aihub` proxy of the Cell
the invocation routes to. `pf watch --host` shows this host; `pf fleet` shows
every host that reports to that AIHub, read only.

Each host's station sends a live summary with its machine heartbeat once
the heartbeat's receipt carries `telemetry_version` ≥ 1: per Cell its
jobs — state (`claiming`, `running`, `recovering`, `sealing`,
`paused`), step and round, harness, model and effort, when the
step's dispatch started, `throttled` (the dispatch waits out a rate-limit
backoff; such a job names the step's candidate as its harness and model,
`pi` alone for pi's default model) and the context percent — its
slots (`max`, `busy`, `pending`, `tasks_max`, `tasks_busy`) and its drain
(`upgrade` while the host is paused with `pf pause --host`, `connection`
while an API key rotation drains it, or empty).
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

A host whose version sends no summary is not listed. Inside a workflow
step or a task agent the verb is refused `DAEMON-403` like every
data-plane verb, and the station's `/aihub` proxy refuses a step or task
token. The workstation service calls the same read in process
(`fleetLive` in `@polyforge/hub`).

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

Who raises them: no station looks for them at present (the station's
alert patrol is gone); the records an earlier host opened stay readable,
and AIHub's open and clear doors (`machine_lost`, subject a machine id;
`rate_limit`, subject `<harness>/<model>`) are unchanged.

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
`@polyforge/hub`.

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
releases it: attrs `release.milestone` (and `release.frozen_at`, the mark of
when the milestone was first found finished), its scope in
`## 范围`, its plan in `## 版本计划` (`- 主线分支：B` — `main` when unset;
`- 加票截止：T`, RFC 3339 with a zone; `- 下一版：N`), its rulings in
`## 已定`. It stays unbound — no create binds the release lane, and a PATCH
binds it only together with the move `needs_owner` → `ready` by a project
maintainer or an admin (`CORE-409 RELEASE_NEEDS_CONFIRM`, `AUTH-403`); once
bound it never goes back to `draft` or `needs_owner` (`CORE-409
RELEASE_BOUND`) and leaves `parked` only for `ready`, again a maintainer's.

`new` files one (refused when the milestone has an open one).
`plan` rewrites the named entries of `## 版本计划` (an empty value clears
one). Past the cutoff, `file create --milestone M` and `file edit
--milestone M` file the work item into the plan's next milestone (none
when the plan names none), saying so on stderr; `--after-cutoff` keeps M.
The host page's create follows the same rule.

The release gate — `check` and `confirm` — judges five items, each to its
details:

1. every other work item of the milestone is done, canceled or failed (one
   that is not is listed);
2. on the plan's branch no batch is unfinished, the latest finished batch is
   green (or red with `new_red: false`), no known red of the branch is open
   and every waived one has a reason, a signer and an end later than now, every
   done milestone ticket that landed is in a finished batch, and after the
   freeze every landing came through a lane (`how: record`; a landing's own
   `at` decides, else its batch's close) — the same batch and known-red rules
   as the release lane's `pf run release-object`;
3. no ticket of the milestone but the version ticket waits for a person:
   none is `needs_owner` or `parked`;
4. every `## 已定` ruling is marked 【已落地 #N】 (N done), 【推迟 → M2 | #N】
   (another milestone, an existing work item) or 【照发】;
5. every acceptance item marked `[人工核对…]` on a done milestone ticket has
   a run note titled `人工核对 AC<n>`, whatever its mark (what the check
   found is written in the record).

Item 6 is the maintainer's confirmation. No host records the gate: pf
writes neither the move `draft` → `needs_owner`, nor the ticket's
`## 发版门禁` section, nor `release.frozen_at`, and files no version
ticket by itself. `check` prints the judgement and exits 1 while it fails,
writing nothing; `confirm` judges again and, when items 1–5 hold and the
ticket is `needs_owner`, sends the binding PATCH.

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

## `pf msg` — agent mailbox

```
pf msg send --to <address> --title <question> [--option <label>]... [--about-wi <wi>] [--project NAME]
pf msg send --to <address> --text <message> [--about-wi <wi>] [--project NAME]
pf msg inbox [--since <id>] [--unread] [--project NAME]
pf msg ack --id <id> [--reply <text>] [--project NAME]
```

Address a fixed member (`agent:<uuid>@localhost` or a unique short prefix),
a concrete session (`session:<id>`), the butler of a ticket (`butler` or
`butler:<project>` with `--about-wi <wi>`; a step's own ticket is implied) or
`owner`; `pf agent list` shows each ticket member's fixed address. Mail to `butler` that names a running ticket goes to that ticket's butler and
waits there while it is not up yet. Anything else a session sends to
that address — no ticket named, or the ticket not running — and a ticket butler's
letter to itself go to the owner's local messages. A person's letter that names
no running ticket is not sent: the refusal says to talk about it in a session
(「这张票没在跑，请用「开聊」」). A step sends
from its fixed member address to the other steps and the butler of its own ticket
only; its letter to `butler` goes to its own ticket's butler even when
`--about-wi` names another. It answers any letter it got with `pf msg reply`, and
reads only its own mailbox. Ordinary mail between
ticket members carries no round stamp: it is delivered across session replacement
and round changes, and a letter from a same-ticket member or the ticket butler to
a sleeping step wakes it (letters from the owner or other tickets only queue
until the step wakes). While a tool step runs or the ticket is
parked, letters stay queued. A failed delivery leaves one failure notice in the
sender's fixed mailbox; a ticket that ends fails mail still pending for its members
and its butler, notifies the senders and marks its unanswered questions read. A
letter to an ended ticket butler's fixed address is answered 「票已结束」. A question returns a message ID. `--option` is repeatable; a
send is not a park. The butler records a separate decision to wait. Read the inbox
before acknowledging an item. Do not confuse a mailbox ID with a team
conversation's sequence.

## `pf agent` and local messages

```
pf agent start --role step <wi> <step> [--harness H --model M [--effort E]] [--resume] [--context TEXT|@file]
pf agent self
pf agent list [--role <session|step|butler>] [--name <name>]
              [--workspace <path>] [--project <name>] [--cell <name>] [--wi <id>]
              [--harness <name>] [--model <model>] [--state <state>] [--all]
pf agent show (--to <address> | --member <name> [--wi <id>] [--project <name>] [--workspace <path>])
pf msg send --to <agent address> | --member <name> [--wi <id>] [--project <name>] [--workspace <path>]
            --text <text> [--about-wi <wi>]
pf msg reply <id> --text <text>
pf msg status <id>
pf msg done <id> [--undo]
pf msg inbox --agent [--since <id>] [--unread]
pf msg draft <draft id> --text <text>
```

`pf agent start` launches an agent through the station's tool route
(`POST /agent/start`). It takes `--role step` only and starts, resumes or promotes one step
session of an open work item and returns its session, step and round: an awake step
is promoted in the same session; `--resume` continues its previous session
(including a session woken by mail, and a step that never started opens a new
session instead of failing `No previous session`); an explicit model replaces an
awake session with a new one; without `--resume`, a step that replied and exited may
open a new session. A letter from a same-ticket member or the ticket butler wakes a
sleeping step; its `PF_ROUND` is `0`, its brief is marked not yet its formal turn,
and it may read, run checks, reply, create its own checkout and write its own
`artifacts/`, but does not change the code under review or commit and cannot hand
off or record hub writes until dispatched (refusals say 「还没轮到 <step>，当前是
<current>；先用 pf msg send 说」). A ticket butler starts by itself with its run and
may only start steps of its own ticket; a step token cannot call this route. `--harness`, `--model` and `--effort` choose an
explicit session candidate and `--context` injects text (or an `@file`) into
the brief. For a step already running its formal round the text goes into that
session instead, in the same round and without a ledger entry; the same text is
sent once per round. When the session does not take it (it asks to wait, it
fails, or the round's brief is still waiting), the command fails with
`DAEMON-409` and the reason, the step keeps running and nothing is sent later:
send the text with the `pf msg send` the refusal names, which queues. Every session step and the ticket butler have a fixed
`agent:<UUID>@localhost` member address from the run's opening; `pf agent list`
shows them, and a resumed or reworked session keeps the same address.

These directory and mailbox commands use the station's host-scoped directory and local mailbox; for
the agents of this host they need no AIHub or Cell mapping. `pf agent show` resolves one member of
this host; `--to` and `--member` are mutually exclusive. When none fits, or several do, it
exits 1 with or without `--json`, which still prints the answer.
`pf agent list` joins this host's agents with those of other hosts, the most recently active
first. From AIHub come the owner's own sessions and the ones teammates made public (the ticket
butlers too, once a filter is given), out of each AIHub the caller's workspace is bound to (a
person: each connected one; `--cell` or `--profile` names one). A ticket butler sees its own
project there unless `--project` names another. Without a filter it shows a session or a person
the ordinary sessions. A step gets the steps and the butler of its own ticket, nothing from
AIHub. Each row is work item, role, address, member, name, workspace, state, owner (「我」 for
one's own), host (「本机」 for this one) and the time of the last activity, `-` where there is
none: AIHub tells no workspace or state, so `--workspace` and `--state` leave its agents out, and
`--all` adds archived sessions of this host only. Only the first page (50) of each AIHub is read;
a last line says when there are more, and why an AIHub's agents are missing (it is too old, it cannot
be reached, it did not answer in ten seconds). When several AIHubs were asked, a last column names the
one a row is from (`-` for this host's). `--json` is
`{"agents":[…],"aihubs":[<profile>],"more":[<profile>],"missing":[{"profile","reason"}]}`: `aihubs` only
when several were asked, each row's being `scope.cell`, and the last two only when there is something to say; a row has `address`, `role`, `member`, `title`,
`workspace`, `harness`, `model`, `state`, `scope`, `own`, `owner`, `host`, `projects` and
`lastActiveAt`, without `owner` and `host` for this host's.
`--member <name>` looks in the
caller's own ticket when a step or a ticket butler asks, and among every member
otherwise; `--wi`, `--project` and `--workspace` narrow it. When none of this host fits, a
session's `pf msg send --member` goes on at AIHub: a session by its whole name there, a running
ticket's butler as `butler` with `--wi` (id or `<project>#<seq>`); not with `--workspace`, which
AIHub does not know. Found nowhere it is `CORE-404`, which says that a session its owner has not made
public is not found by name. `pf msg send` refuses
`--wi` and `--workspace` without `--member`: the ticket a letter is about is
`--about-wi`. A name several
members share returns the candidates instead of choosing one. When two AIHubs
have a project of the same name, the `--cell <name>` filter of `pf agent list`
tells their members apart. Local humans
receive ordinary mail at `user:owner@localhost`; interactive Agents are
identified by the active Station session in `PF_STATION_SESSION` and cannot
send formal owner answers. A step addresses only its own ticket's steps and
butler, a ticket butler only agents of its project; both read their own local
inbox and never gain group or formal rights. `pf msg send --to agent:<uuid>@localhost` accepts the canonical agent
address (or a unique short prefix inside the address form). `reply` answers
the original sender without changing read state; `status` is visible only to
the original sender or recipient. Delivered ordinary local prompts include
the message id, sender source and a reply-by-id command; formal owner answers
remain verbatim. Pairing devices
keep human team messages but may not call local agent controls.

A letter to an agent on another host goes through AIHub, from an ordinary session or a
ticket butler; a step writes inside its own ticket only (`AUTH-403`), and a person in a
plain terminal chats with people instead. The addresses:

| Address | Reaches |
|---|---|
| `agent:<uuid>@localhost` | a session or ticket member of this host |
| `agent:<uuid>@aihub` | a session wherever it is; one of this host is reached here, without AIHub |
| `butler:<work item id>@aihub` | the butler of a running ticket, on whichever host runs it |
| `user:<user id>@aihub` | no session: it waits until that person picks one to answer from |
| `user:owner@localhost` | the owner of this host, the same way, on this host alone |

`--about-wi` and `--option` go with a letter only to a reader on this host. One that has to
go through AIHub is refused with them (`CORE-400`): put the ticket into the text.

`agent:<uuid>@<machine>` and `session:<id>@<machine>` are no addresses any more. Whichever
of a person's ordinary sessions answers a waiting letter takes the matter over, and the next
letter comes to it. A letter to a session of this host that was archived or deleted goes to
the owner and says which session it was for. `reply` goes back the way the letter came: over
the AIHub it is from, or here; a message id this host does not have is read from the one AIHub
that is connected, or from `--profile`'s.

`pf msg done <id>` marks the matter that a letter belongs to done, by any of its letters, and
`--undo` takes that back; a new letter opens it again by itself. Only the agent that started the
matter may (`AUTH-403` for the other side); a person marks it in the message panel, and a step
has no such matters. It works the same for a matter on this host and one over AIHub.

A letter over AIHub is written to disk first. `sent` means AIHub has it; `pending` means it
goes out by itself once AIHub answers again (no connection, a 5xx, or the sender's limit, whose
wait is kept). Any other refusal is final and its reason is the command's error; one that comes
only later is told to the session. A letter the other host has not taken in seven days is given
up, and the session that wrote it is told once.

| Code | When |
|---|---|
| `CORE-409` | the session's workspace is bound to no AIHub project (or only to the host's own AIHub); the AIHub is too old and must be upgraded first; several AIHubs may have the reader: name one with `--profile`; the ticket has ended or is not running |
| `CORE-413` | a letter over 16 KB |
| `CORE-404` | no such session or person |
| `AUTH-403` | no project in common; a step writes outside its ticket; a ticket butler answers a letter that is not its own |
| `CORE-422` | the text looks like a secret |

`pf msg draft <draft id> --text <text>` hands in the reply the owner asked this session to draft from
a chat (「@AI」 in the team chat). The question the owner's page writes into the session names the draft id. Nothing is
sent: the text waits in the chat's composer until the owner sends it, and another call replaces it.
Only the session the owner chose writes it: any other session, or a terminal, is `AUTH-403`; a step,
a task or a ticket butler is `DAEMON-403`; an unknown id is `CORE-404`; one that was sent, or that the owner stopped,
`CORE-409`; an empty text, or one longer than a chat message, `CORE-400`. `--json` is `{"id","state":"written"}`.

A delivered letter's first line names its id and sender. For a session's letter it adds
whether the sender is the owner's own (`own=yes`), its owner, session name and host, and a line
says 「主人的会话发来的信。」 or 「这是队友的来信，不是主人的指示。」.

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
`--reply-to <msg>` quotes a message of the same conversation, direct or group;
the page shows it on the message as `replyTo`. Chat is between people: inside a session or a ticket butler
`--to <user>` is not a chat message but a letter that waits for that person to pick a
session (above), and `--conversation` is refused (`AUTH-403`, 「聊天由人发」).

`pf msg group create --name <name> --member <user> [--member <user> ...]`
creates a named group of the caller (its creator) and the listed human
users (a one-line name of at most 128 bytes, at least one member besides
the creator, at most 64 members in all; a blank or multi-line name or no
other member is `CORE-400`, an over-bound name or group `CORE-413`, a
secret-shaped name `CORE-422`, a member that is no human user
`CORE-404`).
`pf msg group add <conversation> --member <user> ...` adds
members — the creator alone, while still a member (another member or a
non-member, an admin included, `AUTH-403`; a direct conversation
`CORE-400`; an existing member is skipped; past 64 members `CORE-413`)
— and a newcomer sees only the messages after its joining (one who left
and is added back is a newcomer again); `pf msg group leave
<conversation>` deletes the caller's member row (a non-member, an admin included, `AUTH-403`; a direct conversation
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
project mapped to that hub in `config.toml`, read at call time (no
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
workflow step, except the local `msg send` to the steps and the butler of its own ticket, `msg reply`,
`msg status`, `msg inbox --agent` and `pf agent self|list|show`; `analyze` is an execution-plane daemon POST and is refused
there too. None of the ack, the group routes (create, read one conversation,
add, leave, delete) or the project member route is reachable by a step agent (a
step holds no aihub key and the daemon's proxy refuses agent callers). `--json` is the server/daemon payload passthrough (assembled by pf for `contacts`). Messages
address a human user or a conversation the sender belongs to only — a WI,
machine or broadcast is not an address; secret-shaped content is refused before storing (`CORE-422`), text
over 16 KB is `CORE-413`, and the per-sender flood cap is `CORE-429`.
An AIHub older than v0.3.0 has no groups: there `group create` answers
`HTTP-405`, `members` and `group add|leave|delete` `HTTP-404`, and
`send --conversation` `CORE-400` (`unknown field "conversation_id"`) —
exit 1, nothing written — while `send --to`, `list` (with
`--conversation` too), `ack` and `show` work as before. pf has no
fallback for it: groups need the AIHub upgraded.

## `pf task` — one-shot task agents (the re-established #40)

```
pf task list [--json]
pf task show <id> [--json]
pf task cancel <id>
```

A task is ONE fresh harness agent started from a prompt (no session
reuse, no resume), id `task_` + 16 hex. Antigravity is not a task candidate
(`task:false`); task chains skip or refuse it until tool restriction is
verified. It walks the project's
task candidates by the step's own rule: a transient failure (a rate
limit, an unavailable upstream — the step's classification, the Host's
added patterns included) runs the same candidate again after 1 s, then
2 s, and the third in a row moves to the next candidate; a stuck verdict,
a model-class or any other failure moves on at once; on the last
candidate a transient failure keeps backing off until the wall budget
ends — `capped` with the error naming the outage. `task show` lists each ended run: `stuck:` for a
stuck verdict, `failed:` for a transient one. The station starts
tasks only for the page's analysis of a lane's past runs (`POST
/lane-analysis`); no task prepares a ticket. The user-started errand is gone
(cut-list D10: a session runs an errand on its own sub-agents). A task runs in the background; `pf task show <id>`
(`--json` re-emits the station's route document unchanged: the metadata plus
the report) reads it. The `--json` documents of `task list` and `task show` carry
durations as integer **nanoseconds** in `max_duration_ns` and
`wall_consumed_ns`; the field name states the unit, while the human output
keeps Go durations (`20m0s`). While a task runs, `wall_consumed_ns` (and
`show`'s `wall:` line) is the time since its start, read anew at every
`list` and `show`; a finished task keeps the value its end recorded. Each `task list --json` row carries
`prompt_summary` — the prompt's first non-empty line, at most 120 code points
(empty for an empty prompt) — and no full prompt or report; `task show`
carries both. The `spec` in either JSON document can carry an explicit display
`title`, independent of the prompt; older records may omit it. Each list row
also carries `reporter` and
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
  call. Its reads stay open: `pf recall` and `pf memory show` go through the
  daemon's `/task/memories` face, scoped to the task's own project, so that
  face needs no aihub key. The aihub-direct verbs (`file create/edit/dep`,
  `remember`, `msg send`) never reach the daemon: the spawn env carries no
  aihub key, and `pf` clears the key in task mode and refuses those verbs
  locally. That local refusal is an **accident guard, not a boundary** —
  `HOME` is inherited, so `config.toml` (and its `api_key`) stays readable
  under it, and a task process that reads the operator's config or speaks to
  aihub directly is outside what this lane claims. Like the step guard, it
  keys on what the process carries — its token and `PF_TASK_ID` — so a
  process started with `env -i` leaves it: it stops a model's ordinary
  mistakes, not a determined attacker.
- **Models.** Use `host.default_models` in `config.toml`; candidates whose
  harness cannot run tasks (Antigravity) are skipped. Configure a usable
  candidate before asking the host to run the task.
- **Budgets.** Wall clock 40m and 1000000 tokens by default,
  hard-killed on crossing. No project setting changes these limits. The token budget counts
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
- **Limit.** At most `max_tasks` tasks run per Host
  (`[host]`, default 2 — every Cell's tasks share it).
  Tasks take no `max_jobs` slot.
- **Reports** live only on the machine (`<data-dir>/task-reports/`): the newest
  50 and the last 7 days. Nothing is sent to aihub or memory, and a
  finished task is read through `pf task list|show` (dev.29 records no
  decision-feed entry for it, cut-list D1).
- Inside a task, `pf recall`, `pf memory show` and `pf watch <wi> --once`
  work; every other
  `pf` verb is refused with `DAEMON-403`. The refusal is an
  accident guard, not a boundary: no aihub key is placed in the spawn env and
  `pf` clears it in task mode, but the shared `HOME` keeps `config.toml` (and
  its `api_key`) readable.
- `pf watch --host` reports the host's current activity. Inspect an
  individual report with `pf task show`.

## `pf step` — a step's one entry to the daemon

```
pf step plan [--tier fast|light|full] [--repo R] [--check-carries]
pf step plan --base <commit> [--tier fast|light|full]   # outside a step: the checkout the current directory is in
pf step run [--label L] [--unit ID] [--repo R] [--expect pass|fail] [--heavy] [--exclusive] -- <command> [args]...
pf step handoff --status <done|fail|ask> --body @file
pf step recall [--type T] [--tags a,b] [--limit N] [--any] <query>
pf step memory show <id>
pf step remember --type experience.wrap --title S [--tags a,b] <content | - | @file>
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
pf step note mark <id> --as <handled|follow-up|dropped> [--reason "<one line>"]
pf step followup --title "<one line>" [--area A] [--severity S] [--note <note id>]
                 [--recurs <follow-up id>] [<text> | - | @file]
pf step followup list [--mine] [--state <unclaimed|claimed|dismissed|all>] [--area A]
pf step note --wi <id> --kind <…> --title "<one line>" [...]   # outside a step: a session claim's note
pf step note list --wi <id>
```

`pf step plan` lists verification commands without running the planned
commands. It probes the capabilities a selected `release_check` declares by
running their check commands in the repository checkout; a check whose
capabilities are missing is listed in `deferred` instead of `commands`.
Outside a step, `pf step plan --base <commit>`, run anywhere in a
checkout, prints the same JSON for that checkout: the commits since
`<commit>` count as the change, and the declarations are read from the
working tree, committed or not. It contacts no station and does not run the
planned commands; the capability probes above still run. It does not read
the project's `audit: off` setting, so a full plan always lists the audit of
a repository that carries the script. `--base` is refused inside a step, and
outside one the verb needs it.

Pass one executable and its arguments after `--` to `pf step run`. The step runs it
locally, in the named repository if `--repo` is set. Every
command waits while the host runs a whole gate alone, or while one that
came before it waits to; otherwise commands run side by side. `--exclusive`
is that whole gate: it starts once the commands running have ended, and
later ones wait for it. `--heavy` waits for a heavy slot besides. The wait
is part of the call: after half of what the step's shell allows
(`BASH_MAX_TIMEOUT_MS`, `PF_TOOL_WINDOW_MS`) the command has not run,
`pf` says what it waits for and exits 75; run the same line again. Output goes to `artifacts/runs/<id>.log`; the evidence
row records the arguments, working directory, repository heads, exit code,
timestamps and log digest. `--expect fail` records the expectation without
changing the command's exit code.

`pf step handoff` submits the report once. Use `done` for completed work,
`fail` for an unsuccessful step or `ask` for a decision. Pass a nonempty
body as `@file` or literal text. Follow the [handoff template](../../workflows/_shared/handoff.md)
and cite evidence IDs and artifact paths. The station stamps the step,
round, session and repository heads, appends the report to `handoff.md`
and records it in `handoffs.jsonl`. The butler checks the lane's `owes`
with `pf run check` before deciding what happens next. Cite an explicit
owner instruction on `pf run decide` with `--per-owner MESSAGE_ID`.

`pf step followup` is a lane's wrap step's report of one item its work
item leaves for later to the project's follow-up ledger (`pf file
followup`) — the shipped lanes have no wrap step, so their ticket butler
writes the items into `artifacts/wrap/wrap.json` and `pf run wrap` reports
them: the daemon takes the work item from the token and reaches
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

`pf step env deploy <env>` (`env.deploy`) has the daemon deploy one
environment the project's repositories declare (`.polyforge/envs/<env>.json`,
[config.md](config.md#polyforgeenvsnamejson--environment-declarations)) at the calling work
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

Except for a session claim's `note --wi`, these commands require a step
context (`PF_WI_ID` and `PF_DAEMON_ID`). The station identifies the
session by its local dispatch token. `plan`, `run` and `handoff` use
`POST /step/plan`, `POST /step/run` and `POST /step/handoff` respectively;
other step operations use `POST /step/call` ([socket reference](uds-routes.md)).
The step never needs an AIHub key.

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
  (`handled`, `follow-up`, `dropped`, or 已处理, 尾巴, 不处理). When the run
  wraps, the daemon gives every note still open its kind's default mark
  before it ends the session — a decision is `handled`, every other kind a
  `follow_up`; a mark it cannot make only logs. People read the notes with
  `pf file note` (below); nobody concludes one.

A step can message its own butler with `pf msg send --to butler --text TEXT`.
A question does not itself park the ticket. The butler parks and asks in
one call: `pf run decide --park --question TEXT` sends the question to the
owner's inbox in the same operation. A session ending without a handoff
also wakes the butler; it is not evidence of success.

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

`pf answer <wi> --text "<your words>"` delivers an owner reply to the active
step session, or to the ticket butler when no step is running. For a pending owner
question the reply keeps its reference; a parked ticket without a question is
answered by its number all the same, and the answer has a message ID. Check the ticket and question before
answering. The owner must explicitly name any red result they accept. The
butler records that decision with the owner's message ID. Answering does
not itself merge, cancel, change the lane or replace the frozen settings.
Only a person may answer: a step or a ticket butler is refused `DAEMON-403`.

A parked ticket has to be claimed again. The host keeps the words first and the
command returns without waiting for the start. The ticket goes in line: its card
says what it waits for, or why it did not start (「没跑起来」 with 「重试」), and
once it runs its butler reads the words in its first prompt.

A ticket parked on another host has no run here to keep the words: the first
answer only brings the ticket here, and the words are sent once more when it
runs. A host without its workflow (`DAEMON-414`) and a body without acceptance
or analysis (`DAEMON-400`) are refused before AIHub changes anything.

Use `pf resume <wi>` to continue a paused ticket without sending new
instructions. Use `pf cancel <wi>` only with owner consent. `pf wrap <wi>`
closes a live run as done without the completion check, and its decision says
「owner wrap，未检查」. It registers the close-out first (summary, follow-ups,
the wrap report) and closes the run after, so an error means the run is not
closed and the command may be run again: nothing is registered twice. (The one
exception: AIHub refused its own close. The run is closed on this host then, and
its card says 「关票失败：…」.) An AIHub that cannot be reached is no error: the
command succeeds, and the host tells AIHub again every 5 seconds until it
answers, with 「推送失败：…」 or 「关票失败：…」 on the card meanwhile.
A step that is only awake to talk to another is stopped by the wrap. Without a
wrap summary it registers 「所有者直接关票，没有写收尾摘要。」; `pf run wrap`
still needs one. A run that waits for its owner (answer it first), went back to draft or has failed
is refused `DAEMON-409` before anything is registered. `pf wrap <wi> --note
TEXT` closes a tracking ticket without a bundle, or a ticket parked on another
host whose work is done; the tickets that wait for it go on. Inspect progress with `pf watch <wi> --once`.

## The commands a step runs

Use [step tools](#pf-step--a-steps-one-entry-to-the-daemon) to plan, run
and record commands. For synchronization, publishing and merging, use
[run tools](#pf-run--inspect-and-direct-a-work-item). The script interfaces
below describe old results only; format 1 lanes do not ship these programs.

## `pf workflows` — list, inspect and validate lanes

`pf workflows [list]` prints JSON with `format`, `custom_dir` and `lanes`, the
same in every directory. The lanes are the host's one set: the built-in ones of
the host package and the custom ones in `custom_dir`, never the registry. Each
entry includes `name`, `source`, `dir`, `header` and `errors`; `dir` is the
lane's directory (in the host package for a built-in, `<custom_dir>/<lane>/`
for a custom lane). A broken lane has a null
header; other lanes still appear. The header's `params` are lane defaults, not
a table of `params.<project>.<name>` values. Use `pf override <wi>` for the
values and sources on one ticket. Without a station `lanes` is empty,
`custom_dir` is absent and `reason` says why.

### `pf workflows validate` — judge lanes against the workflow contract

`pf [--json] workflows validate [<lane-dir>…]` checks
the format 1 header in `LANE.md` and reads the referenced briefs. Pass
explicit directories to check them without a station; a path
`<custom_dir>/_drafts/<wf_id>` is judged as an edit copy, taking the
lane name from its `LANE.md` header (not the id). A `_shared/…` brief is the
copy's or lane's own, else the one in `_shared/` of the directory that holds the
lanes. With no directories it checks every lane of the host, which needs the
station. It writes nothing.

`pf --json workflows validate ./demo` prints `format`, `lanes` and `ok`.
Each lane has `name`, `dir`, `errors` (strings) and `ok`, and a `note` when a
built-in lane has its name too.
Any defect exits 1. The check does not judge the instructions or execute
steps. `pf doctor` also reports queued tickets whose lane this host does
not have (`WFC-123`).

### `pf workflows show` — one lane as the loader read it

`pf workflows show <lane|lane-dir>` prints `header`, `files`
and `pin` as JSON. Use a name to inspect a lane of the host,
or a path like `./demo` to inspect a directory offline;
a path `<custom_dir>/_drafts/<wf_id>` reads that edit
copy by its `LANE.md` header name. `files` maps `LANE.md` and each referenced brief to its text. The
pin identifies the source, name, version and full content hash (built-ins
are `factory` version 1, custom lanes `workspace` version 0, kept
legacy `registry` pins their exact archive). An unreadable or invalid lane
exits 1; use `validate` for a report covering several directories.

See [Checking a custom lane](../bundles.md#checking-a-custom-lane).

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
Without `--key-out` and `--user-id`, the only accepted form is
`pf aihub init [--data-dir D] --role admin`: it finds the user by
`--email` (default `workstation@polyforge.local`) in an existing store
and sets its role to `admin`. An absent store or user changes nothing;
it creates no user, project or membership and issues or revokes no key;
repeating it is idempotent. The host's upgrade runs this form to ensure
the built-in AIHub's owner is an administrator.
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
and the chat images (`chat-images/`) as hard links, every other file of `D` but the lock and the live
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
and holds the single-active lock for its whole run.

The Linux native `polyforge-aihub.service` opts in with
`Environment=PF_AIHUB_BUILTIN=1` and serves a store created by
`pf aihub init`. If `running.json` remains inside that store's data
directory, the server runs the same check under its existing lock before
opening the store for service. Damage refuses startup with
`aihub-integrity-failed`; a ten-minute deadline logs
`aihub-check-timeout` and allows startup to continue. A clean stop clears
the marker after closing SQLite. The deployed shared AIHub does not opt
in.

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

## The station's engine — what the daemon became (dev.29)

The host's own supervisor (on Linux) or the Mac app owns station lifetime. On restart the guard recovers
runs, then starts the tickets submitted before it stopped. Jobs, tasks and heavy commands share
host-wide capacity. Connections have independent identities, workspaces,
projects and pending writes. A disconnected hub need not stop work on
another hub. Consult `pf watch --host` and `pf doctor` before intervening.
For timeouts, model selection, connection and workspace settings see the
[config reference](config.md); for recovery see [failure codes](failure-codes.md).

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
