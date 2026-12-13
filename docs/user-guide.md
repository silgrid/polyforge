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
admin; any team member can create a project in Settings and becomes its
maintainer. Registering the machine,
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
The station is the host's resident process. This guide also calls it the
daemon; there is no separate daemon to start. Use the host's terminal
for `pf` commands.

A host joining an existing team connects to the team's AIHub from the
host's settings (Settings › AIHub › Add AIHub, with your
personal key; an AIHub admin adds users and issues their keys on Settings ›
AIHub › Users).
A new machine registers itself: when the key's user is a
member of any project (or a global admin), the daemon's first signed
heartbeat registers it; a refused heartbeat is AUTH-403 (no project
membership, or the machine id is another operator's) or AUTH-401
(signature or clock).

In Settings › Workspaces register the directory and map the AIHub and
projects you work in. Without a mapping the station still serves the reads but
cannot run a ticket there. A mapping added later applies without a restart.
One host can serve several AIHubs. Use `pf --profile <name> …` to address
one explicitly. Business calls such as `pf queue --project <project>` go
through the station. Check the connection with `pf doctor`.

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

The Work items panel shows status, steps and questions. `pf watch --host`
summarizes this host. `pf watch <id> --once` shows the selected item. A
step can ask for help; the project butler sends you the question with its
recommendation and evidence. Answer with your own words. When you delegate
the reply to an agent, have it relay those words, not invent permission.

The terminal verbs are the reference form of the same surface. Every chat
intent has an exact verb underneath (`pf queue`, `pf submit`, `pf watch`,
`pf answer`, and the rest), the skill's fragments own each verb's real shapes,
and `pf help <verb>` prints them. When you already know the verb, the terminal
is fine; the chat path is the main road.

## Core concepts

A **work item** tracks a goal. An execution ticket names a workflow bundle
or **lane**, such as [develop](../workflows/develop/LANE.md) or
[micro](../workflows/micro/LANE.md). One **project butler** reads `LANE.md`
and decides which step to open. A step is an agent session or a tool call.
The **capsule** holds the work, the lane snapshot and the evidence. A
**gate** is a condition for proceeding; a **rewind** sends work back for a
correction. The ticket's comments are your **decision feed**: each records
a choice and its basis. See [concepts](concepts.md) for details.

## The flow of a work item

The order the system actually runs:

1. **File.** One command makes an execution ticket:
   `pf file create --project <project> --goal "<one line>" --content @background.md --bundle <bundle>`;
   without `--bundle` it is a plain tracking ticket that never runs. Check the
   queue first (`pf queue --project <project>`) and file `--after <existing>`
   when the new one clearly waits on a running ticket.
2. **Submit.** `pf submit <id>` asks this host's project butler to start.
   On claim the lane and project settings are frozen for the run.
3. **Answer.** `pf answer <id> --text "<your words>"` delivers your reply to
   the active step or the butler. A request for owner-review is a decision
   for you, not permission to waive every subsequent failure.
4. **Watch.** Use `pf watch <id> --once` for a snapshot. Read the decisions
   on the ticket; evidence IDs link a decision to the commands and logs.
5. **Delivery.** The butler checks handoffs and records the result. Delivery
   lanes can open and merge a PR. `pf wrap` is a separate human close
   action, not a way to approve a red check. To close a bundle-less
   tracking ticket, use `pf wrap <id> --note "<why>"`.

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
waives it with one dated line 「免分析」 in that section. On the owner's
instruction, `--allow-no-analysis` skips the CLI's analysis precheck, not
the acceptance check. The station still checks the ticket before claim.
Then submit and watch:

```
pf submit demo#7
pf watch demo#7 --once
```

The butler follows the frozen develop lane:

- **Build** plans against the acceptance criteria, then records red and
  green evidence for each fix. **Review** reads the change independently.
  A small correction can go to fixup; a larger one returns to build.
- **Sync** takes the server landing lease and updates the branch. **Verify**
  runs the light verification plan on that head. The step agent runs the commands; the
  butler checks what ran and how it ended.
- **Publish** opens or updates a PR. **Merge** lands only the verified head.
  If the base moved, sync and verify again. In human mode choose **Create
  a merge commit**; the tool waits and checks the result. If merge is
  skipped the result is `published`, not a landing. Answering a question
  does not change the merge policy frozen when the item was claimed.
  **Wrap** records the outcome and follow-ups.

For a small documentation change on a declared path, [micro](../workflows/micro/LANE.md)
uses a focused evidence step instead of develop's verification step.
For a custom flow see [authoring a bundle](bundles.md).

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

- **Pause and resume**: `pf pause <id>` stops the active session and parks
  the item. `pf resume <id>` wakes the butler again.
- **Parked**: inspect what blocked the item and the evidence. Correct any environmental
  problem and use `pf answer <id> --text "<words>"` to reply. Repeated
  session failures or exhausted rework can require your intervention.
- **Cancel**: `pf cancel <id>` abandons the work. Agents need the owner's
  consent; cancellation is not a substitute for answering a question.
- **A dead machine**: a work item whose holder daemon is dead or stuck is
  recovered by an admin or a project maintainer: end the stuck session, then
  submit it again on a healthy machine ([pf ops](../skills/polyforge/verbs/ops.md)
  owns the move).
- **Alerts**: no host looks for a silent machine or a rate-limiting model
  at present; `pf fleet alerts` lists the records an earlier host opened
  and `pf fleet alerts config` shows or changes the group and the
  thresholds (an admin only). The Android
  app notifies them too while it runs (in the background with 「后台保持连接」),
  and its 设置 → 告警通知 mutes them on that phone.
- **A suspicious machine**: `pf doctor` is the diagnostic first stop: config,
  mapping, connectivity. It reports; it writes only on
  an explicit flag (`--prune-scratch`, `--prune-capsules`, `--prune-rebuildables`).

[pause](../skills/polyforge/verbs/pause.md),
[answer](../skills/polyforge/verbs/answer.md),
[cancel](../skills/polyforge/verbs/cancel.md),
[fleet](../skills/polyforge/verbs/fleet.md) and
[doctor](../skills/polyforge/verbs/doctor.md) own the shapes and their failure
branches.

### A connection whose execution is disabled

Check `pf watch --host` and `pf doctor`. Fix the reported connection,
workspace or model problem in Settings before asking the butler to resume.

## Deactivating a project

A project no one works on any more can be **deactivated** — hidden from
the default lists and made read-only on the server — without losing
anything. Deactivation and the hard delete are different moves:

- A project maintainer or admin can deactivate the project in Settings.
  This is reversible. While it still has a work item that is not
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
  where they were. Deactivation is not a request to delete data.
- The default lists hide deactivated projects. `pf queue`'s merged view
  skips them, and the AIHub console's project picker hides them behind a
  「show deactivated」entry. Restore in project settings (the same roles),
  or in place from the console picker's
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
| A project of your own (create it, manage its members) | Project settings |
| Admin and operator work | [Quickstart](quickstart-developers.md) and Settings › AIHub |
| Releases | the [release reference](reference/release.md): maintainer-only, cut on explicit owner request |
| Extending polyforge (config keys, custom bundles) | `pf help extensions` and [extending](extending.md), the extension-point index |
