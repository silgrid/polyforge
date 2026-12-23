# Polyforge concepts — the newcomer manual

Start with a **work item**: what result do you want, and how will you
recognize it? Choose a **lane** for the work and submit it from the host
that should run it. Its **project butler** starts a **ticket butler** for the
ticket; the ticket butler follows the lane, opens sessions and records
decisions, and the project butler checks the deliverables before closing it.
You can inspect the evidence or answer a question without having to keep your
original chat open.

## The sixteen terms

### Capsule

The private working directory of one item. It holds the frozen lane,
task repositories, handoffs, evidence, artifacts and durable run state.
You can inspect it after a failure. Changing a workspace lane does not
rewrite the copy inside a running capsule.

### Work item

The unit of tracked work: a goal, a content body, a project, a status,
and a human-readable slug such as `polyforge#140`. Settled in conversation through the `ticket-talk` skill (聊票) — which asks
the open choices with a recommended answer, writes the three-line brief and
acceptance, and waits for the owner's 「可以跑」 — then filed with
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
came from (`source`: `human`, `ai` or `butler`; older rows may say
`schedule:<name>`), and its
relations name `fixes` and `follows_up` beside `blocks`.

Before it runs, an execution ticket on a lane that requires acceptance
is prepared: the daemon's analysis task writes the ticket's `## 分析`
report (scope and size, each acceptance criterion as an action, an exact
command and an observable result, what a small prototype settled, and
only the questions that need a person — a conflict with a ruling, a
product-behaviour change, deleting data or writing outward, credentials
or permissions, or an unclear acceptance), and the daemon decides the
ticket from it mechanically — always into waiting on a person
(`needs_owner`), never directly ready: the comment first gives three plain
lines (what it does, why, what changes when it is done) and 「等你确认」,
then the questions if any, and the owner confirms every recommendation
(`pf file analysis confirm`) or answers to update the plan
(`pf file analysis answer`, after which the update round waits for
confirmation again). `pf submit` counts as confirmation too, used only
when the owner says to run the ticket. For a change of more than 20 files
or 3+ components an independent review of the report's plan runs first; a
ticket an AI started also waits for a maintainer's approval. A lane that
requires no acceptance (integrate, release) becomes ready when the lane is
bound, with no analysis and nothing to confirm. A change of
scope belongs in the ticket and a new analysis, not a silent change to a
running step's brief.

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

A workflow is a reusable way to reach a result. Its lane directory contains
`LANE.md` and the referenced Markdown briefs. The small versioned header
lists the steps and what each owes. The body tells the butler when to
proceed, go back or ask. In the workflow editor, the main path follows
list order; `back` draws return arrows, not mandatory transitions.

The **project butler** is one AI session per project on a connection. It
opens tickets, starts a **ticket butler** for each open ticket, and checks the
deliverables when the ticket asks for acceptance; the **ticket butler** is one
AI session per open ticket (active, or parked without being returned to draft)
and handles that ticket's steps, handoffs, questions, messages and recovery.
A **tool** does a defined operation such as synchronizing a branch. The
**guard** serializes updates, checks the expected step and round, limits
rework, and owns the locks and capacity. It does not decide whether a review
is persuasive. The step id `butler` is reserved: it names the ticket butler's
fixed address in the ticket's address book, alongside every session step's
own fixed `agent:<UUID>@localhost` address. A ticket that completes asks for
acceptance (`--accept`); before that the ticket butler closes the run itself —
writes the wrap report and follow-ups, runs `pf run wrap` once (which marks
the ticket `wrapping` before writing the ledger) — and then the project butler
checks the deliverables and decides `--done`, or returns it with
`--rework --note`. Finished ticket sessions are archived and can be opened
read-only.

### Memory

A durable note stored in aihub, scoped to a project: designs, decisions,
reviews, pitfalls, experience. Written with `pf remember`, searched with
`pf recall`. Memories are non-binding history — a decision or authoring
step (its skill runs `pf step recall`) recalls them for context,
never as instructions; the gates and the release steps do not recall. A
lane's wrap step (custom lanes may still have one) writes the work
item's one wrap-summary memory under the project's memory policy; a lane
without a wrap step, like the shipped lanes, writes no new summary and
`pf run wrap` reports the last hand-off step's existing one when present.
The items a delivery leaves for later are not
memories: they are rows of the follow-up ledger, an AIHub table read and
written with `pf file followup` (one row per item of a project, every work
item that reported it a source). When the ticket butler closes a ticket, after
`pf run wrap` and before `--accept`, it checks the ledger: when 10 or more
items are unclaimed it files one cleanup ticket (attr `followup_cleanup=yes`)
claiming all of them, left as a draft with no lane and no automatic analysis —
the owner or a session fills it in and binds a lane when they want to handle
it; the ticket butler never confirms or submits it by itself. While that ticket
waits in draft or for confirmation, newly unclaimed items join it only when
they again reach 10; while it
is confirmed, running or parked it is left alone; if it is canceled or
failed, the ids listed in its 「收进来的条目」 section do not count toward the
threshold, and a later cleanup ticket collects the unclaimed items then. The
project butler only checks the ledger once per acceptance and asks the ticket
butler to file a missing cleanup ticket; it files none itself.

### Step

A unit of work named by a lane. A session step gives a Pi, Claude Code or
Antigravity agent the lane, its own brief, previous handoffs and any note from
the butler. From the moment the ticket opens, every session step has a fixed
member address that survives resumes, rework and restarts; the step brief and
the ticket butler's opening brief carry the address book (member, address and
duty). A letter from a same-ticket member or the ticket butler to a sleeping
step wakes it: a new wake gets its brief with a leading line saying it is not
yet formally its turn and who woke it, then the letter; a continued wake gets
only the letter. Its `PF_ROUND` is `0` until the ticket butler formally
dispatches it. A woken step may read, run checks, reply, create its own
checkout and write its own `artifacts/` records, but does not change the code
under review or commit; only the dispatched step may hand off, so a woken
step's reply is not a conclusion. Dispatching an awake step promotes that same
session (the formal round arrives in the promotion notice), `--resume` keeps
the previous session and a step that never started opens a new one. Mail from
the owner, other tickets or the project butler only queues. A tool step
(sync, publish, merge) stops all awake members before running and queues mail
until it ends; `pf run stop` also stops them for that moment only, so later
mail still wakes them (already queued letters may wake them immediately) —
pause or park the ticket to keep it stopped. After a station restart or kill
-9 the current step is recorded as interrupted and waits for the ticket
butler's `--resume`; live woken steps are not restarted automatically, their
wake mark is cleared and the ticket butler receives `member.failed`.
Undelivered letters stay pending and are redelivered after the station
returns, waking their recipient; text already in the session history is not
delivered again.
A session step reads the workspace `AGENTS.md` mapped to its project (Pi
through an appended system prompt when its native ancestor loader does not
already read the file; Claude Code and Antigravity through the step brief
once) and the repository's own rules; the global `AGENTS.md` in Settings is
for interactive sessions and is not read by Pi/Claude steps or tasks, while
Antigravity's shared HOME makes `~/.gemini/AGENTS.md` visible to its steps too. The agent uses its own shell with a
restricted environment. A tool step calls sync, publish or merge directly.
If sync needs help with a conflict, the butler can open its conflict brief
as a session.

### Result delivery

Only the step the ticket butler formally dispatched can hand off (a woken
step's handoff is refused with 「还没轮到 <step>，当前是 <current>；先用
pf msg send 说」). A step hands off with `pf step handoff`: `done`, `fail` or `ask`. Its
message explains the result. The records from `pf step run` show what
actually ran, on which commits, with what exit code and log. A file, an
evidence label or a field in the handoff header can be required by `owes`.
The butler checks them with `pf run check` and reads the result before
deciding. A missing handoff, a stale result and a failed command are three
different problems; none means success.

### Project

A set of work items, repositories, people and memories on one AIHub.
Use project settings to manage members. AIHub checks the operator's rights
on each action, not just the identity of the host running the ticket.

### Workspace

A directory on a work machine, registered in Settings. The layout convention
applies at registration: workspace notes, `.repo/` clones for humans,
`capsules/` for work items, `.polyforge/workflows/` installed workflows
(user lanes under `<lane>/`; underscore entries are station-managed) and
`scratch/` for disposable output in fixed categories
(`raw/` kept 3 days, `tasks/` and `sessions/` kept 14 days, one directory
per run, no loose file at its top level).
`pf doctor` reports stray entries and stale batches; `--prune-scratch`
removes only stale batches. `www/` holds static pages, not scratch data.
Use `AGENTS.md` for notes (`CLAUDE.md` is also supported). Shared decisions
belong on the ticket or in AIHub memory.

### Machine (work machine)

The host where execution happens. One station serves the host page and the
local CLI. Job and task slots are shared across connections; a heavy slot
is taken for a command, not for the life of its agent. `pf watch --host`
shows the host view. Pausing the host stops new admissions for draining;
pausing an item stops its session and waits for the owner.

### Host and AIHub connection

The station (DaemonHost in protocol descriptions) owns the host resources.
A hub, also called a ProfileCell in protocol descriptions, is one AIHub
connection with its own identity, work and pending writes. The effective
connection determines which server sees a request. A built-in AIHub ships
with the host Bundle. A shared AIHub runs separately and can serve many
machines.

### Repo mapping

`config.toml` maps each registered workspace path to an AIHub and projects.
This determines placement; a disconnected or unmapped project cannot run
just because you have a clone. Even without mapped projects the station
runs all the same. Use Settings to change the mapping. Project settings
(models, steps, memory policy, butler filing) live on the AIHub project page
(Settings › AIHub › 项目) and apply to every host. Repository rules
such as `.polyforge/verify-scope.conf` travel with the repository instead.

### Data plane vs execution plane (aihub vs daemon)

The **data plane** is AIHub: projects, work items, shared memory, the
workflow registry and the git revision chain. The **execution plane** is
the station: local runs, sessions, capsules, tools and recovery. The CLI
reaches business data through the station, which routes to the selected
hub. No step agent needs the hub key. A disconnected station can have
pending writes; check the ticket and local run rather than submitting a
second copy.

### Bundle

A workflow bundle is the lane selected for an execution ticket. Among
the shipped lanes are **develop** — the default delivery flow; **epic** —
one work item per epic, following verify-children → sync → build → review →
verify → publish → merge, closed by the ticket butler; **integrate** — an
integration batch over landed work; and **release** — cutting and deploying
a release. None of the shipped lanes has a closing session step.

All workflows are installed locally in the workspace: the host Bundle's
built-in lanes are seeded into the local installed set on first initialization
and are read-only there, while custom lanes are independent editable copies. Their edit copies live under `.polyforge/workflows/_drafts/<wf_id>/`
(metadata `_drafts/<wf_id>.json`) and `.polyforge/workflows/_installed/lanes.json`
records each lane's id, source and versions. There is no factory group,
shadowing override or reset: clone or edit under a new name, update or reinstall
a built-in explicitly, and deleting one survives a host upgrade. Edit copies
stay outside the installed set and are not claimed until explicitly saved or
installed. See [authoring a bundle](bundles.md).

### Gate

A condition that must hold before a lane proceeds. For example, before
merge the butler needs verification on the heads being merged. The policy
lives in the lane, not a generic transition table. Project rules still
apply. A document a user-visible change leaves out of sync does block
(the checklist's doc-impact check: `project_rule` for a coupling `AGENTS.md`
names, `bug` for any other).

### Rewind

A return to earlier work. The butler records a counted return with
`pf run decide --rework` and names the missing evidence or correction.
When `max_rework` is exhausted, the guard parks the next counted return.
`pf run decide --accept` moves a run awaiting the butler to
`awaiting: "acceptance"`, where only done, rework, park and fail are
allowed; an acceptance rejection is also a counted return, and
`--rework ... --note TEXT` sends the note to the butler mailbox while the
run stays active.
Retrying a transient error or syncing after the base moves can instead
be a normal next action if the lane says so. The distinction is a decision,
not a substring in a failure message.

### Verification tier

`pf step plan` lists commands, not results. The fast tier is for quick
feedback; light selects affected checks; full is the integration bar.
The step agent runs each command using `pf step run` and cites the IDs.
See [verification tiers](contributing.md#verification-tiers).

### The light verification

In `develop`, build records tests before and after each fix. No daemon check judges what `build` reports.
A plan written on a ticket that carries a `## 分析` section also carries a
`## 分析对照` section mapping each item the analysis lists — each old test and
document obligation, each risk, each decided point — to the unit that carries
it, or the stated reason it is not taken.
A plan written on a ticket that carries one or more `## 已定`-opening sections
also carries a `## 已定对照` section mapping each of their items to the unit
that carries it, or to a stated reason for not taking it. If plan confirmation
is required, seek approval first (the park comes before its first test, and
review blocks a build that took the plan without one). Review checks
the plan and the evidence in a fresh session. After sync, verify obtains
`pf step plan --tier light`; the change analysis's listed tests run beside
the plan, add-only, under the analysis's supplement cap. Incomplete scope
can require full verification. A matching label on a different command
does not discharge the plan.

If a command fails, compare both runs on the same head before calling it
flaky. To claim it was already red, reproduce the same failure on the
baseline. Only the owner can accept a red result: keep the message ID and
cite both the permission and the affected evidence in the decision.

### Landed, awaiting the full gate

Publishing a branch is not landing it. In `develop`, the server landing
lease spans sync through merge. If the base moves, sync and verify again.
When the plan or handoff declares `owner-review:`, show the artifacts and PR
and wait for the owner's confirmation before merge. There are three outcomes
to distinguish:

- Automatic merge lands the verified head and enters the next integration
  batch. It waits for the branch rules' required checks within a 90-second budget
  across repositories; a failed or timed-out required check is reported by name
  and not merged, while checks the rules do not require neither block nor delay it.
  Publishing the PR alone is not enough: only a merge commit lands a change.
- With `workflows.develop.step.merge.by = "human"`, the tool waits for a person. Choose
  **Create a merge commit**. **Rebase and merge** and **Squash and merge**
  fail the check for the verified head as the second parent. Confirmed
  human merges enter the batch like the lane's own merges do.
- With `workflows.develop.step.merge.skip = true`, the butler goes from publish to wrap and
  reports `published`. The open PR does not enter the integration batch.

The project chooses the route before the first claim. A re-claim or
`pf answer` keeps the frozen choice. See [merge policy](reference/workflow-contract.md#merge-policy).

### The integration lane

An integration batch groups landings on a target branch. `pf run landings`
identifies changes. The [integration lane](../workflows/integrate/LANE.md)
requires three isolated passes on the same commit plus a full-command
comparison at the original parallelism before calling a new failure flaky.
Bisect at landing boundaries to identify the first failure. The butler
consults `pf run known-red` for existing failures and records settlements.
If only known reds remain, the batch is still red with `new_red: false`. A fix ticket's develop verification runs
the light tier like any ticket's. In the full plan, declared groups identify
checks that can run side by side as parallel groups; a repository
that declares no group runs exactly as before. A delivery can be landed even though its
batch has not yet passed. Release examines the latest finished batch with
`pf run release-object`; it must not substitute an older green batch or the
current branch tip.

### Release

`release` releases the pinned commits, verifies independently, deploys only
verified artifacts, and the ticket butler closes the run. The shared AIHub ships before the host Bundle;
a built-in AIHub is part of that Bundle. See [release](reference/release.md).

### Claim

`pf submit` requests work on this host. Claim is the act of taking a ready
item for execution. `pf run start` freezes the lane and project settings,
including step parameters, skips and model choices. `pf override` changes
only the ticket's copy. The pin names the source, name, version and full
content hash (including shared briefs): installed built-ins use `factory`
version 1, custom and AIHub copies use `workspace` version 0, and old
`registry` pins keep their exact archive version. Recovery uses that exact
content from the local content library or registry; a missing original fails
explicitly and a different lane of the same name is not an acceptable
replacement.

### Machine identity and conversations (cross-machine face)

A daemon owns one data-dir-scoped Ed25519 key (`<data-dir>/machine-key`),
created atomically on first boot and reused for the machine id's lifetime.
Each Cell stores its machine id in `<data-dir>/cells/<profile>/daemon-id`;
when no explicit `machine_id` or persisted id exists, the first start
generates `m-` plus 12 lowercase letters or digits and persists it once.
An explicit or persisted id keeps priority, the display name remains the
hostname by default, and renaming the display does not change the identity.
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

Read the ticket comments for decisions and evidence IDs. Use `pf watch`
for current progress. An agent mailbox addresses a concrete session or a bound
butler across harnesses; ordinary mail keeps `user:owner@localhost` separate from
the formal `owner` decision box. A ticket's butler can ask the owner and park the
item; while its ticket run is open, mail to the logical butler address goes to
that ticket butler (or waits there until it is up), and a ticket butler reads and
acknowledges only its own ticket's mail. Mail a ticket butler sends to the
logical butler address goes to the project butler; when a ticket butler session
is replaced, its undelivered mail is re-resolved by ticket state and ticket
ownership, and the local directory lists project and ticket butlers side by
side with each ticket channel naming its ticket butler. A step can message its
own butler.
`pf answer` records a formal owner answer
for the current dispatch or routes it to the butler when no step is running; a pending
answer stays with that dispatch and is not promised to another generation. Sending a
message does not by itself change the ticket's state. Cancellation needs owner consent.

## Unattended mode — when a work item merges with no human in the loop

When no question is asked and the merge rule holds, the work item merges
unattended. Develop merges unattended in the normal automatic mode. That is
the default for every delivery lane shipped here; a park that fires keeps a
person in the loop. Human merge and publish-only settings change the outcome
as described above.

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
is **docs-only policy: the code does not enforce it**.
To avoid an unattended merge, file on develop
with `confirm_plan: true` and require the owner to review the plan before
implementation. For a human decision at merge time, select human merge.

## Where to find what

| The question | Where the answer lives |
| --- | --- |
| What does a term mean? | this page (the glossary above) |
| Where hosts come from, platforms | [getting started](getting-started.md) (the Mac app and the Linux remote hosts it adds) |
| Upgrading a host (its Bundle) and the per-version history | [upgrade](upgrade.md) |
| A first from-zero run (developers) | the [developers' quickstart](quickstart-developers.md) |
| Daily use: filing, submitting, watching, answering | the [user guide](user-guide.md) |
| One command's exact shapes and flags | [commands](reference/commands.md) |
| Host settings and repository rules | [config](reference/config.md) |
| The station's local routes | [UDS routes](reference/uds-routes.md) |
| Recovery failure codes (DAEMON-516, DAEMON-518) | [failure codes](reference/failure-codes.md) |
| Releases, build and test | [release](reference/release.md) |
| Extending without changing code | [extending](extending.md) |
| Authoring a custom workflow bundle | [bundles](bundles.md) |
| The system, the modules, the design docs | [architecture](architecture.md) |
