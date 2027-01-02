# submit — submit a work item for execution on this machine

Have this host claim one work item and start its ticket butler. Use `pf queue
--ready` to inspect available work. Submission is not proof of a completed claim.

## Triggers

- EN: run it / submit it / start this work item / execute / take this one
- 中文: 跑起来 / 执行这个 WI / 提交执行 / 认领开跑

"Take it over from that (dead/stuck) machine" is NOT a submit flag: end the
stuck session first with `pf ops end-session` (see `verbs/ops.md`), then
submit as usual.

## Command

```
pf submit <id> [--priority low|normal|high|urgent] [--models <harness>:<model>[:<effort>],...] [--allow-no-acceptance] [--approve] [--adopt-capsule <chain.bundle>] [--session]
```

Run it in a session the user opened (including one started by an agent's timer
or an event listener turn with 「允许直接派发」 enabled), in any of its forms:
from a terminal or a script, a step, a ticket butler, a session another one
started, or an event listener turn with 「允许直接派发」 off (or a
harness-started turn after an event turn ends), `pf` refuses it before it
changes anything, and says why.

AIHub claims only a `ready` work item. A ticket waiting on the owner
(`needs_owner`) that passes the checks below is moved to `ready` first (the
preparation door, fenced by the ticket as it was read; one changed meanwhile
is refused `CORE-409` and nothing is claimed), then claimed. A
`draft` on a lane that requires acceptance is refused: its plan is reviewed
first (`pf file review`, below). A `parked` one is continued with
`pf answer`, never here.

Submitting counts as the owner's confirmation: run it only when the owner
has said to run this ticket (the `ticket-talk` skill). A ticket a session
filed is AI-started and needs `--approve`; the owner's own does not. Add
`--approve` only to a ticket that needs approval — one a session or the
butler filed; it is refused when the caller is not a maintainer or an admin.
The page's 「确认并执行」 is the same operation. A ticket that already ran is past
the checks below.

`--adopt-capsule` continues an exported capsule chain as this registration
ticket — the section "Adopting an exported capsule chain" below; without it
`pf submit` is the plain claim this fragment describes.

`--priority` defaults to `normal`; `--session` takes neither it nor `--models`. `--models` is a manual model-candidate
list for this work item. Each candidate names its harness; separate the
candidates with commas. A per-step ticket overlay takes precedence; without
one, `--models` beats step models, which beat the host default chain
(`host.default_models` in `config.toml`). Step models, step settings and
the note and models of the agent that runs the workflow are this host's own for each project
(the 工作流 page › 「按项目单独设置」); the step ones are frozen on claim.

The session that submitted the ticket gets one letter when it ends — done,
failed or canceled while it ran — or when it could not start; none for a
`--session` claim or a ticket canceled while still in line. Its questions go
to the owner, not to this session. Do not wait or poll for it. Submitting the
ticket again from another session moves the letter there.

## Before submitting: the placement precheck

`pf submit` always targets the local daemon, and the claim lands where
this machine's mapping says — resolve the placement and the clone context
from the existing faces before submitting (no preview flag exists):

1. The target workspace: Settings › Workspaces shows the `config.toml`
   mapping. Check which directory maps
   the project to the selected connection. Check `pf watch --host` for
   the local machine and status.
2. The repos to clone: inspect `pf file show <id>` for `repo_inventory`.
   Otherwise inspect the project's repository list in Settings.
3. The session cwd is the target workspace and every one of those
   repos is cloned under `<workspace>/.repo/<name>` → submit directly,
   no extra hop.

A target workspace that differs from the session cwd (a cwd inside no
mapped workspace counts as differing), or a repo without a local clone:
ask the owner first — "this ticket will land in X", the machine id and
the workspace — and submit only after the owner agrees. The owner
declines → no `pf submit` (nothing is submitted on the owner's behalf).

When the ticket's goal or content restates a repo's current state, sync that clone
before submitting: SKILL.md session rule 8.

A ticket bound to a lane this host does not have is refused at submit and at claim (the
installed bundle is missing; the work item stays where it was):
re-bind it while it is in preparation and never claimed (`pf file edit <id> --bundle develop`),
or cancel it. New development work is filed on `develop` (`verbs/file.md`).

## Before submitting: the workflow

An ordinary `pf submit` binds nothing: a ticket in preparation (`draft`,
`needs_owner` or `ready`) that names no workflow is refused, and `pf file
review` (below) binds the project's default one. `--session` and
`--adopt-capsule` have their own sections.

## Before submitting: the acceptance check

An execution ticket on a lane that requires acceptance carries its acceptance
before it is submitted; filing may record a bare idea, submitting may not. The
check applies only when the ticket's lane requires acceptance — its
`LANE.md` key `acceptance`, default `required`; a lane declaring
`acceptance: none` is submitted as is, and a lane that
cannot be read counts as requiring it. Read the ticket (`pf file show <id>`)
and look for at least one criterion (a top-level list item) under
`## Acceptance` or `## 验收`. Present → the check passes. None → do not run `pf submit`:
stop, tell the user 「这张票需要先交互、补齐验收才能提交」, and use the
`ticket-talk` skill (`skills/ticket-talk/SKILL.md`) to settle it in the
session.

Re-check the lane: a change to code or tests goes to `develop` (re-bind a
ticket in preparation with `pf file edit <id> --bundle develop`).

`pf submit` refuses an execution ticket with no criterion when its lane
requires acceptance (exit 1, nothing is claimed): the lane's steps need a
criterion to carry, so the ticket needs interaction first. `pf submit <id>
--allow-no-acceptance` bypasses the check — only when the owner explicitly says
to submit without acceptance, never on your own; it does not let an unreviewed
draft through.

## Before submitting: the plan review

Every ticket on a lane that requires acceptance is reviewed in the session
before the owner is asked to run it; the station starts no analysis or review
of its own. Who reviews, the reviewer's checklist and the follow-up review are
in the `ticket-talk` skill. The conclusion is written to a file; its format is
fixed. 里面不能有一级、二级标题（`#`、`##`），有就会被拒：

```text
结论：通过｜改后通过｜退回
审查方式：智能体｜子代理｜会话自查
- <问题>；<文件和行>；<怎么改>
```

「通过」后票变成「等你确认」（`needs_owner`）；「改后通过」「退回」留在草稿，页面上能看到要改的点。
命令先做检查，缺什么就逐条报出来，票不变；补好正文，再运行同一条命令。

The verb records the outcome:

```
pf file review <id> --content <text|@file|->      # the review's conclusion
pf file review <id> --skip '<the owner's words>'  # the owner said: no review
```

- **It checks first**, reports every failed check and leaves the ticket's
  body and status as they were: the three brief lines (做什么 / 为什么 /
  做完后) at the top of the body; the lane installed on this host and its
  `fits` met; every criterion under `## Acceptance` / `## 验收` naming its
  command and expected result (`proof:` and `expect:`) or marked `[人工核对: <步骤>]`;
  item 1 of `## 分析` readable (the format below); no failed or canceled
  blocker. Fix the body and run the same command again.
- **Then it writes** the ticket's components and whether the change is
  foundational (AIHub schedules by both), and last the `## 方案审查` section
  together with the status: `结论：通过` → `needs_owner`, with an auto record
  carrying the three lines and 「等你确认」; `结论：改后通过` or `结论：退回` →
  `draft` (the command says 「审查没过」 and still exits 0). A run cut off
  half-way is run again, after at most 300 seconds.
- **Without a workflow** the ticket is checked against this host's
  `default_workflow` for the project (the built-in `develop` when unset) and bound to it in
  that last write, only on `通过` or `--skip`. Unreadable or invalid project
  settings, or a workflow this host lacks, refuse the review.
- **`--skip`** runs the same checks and writes 「免审查（<date>，<who>）：<the
  owner's words>」: only on the owner's explicit say-so, quoting them.
- It takes a `draft`, `needs_owner` or unclaimed `ready` ticket, and refuses a step, a task and a butler. `pf file edit --content`
  replaces the whole body, the `## 方案审查` section too.
  `pf file analysis confirm <id> [--approve]` readies a waiting ticket
  without submitting it, for an owner who wants to run it later. Only the
  ticket's reporter, a maintainer or an admin moves it on from `needs_owner`.
- **The `## 分析` section's fixed format, defined here and here only** (the
  filing and execute-intent fragments reference it). The session writes it
  from what it read; each item is its own subsection headed `### <n>. <标题>`.
  Read mechanically: item 1 (the review) and item 4's last line (the edges):
  1. 改动范围：改哪些文件和模块，末尾三种行，各自单独成行、不加列表符号、不加反引号：
     - `组件：N 个（<仓库>:<组件>、…）`，名字取自该仓库 `.polyforge/verify-scope.conf` 的 `component=`；写错不会报错，漏了，同时改一处的票会撞车；多登记，不相干的票会互相等。只按要改的产品代码登记，先读 `component=` 上方的注释，仓库自己的规则优先。没碰到任何组件写 `组件：0 个`；测试和说明文档不单独算，只登记要改的产品代码的组件（整张票只改它们时，登记它们所测、所说明的那块的）；说明文档指 README、docs 这类只给人读的，技能、车道说明、配置和脚本照常登记；
     - `底层：是（<理由>）` 或 `底层：否（<理由>）`，改别的改动所依赖的共享接口、状态名、线协议或存储 schema 时为「是」；
     - `涉及路径：<仓库>:<路径>, …`，用来核对车道的 `fits`，照旧写全，测试和文档也写，不能漏写。
  2. 测试用例：每条验收对应的测试名与所在文件、输入、独立推导的期望值（从需求推出，不照抄实现的输出）、至少一个反例或边界用例；
  3. 断言旧行为的已有测试与文档（需要同步修改的义务）；
  4. 与其他未完成票的依赖或冲突，末尾单独一行 `依赖：after #N` 或 `依赖：无`，确认或提交时写成依赖边；
  5. 相关记忆（`pf recall` 命中）；
  6. 风险；
  7. 已验证：跑一次就能回答的问题，写命令、输出和结论。

  Then a subsection `### 何时必须交回`: when build must stop and ask rather
  than improvise — 分析与代码对不上、测试用例看起来不对、需要改动分析没提到的接口.
  Questions for the owner are settled in the talk and land in `## 已定`,
  never here.

## Success

The host checks the ticket, writes the submission down (a restart does not lose
it), starts it and answers without waiting for the claim. Three lines:

- `submitted <slug> (accepted by the local daemon)`;
- `queued for machine <machine_id>, capsule <capsule_path>`: where it will run —
  `<workspace>/capsules/<project>-<seq>` (`-2` and so on when that name is taken
  by something else);
- ``queued: <reason> — nothing is claimed yet; follow it, and any later refusal,
  with `pf watch <id>` ``. The reason is `starting on this host` when it starts
  now, `waiting for a free execution slot` when every slot is busy, else what it
  waits for, in the card's own words (Chinese for the usual ones: a predecessor
  not done, another ticket's hold, a paused host, a missing workspace or
  workflow).

One submit is enough. A predecessor not done, a hold by another ticket, an
unreachable AIHub or a paused host only makes the ticket wait, from the submit
on: the host tries again by itself, at least every minute, and starts it once
the cause is gone; the card shows the reason. An `--after` predecessor that fails
or is canceled sends the ticket back to `needs_owner` and drops the submission. A
child that does so does not: the ticket keeps waiting, its reason reads
「前置票 <child> 已失败」 or 「已取消」, and it goes on only once the child is
detached (`pf file edit <child> --parent ""`). A start that fails shows 「启动失败：<reason>」 with 「重试」 on the
card. When the claim itself was refused the ticket is still `ready`, and after
the cause is fixed `pf submit <id>` starts it as well; when the claim went through
and a later part failed (a clone, say), this host holds the ticket and 「重试」 or a
restart of the host goes on with the same claim.

When the mapped workspace lacks a git clone under
`<workspace>/.repo/<name>` for a repo the claim will clone, a warning
line names each missing repo (`warning: no local clone under .repo/ for
repo(s) <names> — the claim clones fresh`): the submit is still
accepted — the claim clones fresh, no override flag exists.

`--json`: the raw answer, with the fields `accepted`, `work_item_id`,
`state` (`queued`), `queued_reason`, `machine_id`, `capsule_path` and
`missing_repos` (empty when every clone is present).

Relay the `queued` lines and any missing-clone warning to the
owner, word for word. A warning the precheck above did not predict: tell the owner
`pf pause <id>` / `pf cancel <id>` can stop the work item before it
invests work.

## Failure branches

A claim aihub refuses is also recorded as the work item's `submit_rejected`
event — `pf watch <id>` shows it — whether the refusal
came back on the spot or at a later claim.

| Code | When | What to tell the user |
|---|---|---|
| `CORE-404` | Unknown or invisible id (CLI precheck) | No such work item — check the `wi_` id. |
| (no code) `submit: <slug> is terminal (<status>)` | The work item is already done/failed/canceled (CLI precheck) | It is finished and can never be claimed again — file a new work item instead. |
| (no code) `submit: <slug> has no acceptance section …` | An execution ticket with no criterion under `## Acceptance` / `## 验收`, on a lane that requires acceptance (`acceptance`, default `required`; CLI check, exit 1; nothing submitted) | 这张票需要先交互、补齐验收才能提交 — run the acceptance check above, then submit. |
| (no code) `submit: <slug> is a draft whose plan is not reviewed yet, …` | A `draft` on a lane that requires acceptance: its plan is not reviewed yet (CLI check, exit 1; nothing submitted, the ticket unchanged) | 这张票还没审过方案 — review it (`pf file review`, above), then submit once the owner says so. |
| (no code) `submit: <slug> names no workflow (a passed review binds one), …` | A `draft`, `needs_owner` or `ready` ticket with no workflow (CLI check, exit 1; nothing submitted, the ticket unchanged) | Review it first: a passed review binds the project's default workflow. `pf file edit <id> --bundle <lane>` picks another one. |
| `… 这张工单在会话里直接做，请用 --session` | The ticket's workflow is `session` and `--session` is missing (exit 1; the ticket unchanged) | The owner decided it runs no workflow: when they say to start it, work it here (`--session`, below). |
| (no code) `submit: <slug> has no analysis section …` | A `needs_owner` or `ready` ticket with no content under `## 分析`, on a lane that requires acceptance — usually one from before the plan review (CLI check, exit 1; the ticket unchanged) | Write the section, then review its plan once (`pf file review`, above). |
| (no code) `submit: <slug>: this ticket was started by an AI (source <source>) and needs a maintainer's approval …` | A `needs_owner` ticket that needs approval, submitted without `--approve` (CLI check, exit 1; the ticket unchanged) | Add `--approve` only when the owner has said to run it. |
| (no code) `submit: <slug> is <status> and moving it to ready failed, …` | AIHub refused the move; the line ends with its reason (`CORE-409 CONTENT_STALE` or `STATUS_CHANGED`: the ticket changed meanwhile; `AUTH-403`: not yours to decide) | Nothing was claimed and the status is unchanged; dependency edges already written stay. Read the ticket again, then submit again. |
| `DAEMON-409` | The work item is already active or queued on this daemon, or a `pf wrap` / `pf pause` landed while this submit's claim was materializing | Wait for the running attempt; after a wrap or pause, `pf watch <id> --once` shows where it stands. |
| `DAEMON-409` `execution is disabled on this Cell: <reason>` | This Cell's execution is closed — the reason names why: no `[workspace]` mapping (`no workspace configured …`), or its last workspace was removed while the submit was on its way (exit 1; nothing was claimed or kept queued) | Nothing was submitted. Relay the reason and its fix as it reads (add the mapping and reload); `pf doctor` checks the mapping. Submit again once the Cell admits work; queries, cancel and running work go on meanwhile. |
| `DAEMON-409` `Workspace is disabled` | The work item's target workspace is disabled in memory before a config reload (refused before any capsule or claim state exists, including `--session`) | Nothing was submitted or claimed. Re-enable the workspace in Settings › Workspaces, then submit again. |
| `DAEMON-410` (`SHUTTING_DOWN`) | The daemon is shutting down | Wait for the shutdown to finish and the daemon to restart, then submit again. |
| `CORE-409` `CLAIM_HELD` `… waits for the primary host <m> of its executor …` | This host is not the primary host of the ticket's executor, so it could never start it. Checked once the predecessors are done: before that the ticket is queued, and its card names the host afterwards (exit 1; `<slug> was not submitted — aihub refused the claim; nothing stays queued: …`) | Nothing was submitted or kept queued. Submit it on that host, or change the executor (`pf file edit <id> --assignee <usr>`) when the owner says so. |
| `CORE-409` `DEPENDENCY_BLOCKED` (`--session`, or a predecessor added after the host last read the queue) | aihub refused the claim: a blocker of the work item (an `--after` edge, or a child of a bundle-bound parent — `waiting_for` entries with `via: "child"`) is not done. An ordinary submit does not end here: it is queued behind the blocker | Tell the user which blocker or child it waits for and its status; submit or claim again once it is done, or — only if the owner says the dependency is wrong — `pf file dep rm <blocker> <id>` for an edge, or — only if the owner says the child no longer belongs to it — `pf file edit <child> --parent ""` for a child. |
| `CORE-4xx` (other) | aihub refused the claim for another reason, e.g. `NOT_CLAIMABLE` / `ALREADY_HELD`, or with `--session` another ticket's hold (`CLAIM_HELD`) (exit 1; `<slug> was not submitted — aihub refused the claim; nothing stays queued: <aihub's detail>`) | Nothing was submitted or kept queued; relay aihub's reason. Another session holding it: see the recovery section below. |
| `CORE-403` `PROJECT_DEACTIVATED` | aihub refused the claim: the work item's project is deactivated (read-only on the server) | Nothing was submitted or kept queued; the refusal names the project and the restore command (Settings › AIHub › Projects, a maintainer or an admin). Restore first, then submit again. |
| `DAEMON-400` | Malformed request body | Fix the invocation. |
| `DAEMON-412` | The work item's project is not in the `[workspace]` mapping of this machine, or its workspace is disabled (refused before any capsule or claim state exists) | Add the project to a `[workspace."<path>"]` section or re-enable its workspace in Settings › Workspaces; `pf doctor` checks the mapping. |
| `DAEMON-403` (`--adopt-capsule`) | Run inside a workflow step or a task | Adopting a chain is the owner's move: run it from the owner's session. |
| `DAEMON-409` `ADOPT_NOT_IN_PREPARATION` / `ADOPT_LANE_MISMATCH` / `ADOPT_LANE_UNFIT` (`--adopt-capsule`) | The ticket is not an unclaimed registration ticket in preparation; it is bound to another lane than the chain's; or this machine's lane cannot continue the chain (exit 1, nothing changed). `ADOPT_LANE_MISMATCH` at the claim instead: re-bound since the staging — the ticket ends parked, nothing published | See "Adopting an exported capsule chain": keep it a registration ticket; never re-bind the lane to force it. |
| `DAEMON-409` `ADOPT_CHAIN_NOT_EMPTY` (`--adopt-capsule`) | At the claim: the ticket's AIHub chain holds other history (the ticket ends parked; nothing overwritten) | Tell the owner; `pf cancel <id>` and adopt into a new registration ticket. |
| `DAEMON-516` | (surfaces as a `submit_rejected` event) re-claim clone refusal: the capsule clone failed for a work item with published progress, so a local init that would restart at step 1 is refused | Fix aihub reachability / credentials, then `pf answer <id>`. |

## Adopting an exported capsule chain (`--adopt-capsule`)

`--adopt-capsule` takes an exported capsule chain — a `git bundle create --all`
of an unfinished work item's hub repo (`refs/heads/main`, `refs/pf-task/*`,
`refs/pf-wip/*`) — and continues it as a NEW registration ticket:

```
pf submit <new-id> --adopt-capsule <path>/chain.bundle
```

- Export a failed or canceled ticket's chain within 14 days of its closing:
  AIHub then deletes its hub repo, and the ticket cannot be adopted any more.
  The git dir on the host that ran it holds only the step records, no code:
  never export from it — a bundle of it is accepted, but the finished steps
  count as done and their code is missing. Take the code by hand from
  `capsules/<name>/repos/` in that host's workspace: unpushed work stays there;
  a clone with everything pushed may be gone, its commits are on the
  repository's own remote.
- `<new-id>` was filed with `pf file create` and **no** `--bundle` (a
  registration ticket nothing can claim with an empty chain), is in
  preparation (`draft`, `needs_owner` or `ready`) and was never claimed. The command binds it to the chain's lane itself, with
  your own key, and submits it; the claim grafts the chain in and the work
  item continues at the step where it stopped — finished steps are not run
  again, the task repos come back on their last commit with the uncommitted
  work on top.
- The acceptance check and the plan review do not apply. Ask the owner before
  running it like any submit (placement precheck above); run it only from
  the owner's session, never from a step (refused `DAEMON-403`).
- Success adds one line before the usual answer, exactly
  `adopted capsule <head12> of <source_work_item> into <slug>: lane <lane>, resumes at step <current_step>[, done: <steps>][, task repos: <repos>][, uncommitted work: <repos>]` (each bracketed part only when non-empty;
  `resumes at the first step` when the chain carries no execution record);
  the ticket's events keep `capsule_adopted`. Relay it with the placement line. `--json` adds an `adopt` object (`lane`,
  `head`, `current_step`, `steps_done`, `task_refs`, `wip_refs`,
  `lane_bound`, …).
- `DAEMON-409` `ADOPT_LANE_UNFIT` (the installed lane cannot continue the
  chain: missing, a recorded step it lacks, another workflow contract) or
  `DAEMON-400` (not a capsule bundle): nothing changed — keep the ticket a
  registration ticket and tell the owner it cannot resume here; nothing is
  staged.
- `DAEMON-409` `ADOPT_LANE_MISMATCH` at the claim: the ticket was re-bound to
  another lane after the staging; the ticket is parked and nothing reached
  AIHub — tell the owner; never re-bind a ticket you adopt into.
- `DAEMON-409` `ADOPT_CHAIN_NOT_EMPTY` at the claim: the ticket's AIHub chain
  already has other history; it is never overwritten and the ticket is
  parked — tell the owner; the way out is `pf cancel <new-id>` and adopting
  into another new registration ticket.
- The ticket's project must list every repo the chain records, else the claim
  refuses `DAEMON-507` and the ticket ends parked. A claim cut half-way finishes
  the adoption the next time; one whose publish failed ends parked, and
  `pf answer <id>` retries it.
- A ticket canceled before any claim took its chain leaves the staged copy
  in the daemon's data dir; `pf doctor --prune-capsules` removes it once the
  ticket is terminal past the retention (the doctor's `capsule retention` row).
- On a team AIHub another machine can claim the ticket once its
  lane is bound — in the moment before this command's claim, and for as long
  as that claim waits on the queue (the answer `queued: …`, no free slot):
  the ticket then sits at AIHub `ready` and bound. That machine starts it from
  step 1, and this machine's claim later refuses `ADOPT_CHAIN_NOT_EMPTY`. The
  built-in AIHub has no other machine. Confirm with the team first when the
  AIHub is shared.

## Working a ticket in this session (`--session`)

Only when the owner says so: 「不走工作流」, 「你直接改」, 「在会话里做这张票」 ("no
workflow", "just do it here"). Never on your own judgement, and never as a way
around a refused submit. It covers only the work or the tickets named then;
the next ask goes through a workflow again.

First, a ticket every time, however small. In its workflow field the name
`session` (「会话直接做」 on the pages) says that the main session works it, and no
host starts it by itself:

- no ticket yet: `pf file create --project P --bundle session --goal "<one line>"
  --content @<file>`. The three plain lines (what, why, what changes) and one
  criterion under `## 验收` are enough. No `--parent`, and no children;
- bound to a lane and never claimed: `pf file edit <id> --bundle session` (the
  same edit with a lane's name hands it back to a workflow);
- no workflow yet, or claimed before: leave it. The claim writes `session` into
  an empty field and keeps a lane's name. No custom lane may be named `session`.

```
pf submit <id> --session
```

Only the acceptance check runs — no plan review (do not run `pf file review`),
`## 分析` or approval check — so a `draft` is taken as it is. The local station
moves a ticket in preparation to ready and claims it for the session: it is running,
its current step reads `session`, and no lane runs it (no capsule). It takes
one of the project's places for running tickets. Then:

- work in the session's own copy of the repo, never in the files under `.repo/`
  (the reading copy, rule 8). Make it from there: `git -C .repo/<repo> worktree
  add --no-track -b polyforge/<project>-<seq>
  "<workspace>/.polyforge-worktrees/<repo>-<seq>" origin/<default branch>`;
- take the execution table unit by unit; 「不拆」 is one unit. A unit whose
  dependencies are merged may go to an agent that writes project code, several at once (which you
  may start, and how: `verbs/agents.md`). Before that commit what the unit needs in your own copy;
  what the user left uncommitted in theirs is never yours to commit: ask when the
  unit needs it;
- read what comes back from one. Done and its checks passed: `git merge --no-ff <commit>`
  into your own copy, without asking, conflicts included, then run the tests the
  change touches. 「未完成」, or a check failed or not run: do not merge; write to
  that session to go on or take over, and start no unit that depends on it;
- no review is required here. One you have made, by a review agent or another,
  is of the whole once all is merged; what to change is yours to judge;
- ask the owner before a push, a PR or a merge into the target branch;
- record what you chose, doubted or noticed with `pf step note --wi <id>
  --kind <decision|question|notice|out-of-scope|risk> --title "<one line>"
  [<reason>]` (the same kinds as a step's); `pf step note list --wi <id>`
  shows them;
- name the ticket as `<project>#<seq>` in the landing commit's message, so
  the landing counts as this ticket's and not as an unticketed one;
- close it with `pf wrap <id>` (`verbs/wrap.md`): wrapping, the notes marked,
  done. `pf pause <id>` / `pf answer <id>` keep the claim; there is no `--fail`
  — to abandon it, `pf pause` then `pf cancel`.

Refusals: the host and workspace admission checks in "Failure branches" above
apply before AIHub is asked to claim (`DAEMON-409` when the host is paused, the
Cell's execution is disabled, or the target workspace is disabled in memory
before reload; `DAEMON-412` when the project is unmapped or its workspace is
disabled after reload); `DAEMON-409` when this station already runs or queued
the ticket as a lane run; AIHub's own refusal (`CORE-409`, not claimable or
already held) passes through with the next move; `DAEMON-403` from a step. A refused claim
puts the ticket back from `ready` to its earlier status unless someone moved it
meanwhile; a `session` written into its workflow field stays. When the project
has no free place, or a predecessor is not done, run the same command again
once that has changed. A claim whose
answer was lost (`DAEMON-503`) is checked by the station itself and goes back the
same way when AIHub never took it; running the same command again is safe too. If the
move back fails, the refusal ends with `— and moving <slug> back to <status>
failed, so it may still be ready: <reason>`: read the ticket before going on.

## Recovering a work item held by a dead or stuck daemon

An admin or project maintainer ends a dead or stuck holder's stale session (`pf ops end-session <id> --reason <text>`, see `verbs/ops.md`):
the work item goes back to `ready` and the old holder is fenced. Then
`pf submit <id>` on any daemon is the ordinary claim, which restores progress
from the capsule revision chain and continues from the recorded current step.
A `CORE-409 NOT_CLAIMABLE`/`ALREADY_HELD` answer on submit means the session
has not been ended yet.

## Watching what you submitted

There is nothing to arm or subscribe: the work item's decisions show in the
host page's work item view, where the human handles them (on the CLI,
`pf watch --host`, then `pf watch <id> --once`). Progress is one `pf watch <id> --once`.
Until the daemon registers the work item with a monitor it shows as
`queued/preparing` — not an error. Full rules: the human-decisions section
of `SKILL.md`.
