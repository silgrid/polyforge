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
(`pf_k1_...`), the aihub host it unlocks, and a machine with a harness on it:
Pi, Claude Code or Antigravity. That is the whole starting position, and it is enough: this guide and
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
one explicitly. Step, project-butler and ticket-butler model chains, memory policy
and butler filing live on the AIHub project page (Settings › AIHub › 项目). Business calls such as
`pf queue --project <project>` go through the station. Check the connection
with `pf doctor`.

Upgrading a host is a Bundle update — the launcher's transaction; a
host's updates show on Settings › Host › This host. The dev.28 → dev.29
steps and the server-side schema story are [upgrade.md](upgrade.md).

## Daily use in your harness

Daily use runs in your harness — Pi, Claude Code or Antigravity — or the plain
terminal; everything below applies to each. Antigravity is available for
interactive sessions, Steps, the butler and settings; one-shot tasks are not
offered there in this release. (Pi Web, the local web UI for pi this
repository carried until v0.3.0-dev.29, left it in dev.30.)

The primary path is natural language. The install wired the polyforge routing
skill into your harness — Claude Code (`~/.claude/skills`), Pi
(`~/.pi/agent/skills`) and Antigravity (`~/.agents/skills`) — and the skill maps
your words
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
[epic](../workflows/epic/LANE.md). The ticket's own **ticket butler** reads
`LANE.md` and decides which step to open. A step is an agent session or a tool call.
The **capsule** holds the work, the lane snapshot and the evidence. A
**gate** is a condition for proceeding; a **rewind** sends work back for a
correction. The ticket's comments are your **decision feed**: each records
a choice and its basis. See [concepts](concepts.md) for details.

## The flow of a work item

The order the system actually runs:

1. **Settle and file.** Talk a ticket through with the `ticket-talk` skill
   (聊票): it asks the open choices with a recommended answer, writes the
   three-line brief (what it does, why, what changes when done) and the
   acceptance, and only turns the ticket ready after you say 「可以跑」. One
   command makes an execution ticket:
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

**Cleanup tickets.** When delivered tickets leave 10 or more unclaimed items
in the project's follow-up ledger, the ticket butler files one cleanup ticket
(attr `followup_cleanup=yes`) during the ticket's wrap, after `pf run wrap`
and before `--accept`. It claims the unclaimed items and leaves the ticket as
a draft with no workflow and no automatic analysis. When you want to handle it,
fill it in, bind a workflow (`pf file edit <id> --bundle <lane>`), and confirm
it when it waits on you: binding a workflow starts its preparation (an
analysis on a lane that needs one), and `pf file analysis confirm <id> --approve`
(the butler filed it) makes it ready; `pf submit <id>` then starts it.
Cancel it with `pf cancel <id>`: the items listed in its body no longer
count toward the threshold, and a later cleanup ticket can still collect them.
While a cleanup ticket waits in draft or for confirmation, new unclaimed items
join it instead of filing another only when they again reach 10. To change the
threshold (default 10) or turn cleanup off, edit the project handbook for the
ticket butler — the 「项目手册 · 票管家」 tab — and write the number or say no
cleanup; it is handbook text, not a setting.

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
When it finishes, the ticket always waits on you in `needs_owner` — never
directly ready: the comment first shows the ticket's three brief lines (what
it does, why, what changes when it is done; the title when any is missing)
and 「等你确认」, then any questions the report or the host added, and
`pf queue` marks it 需要交互：分析待确认. The list and the confirm area on the
page show the same three lines, and a person only confirms or answers: accept
every recommendation with `pf file analysis confirm demo#7` (or the page's
「可以跑」), or answer with
`pf file analysis answer demo#7 --content @answers.md` (the answers go into
`## 已定` and an update round revises the analysis, then waits for your
confirmation again). A change touching more than 20 files or 3+ components
runs an independent plan review task first, and still ends waiting for you.
`pf submit demo#7` also counts as your confirmation when you say to run the
ticket; it accepts the analysis and moves the ticket ready in one write. A
ticket an AI started needs a maintainer's approval: the button on the work
item page, or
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
  green evidence for each fix. On a ticket with several execution-table
  units it works through them in parallel and sends each unit to **Review**
  as soon as it is done. Review uses one session for the whole ticket: the
  first pass looks for everything, later passes only confirm the old fixes
  and check the fix broke nothing, and other new findings go to the
  follow-up ledger. A rejected change returns to build; there is no fixup
  step.
- **Sync** takes the server landing lease and updates the branch. **Verify**
  runs the light verification plan on that head. The step agent runs the commands; the
  butler checks what ran and how it ended.
- **Publish** opens or updates a PR. **Merge** lands only the verified head.
  If the base moved, sync and verify again. In human mode choose **Create
  a merge commit**; the tool waits and checks the result. If merge is
  skipped the result is `published`, not a landing. Answering a question
  does not change the merge policy frozen when the item was claimed.
  The ticket butler then closes the run itself, without a closing session:
  it writes the wrap report and follow-ups, runs `pf run wrap`, and asks
  the project butler for acceptance. The project butler does not run
  `pf run wrap` again.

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
- **To browse a project**, use the AIHub view in the client. Private and
  admin memories remain visible only to their authorized readers.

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
  skips them. Restore in project settings (the same roles).
- Restore brings the project back to active at once and every refused
  operation works again immediately. The deactivation state is
  operational, never data: the v0.2.1 section of
  [upgrade.md](upgrade.md) carries the migration that adds it.

## Replying to a direct message

In the right panel's 团队 tab, a direct message has 「回复此消息」: clicking it
shows a quote preview above the composer with 「取消回复」, and sending then
passes that original message ID as `reply_to`; ordinary sends stay unchanged
and group messages have no quoted reply. Only direct messages carry it. When
an Agent sends a summary to another contact through the Station, the message
body carries the Agent-sent notice, the Station indexes the returned message
before reporting success, and replies quoting it are delivered back to the
original Agent mailbox without touching your read cursor. A paired device
still sends and replies as the signed-in human.

## Local agents and their messages

The message panel has a 本机 tab beside the AIHub team conversations. It lists
the local agents the station can address (`agent:<uuid>@localhost`, with the
resolved short instance shown for confirmation), shows incoming local mail
with a 人类来信 mark, lets you reply to the original message or send a new one,
and shows each sent message's delivery state; system notices such as failed
automatic replies are listed independently of the selected Agent and survive refresh
or restart. It works without an AIHub login or a selected project; a paired phone
keeps human team messages but not the local agent controls. The same directory and mailbox are available to scripts
through `pf agent self|list|show` and `pf msg send|reply|inbox --agent|status`
(see the `pf msg` command reference).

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
