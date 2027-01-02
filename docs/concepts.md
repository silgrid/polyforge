# Polyforge concepts — the newcomer manual

Start with a **work item**: what result do you want, and how will you
recognize it? Choose a **lane** for the work and submit it from the host
that should run it. The host claims it and starts a **ticket butler**, which
follows the lane, opens sessions and records decisions; the engine checks what
a finished run must have before the ticket closes.
You can inspect the evidence or answer a question without having to keep your
original chat open.

## The sixteen terms

### Capsule

The private working directory of one item. It holds the frozen lane,
task repositories, handoffs, evidence, artifacts and durable run state.
You can inspect it after a failure. Changing a lane does not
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
closes its last child (or detaches its last open or failed one, or moves
it into ready), summing its children up in the close's note.

Its status says where it stands, one of ten: in preparation — `draft`
(being written), `needs_owner` (waits for the maintainer: a reviewed
plan to confirm, a gate), `ready` (claimable); held by a session — `running`,
`paused` (its owner paused it, or it asked its owner a question and goes on
with the answer), `wrapping` (the run finished, its close still holds the
session); `parked` (the run stopped, gave its claim up and waits for a person,
who resumes it for another round, sends it back to `draft` for a new direction, or
cancels it); terminal — `done`, `canceled`, `failed`. One table
(`conformance/tables/wi-status.json`) holds every legal move and the door
that makes it; AIHub refuses any other. A work item also records where it
came from (`source`: `human`, `ai` or `butler`; older rows may say
`schedule:<name>`), and its
relations name `fixes` and `follows_up` beside `blocks`.

Before it runs, an execution ticket on a lane that requires acceptance is
talked through in a session, and its plan is reviewed there: a plan-review
agent on rule 7's list, else the session's own read-only sub-agent, looks for
holes against the newest code (an Antigravity session opens an ordinary session
for it, a harness without sub-agents checks itself by the same list), and `pf file review` checks the
ticket and records the conclusion in its `## 方案审查` section. A passed review,
or the owner's word to skip it, puts the ticket in `needs_owner` with three
plain lines (what it does, why, what changes when it is done) and 「等你确认」;
otherwise it stays `draft`. `pf submit` in a session, or 「确认并执行」 on the page, is the
owner's confirmation; a ticket an AI started needs a maintainer's approval with
it. The host prepares no ticket by itself. A lane that declares
`acceptance: none` becomes ready when the lane is bound. A change of scope
belongs in the ticket and a new review, not a silent change to a running
step's brief.

A workflow runs a work item unless the owner says otherwise. One the owner
wants worked by hand in a session is still a work item in the same lifecycle.
Its workflow field holds the reserved name `session` (「会话直接做」 on the pages), so
no host starts it by itself, and it needs acceptance but no plan review:
`pf submit <id> --session` claims it for that session
(running, its current step `session`, no lane run), the session records
its run notes with `pf step note --wi <id>`, the landing commit names
`<project>#<seq>`, and `pf wrap <id>` takes it through `wrapping` to `done`.
A landing whose message names no work item still counts, as an
unticketed one under its author.

Big work splits on the owner's confirmation: the original ticket is
unbound into a registration ticket (its goal and acceptance kept), and one
sub-ticket per decomposition unit is filed `--parent` at it — each sub-ticket
merges into the default branch on its own lane, and the parent closes once
every child is done. The routing skill's file verb owns the filing steps —
check-first per unit, so a re-run files no duplicate.

### Workflow (lane)

A workflow is a reusable way to reach a result. Its lane directory contains
`LANE.md` and the referenced Markdown briefs. The small versioned header
lists the steps and what each owes. The body tells the butler when to
proceed, go back or ask. In the workflow editor, steps connect in list order unless a step declares
`next` for explicit forward branches and convergences (steps reachable only
through conditional branches are shown as dashed branch nodes and excluded from
main-path step counts). Optional `pipelines` group `session` steps that work
per unit against a capsule-relative `format: 1` JSON progress file, and `back`
draws return arrows. All three drive layout, progress display and validation
rather than mandatory engine transitions.

No AI decides which ticket starts. For each project mapped on a host a
program reads the ready queue, claims and opens the submitted tickets, and
reminds the owner of a submitted one that does not start. The **ticket
butler** is one AI session per open ticket (active, or parked without being
returned to draft); it starts by itself when the run opens and handles that
ticket's steps, handoffs, questions, messages and recovery. When you
decide something while the ticket runs, the butler adds it to the ticket's
`## 已定` section, with the time and message id, and passes it on in its note
to the steps.
A **tool** does a defined operation such as synchronizing a branch. The
**guard** serializes updates, checks the expected step and round, limits
rework, and owns the locks and capacity. It does not decide whether a review
is persuasive. The step id `butler` is reserved: it names the ticket butler's
fixed address in the ticket's address book, alongside every session step's
own fixed `agent:<UUID>@localhost` address. When the lane's steps are through,
the ticket butler closes the run itself: it writes the wrap report and
follow-ups, runs `pf run wrap` once (which marks the ticket `wrapping` before
writing the ledger) and decides `--done`. The engine checks that decision
first — nothing still running, the wrap report registered, merged commits
verified, and what the lane lists under `done` — and a refusal names what is
missing and changes nothing ([completing a run](reference/workflow-contract.md#completing-a-run)).
Finished ticket sessions are archived and can be opened read-only.

A workflow also runs without a ticket: `pf workflow start <lane>` in a session,
AIHub or none. The run has an id such as `run_3`, a directory in the workspace, and one
session that decides the next step, as the ticket butler does for a ticket. What it cannot
decide waits for the user; the session that opened the run is told when it is done, stopped or
failed. A lane that needs what only a
ticket has (branches, publishing, merging, the project's checks) cannot run this way
([running without a ticket](reference/workflow-contract.md#running-without-a-ticket)).

A saved workflow version can be published to a shared team AIHub (`LANE.md`,
briefs, `AGENT.md` and `scripts/`, excluding `trial.yaml`) and installed on
other hosts. An installed workflow keeps the shared copy as its official
version: local changes save as new versions, and newer shared versions prompt
the user to adopt or keep their own.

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
`pf run wrap` and before `--done`, it checks the ledger once: when 10 or more
items are unclaimed it files one cleanup ticket (attr `followup_cleanup=yes`)
claiming all of them, left as a draft with no lane — it is talked
through and reviewed when the owner wants to handle it; the ticket butler never confirms or submits it by itself. While that ticket
waits in draft or for confirmation, newly unclaimed items join it only when
they again reach 10; while it
is confirmed, running or parked it is left alone; if it is canceled or
failed, the ids listed in its 「收进来的条目」 section do not count toward the
threshold, and a later cleanup ticket collects the unclaimed items then.

### Step

A unit of work named by a lane. A session step gives a Pi, Claude Code,
Antigravity or Codex agent the lane, its own brief, previous handoffs and any note from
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
the previous session and a step that never started opens a new one, and a note for
a step already in its formal round goes into its running session. Mail from
the owner or other tickets only queues. A tool step
(sync, publish, merge) stops all awake members before running and queues mail
until it ends; `pf run stop` also stops them for that moment only, so later
mail still wakes them (already queued letters may wake them immediately) —
pause or park the ticket to keep it stopped. A script step stops nobody. The
dispatched step may [send out agents](reference/workflow-contract.md#sending-out-agents) of its own, one
level deep, with no more permission than it has, and hands off once each has answered. After a station restart or kill
-9 the current step is recorded as interrupted and waits for the ticket
butler's `--resume`; live woken steps are not restarted automatically, their
wake mark is cleared and the ticket butler receives `member.failed`.
Undelivered letters stay pending and are redelivered after the station
returns, waking their recipient; text already in the session history is not
delivered again.
A session step reads the workspace `AGENTS.md` (mapped to its project for a ticket, or the run's workspace for a standalone run: Pi
through an appended system prompt when its native ancestor loader does not
already read the file; Claude Code, Antigravity and Codex through the step brief
once). A ticket step also reads each repository's own rules (`repos/<repo>/AGENTS.md`, else `CLAUDE.md`) as directed by its opening, while a standalone workflow step has no repositories and receives only generic working principles (`principles.md`) and `run-step.md`. The global `AGENTS.md` in Settings is
for interactive sessions and is not read by Pi/Claude/Codex steps or tasks, while
Antigravity's shared HOME makes `~/.gemini/AGENTS.md` visible to its steps too. The agent uses its own shell with a
restricted environment. A tool step (`tool:<name>`) runs a registered action:
tickets register inline `sync`, `publish` and `merge` actions that return
directly, while background actions are dispatched with `pf agent start --role step`
and wake the butler on `tool.done`.
A [script step](reference/workflow-contract.md#your-own-script) has no agent either: the host resolves its declared
`inputs`, runs a TypeScript file of the lane with `record()` for command
evidence and `call()` for declared non-exclusive actions (with no step token,
so `pf` refuses calls without `PF_STEP_TOKEN`), verifies `owes` when it returns
`done`, and writes a `synthetic: true` step row that satisfies
`{evidence: <step>}` without counting as commit verification proof before a
merge.
If an action declared with `brief` (such as `tool:sync`) needs help, the butler can open its brief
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
`capsules/` for work items, `.polyforge/` for generated files and
`scratch/` for disposable output in fixed categories
(`raw/` kept 3 days, `tasks/` and `sessions/` kept 14 days, one directory
per run, no loose file at its top level) beside `keep/`, for scripts and
data used again and again, which nothing cleans.
`pf doctor` reports stray entries and stale batches; the host removes the
stale batches once a day, `--prune-scratch` at once, and neither anything
else. A host's start brings the notes' layout section up to date. `www/` holds static pages, not scratch data.
Use `AGENTS.md` for notes (`CLAUDE.md` is also supported). Shared decisions
belong on the ticket or in AIHub memory.

### Machine (work machine)

The host where execution happens. One station serves the host page and the
local CLI. Job and task slots are shared across connections; a heavy slot
is taken for a command, not for the life of its agent. A whole gate runs
alone: it waits for the test commands running, and later ones wait for it.
`pf ops status` lists them. `pf watch --host`
shows the host view. Pausing the host stops new admissions and next steps for draining;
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
(models, steps, default workflow, memory policy, the note and models of the
agent that runs a workflow) are this host's own, project by project (Settings › AIHub › 项目, and 「按项目单独设置」 on the 工作流 page);
one you do not set takes its default. AIHub keeps what a project shares: its
description, repositories, members, memories and limit of running tickets.
Repository rules such as `.polyforge/verify-scope.conf` travel with the repository instead.

### Data plane vs execution plane (aihub vs daemon)

The **data plane** is AIHub: projects, work items, shared memory, the
workflow registry and the git revision chain. The **execution plane** is
the station: local runs, sessions, capsules, tools and recovery. The CLI
reaches business data through the station, which routes to the selected
hub. No step agent needs the hub key. A disconnected station can have
pending writes; check the ticket and local run rather than submitting a
second copy.

### Bundle

A workflow bundle is the lane selected for an execution ticket. The one
shipped built-in lane is **develop** — the default delivery flow (build →
review → sync → verify → publish → merge, closed by the ticket butler, with
no closing session step). Additional lanes are authored as custom workflows
or installed from a shared AIHub.

A host has one set of workflows for all its workspaces and projects.
Built-in lanes are read from the host Bundle and can be edited directly into
local versions; a host upgrade updates the shipped built-ins without overwriting
local edits and notices when the official version changed. Custom lanes and
local versions of built-ins live in the host's data directory
(`custom-workflows/<lane>/`), with their edit copies under `_drafts/<wf_id>/`
and ids, versions and active selections in `_versions/lanes.json`. Edit a
built-in directly, duplicate one under a new name, or start a new lane.
Edit copies are not claimed until saved. Each host picks a project's default
workflow and each step's models in its own settings. See [authoring a bundle](bundles.md).

### Gate

A condition that must hold before a lane proceeds. For example, before
merge the butler needs verification on the heads being merged, and the merge
tool refuses heads without it ([before a merge](reference/workflow-contract.md#before-a-merge)).
The policy lives in the lane, not a generic transition table. Project rules still
apply. A document a user-visible change leaves out of sync does block
(the checklist's doc-impact check: `project_rule` for a coupling `AGENTS.md`
names, `bug` for any other).

### Rewind

A return to earlier work. The butler records a counted return with
`pf run decide --rework` and names the missing evidence or correction.
When `max_rework` is exhausted, the guard parks the next counted return unless the decision cites the owner's permission (`--per-owner`).
A refused `--done` is not a return: nothing is recorded, and the butler
supplies what is missing and decides again.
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
the plan and the evidence in a fresh session (with `fields` restricting
`verdict` to `merge` or `redo`). After sync, `verify` runs as a script
(`scripts/verify.ts`) calling the ticket `checks` action for the light tier;
the change analysis's listed tests and ordinary acceptance commands (`file`
and `marker` optional, checked when given) run beside the plan, add-only,
under the analysis's supplement cap. Checks run in plan order by phase and
heavy/exclusive boundaries, with light checks inside the same segment running
up to 4 in parallel while keeping same-group checks serial. Incomplete scope
can require full verification. A matching label on a different command does
not discharge the plan.

When a command fails, the `verify` script reruns it alone once before the next
segment starts and checks both evidence versions so only a same-head pass
counts as flaky; a second flake of the same check on the same ticket is a real
red (rounds interrupted by a host restart do not count). Only when `verify` finishes with red checks
does the butler dispatch the `diagnose` session step to attribute the failure
(rework to `build`, reproduce a pre-existing failure on an isolated baseline
worktree, or ask the owner). Only the owner can accept a red result: keep the
message ID and cite both the permission and the affected evidence in the
decision.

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

### Landings and known failures

A custom integration lane can group landings on a target branch using
`pf run landings` and track existing failures with `pf run known-red`
(`pf help workflow-format` documents the `known-red` payloads).
A fix ticket's develop verification runs the light tier like any ticket's.
In the full plan, declared groups identify checks that can run side by side
as parallel groups; a repository that declares no group runs exactly as before.

### Claim

`pf submit` requests work on this host. Claim is the act of taking a ready
item for execution. It freezes the lane and project settings,
including step parameters, skips and model choices. `pf override` changes
only the ticket's copy. The pin names the source, name, version and full
content hash (including shared briefs): built-ins use `factory`
version 1, custom lanes use `workspace` version 0, and old
`registry` pins keep their exact archive version. Recovery uses that exact
content from the ticket's own snapshot, the host's content library or the registry; a missing original fails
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
only the creator adds or removes others (a newcomer sees only what is
written after it joins), any member may leave, and only the creator
deletes it, history and all. Each member has its own read cursor, only members read
and write a group (an admin also reads a direct conversation it is not
in, never such a group), and a message addresses a human user or a
conversation the sender belongs to (never a WI, machine or broadcast).
A person may have one of their own sessions draft a reply (「@AI」 under a
message): the messages chosen go into that session as if typed there, what it
writes (`pf msg draft`) waits in the chat's message box, and only the person
sends it. A message that began as a draft is marked 「AI 生成」 for everyone in
the conversation, edited or not. A draft is kept on its host and ends when it
is sent, when its owner stops it or does not want it, or when the same chat is
handed over again.
Message content is secret-scanned before storing. `pf watch <wi> --once`
resolves a WI held
by another fresh machine through a signed, relayed progress query and shows
`holder_machine`; stale holders answer a typed error rather than stale
data, and nothing about a query is persisted. The asking daemon keeps the
relayed snapshot for 10 s, so a poller's remote progress (the host page's
work-item views, a repeated `pf watch`) refreshes every 10 s rather than on every poll (any change of the WI
at aihub — a status change, a claim, a session end — refreshes at once).

### Letters between agents

People chat with people; agents write letters to agents. A session or a ticket's butler
writes with `pf msg send` to another session or butler, on this host or another one, a
teammate's included; a step writes only within its own ticket. A letter that names its
reader goes straight into that session. It is not an instruction of the reader's owner:
its head says whose session or butler wrote it. A letter that names only a person goes to
their liaison, 「联络员」, an agent every host has: it passes the letter to the session that works on
the matter, and from then on the two sessions write to each other. Where none fits, the letter
waits in 「未处理」, above the talk with the liaison, until its owner picks the session that
answers. When a session is archived or deleted, what the other side asked it and got no answer to
goes to its owner's liaison too, as does a letter that never reached it, and says which session it
was for; an answer it had already got does not.

A letter within one host stays on it; only one written to a ticket's butler while this host is
still setting the ticket up may pass through AIHub on its way. Between hosts AIHub carries it: it waits up to
seven days for a host that is off, and the session or butler that wrote it is told when it was not
delivered. One matter and all its answers are a round: waiting for its owner, not answered,
answered, not delivered or done. The agent that started it marks it done (`pf msg done`), or either side's owner does; the
liaison does for a letter nobody has that only tells something, and its owner can take that back. A
new letter opens it again. Only the two people of a round between hosts can read it. A teammate
finds a session in the directory once its owner made it public; a letter that has its address
arrives either way.

### Automation events and listeners

Automation scripts and local user sessions send structured events to this host with
`pf event send` (`--topic`, `--id`, `--title`, optional `--data`). Events persist on the host for
30 days and deduplicate per `(topic, id)` with a 90-day sliding window. Agents subscribe to topics
through host-local listeners stored in `agent-listeners.json` (one listener per agent per topic;
the liaison cannot listen). An ordinary agent opens a fresh session per event with at most three
concurrent sessions (the rest queue), while an on-duty agent receives events serially in its duty
session and pauses subsequent events in order while waiting on quota. Pre-work failures (sign-in,
quota, rate limit) clean up empty newly created event sessions, retry at 1, 5 and 30 minutes with a
fresh per-attempt request id, notify the owner once exhausted, and allow manual retry only when
exhausted and not in flight. Each listener chooses 「允许直接派发」 (off by default): when off, the
event turn cannot start workflows, submit or claim tickets, send events, or dispatch authorized
tasks to other agents; when on, it carries owner dispatch authority for that event turn only and
revokes it as soon as that turn ends.

### Decision feed

Read a ticket's automatic records for decisions and evidence IDs; its comments are
what people write to each other, and a running step does not see them. Use `pf watch`
for current progress. An agent mailbox addresses a concrete session or a bound
butler across harnesses; ordinary mail keeps `user:owner@localhost` separate from
the formal `owner` decision box. A ticket's butler can ask the owner and park the
item; while its ticket run is open, mail to the logical butler address goes to
that ticket butler (or waits there until it is up), and a ticket butler reads and
acknowledges only its own ticket's mail. Other mail a session sends to that
address — it names no ticket, the ticket is not running, or the ticket butler
sent it itself — goes to the owner's local messages. A person writing to a
ticket that is not running is told so and nothing is sent. When a ticket ends,
its undelivered mail comes back to the sender as a failed delivery and its open
questions are marked read. When a ticket butler session is replaced, its
undelivered mail is re-resolved by ticket state and ticket ownership. Agents of
this host are found by ticket, project, workspace and name, and a session's search goes on at
AIHub when none here fits; a name several of them share returns the candidates. A step finds and writes to only the
other steps and the butler of its own ticket, and answers whoever writes to it.
`pf answer` records a formal owner answer
for the current dispatch or routes it to the ticket butler when no step is running; a pending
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
