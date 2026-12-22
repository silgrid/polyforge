# submit — submit a work item for execution on this machine

Ask this host's project butler to start one work item. Use `pf queue --ready`
to inspect available work. Submission is not proof of a completed claim.

## Triggers

- EN: run it / submit it / start this work item / execute / take this one
- 中文: 跑起来 / 执行这个 WI / 提交执行 / 认领开跑

"Take it over from that (dead/stuck) machine" is NOT a submit flag: end the
stuck session first with `pf ops end-session` (see `verbs/ops.md`), then
submit as usual.

## Command

```
pf submit <id> [--priority low|normal|high|urgent] [--models <harness>:<model>[:<effort>],...] [--allow-no-acceptance] [--allow-no-analysis] [--approve] [--adopt-capsule <chain.bundle>] [--session]
```

AIHub claims only a `ready` work item. A ticket still in preparation
(`draft` or `needs_owner`) that passes the checks below is moved to `ready`
first (the preparation door, compare-and-set; a status that moved
meanwhile refuses with `CORE-409 STATUS_CHANGED` and nothing is claimed),
then claimed. A `parked` one is continued with `pf answer`, never here.

`--adopt-capsule` continues an exported capsule chain as this registration
ticket — the section "Adopting an exported capsule chain" below; without it
`pf submit` is the plain claim this fragment describes.

`--priority` defaults to `normal`. `--models` is a manual model-candidate
list for this work item. Each candidate names its harness; separate the
candidates with commas. A per-step ticket overlay takes precedence. The
host default chain is `host.default_models` in `config.toml`. Project
models, task models and step settings live in AIHub project settings
(Settings › AIHub › 项目) and are frozen on claim. See
docs/reference/config.md.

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

A ticket bound to a lane that is no longer installed (the four lanes `develop`
superseded were removed) is refused at submit and at claim (the
installed bundle is missing; the work item stays where it was):
re-bind it while it is in preparation and never claimed (`pf file edit <id> --bundle develop`),
or cancel it. New development work is filed on `develop` (`verbs/file.md`).

## Before submitting: the default workflow

An ordinary `pf submit` binds a workflow to a ticket in preparation
(`draft`, `needs_owner` or `ready`) that names none, before the acceptance
and analysis checks. The workflow is the project's `default_workflow`
setting, or the built-in `develop` when the key is omitted. A ticket that
already names a workflow keeps it and its project settings are not read.
`--session`, `--adopt-capsule`, version tickets, `--suggest-lane` tickets
waiting for confirmation and `pf answer` keep their existing behavior.

In order, submit reads the project's settings, resolves the workflow,
confirms this host's lane set has it, writes `bundle_name` with
`expected_updated_at`, and only then runs the acceptance and analysis
checks, the move to `ready` and the claim. Unreadable or invalid project
settings refuse the submit naming why, without changing the ticket; a
workflow this host does not have refuses naming it, never falling back to
`develop`. A PATCH refusal reports AIHub's reason as given; only
`CORE-409 CONTENT_STALE` asks you to run `pf submit` again (the ticket was
changed since it was read). Nothing is bound when the PATCH is refused.

If the bound workflow requires analysis and the ticket has none (and
`--allow-no-analysis` is not given), submit writes `bundle_name` and — on
`ready` or `needs_owner` — returns the ticket to `draft` in the same PATCH,
schedules the analysis, and ends with exit 1 and
`已绑定 <name> 并安排分析，本次没有提交` when the analysis was scheduled or
queued, or `已绑定 <name>，但分析没有安排成功，本次没有提交` with a
`pf file analysis redo <id>` hint otherwise; it does not move the ticket to
`ready` or claim it. Wait for the analysis; `--json` takes the same error
path. `pf submit <id> --allow-no-analysis` continues to the checks and claim.

## Before submitting: the acceptance check

An execution ticket on a lane that requires acceptance carries its acceptance
before it is submitted; filing may record a bare idea, submitting may not. The
check applies only when the ticket's lane requires acceptance — its
`LANE.md` key `acceptance`, default `required`; a lane declaring
`acceptance: none` (integrate, release) is submitted as is, and a lane that
cannot be read counts as requiring it. Read the ticket (`pf file show <id>`)
and look for at least one criterion (a top-level list item) under
`## Acceptance` or `## 验收`. Present → submit. None → do not run `pf submit`:
stop and tell the user 「这张票需要先交互、补齐验收才能提交」, then grill in the
session: what it does, why, its scope, what it does not do, and
when it is done. Survey the code with a read-only subagent where the answers depend on
it. Write the decisions into the ticket's background and each testable
criterion, marked `— carried by build`, into `## Acceptance` (`pf file edit
<id> --content @file`) — each criterion written in the `Acceptance carrier`
slot's shape (`verbs/file.md`): its proof — the command that shows it holds
and the directory that command runs in — before the carrier, which stays
last. Then submit.

Research, experiments and feasibility checks happen in the session before
submitting; only their conclusion goes into the ticket — the claimed build
plans and implements, it does not investigate.

Re-check the lane while grilling: pick the lane whose step table carries every
acceptance criterion; a change to code or tests goes to `develop` or an `epic`
or `integrate` lane that carries it (re-bind a ticket in preparation with
`pf file edit <id> --bundle develop`).

`pf submit` refuses an execution ticket with no criterion when its lane
requires acceptance (exit 1, nothing is claimed): the lane's steps need a
criterion to carry, so the ticket needs interaction first. `pf submit <id>
--allow-no-acceptance` bypasses the check — only when the owner explicitly says
to submit without acceptance, never on your own.

## Before submitting: the analysis check

Beside the acceptance check, an execution ticket on a lane that requires
acceptance carries a **pre-submit analysis**: a `## 分析` (or `## Analysis`)
section with content in the ticket body. `pf submit` refuses the ticket
without one (exit 1, nothing is claimed) and names the way out;
`pf submit <id> --allow-no-analysis` bypasses the check — only when the
owner explicitly says to submit without analysis, never on your own. The
check applies on exactly the lanes the acceptance check does (a lane
declaring `acceptance: none` is submitted as is), and it never judges what
the section says: content is enough. A ticket that already made release
progress (its event history carries a session lifecycle event or a resume)
is past the check: the `pf ops end-session` takeover resubmits exactly
such a ticket with a plain `pf submit` (polyforge#47).

- **Who runs it (polyforge#72's mechanism)**: `pf file create` of a ticket
  whose lane requires acceptance and whose body has no `## 分析` section
  asks this machine's daemon to schedule one analysis task at once — the
  create's output names the task id, or says 已排队 when the task lane is
  full (the daemon queues what it cannot dispatch, survives its own
  restart, and re-queues an interrupted analysis at most twice). The task
  writes its draft itself, as it analyzes, through the ONE write a task may
  make: `pf task analysis-write --content <text|@file|->`, which replaces
  only the analyzed ticket's `## 分析` section; everything else a task
  writes is still refused. The section the mechanism writes carries the
  unconfirmed marker while the analysis runs. When the task finishes, the
  daemon decides the ticket mechanically from the report — no per-ticket
  confirmation: a question list naming a trigger, an acceptance criterion
  without a command and an observable result, a blocker that failed or was
  canceled, `confirm_plan: true`, or an AI-started ticket no maintainer
  approved → the ticket waits on a person (needs_owner; the questions in a
  comment, the marker kept, so the butler leaves it unclaimed and `pf queue` marks it
  需要交互：分析待确认); a change of more than 20 files or 3+ components →
  an independent plan review task first (its verdict in `## 方案审查`, at
  most two rounds, then a person); else → ready, the marker stripped.
  The person answers a waiting ticket with `pf file analysis confirm <id>`
  (every recommendation accepted into `## 已定`, ready) or
  `pf file analysis answer <id> --content <answers>` (answers into `## 已定`,
  back to draft, an update round over the same draft). An AI-started ticket
  needs `--approve` on either — a maintainer's, only when the owner has said
  so in this session; otherwise the owner approves it on the work item page.
  A stopped analysis leaves a comment on the ticket; what it wrote stays. If no analysis was scheduled
  (the create's notice said 未安排分析), the fallback is the session's own
  errand — a read-only sub-agent of the session over the ticket and the code it
  touches, the session writing its report with
  `pf file edit <id> --content @file` — and on the owner's explicit skip
  the dated line below.
- **The report's fixed format — 9 items, defined here and here only** (the
  filing, task and execute-intent fragments reference this list; the daemon's
  decision parses items 1, 2, 7, 8 and 9):
  1. 改动范围（文件 / 模块）；末尾每个仓库一行估算：估算行单独成行、不加列表符号、不加反引号，格式
     `估算：<仓库> 新增 N 个文件、修改 M 个文件、单元 K 个`（N、M、K 写整数，拿不准时取上限并在第 6 项说明）；
     其后单独一行 `组件：N 个（<组件名>、…）`（每个组件写成 `<仓库>:<组件名>`），再一行 `底层：是（<理由>）` 或 `底层：否（<理由>）`（改别的改动所依赖的共享接口、状态名、线协议或存储 schema 时为「是」），再一行 `涉及路径：<仓库>:<路径>, …`（主机按它核对车道的 `fits`，漏写算报告不完整）。
  2. 验收：每条以 `AC<n>` 开头，写成「动作 + 精确命令 + 可观察结果」
     `- AC<n> <动作> (proof: <命令>, run in <运行目录>; expect: <可观察的结果>)`，改变行为的加 `[能失败]`，
     不能自动检查的写 `[人工核对: <步骤>]`，要特殊主机能力的加 `[需要能力: <名>]`；同一行给出测试用例：
     测试名与所在文件、输入、独立推导的期望值（从需求推出，不照抄实现的输出）、至少一个反例或边界用例。
  3. 断言旧行为的已有测试与文档（需要同步修改的义务）；
  4. 与其他未完成票的依赖或冲突；
  5. 相关记忆（`pf recall` 命中）；
  6. 风险；
  7. 已定（原型验证）：跑一次就能回答的问题在 scratch 目录里跑小原型，命令、输出、结论写在这里；
     没有命中触发清单、按推荐定下的点也写在这里；
  8. 问人清单：只放命中触发清单的问题，每条 `- [<触发>] <问题>；选项：…；推荐：…`，不拍板；
     触发清单：与已有裁定冲突、改变产品行为、删除数据或对外写入、凭据或权限、验收写不清。
     规模不是问人的理由：超过 20 个文件或 3 个以上组件时另写 `### 方案`，由独立审查代理审。
  9. 建议车道：单独一行 `建议车道：<车道名>`，从本项目可用的车道（内置、已安装、工作空间本地）里挑，写理由；
     先核对车道的适用条件 `fits`，再按描述判断；已绑的车道违反它自己的 `fits` 时，主机把它列为「车道条件冲突」问人。
- **Decidable, and when to hand back**: every acceptance and recommendation
  states its boundary cases and what to do when it cannot be carried out
  (可判定、边界情况、做不到时怎么办). After the 9 items, a separate section
  `### 何时必须交回` names when build must stop and ask or hand back rather than
  improvise: 分析与代码对不上、测试用例看起来不对、需要改动分析没提到的接口.
- **Writing it in**: the auto-scheduled analysis task writes the report
  into the ticket's `## 分析` section itself (`pf task analysis-write`);
  the daemon then decides the ticket (above), and a waiting ticket is
  answered with `pf file analysis confirm`
  (`pf file analysis confirm <id>`) or `pf file analysis answer`. The analysis of a ticket in preparation or parked
  is re-scheduled with `pf file analysis redo <id>` when it is in the old
  format, written against a stale base, or after a materially changed scope; the
  old `## 分析` section is archived verbatim in `## 历次分析`, the new task
  runs the same create-time prompt, and its draft is decided again when it
  finishes. A session errand writes with
  `pf file edit` (`pf file edit <id> --content @file`); on the owner's
  explicit skip, one dated line 「免分析（<date>，<who>）」 goes in that
  section (the daemon decides such a ticket without a report). Then submit.
- **The boundary against grilling**: the analysis only establishes facts —
  what the code does, what memory answers, which existing tests and docs
  assert the old behavior — and lists the open questions with a
  recommendation each, never deciding them. Deciding is the grill's: the
  open questions and the acceptance are settled with the owner (the
  acceptance check above). What the code or `pf recall` can answer belongs
  to the analysis; what needs the owner's preference or a trade-off belongs
  to the grill.
- **The pre-submit confirmation rule**: a small ticket is submitted directly;
  every other ticket is explained to the owner first, in plain words — what
  it will do, what counts as done, what the trade-offs are — never by pasting
  the acceptance section verbatim; submit only on the owner's explicit
  confirmation. A ticket is small when all four hold at once (the definition
  is project-independent):
  1. the requirement is **very clear** — the "Acceptance at creation"
     definition of `verbs/file.md`;
  2. the `Size and risk` section's `expected diff size` is small (`verbs/file.md`);
  3. its `lane risk surface` is low;
  4. the work is not on `docs/concepts.md`'s "never unattended" list.

## Success

`pf submit` answers the claim's verdict. When this machine has a free
execution slot, the daemon claims the work item at aihub before it answers;
otherwise the entry waits on the daemon's queue and the answer says so.
Either way the first line is `submitted <slug> (accepted by the local
daemon)` — the daemon holds the work item.

- **Claimed** (a slot was free): the placement line follows —
  `placement: claimed by machine <machine_id>, capsule <capsule_path>` —
  the machine that holds the claim and the workspace / capsule landing path
  the work item occupies. It is printed only once aihub has answered the
  claim (the capsule clone may still be under way). A placement the daemon
  could not resolve prints nothing beyond the acceptance line.
- **Queued** (every slot is busy, aihub could not be reached, or the daemon
  is shutting down): instead of the placement line, ``queued: <reason> —
  nothing is claimed yet; follow it, and any later refusal, with
  `pf watch <id>` ``. Nothing is claimed: the dispatcher claims it when a
  slot frees (priority-desc against the machine's concurrency cap). A
  refusal at that later claim is recorded as the work item's
  `submit_rejected` event — `pf watch <id>` shows it.

When the mapped workspace lacks a git clone under
`<workspace>/.repo/<name>` for a repo the claim will clone, a warning
line names each missing repo (`warning: no local clone under .repo/ for
repo(s) <names> — the claim clones fresh`): the submit is still
accepted — the claim clones fresh, no override flag exists.

`--json`: the raw answer, with the fields `accepted`, `work_item_id`,
`state` (`claimed` or `queued`), `queued_reason` (on `queued` only),
`machine_id`, `capsule_path` and `missing_repos`. `machine_id` +
`capsule_path` are present only when `state` is `claimed` and the
placement is known; `missing_repos` is absent when every clone is present.

Relay the placement or `queued:` line and any missing-clone warning to the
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
| (no code) `submit: <slug> has no analysis section …` | An execution ticket with no content under `## 分析` / `## Analysis`, on a lane that requires acceptance (the same lanes as the acceptance check; CLI check, exit 1; nothing submitted) | 这张票需要先提交前分析 — run the analysis check above (a read-only sub-agent errand of your own session, the report into `## 分析`), or the owner's dated 免分析, then submit; `--allow-no-analysis` only on the owner's explicit say-so. |
| (no code) `submit: <name>: 项目绑定的工作流 <name> 在本机不可用 …` / `submit: <name>: 默认工作流 develop 在本机不可用 …` / `submit: <name>: 项目设置读取失败或不合法，无法确定默认工作流（未改票）：…` | The project's `default_workflow` has no lane on this host, the default `develop` has no lane, or project settings could not be read/validated (CLI check, exit 1; AIHub 返回 5xx 时退出 2; the read failure keeps its error code; nothing written or claimed) | Nothing was bound and the ticket is unchanged; tell the owner which workflow is missing or why the settings are invalid — do not substitute `develop`. |
| `CORE-409` `CONTENT_STALE` (or other PATCH refusal) | Writing `bundle_name` failed: the ticket changed since it was read, or AIHub refused the binding (exit 1; nothing further sent) | For `CONTENT_STALE`, run `pf submit` again on the fresh ticket; for any other refusal relay AIHub's reason as given. |
| (exit 1) `已绑定 <name> 并安排分析，本次没有提交` / `已绑定 <name>，但分析没有安排成功，本次没有提交` | The bound workflow requires analysis and the ticket has none: submit bound it, returned a ready/needs_owner ticket to draft, scheduled analysis and did not claim; or scheduling did not succeed (the message names `pf file analysis redo <id>`) | Wait for the analysis (or confirm it), or reschedule with `pf file analysis redo <id>`; the ticket is not submitted yet. `--allow-no-analysis` only on the owner's explicit say-so. |
| `DAEMON-409` | The work item is already active or queued on this daemon, or a `pf wrap` / `pf pause` landed while this submit's claim was materializing | Wait for the running attempt; after a wrap or pause, `pf watch <id> --once` shows where it stands. |
| `DAEMON-409` `execution is disabled on this Cell: <reason>` | This Cell's execution is closed — the reason names why: no `[workspace]` mapping (`no workspace configured …`), or its last workspace was removed while the submit was on its way (exit 1; nothing was claimed or kept queued) | Nothing was submitted. Relay the reason and its fix as it reads (add the mapping and reload); `pf doctor` checks the mapping. Submit again once the Cell admits work; queries, cancel and running work go on meanwhile. |
| `DAEMON-410` (`SHUTTING_DOWN`) | The daemon is shutting down | Wait for the shutdown to finish and the daemon to restart, then submit again. |
| (exit 0) `queued: aihub could not be reached; …` | The hub could not be reached when the daemon went to claim (transient) | Nothing was claimed yet; the entry stays queued in the daemon and is retried with backoff (1s doubling to 30s). Check aihub reachability; `pf watch <id> --once` shows it once claimed, or the `submit_rejected` event if the claim is later refused. |
| `CORE-409` `DEPENDENCY_BLOCKED` | aihub refused the claim: a blocker of the work item (an `--after` edge, or a child of a bundle-bound parent — `waiting_for` entries with `via: "child"`) is not merged yet (exit 1). The message reads `<slug> was not submitted — aihub refused the claim; nothing stays queued: …; waiting for <blocker> (<status>) — wait until the blocker is merged (done), then pf submit <slug> again, or remove the edge: pf file dep rm <blocker> <slug>`; when it waits for a child the guidance follows each entry's via: `…, or detach the child: pf file edit <child> --parent ""` (with the edge clause too only when an edge is also unfinished) | Nothing was submitted or kept queued. Tell the user which blocker or child it waits for and its status; submit again once it is done, or — only if the owner says the dependency is wrong — `pf file dep rm <blocker> <id>` for an edge, or — only if the owner says the child no longer belongs to it — `pf file edit <child> --parent ""` for a child, then submit. If you promised the owner to submit again once it is done, how you learn the blocker is done is SKILL.md's follow-up rule (`Rules for you`, rule 4) — a monitor may run `pf submit` only with the owner's prior approval for that exact action. |
| `CORE-4xx` (other) | aihub refused the claim for another reason, e.g. `NOT_CLAIMABLE` / `ALREADY_HELD` (exit 1; `<slug> was not submitted — aihub refused the claim; nothing stays queued: <aihub's detail>`) | Nothing was submitted or kept queued; relay aihub's reason. Another session holding it: see the recovery section below. |
| `CORE-403` `PROJECT_DEACTIVATED` | aihub refused the claim: the work item's project is deactivated (read-only on the server) | Nothing was submitted or kept queued; the refusal names the project and the restore command (Settings › AIHub › Projects, a maintainer or an admin). Restore first, then submit again. |
| `DAEMON-400` | Malformed request body | Fix the invocation. |
| `DAEMON-400` `the working directory … is a workspace of N Cells …` | In a shared directory (one directory several Cells map, each with its own projects), the argument is a `wi_…` id (it names no project) or a slug whose project picks none of those Cells — local refusal, exit 1, nothing sent | Nothing was submitted. Name the work item as `<project>#<seq>`; `--profile` only when the owner names the Cell — if the owner did not say which project or Cell, ask, never pick one yourself. |
| `DAEMON-412` | The work item's project is not in the `[workspace]` mapping of this machine (refused before any capsule or claim state exists) | Add the project to a `[workspace."<path>"]` section; `pf doctor` checks the mapping. |
| `DAEMON-403` (`--adopt-capsule`) | Run inside a workflow step or a task | Adopting a chain is the owner's move: run it from the owner's session. |
| `DAEMON-409` `ADOPT_NOT_IN_PREPARATION` / `ADOPT_LANE_MISMATCH` / `ADOPT_LANE_UNFIT` (`--adopt-capsule`) | The ticket is not an unclaimed registration ticket in preparation; it is bound to another lane than the chain's; or this machine's lane cannot continue the chain (exit 1, nothing changed). `ADOPT_LANE_MISMATCH` at the claim instead: re-bound since the staging — the ticket ends parked, nothing published | See "Adopting an exported capsule chain": keep it a registration ticket; never re-bind the lane to force it. |
| `DAEMON-409` `ADOPT_CHAIN_NOT_EMPTY` (`--adopt-capsule`) | At the claim: the ticket's AIHub chain holds other history (the ticket ends parked; nothing overwritten) | Tell the owner; `pf cancel <id>` and adopt into a new registration ticket. |
| `DAEMON-516` | (surfaces as a `submit_rejected` event) re-claim clone refusal: the capsule clone failed for a work item with published progress, so a local init that would restart at step 1 is refused | Fix aihub reachability / credentials, then `pf answer <id>`. |
| `dial unix …` | The station is not answering on this machine | Nothing was submitted — tell the owner to start the station (the host's service manager runs it) (or check `--socket` / `PF_DAEMON_SOCKET`). |

## Adopting an exported capsule chain (`--adopt-capsule`)

The v0.2 → v0.3 import (built-in AIHub mode) brings an unfinished work item's
capsule chain as a bundle (`capsules/<slug>/chain.bundle` under the import
directory; its `RESUME.md` names it). It continues as a NEW registration ticket:

```
pf submit <new-id> --adopt-capsule <path>/chain.bundle
```

- `<new-id>` was filed with `pf file create` and **no** `--bundle` (a
  registration ticket nothing can claim with an empty chain), is in
  preparation (`draft`, `needs_owner` or `ready`) and was never claimed. The command binds it to the chain's lane itself, with
  your own key, and submits it; the claim grafts the chain in and the work
  item continues at the step where it stopped — finished steps are not run
  again, the task repos come back on their last commit with the uncommitted
  work on top.
- The acceptance and analysis checks do not apply. Ask the owner before
  running it like any submit (placement precheck above); run it only from
  the owner's session, never from a step (refused `DAEMON-403`).
- Success adds one line before the usual answer, exactly
  `adopted capsule <head12> of <source_work_item> into <slug>: lane <lane>, resumes at step <current_step>[, done: <steps>][, task repos: <repos>][, uncommitted work: <repos>]` (each bracketed part only when non-empty;
  `resumes at the first step` when the chain carries no execution record).
  Relay it with the placement line. `--json` adds an `adopt` object (`lane`,
  `head`, `current_step`, `steps_done`, `task_refs`, `wip_refs`,
  `lane_bound`, …).
- `DAEMON-409` `ADOPT_LANE_UNFIT` (the installed lane cannot continue the
  chain: missing, a recorded step it lacks, another workflow contract) or
  `DAEMON-400` (not a capsule bundle): nothing changed — keep the ticket a
  registration ticket and tell the owner it cannot resume here; the import's
  reference markdown stays its record.
- `DAEMON-409` `ADOPT_LANE_MISMATCH` at the claim: the ticket was re-bound to
  another lane after the staging; the ticket is parked and nothing reached
  AIHub — tell the owner; never re-bind a ticket you adopt into.
- `DAEMON-409` `ADOPT_CHAIN_NOT_EMPTY` at the claim: the ticket's AIHub chain
  already has other history; it is never overwritten and the ticket is
  parked — tell the owner; the way out is `pf cancel <new-id>` and adopting
  into another new registration ticket.
- A ticket canceled before any claim took its chain leaves the staged copy
  in the daemon's data dir; `pf doctor --prune-capsules` removes it once the
  ticket is terminal past the retention (the doctor's `capsule retention` row).
- On a team AIHub another machine's butler can claim the ticket once its
  lane is bound — in the moment before this command's claim, and for as long
  as that claim waits on the queue (the answer `queued: …`, no free slot):
  the ticket then sits at AIHub `ready` and bound. That machine starts it from
  step 1, and this machine's claim later refuses `ADOPT_CHAIN_NOT_EMPTY`. The
  built-in AIHub has no other machine. Confirm with the team first when the
  AIHub is shared.

## Working a ticket in this session (`--session`)

Only when the owner says to work this ticket in the session (「在会话里做这张票」,
"do this one here in the session") — never on your own judgement, and never
as a way around a lane's gates: by default a ticket is submitted and a lane
runs it.

```
pf submit <id> --session
```

The same acceptance and analysis checks run first. The local station moves a
ticket in preparation to ready and claims it for the session: it is running,
its current step reads `session`, and no lane runs it (no capsule). Then:

- do the work in the session's own working copy of the repo — never under
  `.repo/` (that is the reading copy, rule 8);
- record what you chose, doubted or noticed with `pf step note --wi <id>
  --kind <decision|question|notice|out-of-scope|risk> --title "<one line>"
  [<reason>]` (the same kinds as a step's); `pf step note list --wi <id>`
  shows them;
- name the ticket as `<project>#<seq>` in the landing commit's message, so
  the landing counts as this ticket's and not as an unticketed one;
- close it with `pf wrap <id>` (`verbs/wrap.md`): wrapping, the notes marked,
  done. `pf pause <id>` / `pf answer <id>` keep the claim; there is no `--fail`
  — to abandon it, `pf pause` then `pf cancel`.

Refusals: `DAEMON-409` when this station already runs or queued the ticket
as a lane run; AIHub's own refusal (`CORE-409`, not ready or already held)
passes through with the next move; `DAEMON-403` from a step.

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
