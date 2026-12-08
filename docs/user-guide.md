# Polyforge user guide

The daily-use guide for a team member on an already-running aihub. It starts
where you start: a newcomer installs the Polyforge Mac app through the
[newcomer mainline](getting-started.md) — the app, its local host and
built-in AIHub, a remote host added by its wizard, a bound workspace — and a
host joining an existing team connects to that team's AIHub from the
host's settings ([Install](#install)). From there it carries
you to competent daily use: filing work, submitting it, watching it run,
answering its questions, closing it out. Every mechanism lives one link away;
the [where to find what](#where-to-find-what) section maps each kind of
question to the document that owns its answer.

## Who this guide is for

You arrive with three things, handed to you by your admin: a personal API key
(`pf_k1_...`), the aihub host it unlocks, and a machine with a harness on it, pi or
Claude Code. That is the whole starting position, and it is enough: this guide and
its links take you from there to a first filed and submitted work item.

You are a team member, not the admin. Users and api-keys are managed by the
admin; any team member can create a project of their own (`pf projects create`,
which makes its creator the project's maintainer). Registering the machine,
deploying, and cutting releases are admin and operator work; this guide points
at the surfaces that own them and never teaches them.
Standing up your own aihub is the
[developers' Quickstart](quickstart-developers.md).

## Install

**Host installation.** Every host comes from the Mac app: the local host
on your Mac, or a Linux remote host the app adds — the
[getting started](getting-started.md) page owns both. There is no
host-installed `pf` any more (dev.29): no install one-liner, no native
`pf` on macOS. A host runs the host Bundle; its launcher keeps three
components alive — the **station**, the built-in AIHub and tailscaled.
The built-in AIHub's Settings › AIHub page (its 详情 tab) ends in its
danger zone (危险操作, dev.31): restore it from a snapshot (the current data moves to
quarantine), delete its data (data and snapshots move to quarantine; an
empty AIHub for the same administrator; type the host's name to confirm)
and purge the quarantine (for good; type the host's name). After a hub
that did not stop cleanly the launcher checks its database before it
serves it again; a damaged one stays stopped and the page offers the
restore. A key the hub refuses (401) is reissued automatically, at most
three times a day.
The station is the host's one resident process: the workstation service
plus the execution engine, which this guide calls **the daemon** (the
name survives in `daemon.sock`, the `PF_DAEMON_*` variables and the
`DAEMON-*` codes; there is no daemon to start). Every `pf` command runs
in the host's terminal.

A host joining an existing team connects to the team's AIHub from the
host's settings (Settings › AIHub › Add AIHub, with your
personal key; an AIHub admin adds users and issues their keys on Settings ›
AIHub › Users, or with `pf users create` and `pf api-keys create --user`).
A new machine registers itself: when the key's user is a
member of any project (or a global admin), the daemon's first signed
heartbeat registers it; a refused heartbeat is AUTH-403 (no project
membership, or the machine id is another operator's) or AUTH-401
(signature or clock).

Then map a workspace to the projects you work in: Settings › Workspaces,
or the one supported command-line writer,
`pf config set '[workspace."<path>"]' projects=a,b,c`. Until a Cell
(cli.toml or a `cli-*.toml` beside it) has a real mapping every Cell is
unbound: the station still serves the reads (`pf recall --project P`,
`pf queue --project P`, `pf msg`) and executes no work item
(polyforge#286); a mapping added later applies without a restart. One
host serves several AIHubs, one Cell per AIHub: Cells and their keys
live in the host page's Settings › AIHub, and `pf --profile <name> …`
addresses one. When an AIHub moves to another address (an IP to an https
domain), 修改 beside a Cell's AIHub 地址 there moves the Cell in place: the
new address must answer the Cell's key for the same AIHub user, the
workspace mapping and settings stay, and a Cell with work switches once it
is idle (a phone shows the address only). Two Cells may
map the same workspace directory when their projects there are disjoint;
a command run there names its project (`--project`, a `<project>#<seq>`
reference) or its Cell (`--profile`), else it is refused `DAEMON-400`
with nothing sent. Every AIHub business command — `pf file`,
`pf queue`, `pf recall`, `pf projects`, … — goes through the station
to the Cell's configured connection, so the station must be up for them;
`pf config`, `pf init` and `pf doctor` work without it. If
the station is not up, start the station (the workstation launcher runs
it), then `pf doctor`. Later edits go through `pf config set|unset` or
the host page's settings too; either asks the station to apply the
write right after it.

Upgrading a host is a Bundle update — the launcher's transaction; a
host's updates show on Settings › Host › This host. The dev.28 → dev.29
steps and the server-side schema story are [upgrade.md](upgrade.md).

## Daily use in your harness

Daily use runs in your harness — pi or Claude Code — or the plain terminal;
everything below applies to each. (Pi Web, the local web UI for pi this
repository carried until v0.3.0-dev.29, left it in dev.30.)

The primary path is natural language. The install wired the polyforge routing
skill into your harness, both pi and Claude Code, and the skill maps your words
to the right `pf` verb: file a ticket for X, how is polyforge#140 going, pause
that one. Ask for what you want in plain words; the skill routes, runs the verb,
relays the result, and asks rather than guesses when the intent is ambiguous.

Human decisions: a step that needs yours parks its work item with the
question, its recommendation and evidence in the park; the host page's Work
items panel (the top bar's work items button) and its Work items view show
each one's status and steps. In a terminal, `pf ops status`
lists every work item the host runs with its status, and `pf watch <id>
--once` shows one work item with its park's reason; `pf answer` wakes it. The daemon's decision feed that once listed them was removed in
dev.29. No harness session is woken
and nothing needs wiring. A
decision is for the human, not the agent: the agent relays the question and
answers only with the human's own words.

The terminal verbs are the reference form of the same surface. Every chat
intent has an exact verb underneath (`pf queue`, `pf submit`, `pf watch`,
`pf answer`, and the rest), the skill's fragments own each verb's real shapes,
and `pf help <verb>` prints them. When you already know the verb, the terminal
is fine; the chat path is the main road.

## Core concepts

Seven terms carry daily use. Each gets one definition here and a link to the
surface that owns the mechanism; this guide never restates the mechanism. The
full newcomer glossary — every term, defined once — is the
[concepts page](concepts.md); the definitions below are its daily-use short
forms.

- **Work item** -- a unit of tracked work: a goal, a content body, a project, a
  status, and a human slug like `polyforge#140`. Filed and edited with
  [pf file](../skills/polyforge/verbs/file.md).
- **Bundle** -- the workflow a work item runs, chosen at filing
  (`--bundle develop`); the shipped bundles live under `workflows/`, and the
  shape is the [bundle-authoring chapter](bundles.md).
- **Lane** -- informal for one bundle's flow: the [develop
  lane](../workflows/develop/README.md) (the default: build → review → sync →
  verification → publish → merge), the [micro
  lane](../workflows/micro/README.md) (pure text: fix → review → sync →
  evidence → publish → merge, no verification step, open only to the paths a repository declares with
  `micro_path=` in its `.polyforge/verify-scope.conf`). The shipped bundles are
  listed in the design docs' [system
  reference](design/polyforge-vnext/reference.md#71-bundles-and-materialization-);
  a lane's own narrative is its `workflows/<bundle>/README.md` (its steps:
  `workflows/<bundle>/workflow.yaml`).
- **Gate** -- a step that can FAIL the run and rewind it to an earlier step;
  which steps are gates is the lane's own: the develop lane gates review,
  verification, publish and merge, the micro lane review, evidence, publish
  and merge (neither lane's sync is a gate: its
  agent resolves a real conflict in place; review before verification: the judgment runs first, then the machine bar
  verifies the tree review passed merged with the latest origin default
  branch). What each gate's FAIL means is the
  design docs'
  [execution section](design/polyforge-vnext/reference.md#7-execution-).
- **Rewind** -- a gate FAIL sending the run back to an earlier step to redo;
  bounded per bundle by one total budget (`max_rewinds`), and past it the
  next gate FAIL parks the work item for you — save for one class the bundle
  may declare uncounted (`uncounted_rewinds`): merge's
  default-branch-moved FAIL on develop, another lane's landing rather
  than the change's defect, rewinds on its own count (its own cap, past
  which the same FAIL parks it) without spending `max_rewinds`. The rules are the [workflow
  contract](reference/workflow-contract.md#the-daemons-reactions)'s.
- **Capsule** -- the work item's private workspace directory (`artifacts/`,
  `repos/`, `runtime-state/`) that the daemon creates, drives, and commits to
  aihub. The contract is the design docs' [capsule
  section](design/polyforge-vnext/reference.md#8-capsule-and-git-chain-).
- **Decision feed** -- removed in dev.29: the daemon's machine-wide list of
  human decisions is gone. What needs you is `pf ops status` plus
  `pf watch <id> --once` (its pending question), and the host page's
  Work items view and panel. The rules for the agent are
  [SKILL.md](../skills/polyforge/SKILL.md)'s human-decisions section.

## The flow of a work item

The order the system actually runs:

1. **File.** One command makes an execution ticket:
   `pf file create --project <project> --goal "<one line>" --content @background.md --bundle <bundle>`;
   without `--bundle` it is a plain tracking ticket that never runs. Check the
   queue first (`pf queue --project <project>`) and file `--after <existing>`
   when the new one clearly waits on a running ticket.
2. **Submit.** `pf submit <id>` claims it on this host's daemon, which
   drives it from there (the mechanism is the design docs' [execution
   section](design/polyforge-vnext/reference.md#7-execution-)'s subject).
3. **Parks and run notes.** A running step asks you nothing: its choices
   and doubts are run notes (the 待确认 tab: agree, disagree, or later), and
   it parks the work item only on a decision that is yours — the question,
   its recommendation and evidence in the park. `pf watch <id> --once` shows
   the park's reason, and `pf ops status` lists the work item with it.
   Answer with `pf answer <id> --text "<your words>"` — it wakes the parked
   step with your words — and the same command interjects into a running
   step at any time; the words reach the step's own agent verbatim, and it reads
   them. Answers are the human's; a step agent never answers them. To
   abandon the work item, say so (the agent hands off the cancel, citing
   your words) or run `pf cancel <id>`.
4. **Watch.** `pf watch <id> --once` for a snapshot (status, current step,
   latest events, its pending question); `pf ops status` for every work item
   the host runs, each with its status and the question it waits on.
   There is nothing to subscribe.
5. **The lane's work steps.** The bundle's own steps do the work: fix or code
   implements, review judges the change (before the machine bar — it never
   reads a verification report), the default branch is synced in (on both
   lanes the `sync` step's agent runs `sync.py` and resolves a real conflict
   in place), and the lane's verifying step proves the synced tree:
   develop's verification runs the project's light tier — the full bar on an
   integration batch's fix ticket — (`verify.py`),
   micro's evidence step re-runs the repository's fast evidence
   (`run.py --plan-from`, on the host). You watch and answer; you do not drive the steps.
6. **Deliver.** The workflow's own last steps finish the run: `publish`
   pushes the feature branch at the verified head and opens or reuses the
   PR, and the `merge` step merges it under the server landing lease the
   lane holds from the final sync to the merge, and lands
   the work item (its agent runs `merge.py`) — unless the project declared
   its develop merges done by a person (`steps.<project>.merge.by:
   human`): the merge step then parks the work item over the open PRs until
   the person's GitHub merge, which it takes as the landing on the resume; the
   integration lane later
   runs the full gate over what landed. The PR merges at the head the
   verifying step ran over; a PR that moved or closed, a default branch that
   advanced after the verified version (with or without a conflict), or a
   merge the forge refused sends the run back to `sync`, which merges the
   default branch again before the lane verifies and publishes anew. When the work item declared an `owner-review:` artifact
   (a screenshot matrix, a proof set), publish first parks the work item to show it
   to you and the merge waits until you resume it with 「过目通过」; a work item
   that declares none parks on nothing extra. Completion rides the merge; it
   is never a verb you run.
7. **Run notes.** What a step chose, doubted or noticed on its own it
   records as a run note of the work item (`pf step note`) and goes on. When
   the run wraps, choices, doubts and risks wait as **pending** for you, the
   rest become follow-ups. The host page's jobs panel lists the pending ones
   in its 「待确认」 tab, an amber mark on the tab and on the 工单 button while
   any wait: agree, disagree (one sentence; a follow-up work item is filed)
   or defer it to a milestone or a work item. From a terminal:
   `pf file note list --unresolved --related` and `pf file note resolve
   <note> --agree | --defer --milestone <m>`.

`pf wrap` is not the workflow's completion. It is the human close verb:
closing a bundle-less ticket (a design, decision or tracking ticket that never
ran) with `pf wrap <id> --note "<why>"`, or closing a live run as done with
`pf wrap <id>`; there is no failed verdict for a person to give. The shapes and failure
branches are [pf wrap](../skills/polyforge/verbs/wrap.md)'s.

## A worked example on the develop lane

This example is composed, illustrative only: never a transcript of a real run
(step agents must not drive the daemon). Every command shape is real.

A small fix in project `demo`: the login endpoint times out under load. Check
the queue, then file it on the develop bundle (the default lane), its content
carrying an `## Acceptance` section with one criterion per line — each
criterion in the `Acceptance carrier` shape: its proof command and the
directory it runs in, then `— carried by build` — and a `## 分析` section
holding the pre-submit analysis:

```
pf queue --project demo
pf file create --project demo --bundle develop --goal "Fix the login timeout under load" --content @login-timeout.md
```

When the content carries no `## 分析` section, the daemon schedules the
pre-submit analysis as soon as the ticket is filed: `pf file create` names
the analysis task (or says it is queued), and that task writes its 9-item
report into the ticket's `## 分析` section itself (`pf task analysis-write`).
When it finishes, the daemon decides the ticket from the report: ready when
the report puts no question to a person, every acceptance criterion names a
command and an observable result, and the change is small; an independent
plan review task first when it touches more than 20 files or 3+ components;
otherwise the ticket waits on you — its questions in a comment, and
`pf queue` marks it 需要交互：分析待确认. Accept every recommendation with
`pf file analysis confirm demo#7`, or answer with
`pf file analysis answer demo#7 --content @answers.md` (the answers go into
`## 已定` and an update round revises the analysis). A ticket an AI started
needs a maintainer's approval: the button on the work item page, or
`--approve` on either command when the owner says so. If that analysis was written before the
current report format, against a stale base, or the scope changed materially,
re-schedule it for a ticket in preparation or parked with
`pf file analysis redo demo#7`: the old `## 分析` text moves verbatim to
`## 历次分析`, a new analysis task runs the current prompt, and the ticket is
decided again when it finishes. When the create says 未安排分析 (no daemon
reachable), the session runs it instead with its own sub-agents: a
read-only pass over the ticket and the code it touches, its report written in with
`pf file edit demo#7 --content @login-timeout.md` — or the owner explicitly
waives it with one dated line 「免分析」 in that section. On a lane that
requires acceptance, `pf submit` refuses a ticket without it
(`--allow-no-analysis` bypasses, on the owner's say-so). Then submit and
watch:

```
pf submit demo#7
pf watch demo#7 --once
```

The lane runs build, then review, sync, verification, publish and merge:

- **build** plans against the acceptance criteria. It does not grill the
  ticket (that happened in the session that filed it) and asks you nothing
  while it runs: its choices and doubts are run notes you review afterwards
  (the 待确认 tab), and it parks the work item only on a decision that is
  yours, right after the plan — a dead end or contradiction no ruling
  settles, a plan that changes behaviour the ticket does not ask for, a
  ticket carrying `confirm_plan: true` with no approved plan, or a ticket
  without an acceptance list (its proposed list in the park). The park
  carries a recommended answer; read it and answer in your own words, which
  resumes the work item:
  ```
  pf watch demo#7 --once
  pf answer demo#7 --text "Reproduce with 50 concurrent logins, the fix is in the session store"
  ```
  Then it writes each unit's test red before its implementation turns it
  green, in the task repo, its own commits, inside the capsule, records
  each unit's run in `artifacts/build/units.json`, and reviews itself; its
  summary states what you decided and how it read your words.
- **review** judges the change in a fresh context against the five blocking
  classes, on the facts the workflow's `facts.py` computes — each unit's run replayed red
  at its test commit (or at the change's base for a unit declared `pre_existing_red`)
  among them; a FAIL rewinds the run to build.
- **sync** merges the latest default branch into the branch (`sync.py`); its
  agent resolves a real conflict in place, or parks the work item for you when
  it is not its to resolve.
- **verification** runs the light tier (`verify.py`: the fast gates, the
  affected unit tests, the e2e suites the change added, changed or carries,
  and the change analysis's listed tests, add-only) — or, on an integration
  batch's fix ticket, the full bar; a red it can place on the change rewinds the run to build, one it
  cannot parks the work item for you — you may waive it. The full bar runs once per batch, in
  the integration lane, over what landed.
- **publish** pushes the branch and opens the PR; **merge** merges it into
  the default branch (`merge.py`). sync, verification, publish and merge are
  mechanical agent steps on the cheap tier, each running one pre-written
  command its skill names.

A later snapshot shows the run completed and the PR merged, and the queue lists
the work item landed -- merge closed it. No human wrap verb ran.

**What micro trims.** A pure text change -- docs or locale message text inside
the paths a repository declares with `micro_path=` -- may go on the micro lane
instead: fix, then review, sync, the repository's fast evidence (fix's plan
re-run by `run.py` on the host), publish and
`merge.py`, with no verification step; a change outside the declared paths is
not micro's — fix narrows it when the acceptance still holds, else parks the
work item for you to re-plan it on develop. The [bundle's own
README.md](../workflows/micro/README.md) owns the detail.

## Memory

Memory is a core pillar of daily use: the project's lessons live in aihub, not
in your head or your workspace.

- **Before starting work**, recall: `pf recall --project <project> "<topic>"`.
  Hits are non-binding history: designs, decisions, pitfalls; use what helps
  and ignore the rest. Every row names its AUTHOR and WRITER (`pf memory
  show`'s `author:`/`writer:` header carries the same), and
  `pf recall --project <project> --writer-kind session|step "<topic>"`
  narrows a search to the human-session or the step-dispatch writes — the
  stamp is the daemon's, so it is trustworthy (a step or task agent gets
  no filter; its own faces stay search-only).
- **When you learn something durable**, remember:
  `pf remember --project <project> --type experience.wrap --title "<lesson>" "<content>"`.
- **To browse the project in a browser**, open the server's web console
  at the aihub base URL (your `server` setting in `cli.toml`, for example
  `http://localhost:8420`) with `/web/` appended — for example
  `http://localhost:8420/web/`. The server speaks plain HTTP itself;
  an `https://` console URL works only when the deployment terminates TLS
  in front of it, and over plain HTTP the api key crosses the network
  in clear. The browser asks for a user name and
  a password: enter any user name and your api key as the password. The
  console's first page lists the projects your key may read — pick one
  and use its three modules, all read-only and scoped to that project:
  - **Work items** — the project's items newest first, filterable by
    status and searchable over goal and content, twenty to a page;
    an item's page shows its content, metadata, both dependency
    directions and its event timeline.
  - **Memories** — the project's memories, newest first, page by page
    with the Next link, or one keyword page of the top 50 matches (the
    page tells you when it is only showing the top matches); a
    memory's page shows its header card and its full body rendered
    read-only. Every row and a memory's page name the memory's author
    (the writer's display name) and its writer — the daemon-stamped kind
    and its valued details, `unknown author` / `unknown writer` when a
    row predates the attribution — never an owner or user id. The
    private and admin visibility tiers stay hidden from anyone but
    their readers, exactly as on the CLI.
  - **Machines** (admins only) — a health snapshot of the registered
    machines: role, runtime, launcher, heartbeat age and staleness.
  The top bar also offers a project-scoped global search that groups
  matching work items and memories. The console follows your operating
  system's light or dark setting (there is no theme switch), and on a
  narrow screen the navigation shrinks to an icon rail — each icon keeps
  its module name as its tooltip and accessible name. On a borrowed machine,
  open the console in a private browser window so the credential leaves
  no trace when the window closes; no step or task agent can reach the
  console — it serves a human at a browser only, and the daemon proxies
  no web route.

The memory model (types, visibility, how search ranks) is the design docs'
[memory section](design/polyforge-vnext/06-memory-search.md); the verbs' shapes
are [recall](../skills/polyforge/verbs/recall.md) and
[remember](../skills/polyforge/verbs/remember.md).

## When things go wrong

The human moves, when a run is not simply going:

- **Pause**: `pf pause <id>`, the daemon seals the capsule and stops the agent
  run. The work item stays paused across restarts; nothing auto-resumes it.
- **Resume**: `pf resume <id>`, continue a paused (or parked) one. The holder
  daemon re-attaches and the run picks up where it paused.
- **Cancel**: `pf cancel <id>`, abandon one in preparation, paused or parked
  for good.
- **Parked**: a work item is parked in more than one way: most often its
  step hands off `blocked` (the owner holds the next move), a step times out
  or exits twice without a hand-off, a pause can land during the claim, or
  its capsule or workspace mapping can go missing across a restart (the
  reason note names the cause). Tell it what to do -- `pf answer <id> --text
  "<words>"` or the job card wakes the step concerned with your words -- or
  use the owner commands: `pf resume <id>` (after fixing the cause,
  where there is one to fix; the only way on when no agent can start),
  `pf resume <id> --replan` (back to draft when the direction changed) or
  `pf cancel <id>`.
- **A dead machine**: a work item whose holder daemon is dead or stuck is
  recovered by an admin or a project maintainer: end the stuck session, then
  submit it again on a healthy machine ([pf ops](../skills/polyforge/verbs/ops.md)
  owns the move).
- **Alerts**: nobody has to watch a page to learn that a machine went
  silent with work in hand or that a model keeps rate-limiting. The hosts of
  AIHub admins look every minute and post 「【告警】…」 and, once it is
  over, 「【已恢复】…」 to the team group the admins chose; `pf fleet
  alerts` lists what is open and `pf fleet alerts config` shows or changes
  the group and the thresholds (an admin only). When every admin host is
  down, no host can tell the team that a machine went silent. The Android
  app notifies them too while it runs (in the background with 「后台保持连接」),
  and its 设置 → 告警通知 mutes them on that phone.
- **A suspicious machine**: `pf doctor` is the diagnostic first stop: config,
  mapping, connectivity. It reports; it writes only on
  an explicit flag (`--prune-scratch`, `--prune-capsules`, `--prune-rebuildables`).

[pause](../skills/polyforge/verbs/pause.md),
[resume](../skills/polyforge/verbs/resume.md),
[cancel](../skills/polyforge/verbs/cancel.md),
[fleet](../skills/polyforge/verbs/fleet.md) and
[doctor](../skills/polyforge/verbs/doctor.md) own the shapes and their failure
branches.

### A data dir still on the pre-Cell layout

dev.29 carries no layout migration: it requires the Cell layout
(`layout-version=cells-v1`). A data dir still on the pre-Cell layout is
migrated on dev.28 first, before the host's Bundle moves to dev.29
([upgrade.md](upgrade.md) carries the dev.28 → dev.29 steps).

### A Cell whose execution is disabled

`pf ops status` shows `execution_disabled` with the
reason when a Cell maps no workspace; it opens once a `[workspace]`
mapping is added, with no restart. Model credentials never close a Cell:
every Cell runs on the models and credentials set in Settings › Harness
(pi's credential files are copied into each Cell's harness root; claude
steps run on the operator's `~/.claude`). A `[model] source` row an older
release wrote is never read; `pf doctor` names it and
`pf config unset model.source` removes it. Business commands
on that Cell keep working meanwhile. While it is disabled the Cell starts
nothing: a submit, `pf resume` and every `pf answer` are
refused naming the reason (a refused `pf resume`
leaves the work item paused, its `clean_pause` still set, and a paused work
item whose `clean_pause` was cleared elsewhere stays paused across a restart
of the disabled Cell — run `pf resume` again once it admits it); reads, `pf cancel`,
`pf pause` and a job already running are unaffected.

## Deactivating a project

A project no one works on any more can be **deactivated** — hidden from
the default lists and made read-only on the server — without losing
anything. Deactivation and the hard delete are different moves:

- `pf projects deactivate <id-or-name>` (a project maintainer or an
  admin; no confirmation — it is reversible) flips the project to the
  `deactivated` state. While it still has a work item that is not
  terminal the deactivation is refused (`CORE-409`, every
  blocker listed): settle the work first — the refusal cancels nothing.
- Deactivated, the project is read-only on the server: creating or
  modifying work items, comments, submits and claims (the daemon's
  auto-claim rides the same door and its ready queue proposes nothing of
  a deactivated project), resume execution, dependency writes and memory
  writes are refused with `CORE-403 PROJECT_DEACTIVATED` naming the
  project; reading work items, memories and history keeps working under
  the existing permissions. The project's own management (members, task
  repos, description) stays with its maintainers — deactivation stops
  the work, not the administration.
- Nothing is deleted: work items, memories and history stay exactly
  where they were. Only the hard delete (`pf projects delete`, admin,
  irreversible) removes data — see its warning in the table below.
- The default lists hide deactivated projects: `pf projects list`
  (`--show-deactivated` lists them, marked), `pf queue`'s merged view
  skips them, and the AIHub console's project picker hides them behind a
  「show deactivated」entry. Restore with `pf projects restore
  <id-or-name>` (the same roles), or in place from the console picker's
  marked row.
- Restore brings the project back to active at once and every refused
  operation works again immediately. The deactivation state is
  operational, never data: the v0.2.1 section of
  [upgrade.md](upgrade.md) carries the migration that adds it.

## Where to find what

| The question | Where the answer lives |
| --- | --- |
| Where hosts come from (the Mac app, a Linux remote host) | [getting started](getting-started.md) |
| One verb's exact shapes, success and failure branches | `pf help <verb>`, then the [skill fragment](../skills/polyforge/verbs/help.md) that owns the verb |
| Why it works that way (designs and decisions) | the [design docs](design/polyforge-vnext/reference.md) |
| Upgrading (the dev.28 → dev.29 steps, the server-side schema story) | [upgrade.md](upgrade.md), plus the host's Bundle update |
| A project of your own (create it, manage its members) | `pf projects create` and `pf projects members` — `pf help projects` |
| Admin and operator work (users, api-keys, deleting projects, machines, deploy) | the [quickstarts](quickstart-developers.md) and the management verbs (`pf users`, `pf api-keys`, `pf projects`, `pf machines`) — `pf projects delete` is the irreversible one: run `pf backup` first (and copy the server's `git/` directory; the backup does not include it) |
| Releases | the [release reference](reference/release.md): maintainer-only, cut on explicit owner request |
| Extending polyforge (config keys, custom bundles) | `pf help extensions` and [extending](extending.md), the extension-point index |
