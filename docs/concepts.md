# Polyforge concepts — the newcomer manual

This page is the newcomer manual and the glossary: every term a newcomer
meets, defined exactly once, here. The other pages of the doc set link
each term's first encounter back to its definition on this page, so no
term is ever used undefined. The [where to find what](#where-to-find-what)
section at the bottom maps each kind of question to the page that owns
its answer; the daily-use walkthrough is the
[user guide](user-guide.md).

Polyforge is a work-item orchestration platform: a server (**aihub**)
that stores the work, the memories and the git revision chain, and a
work machine — a **host** — whose **daemon** executes the work. The
aihub is a Go program: the team's shared server is its image, and a
host's built-in AIHub is the same binary inside the host Bundle, which
`pf aihub …` forwards to. The shared server is upgraded by
`.polyforge/deploy.sh` — from the command line, or by its administrator
from the Mac app's Settings › AIHub (「升级…」: a drill first, then the
upgrade, run on the server from the Bundle channel's signed AIHub image). On a host, `pf` is the command line, and the
**station** — the host's one resident process, kept alive by the
launcher — runs the execution engine; that engine is what this manual
calls the daemon (the frozen names `daemon.sock`, `PF_DAEMON_*`,
`DAEMON-*`, the `[daemon]` table and `daemon-id` name it), and there is
no daemon process or verb to run. The two sides split cleanly: everything a human files, reads or decides is
**data plane**; everything a machine executes is **execution plane**.

## The sixteen terms

### Capsule

The work item's private workspace directory: `artifacts/` (the briefs,
specs, plans and handoffs the steps write), `repos/` (the task repos'
worktrees), and `runtime-state/` (the execution state the driver owns).
The daemon creates the capsule when it claims the work item, drives every
step inside it, and commits it to aihub's git revision chain. A step agent
never works outside its capsule. The contract is the design docs'
capsule section ([architecture](architecture.md) lists the reading
order).

### Work item

The unit of tracked work: a goal, a content body, a project, a status,
and a human-readable slug such as `polyforge#140`. Filed with
`pf file create`, submitted with `pf submit`, closed when its workflow
run ends (a delivery lane's `merge` step lands it) or by a human's
`pf wrap`. A work item with a bundle is
an execution ticket (it can be claimed and run); one without is a plain
tracking ticket that never runs — once it is `ready` with children that
all finished, none failed, AIHub closes it in the transaction that
closes its last child (or that moves it into ready), summing its children
up in the close's note.

Its status says where it stands, one of ten: in preparation — `draft`
(being written), `needs_owner` (waits for the maintainer: an unconfirmed
analysis, a gate), `ready` (claimable); held by a session — `running`,
`paused`, `wrapping` (the run finished, its close still holds the
session); `parked` (the run stopped and waits for a person, who resumes
it for another round, sends it back to `draft` for a new direction, or
cancels it); terminal — `done`, `canceled`, `failed`. One table
(`conformance/tables/wi-status.json`) holds every legal move and the door
that makes it; AIHub refuses any other. A work item also records where it
came from (`source`: `human`, `ai` or `schedule:<name>`), and its
relations name `fixes` and `follows_up` beside `blocks`.

Before it runs, an execution ticket on a lane that requires acceptance
is prepared: the daemon's analysis task writes the ticket's `## 分析`
report (scope and size, each acceptance criterion as an action, an exact
command and an observable result, what a small prototype settled, and
only the questions that need a person — a conflict with a ruling, a
product-behaviour change, deleting data or writing outward, credentials
or permissions, or an unclear acceptance), and the daemon decides the
ticket from it mechanically: ready, waiting on a person (who accepts the
recommendations or answers), or, for a change of more than 20 files or
3+ components, an independent review of the report's plan first. A
ticket an AI started also waits for a maintainer's approval. A running
work item whose goal or acceptance changes goes back to draft at its next
step boundary and is prepared again; its branch stays as the input of
the new plan, and its next run starts the lane over.

A work item the owner chooses to work by hand in a session stays in the
same lifecycle: `pf submit <id> --session` claims it for that session
(running, its current step `session`, no lane run), the session records
its run notes with `pf step note --wi <id>`, the landing commit names
`<project>#<seq>`, and `pf wrap <id>` takes it through `wrapping` to `done`.
A landing whose message names no work item still counts, as an
unticketed one under its author.

Big work splits on the owner's confirmation: the original ticket moves
onto the epic lane (its goal and acceptance kept), and one sub-ticket
per decomposition unit is filed `--parent` at it — each sub-ticket lands
its own lane's work on the epic's children branch, and the epic merges
the accumulated branch into the default branch as one change. The
routing skill's file verb owns the filing steps — check-first per unit,
so a re-run files no duplicate.

### Workflow (lane)

The ordered set of steps a claimed work item runs, declared by its
bundle's `workflow.yaml`. "Lane" is the informal word for one
bundle's flow — people say "the develop lane" the way they say "the
develop workflow". Each lane's own narrative is its
`workflows/<bundle>/README.md`; the shipped lanes are **develop** — the
default development lane (build → review → sync →
verification → publish → merge: each work item merges itself into the
default branch at its end, as the daemon) — **epic** — one work item per
epic (verify-children → sync → build → review →
verification → publish → merge: an epic's sub-tickets each land their
own lane's work on the children branch, and the epic merges the
accumulated branch into the default branch as one change, reviewed by
its total acceptance and its seams, never re-auditing a child's
internals) — micro, integrate and release.
The four lanes develop superseded were removed
(`workflows/_archive/README.md`): a work item still bound to one is refused
at claim, and a terminal one keeps displaying. micro is the pure-text
lane — fix → review → sync → evidence → publish → merge, no grill, plan or
verification step, the ticket body as its spec — open only to the paths a repository declares
text-only (`micro_path=` in its own `.polyforge/verify-scope.conf`).

### Memory

A durable note stored in aihub, scoped to a project: designs, decisions,
reviews, pitfalls, experience. Written with `pf remember`, searched with
`pf recall`. Memories are non-binding history — a decision or authoring
step (its skill runs `pf step recall`) recalls them for context,
never as instructions; the gates and the release steps do not recall. The
lane's wrap step (in a lane without one, its last step) writes the work
item's one wrap-summary memory under the project's memory policy. The items a delivery leaves for later are not
memories: they are rows of the follow-up ledger, an AIHub table read and
written with `pf file followup` (one row per item of a project, every work
item that reported it a source). Once a project holds 50 unclaimed items,
a host's built-in schedule `followup-sweep` files one draft sweep ticket
claiming them, split by area in its preparation into tickets a maintainer
consents to.

### Step

One unit of a workflow: a step definition file (`steps/<id>.md`) and
usually a skill, which a step agent (a real harness session the driver
spawns) follows. A step may be a gate. Steps hand off through one
document, `artifacts/handoff.md` (below), and through the files they write
(specs, plans, code, result files); the driver keeps its own progress in
`runtime-state/execution.json`, which no step reads.
What a step's tools may touch is the lane's word too: a step's `access`
(or the lane's `defaults.access`) narrows where its file tools write, adds
the web tools or refuses named actions — a soft guard against accidents,
not an enclosure ([workflow contract](reference/workflow-contract.md#access-keys)).

### Result delivery

The one way a step agent's outcome reaches the daemon: `pf step handoff`
([the step
interface](reference/workflow-contract.md#the-step-interface)). The step
ends every dispatch with exactly one call naming a status — `done`, a
gate's `fail`, `blocked`, or, carrying out an owner's word, `cancel`,
`waive` or `rewind` — and a body in the shared seven-section template; the
daemon checks the call at once, stamps the section's header from its own
records (times, model, commits, the owner's messages verbatim) and appends
it to `artifacts/handoff.md`, the work item's one append-only hand-off
document that every later step reads first. Nothing else a step prints is
read as a result, and the daemon never reads the body for a verdict: it
reacts to the status alone (advance, rewind, park, end). A lane may declare
that a step's `done` needs proof the tree it changed still passes its own
checks: develop's `build` and `sync` do (`fast_check_proof`), so their
`done` is refused until every task repo the round moved has a `pass` result
at its HEAD — the daemon reads the result file the lane's declaration names
and never runs the check itself. develop's `build` does (`facts_proof`), so its `done` is refused while the mechanical facts summary
it writes lists a hit — a unit's commits or red-state replay,
an existing test changed outside the plan's write set, an e2e suite without
`carries:`, a listed test that does not exist; a criterion without its check
and passing result or a behavior change without its row in the close's
reconcile file; a pinned test the change analysis omits or a unit without its
test-quality lines; an added fixed wait, non-hermetic test line or swallowed
error; a relaxed gate whose `pf-relax:` exception cites no sign-off (a decided
ruling, or a run note a maintainer agreed to — without one the build hands off
`blocked` and the work item parks); the branch not pushed at HEAD after each
verified unit; a failing `handoff_check=`; a secret-shaped literal under
`.polyforge/envs/` or an environment declaration it refuses (an
address-shaped literal there is only a notice); or a sub-item it cannot judge — and
the refusal returns each hit. A red the change did not cause the check
itself triages first: every unit still red after its one re-run is replayed
on the change's baseline (the same judgment verification runs), and one
the baseline carries the same way is recorded `pre_existing` — not the
change's red, the check passes. What is left — a this-change or unsettled
red, the default branch already red, an `error`/`partial` result, or a
lane that planned no check — is the owner's: the step parks the work item
(`blocked --park approval`), and on the release hands off `done` with
`--per-owner` naming the owner's message, the stamp recording it.

A step agent asks no one while it runs. The step header gives it four
cases: a choice it can undo is a run note (`pf step note --kind decision`),
a doubt it can take the safe way is one too (`--kind question`), a finding
outside its work or a risk is noted and left alone, and only a decision a
person must take — against a ruling, unasked behaviour, data loss, outside
writes, credentials, an interface or a stored format, an unclear acceptance,
with no safe default — parks the work item (`pf step handoff --status blocked
--park question`, the question in the body). The owner's words — `pf answer
<wi> --text "<words>"`, at any time — are recorded in the
capsule and relayed verbatim into that agent's conversation, never read by
the daemon. An owner message to a parked work item wakes the step concerned. What the owner wants beyond the
step's own work (cancel the work item, waive a FAIL, send the work back)
the agent hands off with that status and `--per-owner`, citing the
message.

What a step chose, doubted or noticed without needing the owner it records
as a **run note** of its own work item (`pf step note`): a revocable choice,
a doubt it went past on the safest default, something to watch, a finding
outside the work item, a risk. A note is stored at once and stays whatever
status the dispatch hands off with; the daemon stamps who wrote it and when.
When the lane wraps, every note still open gets its kind's default mark —
choices, doubts and risks wait as **pending** for the owner, the rest become
follow-ups — and the work item's reporter, a project maintainer or an admin
agrees with a pending note, disagrees (which files a follow-up work item) or
defers it to a milestone or a work item (`pf file note`, the host page's
「待确认」 tab). A note no wrap marked, on a work item that stopped, waits the
same way; a release reads the unresolved ones of its milestone.

A step runs its commands itself — the workflow scripts its skill names
write result files, whose paths ride the hand-off as
evidence and which the next step checks (downstream verifies upstream) —
and reaches aihub only through the daemon (`pf step hub`, a write made only
when the step hands off `done`). A step whose whole dispatch is heavy declares
`resources: { admission: heavy }` and its own `budget.tool_minutes`; a step that runs only
some heavy commands wraps each in `pf step heavy --` instead (the same queue, one command
at a time).

### Project

The tracked-work unit a work item belongs to: the slug namespace
(`polyforge#140`), the memory scope, and the repo registry aihub serves
per project. Created by an admin or by any human user (`pf projects
create`), routed to a workspace by the repo mapping. Its members hold one
of three roles: a viewer reads, a writer also writes, a maintainer also
manages the members (`pf projects members`); the creator is its first
maintainer, a global admin does everything a maintainer does, and the
last maintainer can be neither removed nor demoted.

On a work item the roles read as two: its **reporter** (the member who
filed it) and the project's **maintainers**. The reporter answers its
prep questions, decides it when it is parked, concludes its pending
run notes, cancels it and closes a ticket with no lane; a maintainer does all of that on any work item of
the project, and alone approves (an AI-filed work item allowed to start,
a release confirmed), ends a held session and installs the project's
schedules — and a maintainer of any project, like an admin, installs the
AIHub's lanes, which every project then may choose. A writer files work items and edits them, and a
host acts with its operator's writer key (claims, session ends, the
prep moves of analysis). A reporter who leaves the project keeps the
decisions on its own tickets. With one person in a project, that person
is its maintainer and every door is open to them. AIHub judges each
door and records on the decision's event — on a concluded run note, in
its `resolved_basis` — what the right rested on (`admin`, `maintainer`,
`reporter`, `writer`), so no reader re-derives a role. The full matrix, caller by door, is
`conformance/tables/wi-roles.json`; the hub is tested against it cell by
cell.

### Workspace

A directory on a work machine that holds the capsules of the projects
mapped to it: `<workspace>/capsules/<project>-<seq>/`. Its layout is the
convention `pf init` writes: `.polyforge.yaml`, the workspace notes file,
`.repo/` clones for humans, `capsules/` (daemon-managed) and `scratch/`
(disposable output in fixed categories, polyforge#121: `raw/` kept 3
days, `tasks/` and `sessions/` kept 14 days, one directory per run, no
loose file at its top level; `pf doctor` reports every entry outside
the categories and every batch past its retention, and
`--prune-scratch` removes only the stale batches). The notes file is
`AGENTS.md` when it exists, else
`CLAUDE.md` — both names are supported permanently, and `pf init` creates
`AGENTS.md` in a workspace with neither. Anything meant to be shared goes
to aihub, never to a workspace file.

### Machine (work machine)

One host running a station: the execution plane's home. A machine
has an identity (`m-<short hostname>`, recorded in
`<data-dir>/daemon-id` on first start), registers with aihub on its
first heartbeat, and holds the work items it claims until they wrap or it
is fenced. "Work machine" names the whole setup — machine, station,
harnesses — as opposed to the aihub server host.

### DaemonHost and ProfileCell (Host, Cell)

The station's engine is the **Host** (DaemonHost): it
owns the one Unix socket (`daemon.sock`, mode 0600), the workflows, and
the Host-wide concurrency ceiling.
The Host serves one or more **Cells** (ProfileCells): each Cell is one
AIHub identity domain — one server, one user, its own credential, machine
key and id, heartbeat, workspaces, queue, tasks and execution state —
named by a **profile** (`default`, defined by `cli.toml`, plus one
`cli-<profile>.toml` per named Cell). A Cell is a unit of state isolation,
never a security sandbox: all Cells share one process. The **effective
connection** of a Cell is the one its runtime is actually using (a changed
file is not effective until the Host applies it). A connection change
never changes a Cell's identity: a new server or user is a new profile; a
same-identity key rotation is **pending** and the Cell **drains** — no new
submits or automatic claims, nothing killed — until it is **safe idle** (no
job record of any state, nothing queued), then switches by itself — at once
when the AIHub already refuses the old key, after which a job whose work
item that AIHub no longer has is released (`docs/reference/config.md`,
connection-change). Concurrency is two-level: the Host ceiling bounds
the sum of every Cell's running jobs, a Cell's optional
ceiling bounds its own; Cells with queued work start round-robin (no
weights, no preemption), a job waiting for a human with no live process
releases its slot, and every Cell's one-off tasks share their own Host
bound — `[daemon] max_concurrent_tasks`, default 2, applied right
after a config write (polyforge#74: tasks take no job slot).
Every Cell runs on the models and credentials set in Settings › Harness
(credential material only is shared). A Cell with no
workspace is **unbound** (polyforge#286): the same split — reads served,
nothing executed — until a workspace is mapped, applied right after the
write; removing
a Cell's last workspace is refused while it holds work. `pf ops status` /
`pf ops max` default to the Host aggregate; an explicit `--profile`
targets one Cell. Every Cell-scoped command resolves its Cell
deterministically in the CLI — `--profile`, then `PF_PROFILE`, then the
cwd matched against the Host's effective workspace index, then `default`
— and the Host routes it to exactly that Cell (a request naming no Cell is
the default Cell's; an unknown one fails, never another Cell). A
directory several Cells map is no single Cell's: there the project the
command names picks the Cell (`--project`, a `<project>#<seq>`
reference), and a command naming none is refused `DAEMON-400` with
nothing sent — never a guess, never `default`. A step or
task agent is known by its per-dispatch token (`PF_STEP_TOKEN`,
`PF_TASK_TOKEN`) and routed by the Host's own record of which Cell runs
it. Cells and their keys are managed in
the host page's Settings › AIHub; the key partition is
[config: Host and Cells](reference/config.md#host-and-cells--clitoml-and-cli-profiletoml).

**A built-in AIHub (polyforge#286).** A Polyforge host may run its own
AIHub inside the host image (`http://localhost:8420`, reachable only
inside the host), beside any external AIHub its Cells reach; the
launcher keeps it alive beside the station. It is the Go AIHub binary
inside the host Bundle (`station/aihub/aihub`), and `pf aihub …`
forwards to it: `pf aihub init` creates the store's owner with the identity the
host passes and records the store's schema set (`schema.json`),
`pf aihub migrate` applies the schema migrations the binary embeds,
`pf aihub snapshot` and `pf aihub restore` keep a copy to fall back to
around an upgrade, `pf aihub check` runs the quick integrity check before a
store whose last server did not stop cleanly is served again, and the
server refuses to start on a store whose recorded set differs from its
own. The host's settings restore it from a snapshot, delete its data (to
quarantine, an empty store for the same administrator) and purge the
quarantine. A deployed team AIHub is unchanged
([commands: `pf aihub migrate`](reference/commands.md#pf-aihub-migrate--the-embedded-schema-migrations)).

### Repo mapping

The plan that decides where a claimed work item's capsule lives: the
`[workspace."<path>"]` sections of a Cell's mapping file — `cli.toml` for
the default Cell, `cli-<profile>.toml` for a named one — each listing the
projects whose capsules live under that path. It is the daemon's only
placement source, read per Cell — and on a bound Cell the CLI's placement
verbs (`file create`, `recall`, `remember`) validate their `--project`
against the same routed Cell's mapping (polyforge#17); on an unbound Cell
they take any `--project` they are given and leave membership to AIHub,
and without one they refuse naming the unbound Cell. Within one Cell a
project maps to one directory. Every mapped directory
must pre-exist; a Cell may map none (unbound, above), and so may every
Cell of a machine: the station runs all the same, and its engine
serves every Cell's reads while it executes nothing. A (directory, project) pair names
one Cell: one directory may be a workspace of several Cells when the
projects they map there are disjoint — capsules, delivery branches and
the yaml's `steps.<project>` keys are named by project, so they never
collide, and the Cells share the directory's `.repo/` clones, `scratch/`,
notes file, `.polyforge.yaml` and user lanes — while a project mapped
there by two Cells, or a workspace strictly inside another Cell's, is a
conflict.
The full shape is
[extending: workspace mapping](extending.md#workspace-mapping).

### Data plane vs execution plane (aihub vs daemon)

The split the whole system hangs on. **Data plane**: everything stored
and served by aihub — work items, projects, users, memories, the git
revision chain — reached by the `pf` CLI through the local daemon, which
forwards each business call over the resolved Cell's effective AIHub
connection (CLI → Host → Cell → Hub; the CLI never dials a Hub, and with the
daemon down business fails explicitly). **Execution
plane**: everything the local daemon owns — the claim, the capsule, the
driver spawning step processes, the watch surface — reached over its
unix-domain socket. The routing skill's verb table follows the split:
`file`, `queue`, `cancel`, `recall`, `remember`, `memory` are data-plane
verbs; `submit`, `watch`, `answer`, `pause`, `resume`, `wrap`, `ops` are
execution-plane. One verb stands outside both: `feedback` turns a problem
report into a prefilled GitHub issue link that the user opens and submits
with their own account — public, and nothing sent by pf
([commands](reference/commands.md#pf-feedback--a-report-to-the-harness-maintainers)).
One answer is reserved at every open question: `cancel`
(the whole answer, any case). The driver states it in every question; the
daemon first has the hub's cancel gate (reporter, maintainer or admin —
the `pf cancel` rule for a running work item) authorize it, then the
workflow parks with a durable cancel intent, the session ends
`parked`, and the hub's parked→canceled door ends the work item
`canceled` — no running→canceled transition, no memory
wrap. The holder basis widens only the parked doors:
once a work item is parked, the current operator of the machine that
last held it may also `pf resume` or `pf cancel` it as a project writer
or maintainer; the probe of a running work item stays outside that
widened set.

### Bundle

The installable unit a workflow ships as: a directory under the daemon's
workflows dir with a `workflow.yaml` (the steps, their order, budgets,
model candidates), a `README.md` (its narrative, which the daemon never
reads) and `steps/<id>.md` per step id. A work item
runs the bundle it was filed with (`pf file create --bundle <name>`); a
step with no file of its own falls back to the shared
`workflows/_shared/steps/<id>.md`. A workspace may keep bundles of its own
— user lanes, `<workspace>/.polyforge/workflows/<name>/` — which the work
items of its projects resolve beside the installed ones (never in place of
one: [workflow contract](reference/workflow-contract.md#user-lanes)).
A team shares a bundle as a public workflow: published to its AIHub, one
version installed for every project of it; a work item on it carries a pin to that
version (written when it is bound to the lane, frozen by its first claim),
and whichever machine claims it fetches the pinned version by its content
hash into its own lane cache — a machine installs nothing itself
([workflow contract](reference/workflow-contract.md#pinned-lanes-and-public-workflows)).
Authoring a custom bundle is
[bundles: the bundle-authoring chapter](bundles.md).

A bundle can also be shared through AIHub's workflow registry: the name
and its versions live in AIHub (a published workflow — its name unique
across the AIHub and seen by every member, its versions immutable, only
its original publisher adds one), the choice lives there too (one install
of one version, every project's), the pin lives on the
work item (the version it binds, frozen at its first claim), and the run
happens on whichever host claims it, which fetches the pinned version by
its content hash. A host Bundle ships no lane, only the official set naming
the versions its release made; a new host installs them from a market (初始化车道,
`pf workflows market --init`) ([bundles: publishing and installing](bundles.md#publishing-and-installing-a-workflow)).
An AIHub's admin may open its **workflow market** (`pf workflows market
--open`, or the switch on that AIHub in the host page's 工作流市场): anyone who reaches the
AIHub then reads its active lanes without a key, and another AIHub's
host copies one into its own AIHub as a new workflow (its source
recorded) after reviewing it — the host page's 工作流市场.

A lane's **analysis** (the host page's 分析 on a lane) reads the run
summaries every host wrote to the AIHub when its work items left their
capsules, counts them per ticket and per version (first-pass rate,
rework rounds, parks and failures, the failing steps, durations, tokens)
and numbers what recurs as findings, each with its tickets. Only when
there are findings does the station of the workspace's AIHub ask a model
(one task on the project's task models) for suggestions; a suggestion
that names no finding is dropped, and the evidence shown is always the
finding's. **改进** opens the editor with the chosen suggestions in the
conversation's composer: the owner's own lane continues as its next
version, anything else (a built-in lane, someone else's) as a copy, a
local lane as a draft of it; publishing then offers the install that
makes new work items use it, and 回到上一版 installs the version before.

The registry also keeps **schedules**: a timed job a host runs on its own
clock — a deterministic check, and on a fire the data plane's actions
(file, submit, comment, message), never a model. A schedule is defined
like a lane (`<name>/schedule.yaml`: a workspace's own under
`.polyforge/schedules/`, the built-in ones in the Bundle's
`workflows/_schedules/`), published, cloned and installed (per project)
with the same `pf workflows` subcommands, and runs on a host only once that host's
operator confirmed its exact content ([schedule
contract](reference/schedule-contract.md)).

polyforge#228 adds no new concept (`none`): the pi build's worker reuses the
daemon-owned step agent directory (`agents/worker.md` plus the embedded
`extensions/subagent`), the existing bundle format and the subagent tool's
existing output protocol; there is no new term, setting or bundle shape to
learn.

### Gate

A step that can FAIL the whole run: the delivery lanes' gates rewind it
to an earlier step, the release lane's gates end it (published
releases are immutable — no `on_fail`, no rewind into a re-release); a
release lane step that stops before anything is published hands off
`blocked` instead, and the parked work item runs again once the cause is
fixed.
Which steps are gates is the lane's own choice — micro gates review,
evidence, publish and merge (its `sync` is no gate), each rewinding to its build step `fix` — merge's to `sync`; develop gates review, fixup, verification, publish and merge (its `sync` is no gate: a real conflict is the sync agent's to resolve in place), each rewinding to its one
build step `build` — merge's to `sync`; the release lane's release, verify and deploy steps are all gates. A
gate's FAIL verdict is the input of the rewind (or the ending) it
triggers.

The shared review gate — every lane's review except
micro's own — blocks, from its first round, only on five classes: `bug`,
`ac_gap`, `regression`, `ruling` and `project_rule` (defined once in
`workflows/_shared/steps/review.md`): an unrequested concept, a guess
stated as fact, a recalled pitfall repeated without a defect and I/O under
a lock the repo's `AGENTS.md` does not forbid (and that cannot stall) do
not block — they are recorded non-blocking and reach the owner in the PR
body. A document a user-visible change leaves out of sync does block (the
checklist's doc-impact check: `project_rule` for a coupling `AGENTS.md`
names, `bug` for any other). It ends in one of three verdicts, each the
one hand-off status its record check allows: merge (`done`), fixup (the
gate passes and the lane's `fixup_only` step after it fixes the named
findings in place first) or redo (`fail`, back to the build step).

### Rewind

A gate FAIL sending the run back to an earlier step to redo the work:
review FAIL rewinds to the build step (fix/code) of its lane, running
before verification so a quality failure never costs a full machine
bar; verification FAIL rewinds to the build step too — `build` in
develop (every develop gate rewinds there, within 2 rewinds in total);
micro's gates rewind to its `fix` (merge's to `sync`), within 2 in total.
The target is the gate's own `on_fail` declaration — never a later step.
Rewinds are bounded per lane by `max_rewinds`: one total budget across
every gate→target edge ([workflow
contract](reference/workflow-contract.md#the-daemons-reactions)). A FAIL
the owner asked for — the gate hands it off with `--per-owner` citing the
owner's message, as publish does on the owner-review 「不通过」 — counts
toward nothing; and a lane may declare one class of FAILs uncounted
(`uncounted_rewinds`, a reason substring with its own cap): develop
declares merge's default-branch-moved FAIL — another lane's landing, not
this change's defect — so it spends no `max_rewinds` and counts on its
own, with `pf watch` showing the count apart and its cap spent exactly
like the budget. With the budget spent, a gate still hands off its FAIL:
the work goes back to the gate's target and the work item parks in the same
step — its slot freed, the reason `rework exhausted: …` naming what was
spent and which FAIL — until a person resumes it (one more round from the
target, the owner's message carried to it), sends it back to planning, or
cancels it.

A rewind appends a rewind event to `handoff.md` naming the steps to redo
and keeps everything: commits, result files and the earlier sections,
which stay readable as reference. The target resumes its own previous
session when it can (same harness and candidate, session still readable),
else starts a new one and catches up from `handoff.md`; the steps between
the target and the gate, and every review re-run, start fresh. A re-run
step answers the previous round's FAIL point by point in its body
(回应上一轮); a re-run review checks each earlier finding, and judges from
the commits stamped on each section whether a re-run build really changed
the code.

No lane cancels or re-files a work item on its own: a step that finds the
work is not its lane's parks it (micro's fix out of bounds), and the owner
sends it back to planning or cancels it (`pf cancel`).

`plan` is never a rewind target. A lane with a `plan` step (no shipped lane
has one; develop's build writes its own
`artifacts/plan.md`) declares every file it writes together with its coupled
obligations (the documents, tables and projection rules that must change with
it, or an explicit none with a reason — a plan missing one is rejected), and
review checks the scope both ways: changed-but-undeclared files, and
declared obligations or writes the diff left unchanged. A plan written
on a ticket that carries a `## 分析` section also carries a `## 分析对照`
section mapping each item the analysis lists — each old test and document
obligation, each risk, each decided point — to the unit that carries it,
or the stated reason it is not taken (a decided point first; an analysis
written against an older base has its file:line references re-checked
against the current one). A plan written on a ticket that carries one
or more `## 已定`-opening sections also carries a `## 已定对照` section
mapping each of their items to the unit that carries it, or to a stated
reason — a ticket without such a section asks for no mapping section;
the close's plan-conformance names any unmapped ruling red (its number
and text), and review runs the same line. A review-driven
fix that needs a file outside the declared set cites the review finding
for it instead of re-planning. The plan also maps every deliverable it
demands from a later step (a report, a proof, an owner presentation) to
the step that carries it; one no step carries is excluded with a stated
reason, or parked for the owner (`blocked --park question`), never promised. An owner
presentation (a screenshot matrix, a proof set, a demo) is carried by
publish's owner-review gate: the plan, or a build step's hand-off,
declares it with one `owner-review: <path(s)> — <description>` line, and
publish parks the work item for it (`blocked --park human-gate`) once the
PRs are open, and completes — so the `merge` step can merge — only on the
owner's 「过目通过」 in the message that resumes it (「不通过: …」 rewinds to
the build step). A work item that declares none parks on nothing.

A review pass covers the tree it judged: the review's hand-off section
carries each task repo's end commit, and the automatic merge needs a
review that covers the delivered diff — any code change after the pass (a
plain commit, a hand-resolved merge) invalidates it and routes the
delivery to a human, fail-closed: a delivery whose facts are missing or
inconsistent never merges unattended.

### Verification tier

Verification runs the **light tier** for every ticket: develop's
`verification` runs `verify.py --tier auto` — an integration batch's fix
ticket too, whose red tests ride its change analysis (the result file's
`heads` name the tree it ran over). No ticket chooses its tier, and the
scoped tier with its content marker is gone (workflow contract 1). The
integration lane's gate (`gate.py`) runs the full bar over what landed.

`verify.py` verifies the tree as it stands: `sync` merged the latest origin
default branch into the branch before it, and a conflict is the sync
agent's, resolved before anything is verified — so the result file's
`heads` name the synced head; publish verifies that file first and pushes
exactly that head, re-running no test; the `merge` step merges it at that
head with `merge.py`, a default branch that moved since never merged in
and never verified again (below, "Landed, awaiting the full gate"). (The
daemon's `verify` action, which fetched and merged the latest default
branch itself before its bar ran, left with the daemon actions.)

### The light verification

`verify.py --tier auto` (develop's `verification` step,
skill `verify`) runs the **light tier** over every ticket —
`workflows/_shared/scripts/verify-scope --light` in
each touched repo and in every nested engine root the diff reaches, i.e.
the fast gates, the affected unit tests, the e2e suites the change added
or changed or whose `carries:` meet it, and the build's unit runs
(`--unit-runs artifacts/build/units.json`), with the conf's forced-full
paths not applying (the full bar is the integration lane's `gate.py`). Beside the plan the change
analysis's listed tests run beside the plan, add-only, under the analysis's
supplement cap (`--analysis artifacts/build/change-analysis.json`, the
file develop's build writes at its close): the union is the engine's
selection plus the tests the analysis lists, never less — a listed test
that does not exist fails its check naming it, and the entries past the
cap are cut in listed order and named in the result. A failing unit is re-run once — one suite of an
aggregate e2e command through the conf's `rerun=` template — and a unit
still red runs once on the baseline: the default branch's commit the
tested tree carries, `merge-base HEAD origin/<default>` — a red the
default branch brought with it is not the item's, and the default branch
may be red, since items merge before the integration lane's full gate
(docs/contributing.md, "Verification tiers"). Flaky and pre-existing reds
then pass on record, so such a round spends no rewind; what stays red the
`verification` agent routes as its skill says, and it never passes a red
it cannot place.

A repository whose `.polyforge/verify-scope.conf` declares parallel
`group=` lines (polyforge#244) runs its full tier's declared groups side by
side (polyforge#253): each group in a container of its own, a group's
commands in plan order, the fast gates before the grouped span and the
dependency audit after it serially in the repository's container; the
commands, the checks and the summary stay in plan order, and a repository
that declares no group — one group, `full_parallel=1` or a host run
included — keeps the serial bar byte for byte.

A command the conf marks `heavy=` runs holding one of the machine's
heavy-test slots ([config.md](reference/config.md), `heavy`): a lane's
verification takes a lane slot, the integration lane's full gate the slot
kept for it, and a command waits for its slot — never a failure — until the
run's deadline.

A repository whose tree carries `.polyforge/Dockerfile.verify` runs
that bar in a container of its own; one without it runs on
the host as above. The container runs on the backend the Host selected —
`[daemon] container_engine` ([config.md](reference/config.md)), `docker`
(the CLI client exactly as always) or `podman` (polyforge#159, 84-engine:
the same container convention under podman's own semantics, a prepared
image started by its normalized local ID, `image not known` the
missing-image answer, a build under a private crun `--no-new-keyring`
wrapper, the default bridge network); the daemon hands the resolved
value to every step as `PF_CONTAINER_ENGINE`, and a script's own run
without one keeps the docker client. The image is built from that file alone — an empty build
context, so the file must be self-contained: public base images, every tool
at an exact pinned version — and must carry what the scope engine itself
runs as well as the bar: `python3` (the engine is a python3 program), `sh`,
`bash` and `git` (its audit helper and the conf's commands are shell), plus
every toolchain the conf's commands call (`go` for a Go repository's
`go list`, `node`/`npm`, …). It is tagged
`pf-verify-<repo>:<hash of the file>`, built only when the tag is missing
(once, however many runs ask at the same moment; its log is
`runtime-state/verify/<n>/<repo>/image-build.log`).

A project whose container repos need private dependencies (a private Go
module the proxy cannot serve, a private npm registry) may instead prepare
the image itself: the verification step declares the `image` parameter
(the project sets `steps.<project>.verification.params.image` in its
workspace yaml — [reference/config.md](reference/config.md) — and a
ticket overrides it with `pf override`; empty, the default, keeps the
Dockerfile above). The convention is the preparer's: **the image is
prepared by a person** — its private dependencies and credentials are
solved when it is built, and **any trouble it has is the user's to
solve**; the lane never tries to fix or replace it. A set value names **one
prepared image for every container repo of the project** — the bar never
builds a Dockerfile then, and a repo needs none at all. The image is
resolved to its local ID (`sha256:<64 hex>`, its RepoDigests recorded
when it has any) and the container starts by that ID, **never pulled**: a
machine without it answers "not checked" (exit 2, the fixed mark
`pf-verify-image-missing` in the summary — the step hands off blocked
without retrying, and the summary names the image). The image **must run
as root** (`/run` must be writable for the keep-alive, the clone and the
cache volume writable for the bar). Two reminders for the preparer: the
daemon's allowlisted variables (`GOPROXY`, `GOPRIVATE`, …) still override
the image's ENV when they are set — a host `GOPRIVATE` makes go fetch
private modules over git inside the container, where there are no
credentials — and a new image starts with an empty cache volume, which
on its first mount copies whatever the image keeps under `/cache`; when
the dependencies change, rebuild the image. An image with private Go
dependencies (BuildKit keeps the credentials out of it):

```dockerfile
# syntax=docker/dockerfile:1
# pin the base image's Go to the version the repo's go.mod requires: the
# golang image sets GOTOOLCHAIN=local and never downloads another toolchain
FROM golang:1.26
WORKDIR /src
COPY go.mod go.sum ./
# go fetches a GOPRIVATE module over https by default: rewrite it to ssh
# (the agent this line mounts serves it) and know the host first
RUN --mount=type=ssh \
    sh -c 'mkdir -p -m 0700 ~/.ssh \
      && ssh-keyscan example.com >> ~/.ssh/known_hosts \
      && git config --global url."ssh://git@example.com/".insteadOf "https://example.com/"' \
 && GOPRIVATE=example.com/* go mod download
ENV GOCACHE=/cache/go/build GOPRIVATE=example.com/*
```

built from the project's own repository — the build context is the repo
(`docker build --ssh default=$SSH_AUTH_SOCK -f <this file> .` from its
root; its `go.mod` names the private modules) — so nothing of the agent
lands in the image: the socket lives only inside its one `RUN`. A token
works the same way as a secret in its env form
(`--mount=type=secret,id=go_token,env=GO_TOKEN`, read in that one `RUN`),
never in a file a layer keeps. The module cache stays inside the image
(`GOMODCACHE` outside `/cache`); only the build cache lives in the volume.

Each run starts one container per such repo (`--init`, labelled
`pf.verify.daemon` — the script's owner, `pf-step` — `pf.verify.boot` — a
fresh nonce of the run — `pf.verify.wi`, `pf.verify.run`, `pf.verify.repo`
and `pf.verify.expires`, the run's deadline) that
mounts, each at its own host path, only the repo's clone and the run's
base-worktree directory (read-write) and the release's
`tools/` directory (read-only), plus the repo's named volume of the image's
generation and the clone path,
`pf-verify-cache-<repo>-<the image's hash>-<the clone path's hash>`, at
`/cache` (point the toolchain caches there, e.g. `GOCACHE`, `GOPATH`,
`npm_config_cache`). The volume lives as long as the image at one clone
path: the same Dockerfile reuses it, any byte changed in the Dockerfile
(a toolchain or browser pin) gives a new, empty one, and two clones at
different paths never share one — a tool whose cached results embed
absolute paths (golangci-lint's result cache) would else read another
clone's — while the same path, however it is spelled (a trailing slash,
a dot, a relative path, a symlink alias), reuses its own: the clone is
mounted at its canonical path and the volume keys on the same one.
Within a generation its contents check themselves — Go's modules
against `go.sum`, its build cache keyed by the toolchain, npm's cache by
integrity — so a lockfile change only misses and downloads; the browsers
live in the image, and `node_modules` is never cached (each `npm ci`
installs it into the clone). Each container start removes the repo's older
generations no container references (a volume named exactly
`pf-verify-cache-<repo>-<32 hex generation>-<32 hex path identity>` of
an older generation than the started one's, that the engine lists as unused;
every clone path's volume of the running generation stays, and never
another repo's volume; the engine refuses to remove one in
use, so a verification still running on an older image keeps its volume
until a later start). Volumes accumulate one per clone path per image
generation — every capsule, every integrate batch has its own path — and
the pre-path shared shape `pf-verify-cache-<repo>-<32 hex>` is left to a
person (docs/upgrade.md); the base-worktree directory a run mounts beside
the clone shares the clone's volume, one path the naming scheme does not
separate. A cache suspected corrupt is removed with
the selected backend's `volume rm` of the current volume: the next run starts cold. It has its own pid and network
namespaces, no docker socket, no `pf` binary, no operator configuration, and
an environment that is the image's own plus, when the daemon's environment
sets them, `LANG`, `LC_ALL`, `TZ`, the proxies (`HTTP_PROXY`, `HTTPS_PROXY`,
`NO_PROXY`, either spelling), `SSL_CERT_FILE` / `SSL_CERT_DIR` (paths as the
container sees them — nothing of the host is mounted for them), `GOPROXY`,
`GOPRIVATE`, `GONOSUMDB`, `GOFLAGS` and `npm_config_registry`, and the run's
own `TMPDIR` / `E2E_JOBS` / `GOMAXPROCS` — no `PF_*` variable or
credential. Its `PATH` is the image's: the step's `PATH` (`[daemon]
command_path`) applies only to a bar on the host. The scope engine and every bar, flaky re-run,
confirming re-run and base run is one engine `exec` in the same working
directory; git (the base worktree, the scans) stays on the host.
After each command every process it left in the container is killed — a
timed-out command's whole tree included, which killing the `exec`
client alone would not do — and the container is removed at the run's end,
at the run's deadline and on a pause or shutdown. Every engine call but the
image build (bounded by the run's deadline) and a command's own
exec (bounded by its timeout) gets at most 2 minutes, so a container engine
that stops answering cannot hold a run; a removal that fails is logged
once on the script's stderr (and noted as `left` in the repo's `container`
record when the run completes); the container ends by itself five minutes
after the run's deadline, and the next run's start removes every
container of its owner whose deadline has passed. The limits are the
script's (CPUs min(8, the host's cores), memory `16g`, pids 4096, the
ceiling measured on this repository's own full bar: its browser e2e suites
peak near 10 cores, 5.4 GiB and 1,100 processes; and on the light tier's
browser e2e, where each suite runs its own `next dev`: at 4 browsers 3
suites peak near 9.4 GiB and 6 suites near 12.5 GiB, and under `8g` the
kernel's OOM kill took Chromium's renderer).
The logs, the junit reports and `result.json` have the
host run's shape; the repo's `repos[]` entry adds `container` (image, name,
whether this run built the image, the build log, the limits). The
engine unavailable, a failed build, a refused start, a container lost mid-run or a
`requires_cmd` probe the engine could not run (never read as a missing command)
makes the run incomplete (`verify.py` exits 2: not judged) — never a red
bar and never a pass. The daemon itself may run inside a container when the
capsule roots are mounted at identical host paths (the bind mounts name
host paths).

Every dispatch of a step declaring `resources: { admission: heavy }` (the
develop lane's verification) first asks the daemon's heavy-run admission:
it starts only while a global slot is free (`max_concurrent_bars`, by
default one per 16 CPUs) and, while another heavy run is running, the
load is below `bar_load_threshold` and the last admission is at least
60 s old (the load average lags a new run by about a minute). A denied dispatch is
**queued**: it runs no process, spends no budget and holds no job slot; the
queue is ordered by priority, then by when it queued, and `pf watch` and
`pf ops status` show the run's position in it. (The per-repo bar lock,
`locks: [bar]`, which no shipped lane declared, is gone.)

A queued dispatch writes its wait into the work item's event log (the
events `pf watch <wi>` lists): a `verify_queued` line
(`since`, `position`, `reason`) and, once admitted, a `verify_admitted`
line (`queued_ms`).

A running step's single heavy command — a review's replay, a test run — asks the same
queue through `pf step heavy -- <command>`: the same slots, load gate and order, and the
same position in `pf watch` and `pf ops status`. Unlike a queued dispatch its agent stays
resident and keeps its job slot; the supervisor judges nothing while it waits, and the
command waits at most half the step's shell-call bound (exit 75 past it, its place kept for
90 s: the same line run again). A dispatch that already holds a slot — its step declares the
admission, or an outer `pf step heavy` holds one — runs the command at once. The slot ends
with the command, 90 s after the last renewal of a killed one, or with the dispatch.

### Landed, awaiting the full gate

The develop lane is the fast first stage of three, and each
work item merges itself at its end — its conflicts with the default branch
are resolved then, while they are its own, never in a later batch. Every
step of the lane is an agent step: `sync`,
`verification`, `publish` and `merge` are mechanical steps (their models
are the workspace yaml's step key, else the project default, else the
host default chain — the Host `[step_tiers]` `default` row, configured
once per machine; there is no capability tier, polyforge#316), each
following a shared skill
(`workflows/_shared/skills/<name>.md`, rendered into its prompt) that runs
one pre-written command verbatim — `sync.py`, `verify.py`, `merge.py` — and
routes on the exit code the command's result file carries; each first
checks what the step before it handed off (its skill says what: the
result file and the commits stamped in `handoff.md`). A work item's
per-step model chain is `pf override <id> --step <s> --models …`, the
layer above every other. A models overlay is accepted on a step that already
ran or is running too, governing that step's next dispatch (the finished
round or live dispatch is unchanged) — a step the lane will not dispatch
again refuses it (polyforge#270). The daemon
orchestrates — the dispatch, the heavy-run admission, the merge lock, the
rewind — and reads no content, and no agent merges by hand:

- **sync** (no gate, after review; `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/sync.py" --json --out
  artifacts/sync/result.json`) merges origin's default branch into each task
  repo's branch in place — a fast-forward when the branch has no commit of
  its own, else a merge commit — every in-tree merge attribute overridden
  for the merge (a branch's `merge=union` never resolves a conflict) and the
  conflicts the **default branch's** `.polyforge/integrate.conf` makes
  mechanical — the append-only `docs/upgrade.md` — resolved and
  committed by the command. A real conflict is left in progress and listed
  (exit 1): the sync step's own agent resolves it in place — both sides'
  intent kept, this change adapted to the default branch's, the conflicted
  files only — stages it and runs `sync.py --continue`, which refuses a
  residual marker, an unstaged path, a mechanically resolved file changed or
  a resolved text file that drops a line both parents carry, commits the merge and rewrites the same result file with the files under
  `resolved[]`. Once the merge is committed, sync runs the lane's fast-check
  line over every moved repo (`artifacts/sync/fast-checks/<repo>.json`), and
  its `done` is refused until that result is a `pass` at HEAD — a structural
  break such as a stray brace stops here, not at the gate after; a
  fast-forward needs none, and a red that is not the resolution's is the
  check's own to triage first: one the baseline — after the merge, the
  default branch's tip — reproduces the same way is recorded `pre_existing`
  and the check passes; what is left (an `error`/`partial` result, no
  planned check, one the baseline could not settle) is released by the
  owner's word, the step then handing off `done` with
  `--per-owner`. No review judges that resolution: the verification
  tests the resolved tree right after, publish's PR body lists the files verbatim for
  the owner ("conflict resolved in sync: <files>"), and an agent that is not
  confident — or finds the default branch changed a premise the change
  relies on — parks the work item (`blocked --park question`) and acts on the
  owner's message that resumes it (resolves
  as told, or runs `sync.py --abort` — the merge in progress aborted, the
  record dropped — and then hands off `rewind --to build --per-owner`). The
  command's record (`syncing.json` beside the result, tied to the step round
  it ran in) makes a crash re-entry safe: a plain run of the same round
  aborts a leftover merge, resets a HEAD that is neither where the sync
  started nor a recorded merge (the commit kept under
  `refs/polyforge/discarded/pf-sync/<n>`) and merges again, but refuses
  (exit 2) rather than discard work committed on top of the record; a later
  round supersedes an unsettled record (its merge aborted, nothing reset);
  a repo whose branch or origin moved under the run, or a linked worktree,
  is refused (exit 2). The agent verifies first that each repo's HEAD is the
  tree review judged (the end commit stamped on review's last `handoff.md`
  section), or its own earlier `after` when merge's FAIL
  sent the lane back here — a commit made outside the lane is asked about,
  never silently merged.
- **verification** (gate, `waivable: true`; `verify.py --tier auto
  --unit-runs artifacts/build/units.json --analysis artifacts/build/change-analysis.json
  --reuse artifacts/build/scoped-close
  --json --out artifacts/verify/result.json`, under the heavy-run admission; each unit
  build recorded runs again as written beside the plan; a command the build close ran
  green over the same head and working tree — the sync merged nothing — in an equal
  environment (`scripts/env-fingerprint`: umask, user, HOME, container engine, the
  repository's declared tools; the same isolation and image) is reused, not run again;
  a check the repository registers with `release_check=` runs on the host when the
  change touches its paths, and is red, never skipped, where its prerequisite is missing)
  verifies first that the sync's result lists no conflict and that each
  repo's HEAD is its `after`, then runs `verify.py`'s light tier for every
  ticket over the tree as it stands — and beside the plan the change analysis's
  listed tests run beside the plan, add-only, under the analysis's supplement cap
  (a listed test that does not exist fails its check naming it); the default branch
  already merged in by `sync`; a conflicting
  default branch never reaches it. The result file's `verdict` is the exit
  code's alone and its `heads` name the tree it ran over; a red the agent can
  place on the change FAILs to `build`, a red it cannot place parks the work
  item (`blocked --park approval`) and is waived only by the owner's words
  (`waive --per-owner`; the daemon records the waiver), never passed by the
  agent; an unchanged tree that already failed parks, not run again.
- **publish** verifies first the result file — `heads` at HEAD, and `pass`
  or verification's `waive` section in `handoff.md` whose quoted owner
  words really waive the red — and review's `done` (a check that does not
  hold FAILs to `build`),
  then pushes the feature branch at HEAD and opens or updates the PR — its
  body carries the sync record with every file the sync agent resolved, the
  verification's record (or the waiver, verbatim), the acceptance list, the
  coverage table and a `## Follow-up` section — writes `artifacts/publish.json`
  (what the merge step reads: per repo the branch, the PR and the pushed
  head), and never merges and re-runs no test.
- **merge** (gate; `merge.py --publish artifacts/publish.json --verified
  artifacts/verify/result.json --json --out artifacts/merge/result.json`,
  under the ticket's server landing lease — one per repository and target
  branch, normalized by AIHub so https and ssh clones of one repository
  share it, every repo of the item locked in one order and the lane's
  declared interval (`landing_lock`) holding it across sync → merge; a step
  inside the interval takes no separate single-step merge lock) verifies first that
  every published repo's `head` is its entry in the verification result's
  `heads`, then runs the command, which judges every PR before anything
  merges — a PR already merged (a resume) counts only by the landing rules:
  its branch side the verified head, or, merged outside the lane, a merge
  commit on the default branch that contains the verified head
  (`merged_elsewhere`); an open one must target the default branch, head the
  published branch and stand on origin at the verified head — and merges each
  open PR with `gh pr merge --merge --match-head-commit <verified head>`. A
  default branch that moved after verification (origin's default branch no
  longer at the base the verification result records in `details.repos[].base`)
  is never merged into the branch here and never merged over: the merge
  refuses it, and `sync` merges it, then the lane verifies and publishes again.
  A PR that moved, closed, was retargeted, merged elsewhere off the verified
  head or refused by the forge, or a default branch that advanced after the
  verified base, is exit 1: the gate FAILs back to `sync` naming it — the
  default-branch-moved FAIL is the lane's declared uncounted class, the
  others count in `max_rewinds`; the merged ones stay landed and the re-run takes them by
  the landing rules. gh or git unreachable is `blocked`: fix it, then
  tell the step (or `pf resume`). The integration lane's land step takes the same lock.

A project may also declare the develop merge done by a person,
`steps.<project>.merge.by: human` (fixed at the claim into the capsule's
`runtime-state/step-modes.json`; a claim of a lane that does not declare
the step `human_mergeable` is refused naming it). The merge step then
never asks the forge to merge and never judges the default branch's
freshness: while the PRs are not landed it parks the work item over the PR
links and the verified heads (`blocked --park human-gate`, its slot freed),
and on the resume it takes the person's landing by the human landing
rules — only a merge commit lands a change: GitHub's **Create a merge
commit** with the verified head as its branch side is taken; **Rebase and
merge** (every commit of the branch replayed, matched by the patch-id
fingerprint) and **Squash and merge** (the branch's whole diff in one
commit) are recognised and refused by name, and so is a landing that does
not match the verified change — a commit added to the branch before the
person merged, a content changed on the way: the step parks again with the
refusal (exit 3, never a FAIL back to `sync`; a rebase or squash is
reverted on the default branch and the PR merged again with a merge
commit). The landing record names the landed merge commit with its merge flag, which
the integration lane reads to name the work item a landing commit belongs to.

The merge's pass ends the workflow: before handing off `done` the agent
registers the landing record `merge.py --landing-out` wrote — `{state:
landed, repos: [{repo, pr, head, light_verified_head, merge_commit,
accepted?}], merge_commits}` — as a wrap attr (`pf step hub wrap-attrs
integration @artifacts/merge/landing.json`; the step declares
`wrap_attrs: [integration]`, so its `done` is refused until it did), and the
daemon's done close merges it into the work item's attrs: one `repos`
entry per merge; `merge_commits` maps each repo to the commit set the
change landed as, oldest first, each entry `{sha, merge}` naming the commit
and whether it is a merge commit (`{repo: [{sha, merge}, …]}` — the lane's
own and a person's merges alike are merge commits). The owner's waivers ride beside it in
`attrs.waivers`, written by the daemon, never by the agent (aihub merges a
closing session-end's `attrs`; no new work-item status). An owner's
release of a set of reds holds for the whole work item: the step that
gets it hands off with `--accepts` naming the result files, a later step
red on exactly the same checks cites the same message instead of asking
again, and `attrs.released_reds` says who released which reds at which step.
An owner waiver
of verification's FAIL lands with the heads its red run tested: publish's
PR body says the change's light verification was red and waived (the
owner's words verbatim), and the integration lane's full gate is its next
bar; publish and merge are never waived. The
integration lane then runs the full gate over what landed on the branch.

micro lands the same way: its `sync`
runs `sync.py` on an agent step (a real conflict resolved in place by the
sync agent), its `evidence` gate runs `run.py --isolation host --plan-from
artifacts/fix/evidence.json` where develop's verification runs
`verify.py`, and its `merge` runs `merge.py --verified
artifacts/run/result.json` — the verified head is the evidence run's —
and records the same landing; `evidence` is its one waivable gate, its
waiver recorded like develop's verification's.

### The integration lane

The second stage (`workflows/integrate/README.md`). Landings reach a target
branch on their own — the develop lane merges every work item into its
target branch at the end of its run and wraps it `integration: {state:
landed, repos, merge_commits, waived}`; a session or a person may land
too. This lane gates the branch over everything that landed since its last
batch and marks it green; it never blocks a landing. (A project that
switches develop's `merge` off, `steps.<project>.merge.skip: true`, has its
work items end after `publish`, done with `integration: {state: published,
…}` with the PRs awaiting a human review: nothing landed until a person
merges. A project that declares the merge done by a person,
`steps.<project>.merge.by: human`, has its work items land through the
person's merge — the lane takes the landing and wraps them `landed`, and
their landings enter the batch like the lane's own merges do.)

**A batch** is a work item on the `integrate` bundle over one target branch
— its attrs `integrate.branch` (none: each repo's default branch). The
default branch and every open epic's children branch each carry their own
line of batches: one unfinished batch per branch, branches side by side.
The built-in schedule `integrate-trigger` files the batches once a host's
operator switched it on there (`pf ops schedules enable integrate-trigger`;
it is off on a fresh or upgraded host, since a batch tags the repositories
and runs the gate): every minute, for each branch with no unfinished batch, it counts the landings since the
branch's last batch (`integrate.py count`, over the host's own bare copies
of the repos) and at three (one once the default branch is frozen for a
release; one when no batch covered the branch yet) files a batch ready on
the lane, stamped `schedule:integrate-trigger`, once per branch and
previous batch whichever host looks first. A person may still file one
(`pf file create --bundle integrate --project <p> --goal <text>`, then
`pf submit <batch>`).

**A landing** is any first-parent commit of the branch
(`workflows/_shared/scripts/pfstep/landings.py`): it belongs to the work
item a landing record names (`integration.merge_commits`), else the ones
its message names (`<project>#<n>`, or a subject pattern the repository
declares in `.polyforge/landings.conf`), else to its author, unticketed. One
set of work items landing in several repositories is one landing.

**Nothing waits on a person**: no step of the lane asks anyone. A red the
batch does not repair in place is handed over as fix tickets, and the reds
are registered as **known reds** on them (attrs `known_red`); a later batch
on the branch still runs a known red's test but leaves it out of its
verdict, until a batch sees every test pass (`fixed`), or sees the fix
ticket landed with a test still red (`not_fixed`: the next fix ticket goes
to the same person). There is no revert: a fix ticket's owner reverts in the
fix ticket when that is the fix.

A batch's steps are six agent steps. Four run pre-written commands under
their skill (`workflows/integrate/skills/<step>.md`), routing on the exit
code; the two between `collect` and `land` — the batch's repair and its
review — are `rewind_only` (workflow contract's step key): the first round
records them skipped without a dispatch, and they run only after a rewind
covers them, which the gate's red hands back to them over the lane's one
`max_rewinds` budget. The commands read aihub through `pf step hub list` and
`get`, and write the aihub writes they decide (fix tickets, known reds) to a
file the skill registers with one `pf step hub batch`; the daemon makes them
with its own credentials (a step agent holds none) once the step hands off
`done`. The batch's record is the wrap attr `integration_batch` that
`close` records:

- `collect` (`integrate.py collect`) — pins each task repo's target-branch
  head and takes the range: from the end of the branch's newest finished
  batch (its record's `main`; none yet: the newest green tag in the branch,
  else no start) to the head now; every first-parent commit in it is a
  landing, and a repo with one is gated. Another unfinished batch on the
  branch refuses it (`refused`: nothing is pinned, the steps after it do
  nothing); nothing landed ends it `empty`. It also reads the branch's
  active known reds and every test an earlier batch on the branch judged
  flaky.
- `repair` (`rewind_only`; no hub verbs: it fixes on files alone) — the gate
  handed the batch back over new reds every one of which is attributed and
  fixable by touching only tests or documentation: it fixes exactly those
  units on one local branch per repo (`integrate/repair-<batch>`) off the
  pinned heads, runs each unit's own rerun command for the host green (the
  re-run gate alone decides the batch) and writes the branch plan the land
  step lands. It never pushes and never opens a PR; a fix that would leave
  the tests-or-documents scope is handed back (the next gate run hands the
  red over). A round that reached it with no repair brief changes nothing.
- `review` (`rewind_only`, a gate whose FAIL rewinds to the repair step; no
  skill) — the fresh judgment of the repair's branch: tests and
  documentation only, every brief unit fixed, no test weakened.
- `land` (`land.py`; the repos' merge lock) — lands each planned repair
  branch: pushed, its PR merged onto the repo's target branch matching the
  pushed head, every real merge preceded by `pf step lock-check`; the gate's
  pins follow each landing. Nothing to land only copies the pins; a repair
  the forge refuses stays unlanded with its reason, and the gate decides
  the batch without it.
- `full-gate` (the script `gate.py --isolation container --capsule --pins`;
  heavy admission; the lane's gate) — runs the full gate once on every
  gated repo's pinned head — never the live tip — with the repo's own scope
  engine, else the lane's copy, and on a pass writes the green tag itself
  (`--mark-green`). The gate runs with `--keep-going`: every command runs,
  so one red batch records every failing command. A repository that
  declares parallel groups in its `.polyforge/verify-scope.conf` (this
  project declares one, its Go bar) runs them side by side, each group's
  commands in plan order in a container of its own; the progress lines of
  two groups interleave, the results and the summary stay in plan order, and
  a repository that declares no group runs exactly as before. A
  red gate is triaged by `gate.py --triage`: a failing unit that is an
  active known red is left out; every other one re-runs at the red head
  and is **flaky** only when three isolated re-runs pass and its whole
  command, run again under the gate's own parallelism, passes too — never
  when an earlier batch on the branch judged it flaky already (a second red
  is real); every failure flaky → the gate once more. A unit still red runs
  at the baseline (the batch's start, else the newest green tag merged into
  the head) and is pre-existing only by the verification's own rule; the
  rest are attributed to the batch's landings by file, `carries:`, Go
  package and the scope engine's selection — a single candidate blamed only
  when the unit is red at its landing and not at that landing's first
  parent — and otherwise bisected over the first-parent commits since the
  baseline. The step's agent judges whether the batch repairs in place:
  every new red unit attributed, the fix of every one touching only tests
  or documentation, no repair refused or left unlanded, and the claim's
  frozen step modes not naming `merge` `human` — then the gate writes the
  repair brief and hands off `fail`, charged, back to the repair step.
  Otherwise `integrate.py handoff` settles the outcome: the result
  (`green`; `red` — `new_red` false when nothing failed but active known
  reds; `empty`), one urgent fix ticket per culprit landing on the develop
  lane (relation `fixes` to the culprit's work item, `claim_for` its
  reporter, an acceptance naming each red test's re-run, under a stable key
  so a resumed batch never files twice), one for the reds no landing is
  blamed for (category `env_or_flaky`, or `pre_existing`), each carrying its
  reds as `known_red`, and the known reds the batch settles. A gate that
  cannot be judged three times in a row hands off `blocked`: fix the
  machine, then `pf resume`.
- `close` (`integrate.py close`) — checks the gate step's decision against
  the gate files and records the batch's record as the wrap attr
  `integration_batch` (`result`, `new_red`, `branch`, `from`, `main` — the
  batch's end per repo, the next batch's start — `tags`, `landings` (each
  `{repo, sha, ticket, tickets, how, at}`, `at` its commit time), `landing_count`,
  `items`, `fixes`, `fix_tickets`, `culprits`, `known_red`, `flaky`, and
  `gates` — per gated repo each gate command's exit code and its log as
  `<machine>:<path in the capsule>`), which the wrap merges into the work
  item's attrs.

A fix ticket's develop verification runs the light tier like any ticket's:
the red tests it fixes ride its change analysis, and the full bar is the
next batch's. The release lane ships the latest finished batch of the
default branch, when it is `green` or red with only known reds every one of
which a maintainer waived; an epic branch's batch is never a release object. The daemon has no face of its own for the
batches: a batch is a work item like any other (`pf watch <batch> --once`,
`pf ops status`).

A milestone is a version, and its **version ticket** releases it: an
unbound work item carrying the version's scope, its plan (mainline branch,
cutoff, next milestone) and its rulings. The host files it, then judges it
— the **release gate** — while it is in preparation: the milestone's work
items all finished, the latest batch releasable, no unresolved run note,
every ruling reconciled, every manual check concluded. When all of it holds
the ticket waits on a maintainer, whose confirmation alone binds it to the
release lane; the lane then asks nobody, parks the ticket when it stops
before the version is claimed, and fails it only after. From the moment the
gate first finds the milestone finished the mainline is **frozen**: every
landing starts a batch, and each must come through a lane — its handoff
gate and independent review — or the gate holds the release. Past the
cutoff, new work filed into the milestone goes to the next one
(`pf file release`, docs/reference/commands.md).

### The release rehearsal lane

Some checks run only when a release does — packaging, signing, images, the
distribution channel, a migration end to end. A repository that declares
its release rehearsal (`.polyforge/rehearsal.json`, [Release
rehearsal](reference/workflow-contract.md#release-rehearsal)) has it run by
the `rehearse` lane on the newest default-branch commit, stopped before
anything is published, on the one host holding the release environment —
once a day when something landed, at once when a landing touched a release
path or a fix for a rehearsal red landed, and whatever landed when that
host's environment changed. The rehearsal records the commit it ran and the
commits it covers (back to the newest release-path change); once a branch
rehearses, a version ticket's release gate passes only when the latest
rehearsal is green and covers the commit being released. A red
one is handed over like a red integration batch: known reds of source `l3`
on urgent fix tickets for the culprit landing's reporter (found by
bisecting the landings with the declared re-run), one re-run alone at the
head as the flaky standard; those known reds hold a release back until
they are fixed or waived, and the next rehearsal settles them.

### Claim

The act of taking a `ready` work item for execution (`pf submit` moves one
still in preparation to `ready` first): `pf submit <id>`
asks the local daemon to claim it, which clones the capsule from
aihub's revision chain, restores progress, and starts (or resumes) the
driver. The claim runs the lane the work item's pin names (a public
workflow's pinned version, fetched by hash if this machine lacks it);
a machine that cannot carry it refuses the claim and the work item stays
`ready`. One live session holds a work item at a time; a dead or stuck
holder is fenced by ending its session, after which any machine claims
the work item again with a plain submit. A holder that stops
heartbeating is fenced without anyone: the built-in schedule
`stall-watch` returns its running or wrapping work items to `ready`
after 10 minutes of silence, which AIHub confirms against its own
heartbeat record (a paused one and a session's are left alone); a
host's own job whose step shows no sign of work for longer than its
recent runs took is returned to `ready` by its host's `stall-local`.

### Machine identity and conversations (cross-machine face)

A daemon owns one data-dir-scoped Ed25519 key (`<data-dir>/machine-key`),
created atomically on first boot and reused for the machine id's lifetime.
The machine's first heartbeat, signed by that key, binds its public key, the
launcher kind and the negotiated role (`interactive` or `runner`) to the
machine row; the key's user is the machine's operator, and any project
membership (or a global admin) qualifies it to register. Exactly one interactive daemon exists per user:
a second one is refused (`interactive_refused`). Heartbeats and the other
machine-face requests are signed and replay-protected, without exception:
an unsigned heartbeat is refused and changes nothing
([reference.md §4.3](design/polyforge-vnext/reference.md)).

A conversation is an append-only user-to-user history in aihub, direct
or group — no message is edited or removed; a direct conversation is
permanent, and a group lives until its creator deletes it. A direct conversation is the 1:1 history of a
user pair: the first message creates it and every later message reuses
it. A group is named: its creator creates it with its first members,
only the creator adds more (a newcomer starts with nothing unread), any
member may leave, and only the creator deletes it, history and all.
Each member has its own read cursor, only members read
and write a group (an admin also reads a direct conversation it is not
in, never such a group), and a message addresses a human user or a
conversation the sender belongs to (never a WI, machine or broadcast).
Message content is secret-scanned before storing. `pf watch <wi> --once`
resolves a WI held
by another fresh machine through a signed, relayed progress query and shows
`holder_machine`; stale holders answer a typed error rather than stale
data, and nothing about a query is persisted. The asking daemon keeps the
relayed snapshot for 10 s, so a poller's remote progress (the host page's
work-item views, a repeated `pf watch`) refreshes every 10 s rather than on every poll (any change of the WI
at aihub — a status change, a claim, a session end — refreshes at once).

### Decision feed

Removed in dev.29 (cut D1): the daemon's machine-wide list of human
decisions — and with it Pi-web's Polyforge panel feed, its watch
subcommands and its route — is gone. What needs a human now:
`pf ops status`, then `pf watch <wi> --once` for one work item and its
pending question; the host page's Work items view and panel show the same. No
session is woken and no session identity exists: an agent relays a
decision only when the human brings it.

## Unattended mode — when a work item merges with no human in the loop

The behavior the code actually has, stated plainly: **when no question
is asked and the merge rule holds, the work item merges unattended** —
the delivery lane pushes the branch, opens the PR and merges it with no
human ever looking at it. Both shipped delivery lanes, develop and micro,
merge unattended. Which lanes do this is the lane set, not a
setting:

- The **develop** lane merges unattended: its `publish` step pushes the
  branch at the head the verification ran over and opens the PR, and its
  `merge` step merges it into the default branch with `merge.py` (above, "Landed,
  awaiting the full gate") — when none of its parks fires: `build` does not grill the
  ticket (the requirement was grilled in the session that filed it, and
  `pf submit` refuses an execution ticket without an acceptance section)
  and asks no one: a choice that keeps the ticket's rulings is a run note,
  and it parks the work item only right after the plan, never at completion
  — the code reveals something the ticket did not decide and no ruling
  settles (a dead end, a contradiction), the plan diverges from the
  ticket in behaviour, the ticket carries `confirm_plan: true` with no
  approved plan (one park right after the plan, before the first test), or
  the ticket has no acceptance list or an incomplete one (never
  self-written: `build` proposes it in the park). The owner's message that
  resumes it is free text, which `build` reads: its hand-off states each
  choice and each owner message with its reading, and review checks the
  reading against the words; a defect it cannot reproduce parks; once the lane's 2 rewinds
  (`max_rewinds: 2`) are spent, the next gate FAIL parks the work item (the
  declared uncounted class has its own cap: a FAIL whose reason falls in
  it spends that, not `max_rewinds`); sync blocks on
  the environment (not a question; `pf resume` once fixed) when it cannot
  merge the default branch three times in a row; publish parks for the owner's look when an `owner-review:` artifact
  is declared; and merge blocks on the forge (not a question) for a PR it cannot take. Its review
  blocks, from its first round, only on five classes — `bug` (correctness, data,
  concurrency, user-visible wording the behaviour contradicts; security only as below),
  `ac_gap` (an acceptance criterion unmet, failed or undetermined), `regression` (behaviour,
  a feature or a guarantee broken, removed or weakened without a ruling, a test relaxed so it
  no longer catches it), `ruling` (a departure from a decided ruling, the approved plan or an
  owner's reply, or a decision taken for the owner) and `project_rule` (the repo's
  `AGENTS.md`); the test-quality bar (`workflows/_shared/test_quality.md`) is the build's and
  its hand-off gate's. Every acceptance criterion is run to `pass`, `fail`, `undetermined`
  or `unreachable` (its missing prerequisite named, left for a person), and every blocking
  finding carries its command, the recorded output and the expected outcome, kept only when
  it failed alike twice; the review's verdict is merge, fixup (the `fixup` step fixes the
  named findings in place, test first, inside their declared scope) or redo;
  every other finding is non-blocking and
  reaches the owner in the PR body. Every review (micro's too) does no
  security probing — no offensive probing, injection reproduction or
  privilege-escalation attempt — and judges functional correctness,
  acceptance, project rules and regressions: a security risk it notices is
  one non-blocking line, unless the change is itself a security feature or
  the risk breaks a written rule (a repo's `AGENTS.md`, a principle, a
  review checklist item) (owner ruling 2026-11-10;
  `_shared/review_security.md`). `build` writes the e2e scenarios too:
  a user-visible criterion names one (or why a unit test suffices), and an
  e2e scenario is a unit, red before its implementation like any other.
  No daemon check judges what `build` reports: it
  runs each unit red then green itself and records it in
  `artifacts/build/units.json` (`[{id, pre_existing_red?, timeout?, test_commit?, impl_commit,
  run{repo, cwd, argv}, marker}]`, the run exactly as it ran red and green; a unit
  whose reproduction test already exists and is red before the change — an
  integration fix ticket — declares `pre_existing_red: true` and reports no
  `test_commit`, its red evidence a replay on the tree of the change's base; a unit
  self-reports `timeout` (a Go duration) to raise the limit its run and its red-state
  replay are bounded by (the default is 10m, and a run its limit kills is an evidence
  problem, never a pass); the
  daemon checks only that the file parses), and the steps after it verify
  it. Its close runs the same facts first, in one line — `facts.py handoff` judges
  `plan-conformance`, `build` with the replay (each unit's run red at its test commit)
  and `carries` in-process, beside the gate's own items — and hands off only on green. Among
  those items (D19), every commit ends with the signature line naming the model, `PF_COMMIT_TRAILER`. Before them its close runs the scoped selection
  verification plans — `fast_checks.py --close-scoped`, one shared
  implementation (every work item's verification runs the light tier),
  in the repository's declared verification image when its HEAD
  carries `.polyforge/Dockerfile.verify` (the same isolation verification
  uses, the image and tool caches shared; no declaration keeps the host
  close, the result recording which isolation ran) — and merges a green
  record into the change analysis's `selected`; a `pre_existing` record — every red its baseline triage
  proved pre-existing — hands off `done` citing its result file and merges
  the same `selected`, the shared validator taking it as green-equivalent
  evidence. Review runs its pre-written lines of the workflow's script
  `facts.py` as written — `brief` (the work item's acceptance criteria, decided rulings and
  approved plan), `plan-conformance` (the plan's two-way
  conformance with the diff — a plan path relative to a nested project
  root, a directory carrying its own tracked `.polyforge/verify-scope.conf`,
  names that root's file when exactly one root holds it; a repository-root
  path wins and an ambiguous relative path stays undeclared — and its
  `## 已定对照` mapping of the ticket's
  decided rulings — an unmapped one red and named), `carries` (an e2e suite
  the build added, or whose run a unit records, whose `carries:` matches
  none of the paths it touched; an edited suite owes a well-formed
  `carries:`) and, each under `pf step heavy`, `build --replay --isolation host` (each
  unit's test commit a one-parent ancestor of its implementation commit holding test paths
  only, every change to a unit's test after its red commit as a `test_weakened` fact, and
  each unit's run replayed on the tree of its test commit, on the host under the step's
  command `PATH`: a run that passes there is a test the old code already passed; one that
  could not run there — a build, setup, compile or import error, a missing module or test
  runner dependency preflight (`node_modules/` or Playwright Chromium missing),
  `not_runnable` — is not red either: its red evidence is missing) and `analysis` (the
  change analysis's own close check — the same shared validator `verify.py --analysis`
  calls: every listed entry judged statically, and each taken one's run executed once at HEAD
  and judged by its marker) — then runs every acceptance criterion through `review.py run`
  and judges the brief's rulings against the diff and the owner's own words. The
  deterministic items the build's `facts_proof` gate already judges — a unit's commits or
  red-state replay, `carries`, an analysis entry, an undeclared write, an existing test
  changed outside the plan's write set — are recomputed fresh but recorded non-blocking on
  their own; a hit the gate's result did not carry is blocking `project_rule` (the gate was
  bypassed or its result forged). The record `artifacts/review.json` passes `review.py
  record` (the step's `record_proof`), which renders `artifacts/review.md`; a redo or a fixup
  that cannot fix in place resumes `build` as an ordinary charged round, and every such FAIL is charged. Verification runs each unit's recorded run again on the
  final tree (`verify.py --unit-runs`). No sweep follows a review PASS:
  its text-only findings reach the owner in the PR body like any other.
  **Same-tree rules** (the skills', replacing the daemon's dispatch-time
  guard, which stays until it is deleted and compares the trees alone): a
  round a FAIL opened must change the tree — or, for a FAIL naming a
  unit's record, units.json — or `build` answers each point with its
  evidence; review never judges again the heads and units.json its last
  round judged (it redoes the findings that stand, naming the unchanged
  build), and verification never re-runs a tree and units.json an earlier
  round failed (it parks the work item).
- The **micro** lane merges unattended too — `fix` → `review` → `sync` →
  `evidence` → `publish` → `merge`, its merge step running `merge.py` as on
  develop — and has no declared checkpoint, but a step may still park the
  work item when a person must decide: sync when it is not confident a
  conflict resolution keeps the ticket's intent, evidence on a red the
  change cannot have caused (after one more run), and publish once (exactly
  one human check before the merge) when the work item declared an
  `owner-review:` artifact. It has no verification step, so its merge credential is
  narrower by the owner's ruling, and only for paths a repository declared
  text-only: the review pass plus the `evidence` step's green run, in the
  verification container, of the repository's fast-phase commands and
  declared micro checks on the synced HEAD — the head publish pushes and
  the merge step merges. A diff outside a repository's base declaration (or
  touching a repository that declares none, or one that cannot be read) is
  not micro's: `fix`'s own `facts.py micro-bounds` run finds it, `fix`
  narrows the change when every criterion still holds, else parks the work
  item for the owner to re-plan it on `develop` — nothing is pushed or
  merged; `review`
  runs the same judgment again and FAILs a change out of bounds.

Unattended merging is the default behavior of every delivery lane, and
nothing a user configures changes it — only a park that fires (a decision
only a person can take) keeps a human in the loop. Not every unattended lane has a
verification step: micro's fast-evidence credential replaces it.

### The "never unattended" list — settled, docs-only policy

The owner has confirmed (2026-10-22) that the following kinds of change
should NEVER merge unattended:

- release/deploy work;
- schema or data migration;
- credentials and permission surface;
- removing features or weakening guarantees the work item does not name;
- security-related changes;
- large cross-repo changes.

This list is settled policy — not a draft awaiting confirmation — but it
is **docs-only policy: the code does not enforce it**. A develop work
item of any of these kinds still merges unattended whenever no question
is asked and the gates pass (the filing guidance never
proposes micro for them); nothing in the lanes, the
driver or the merge rule checks the list. The way to avoid an unattended
merge is on the filer: file the work item on **develop** with the content
line `confirm_plan: true`, so its build parks for the owner after the plan
unless the ticket carries an approved plan (the park comes before its first
test, and review blocks a build that took the plan without one), for any work item
in these categories.

## Where to find what

| The question | Where the answer lives |
| --- | --- |
| What does a term mean? | this page (the glossary above) |
| Where hosts come from, platforms | [getting started](getting-started.md) (the Mac app and the Linux remote hosts it adds) |
| Upgrading a host (its Bundle) and the per-version history | [upgrade](upgrade.md) |
| A first from-zero run (developers) | the [developers' quickstart](quickstart-developers.md) |
| Daily use: filing, submitting, watching, answering | the [user guide](user-guide.md) |
| One command's exact shapes and flags | [commands](reference/commands.md) — `pf help`, `pf help <verb>`, the skill fragments |
| Every config key (cli.toml, .polyforge.yaml) | [config](reference/config.md) |
| The station's local routes | [UDS routes](reference/uds-routes.md) |
| Recovery failure codes (DAEMON-516, DAEMON-518) | [failure codes](reference/failure-codes.md) |
| Releases, build and test | [release](reference/release.md) |
| Extending without changing code | [extending](extending.md) |
| Authoring a custom workflow bundle | [bundles](bundles.md) |
| The system, the modules, the design docs | [architecture](architecture.md) |
| Contributing, filing work items, change coverage | [contributing](contributing.md) |