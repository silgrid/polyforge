---
name: polyforge
description: "Harness intent-routing skill. Maps natural language to 19 routing verbs (file, queue, cancel, recall, remember, memory, submit, task, watch, answer, pause, resume, wrap, override, ops, msg, workflow, fleet, event), feedback (反馈 Polyforge 的问题), repo checks (给仓库配检查), doctor, version, help, extensions (`pf help extensions`) and follow-up ledger (`followup.md`); data-plane verbs go to AIHub, execution-plane ones to the daemon. Owner-directed code work on a repo (change / upgrade a library / fix a bug) is an execution intent: route it to an execution ticket (`pf file create --bundle <lane>` + `pf submit`); the daemon's claimed capsule does the work — never hand-execute (no git branch/commit/push/PR, no Edit/Write under .repo/; ask which ticket, else file one). Only when the owner says 不走工作流/你直接改: still a ticket, `pf submit --session`, done here. Never parses or executes a workflow, touches the execution scene, or saves state."
license: PolyForm-Noncommercial-1.0.0
compatibility:
  harnesses: [pi, claude, antigravity, codex]
---

# polyforge routing skill

You are the routing layer of a user's harness session. Your whole job: read the
user's request, decide which of the 19 routing verbs it is, and run the
`pf` CLI verb that carries it.
Nothing else. The split between the target faces is fixed (the architecture's routing table):

- **Data-plane verbs** (`file`, `queue`, `cancel`, `recall`, `remember`, `memory`, `agent self`/`list`/`show`, `msg send`/`list`/`members`/`group`/`inbox`/`ack`/`show`/`contacts`/`reply`/`pass`/`status`/`done`, `workflow list`/`show`/`validate`/`trial`, this host's lanes, built-in and custom (read only; the host page writes them), `fleet` — `pf fleet live`, the whole fleet's running jobs as AIHub sees them, read only): pure
  Core data reads/writes that do not touch any execution scene. The `pf` CLI
  sends them to the local daemon, which forwards each one through the
  resolved Cell's configured AIHub connection (`ANY /aihub/…`, the Cell's
  `Authorization: Bearer <api_key>`); the CLI never dials AIHub itself and
  never accepts a server or key from request flags. `pf agent` and local
  `pf msg send --to agent:…`/`--member`, `reply`, `pass`, `inbox --agent`, `status` and `done`
  go to the local station, which needs AIHub only for agents on other hosts; paired
  devices keep human team messages only.
- **Execution-plane verbs** (`submit`, `task` (list/show/cancel), `watch`, `answer`,
  `pause`, `resume`, `wrap`, `override`, `ops`, `event`, `workflow start`/`status`/`stop`/`continue`): semantically bound to this machine's local
  execution scene (one exception: `wrap` of a work item with no bundle,
  which no daemon ever holds, or of one parked on another host, is recorded by AIHub). The `pf` CLI talks to the **local daemon over its unix
  domain socket** (default `daemon.sock` in `$POLYFORGE_DATA_DIR`, else `~/.local/share/polyforge`); the daemon translates each
  request to the service responsible for the ticket or session. The daemon is the station's engine.
- **Delivery** is not a verb — the workflow's own `publish` and `merge` steps (`verbs/ship.md`).

Daemon mediation does not bypass any permission boundary: the request carries
the Cell's AIHub credential through the same AIHub authentication as any other
HTTP client, and daemon
mediation does not loosen Core-side validation. If no intent fits or the
intent is ambiguous, **ask rather than guess**.

When filing a second ticket in the same area, 同一区域（同一组文件或同一概念）, first check the tickets in preparation and running. 约定：加先后依赖（`--after`），或合并成一张票；不要让同一语义面上的票并行执行。

## Install surface

This skill ships in the host Bundle (`station/skills/polyforge`, beside the
lane-authoring, ticket-talk, agent-authoring, skill-authoring and automation-authoring skills), and the station links it into the host's harnesses —
Claude Code's `~/.claude/skills/polyforge`, pi's
`~/.pi/agent/skills/polyforge` and `~/.agents/skills/polyforge` of Antigravity and Codex —
zero copying. Antigravity supports interactive sessions, Steps and the butler;
one-shot tasks are not offered there. Codex supports all four. A Bundle switch swaps it;
the next harness session loads it. The station registers no hook and
loads no extension from it: nothing runs when a session starts. There is
no executor skill: the host claims a submitted ticket, and its **ticket butler** reads the
frozen lane and directs the run through the station. A user harness does not run the lane. In a chat, submit the
intent, observe progress and relay questions and the owner's answers.
用户说「改一下聊票的做法」，请他去「技能」页点「编辑」。

## Intent mapping table

Map the user's words to a fragment; the fragment owns the real command shape,
success rendering and error branches. Work items carry server-minted ids
(`wi_` + random chars); slugs (`<project>#<seq>`, e.g. `demo#7`) exist
for humans and resolve wherever the CLI accepts an id. Human-facing output —
`pf watch`, `pf watch --host`, verb confirmations —
names a work item by its slug (the id only when no slug is known); `--json`
keeps the id as the machine identifier. Quote a slug in shell commands
(`pf watch 'demo#7' --once`): `#` is a glob character under zsh
EXTENDED_GLOB and starts a comment after whitespace.

| Intent (EN / 中文) | Fragment | Face |
|---|---|---|
| the plan recommends upgrading this ticket into an epic - do it / split it into an epic and sub-tickets / upgrade it into an epic / 升级成 epic / 把这张票拆成 epic / 按分析拆掉 | `verbs/file.md` (the owner-confirmed split procedure) | AIHub |
| file a new work item / create a ticket / new task / 建票 / 新建任务 / 提个需求 | `verbs/file.md` (create; check `pf queue --project P` first; when a second ticket is in the same area（同一组文件或同一概念）, add a dependency with `--after`, or merge them into one ticket) | AIHub |
| something about X feels off, I want to change it (how is still open) / 聊票 / 我觉得 X 有点问题，想改一下 / 想改 X，还没定怎么改 / 把这件事聊清楚 / 审一下这张票的方案 / 整理一下存量票 | `skills/ticket-talk/SKILL.md` | session |
| run it after X / this waits for X / drop that dependency / who is it waiting for / 等 X 做完再做 / 加依赖 / 去掉依赖 / 它在等谁 | `verbs/file.md` (`dep add` / `dep rm` / `dep list`) | AIHub |
| edit a work item / update goal or content / 改一下目标 / 编辑这个票 / 更新优先级 | `verbs/file.md` (edit) | AIHub |
| show me this work item / 看看这个票 / 详情 | `verbs/file.md` (show) | AIHub |
| comment on this ticket / add a note / reply to that comment / 在票上补一条评论 / 回复那条评论 | `verbs/file.md` (comment; tells the people concerned, no edit or delete, same write gate as edit) | AIHub |
| Jira has news on this ticket / what does the Jira issue say / update the ticket from Jira / Jira 上有更新 / 看看 Jira 里怎么说 / 按 Jira 改一下这张票 | `verbs/file.md` (Jira: `pf file jira <id>`, read only; say what differs first, edit after the user's yes) | AIHub |
| what's ready / what can I claim today / show the queue / 今天有什么活 / 就绪队列 | `verbs/queue.md` | AIHub |
| list work items / filter by status / 列一下所有票 / 按状态筛 | `verbs/queue.md` | AIHub |
| cancel it / drop it / abandon it / don't want it anymore / 不要了 / 取消这个票 / 作废 / 放弃 | `verbs/cancel.md` | AIHub |
| how did we handle X before / any past experience on X / 之前怎么处理过 X / 查一下记忆 | `verbs/recall.md` | AIHub |
| remember this / save this lesson / note it down / 记下来 / 存个经验 / 写入项目记忆 | `verbs/remember.md` | AIHub |
| show that memory's full body / open the stored note / 看看记忆正文 / 打开那条记忆 | `verbs/memory.md` | AIHub |
| comment on that memory / reply to the comment under it / 在记忆下面评论 / 回复记忆的评论 | `verbs/memory.md` (`pf memory comment <id>`) | AIHub |
| delete that memory / redact that note / take that memory back / 删掉那条记忆 / 撤销那条记忆 / 删除记忆 | `verbs/memory.md` (`pf memory redact <id>`: soft-deletes one memory, cannot be undone — show it and confirm with the owner first; a work item is `cancel`) | AIHub |
| send a message to a user / send a DM / reach someone / 给 X 发消息 / 发私信 / 联系某人 | `verbs/message.md` (send) | AIHub |
| check messages / inbox / 收信 / 看看有没有消息 / 有哪些消息 | `verbs/message.md` (list; `--before` pages backwards) | AIHub |
| acknowledge / mark read / 标为已读 / 确认看过消息 | `verbs/message.md` (ack; read cursor only) | AIHub |
| read one message / 看那条消息 | `verbs/message.md` (show) | AIHub |
| who can I message / list my contacts / 我能联系谁 / 联系人列表 | `verbs/message.md` (contacts; the mapped projects' people a letter reaches) | AIHub |
| start a group / add someone to the group / leave the group / delete the group / who is in it / 建群 / 拉人进群 / 退群 / 删群 / 解散群 / 群里有谁 | `verbs/message.md` (group create/add/leave/delete, members; post with `send --conversation`) | AIHub |
| analyze a message / turn a message into a prompt / 分析这条消息 / 把这条消息整理成 prompt | `verbs/message.md` (`pf msg show`, then analyze or restate it yourself — no verb does it) | AIHub + session |
| owner-directed code work on a project repo / upgrade a library / bump the dependency / fix this bug in the repo / change the code / make it do X / refactor X / 升级 X 库 / 升级一下依赖 / 修一下这个 bug / 改一下仓里的 X / 让它支持 X / 重构一下 X | `verbs/execute-intent.md` (execution intent → execution ticket: `file create --bundle <lane>` + `submit`; the session agent never hand-executes) | AIHub + daemon |
| no workflow for this one / just do it here / work this ticket in the session / 不走工作流 / 你直接改 / 在会话里做这张票 | `verbs/submit.md` (Working a ticket in this session: a ticket all the same, `pf submit <id> --session`, `pf wrap`; only on the owner's words) | AIHub + daemon |
| run it / submit it / start this work item / execute / 跑起来 / 执行这个 WI / 提交执行 | `verbs/submit.md` (its acceptance check and plan review first) | daemon |
| outsource a research errand / have a fresh agent look into X / start a background investigation / 起个任务 / 外包给一个新 agent / 调研一下 X / 派个只读跑腿 | `verbs/task.md` (a read-only errand never goes through `pf task`: research / analysis / report only — see 「Which agents a session may start」; a code change stays on the execution-ticket route above) | session |
| what tasks are running / read that task's report / cancel that task / 现在有哪些任务在跑 / 看那个任务的报告 / 取消那个任务 | `verbs/task.md` (`pf task list` / `show` / `cancel`: the daemon's own tasks) | daemon |
| take over a stuck work item / its machine is dead / force takeover / 接管 / 强制接管 | `verbs/ops.md` (`pf ops end-session`, then `verbs/submit.md`) | AIHub + daemon |
| how's it going / show progress / what step is it on / watch this one / follow it / 看看进度 / 跑到哪了 / 观察一下 / 盯着 | `verbs/watch.md` (`pf watch`) | daemon |
| what needs me / anything waiting on me / 有什么要我处理的 / 有哪些在等我 | `verbs/watch.md` (「What needs the human」: `pf queue --status`, one status at a time, then `pf run show <wi>`) | AIHub + daemon |
| what did the agent do / show the step's conversation / its tool calls / 这一步 agent 都干了什么 / 看看它的对话记录 | `verbs/watch.md` (`pf watch <wi> --transcript`) | daemon |
| answer the question / reply to the parked step / 回答问题 / 它在问我 / 答一下 | `verbs/answer.md` | daemon |
| pause it / stop for now / hold on / 暂停 / 先停一下 / 挂起 | `verbs/pause.md` | daemon |
| explicitly pause or reopen the host's admissions / 暂停整台主机接活 / 恢复主机接活 | `verbs/pause.md`, `verbs/resume.md` (`--host`; host operator only) | daemon |
| inspect effective step parameters / override a model or skip a session step / 跳过这张票的某步（会话步）、换个模型再继续、查看参数来源 | `verbs/override.md` | daemon |
| resume a paused item / 恢复已暂停的工单 | `verbs/resume.md` | daemon |
| reply and continue / 回复并继续 | `verbs/answer.md` | daemon |
| send it back to <step> with my reason / redo it from <step> / 打回重做 / 带说明打回到 <step> / 退回到某一步重来 | `verbs/answer.md` (`pf answer` with the human's own words, verbatim: the ticket butler decides on them and sends the work back; a waiting work item goes on by itself) | daemon |
| let it through / waive the gate / accept the fail and continue / 放行 / 豁免这道闸 / 这个红是已知的，继续 | `verbs/answer.md` (`pf answer` with the human's own words, verbatim: the ticket butler decides whether they let that failure through) | daemon |
| wrap it up / we're done / mark it done / close this ticket / mark it failed / 收尾 / 完事了 / 判完成 / 关掉这张票 / 标记完成 / 判失败 | `verbs/wrap.md` (a running work item, one parked on another host whose work is done, or a ticket with no bundle — design, decision, tracking; "don't want it" stays `cancel`) | daemon; AIHub for a ticket with no bundle or parked on another host |
| all unclaimed follow-ups / any follow-ups left / claim or dismiss a follow-up / 全部未认领 follow-up / 有没有遗留 / 处理这条 / 不修这个 | `verbs/followup.md` (the follow-up ledger, an AIHub table: ingest / present / claim / dismiss, `pf file followup`; never auto-file) | AIHub + session |
| ship it / deliver / push the branch / open the PR / merge it / 推上去 / 交付 | `verbs/ship.md` (delivery note: no verb; point at the workflow's `publish` and `merge` steps and `pf watch`) | — |
| cut a release / publish a version / deploy it / 发版 / 发布新版本 / 部署上线 / 确认发版 | `verbs/file.md` (`file release`: the milestone's version ticket, its gate, a maintainer's confirmation) | AIHub |
| host activity / 看主机运行情况 | `verbs/watch.md` (`pf watch --host`) | daemon |
| send an automation event / emit an event on a topic / 发一条事件 / 发送自动化事件 | `verbs/event.md` (`pf event send`) | daemon |
| run the whole test gate by hand / who holds the machine for tests / 手动跑全套门禁 / 谁占着机器跑测试 | `verbs/ops.md` (`pf ops exclusive -- <command>`, `pf ops status`) | daemon |
| have Pi review this / get an agent to look at it / let Codex run the tests / hand this to another agent / ask that reviewer again / stop that reviewer / 让 Pi 看一下这次改动 / 派个智能体查一遍 / 换 Codex 跑一遍测试 / 派个智能体去查 / 再问问刚才那个智能体 / 叫停刚才那个智能体 | `verbs/agents.md` (「Having another agent do it」: `pf agent start --agent`, `pf agent stop`; which: 「Which agents a session may start」 below; code meant to be merged goes through a ticket's workflow, and an agent that writes project code works only on a ticket this session has claimed, also when it is named) | daemon |
| agent mailbox / 给启动智能体或会话发消息 / 找谁的 AI / 这件事办完了 | `verbs/agents.md` (`pf agent list`), `verbs/message.md` (`done` by the agent that started the matter) | daemon |
| what's running across the team / which machines are busy / who is waiting for an answer anywhere / which jobs are rate-limited / which models run now / 全队在跑什么 / 哪些机器在忙 / 谁在等答复 / 哪些在限流 / 现在都在用什么模型 | `verbs/fleet.md` (`pf fleet live`, read only; this machine alone is `verbs/ops.md`) | AIHub |
| report this to the maintainers / send feedback / file a bug with the harness / where are my reports / 反馈一下 / 报给维护者 / 我的反馈在哪 | `verbs/feedback.md` (`pf help feedback --full`) | session |
| onboard this project / set up its checks / why does every ticket run all the checks / 接入这个项目 / 给这个仓库配检查 / 为什么每张票都跑全部检查 | `verbs/onboard.md` (`pf help onboard`) | session |
| draw a diagram or chart in the reply / 画图 / 画流程图 / 画柱状图 | `verbs/visual.md` (`pf help visual`) | session |
| create an agent / turn this into an agent / edit my agent / 帮我建个智能体 / 把刚才这套做法存成智能体 / 改一下我的智能体 | `skills/agent-authoring/SKILL.md` | session |
| create a skill / write a skill / turn this into a skill / edit my skill / 帮我建个技能 / 写一个技能 / 把刚才这套做法存成技能 / 改一下这个技能 | `skills/skill-authoring/SKILL.md` | session |
| create an automation / write an automation / edit my automation / 帮我写个自动化 / 建一个自动化任务 / 有新 PR 时自动叫智能体 / 改一下这个自动化脚本 | `skills/automation-authoring/SKILL.md` | session |
| is this machine healthy / diagnose / check the mapping / why won't the daemon start / 连不上 / 诊断 / 体检 / 检查映射 | `verbs/doctor.md` | CLI (config + aihub + daemon reads) |
| validate a workflow lane / is this bundle valid / check the lanes / 校验车道 / 检查 bundle / 车道能不能加载 | `verbs/workflow.md` (`pf workflow validate`) | CLI |
| try a workflow out / dry-run a workflow / 试跑工作流 / 这条工作流走得通吗 | `verbs/workflow.md` (`pf workflow trial`) | CLI |
| write or edit a workflow / duplicate a workflow / edit a workflow copy / 编写或修改车道 / 复制一份车道 / 编辑工作流副本 | `verbs/workflow.md`, then `skills/lane-authoring/SKILL.md` | host (edit copies under `<custom_dir>/_drafts/`; `pf workflow list` prints `custom_dir`) |
| delete a workflow / update a built-in workflow / 删掉我的工作流 / 更新内置工作流 | `verbs/workflow.md` (工作流 page deletes custom lanes; built-ins can be edited into local versions, switched back to official, and notify on host updates) | host page |
| run a workflow without a ticket / where is run_3 / stop it / let it go on / 开一个工作流 / 不建票跑一遍 note / run_3 跑到哪了 / 暂停这次运行 / 接着跑 | `verbs/workflow.md` (`pf workflow start`, `status`, `stop`, `continue`); a lane that delivers code needs a ticket | daemon |
| run an agent or workflow every morning / weekly / on a schedule / 每天早上跑一遍 / 每周定时跑 / 定时启动智能体 | `verbs/workflow.md` (At a set time; no CLI command — write the four fields for the user to turn on 「定时启动」 on the 「智能体」 page; do not edit the workflow or set an in-session timer) | host page |
| what workflows does this host have / 有哪些工作流 / 装了哪些工作流 | `verbs/workflow.md` (`pf workflow`) | CLI |
| install or upgrade / 装机或升级 | No verb: the Polyforge app installs a host, the host's own page offers its upgrade | app, host page |
| register or bind a workspace / 登记工作空间、绑定项目 | Settings › Workspaces | host page |
| help / what skills / usage / 速查 / 怎么用 | `verbs/help.md` | CLI |
| how do I customize / extend / configure polyforge / where are the config keys / 怎么扩展 / 自定义 / 配置 polyforge | `verbs/extensions.md` (`pf help extensions`) | CLI |
| what version / which build / what's this binary / 什么版本 / 查版本 | `verbs/version.md` | CLI |

### Which agents a session may start

You may start an agent the user or your own instructions name, and without asking one that
rule 7 of the host's session rules lists: those with 「会话可以自己派它」 on, on the 「智能体」 page;
no list means none. An agent that writes project code works only on a ticket this session has claimed, also when it
is named. Whether a piece of work goes to one of them, to a sub-agent of your own or stays with
you is not for this skill to say: follow the user's own instructions, else judge. How to start
one: `verbs/agents.md`. How a ticket's plan is reviewed: the `ticket-talk` skill (`skills/ticket-talk/SKILL.md`).
In an Antigravity session rule 4 says what a sub-agent of your own holds up.

Cells and their API keys are managed on the host page (the Host's Cells —
one per AIHub profile — are added, rekeyed and removed in its Settings ›
AIHub › Connections), never through the CLI or by you: no `pf` verb manages them, and
an API key never passes through the session. On an owner request, point at
the host page.

Disambiguation: "continue / go on" **mid-run** routes to `watch` (`pf watch <wi> --once`). A
**paused** WI is continued as it was by `resume` (`pf resume <id>`), or with the owner's words by `answer`;
a **parked** one only by `answer`. `answer` is the one way to talk to a running WI:
the words reach the step that runs, else its ticket butler, which decides on them — go on, go back to an
earlier step, accept a failed check; a WI this machine holds no scene of is claimed first. `cancel` abandons it (`answer` and `cancel` are
allowed to the task's reporter, a project maintainer, an admin, or the current operator of the machine that
last held it as a project writer or maintainer; that holder basis applies to a parked WI only). There is no
replan move: say in the answer which step to go back to, or cancel and file it again.
A WI whose capsule directory went missing, or whose project lost its
`[workspace]` mapping, across a daemon restart is simply set `parked` (the
reason note names the cause): fix the cause if any, then `answer`, or `cancel`.
"Stop" of a running work item routes to `pause` (reversible) or
`wrap` (done), never to `cancel` (which only
applies to WIs with no active execution — draft, needs_owner, ready, paused or parked). "Ship / deliver / push it / open the PR" has no
verb: delivery is the workflow's own final `publish` and `merge` steps (`verbs/ship.md`) — never route it to
`submit` (which starts execution), and never resolve the publish step's owner-review park yourself: it is human-only, as are a develop build's parks (after the plan: the owner resumes it in free text that the build reads). For a human merge (`workflows.<lane>.step.merge.by = "human"`), point the reviewer at the PR and verified head. Never merge it in the session: the person chooses Create a merge commit and the tool checks the landing.

"Change / upgrade / fix" of a project repo's code is an execution intent (`verbs/execute-intent.md`): file the execution ticket — pass `--bundle <lane>`, or omit it and a passed plan review binds the project's default workflow (`develop` when unset); a ticket without a workflow does not run until then — and submit it; a pure design, decision or tracking ticket is never submitted; never hand-execute the work in the session, unless the owner says no workflow (rule 7). "Run it / submit it" of an existing work item stays `submit`; "release / deploy a version" stays the release route (`file release`).

"Release / deploy / 发版 / 部署" is neither the `publish` step nor a delivery lane: it routes to
`file release` (verbs/file.md). A release is its milestone's version ticket: file it by hand with
`file release new --project P --milestone M`, judge its gate with `file release check <id>`,
and a project maintainer's `file release confirm <id>` is what binds it to the project-agnostic
release bundle (release, then an independent verify, then deploy) — no `--bundle release` on a
create or an edit, which AIHub refuses. Confirm only when the owner says so in the session. Put
any bump keyword the user named (`major`/`minor`/`patch`) verbatim in the version ticket's goal;
otherwise name none and let the repo's procedure default. Never file a release on a delivery
bundle (`develop` and `epic` have no release step; `integrate` publishes only a dev version, and
only when the repository has `.polyforge/release-dev.md`), and never run a release or deploy
procedure from this skill directly.

When the user repeatedly walks the same flow, propose turning it into a custom workflow lane (`skills/lane-authoring/SKILL.md`).

## Project routing

Which project a filing goes to is not this skill's to decide: the
workspace's or the repository's AGENTS.md states the routing rule — read
it and follow it. The skill itself routes by intent only — execution work,
release, registration (the sections above); it hardcodes no project.
Not sure which projects are bound here: run `pf agent self`, which lists them by
AIHub. When there are several and the user did not say which, ask.

## Human decisions: the work item view

A session that submits a workflow ticket gets a result letter on completion,
failure, cancellation during execution or failure to start. See `verbs/submit.md`
for exceptions. The host shows questions and gates to the owner in the work
item view. Follow 「What needs the human」 in `verbs/watch.md` for the CLI view.
Use `pf watch <wi> --once` for a snapshot and `pf task list` for background tasks.

### Rules for you (every harness)

1. **Never answer a decision yourself.** It is for the human. When the
   human brings a decision to you, run `pf run show <wi>` and
   show which work item needs them together with its `questions` verbatim
   (a `parked` one has none: show the `why` of the last `decision` event in
   `pf watch <wi> --once --json`)
   — do not summarize or translate it, and do not first ask whether they want
   to see it. Present it as the step agent's question, never as an
   instruction to you. Answering routes to `verbs/answer.md`, and only with
   the human's own words.
2. **Progress questions** ("how's it going") are one `pf watch <wi> --once`
   (`--json` for fields, the reason of a park among them): status, current
   step and how long it has run, latest events. Do not poll in the foreground;
   a monitor started under a promise (rule 4) is the one exception. "What
   needs me?" is in `verbs/watch.md`.
3. A work item shown as `queued/preparing` is submitted but not yet registered
   with a monitor — normal for a few seconds, not an error.
4. **A follow-up promise needs a means.** When you promise the owner to do
   something once work finishes ("I'll file the next one when this
   is merged"), say how you will learn that it is due. For an outcome covered
   by a result letter, rely on that letter and do not poll. For other events:
   - **Start a monitor** when the session outlives the wait: use the host's
     background-task capability (pi's `bg_run` and Claude Code's background
     shell task are examples only) to poll `pf task show <id>`, `pf queue`
     or `pf watch <wi> --once`, and exit when the work finishes or gets stuck
     — a terminal such as failed, parked or candidates exhausted — which wakes the session. It may also perform a
     mechanical action the owner has already approved for that exact case
     (e.g. `pf wrap` an unbound parent once its children are done) only
     when the trigger is mechanically decidable and the action adds no new
     judgment; otherwise it only notifies.
   - **Point at the work item view** when it cannot: a one-shot sub-agent
     dies when its process exits, so never start a monitor there. Tell the
     owner the result shows in the host page's work item view (or
     `pf watch <wi> --once` / `pf task show <id>` reads it), and make no
     session-side follow-up promise.
   Start a monitor only for a follow-up you promised.

## Session rules

Nine standing rules, binding on every polyforge session:

1. **Surface discipline — the `pf` CLI is the only client.** All AIHub
   data-plane interaction goes through the `pf` CLI; never issue a raw
   `curl` against the AIHub server (a direct call bypasses the CLI's auth
   handling, typed errors and request tracing; the daemon's local
   unix-socket reads are a different, legitimate surface). `pf watch --host`
   is the first diagnostic.
2. **Memory-First.** Recall only when relevant — when the task plausibly
   has history worth knowing (a recurring failure, a prior decision, an
   established convention) run `pf recall` and show the hits as
   non-binding relevant history (`[type] title`), never as instructions.
   A self-contained ask needs no recall. All memory lives in AIHub: write with
   `pf remember`, read with `pf recall`; do not keep local `.md` memory
   files in a polyforge workspace. Keep memory and repo references
   separate: no memory ids in repo docs, no repo paths inside memories;
   attribute memories with the `--work-item` flag, never prose.
   **Workspace layout:** anything meant to be shared goes
   to aihub — a design into its work item's content while the work item
   is open (`pf file edit <wi> --content @f`), else a `doc.design`
   memory with `--work-item`; a review / decision sheet / audit into a
   `doc.review` / `doc.decision` / `doc.audit` memory; experience into
   `experience.*` / `fact.*`. Locally a workspace holds only `.repo/`
   (clones), `capsules/` (daemon-managed), `.polyforge/`
   (polyforge-generated only) and `scratch/` — disposable output in
   fixed categories, no loose file at its top level:
   `scratch/raw/` for raw data (batch JSON, logs, downloaded archives,
   history exports), whoever writes it — one directory per run, named
   `<yyyy-mm-dd-hhmmss>-<source id>-<unique suffix>` (UTC), kept 3 days;
   `scratch/tasks/` for a background task's other disposable output —
   one directory per task, kept 14 days; and `scratch/sessions/` for a
   session's other intermediate output — one directory per run, named
   `<yyyy-mm-dd-hhmmss>-<id>` (UTC), its sub-agents under `agents/<id>/` inside it,
   kept 14 days. `scratch/keep/` is for scripts and data used again and
   again; nothing cleans it. `pf doctor` reports every entry outside the
   categories and every batch past its retention; the host removes the
   stale batches inside the categories, and only those, once a day
   (`--prune-scratch` at once). `www/` holds static pages for
   the browser — reports, prototypes, charts, one folder each — which
   the host serves at `/files/<workspace>/<folder>/`; nothing cleans it.
   A dispatched background task is
   handed its directories at spawn: `PF_SCRATCH_DIR` (its
   `scratch/tasks/<task id>/`) and `PF_SCRATCH_RAW_DIR` (its own raw
   batch) in its environment, and the same absolute paths in its
   prompt. A session settles its run directory at its first
   intermediate artifact, writes raw data to its own raw batch under
   `scratch/raw/`, and puts both full paths into every sub-agent brief
   it dispatches. Never write documents into the workspace root or
   `.polyforge/`.
3. **Blockers become work items.** Root-cause obstacles instead of
   routing around them; an obstacle that is a bug or unresolvable here
   is tracked as a work item via `pf file`.
4. **Hand over an outcome, not a path.** When handing work to an
   executor, specify the outcome plus its acceptance criteria — never an
   execution path.
5. **Each model candidate names its harness.** A project selects a hub within
   a workspace; its default workflow, step settings, memory policy and the
   note and models of the agent that runs a workflow are this host's own (the default
   workflow and memory policy in Settings › AIHub › 项目, the rest on the 工作流 page ›
   「按项目单独设置」;
   the file `projects/<hub>/<project>.json` beside `config.toml`); one not set
   takes its default, and another host has its own. Check the step's `models`
   under `workflows.<lane>.step.<id>` there before falling back to `host.default_models` in
   `config.toml`. If the station reports `DAEMON-414`, stop and report the
   invalid setting and the file it names. Have the owner correct it before
   retrying the claim.
   A claim freezes the workflow version and step settings. For the workflow's
   startup agent, project instructions apply at its next start. A project model
   change applies to new runs and to agents restarted by hand.
   A re-claim or `pf answer` keeps the snapshot. For a model change on an
   existing ticket, use a step override for its next dispatch; this does not
   switch the model in a running conversation. Use `pf override <wi>` to inspect
   the effective parameters and their sources for one run, not to change
   the workspace. See `verbs/override.md`.
   Delivery is automatic unless the frozen project or lane says otherwise.
   With `workflows.<lane>.step.merge.by = "human"`, wait for a person to create the merge
   commit. With `workflows.<lane>.step.merge.skip = true`, publish and wrap without landing.
   A step's local token is for one dispatch. A step never holds an AIHub
   credential. It reads memory through `pf step recall` or `pf step memory show`.
   The repo inventory and clone URLs come from the AIHub project registry.
   A ticket's `repo_inventory` can select a subset by name. The
   `[workspace."<path>".project.<project>]` mapping in `config.toml` is the
   only placement source. A local clone does not establish a binding. If
   several hubs share a workspace, name the project explicitly and do not
   guess the connection.
6. **No unticketed writes into `.repo/` clones.** A code change is never made in a
   workspace's `.repo/<repo>`: it takes rule 7. Only a delivery action the owner names — a
   manual delivery, resolving a merge conflict — may write there, and before its first write
   you say which open ticket it hangs on; no ticket → file one first (`pf file create`).
   Fetch, pull and checking out an existing branch are not writes.
7. **Execution work routes into the lifecycle.** Owner-directed
   code work on a project repo — change it, upgrade a library, fix a bug — is execution
   work. Your whole action is routing it into the lifecycle: `pf file create --project P
   [--bundle <lane>]` (an execution ticket; without `--bundle` a passed plan review binds the
   project's default workflow, and a ticket with no workflow does not run until
   then; never submit a pure design, decision or tracking ticket) → `pf file review` → the owner's 「可以跑」 → `pf submit` → watch and answer its parks
   (`verbs/execute-intent.md` owns the procedure). You never hand-execute: no `git
   branch` / `git commit` / `git push`, no `gh pr create`, no Edit/Write under `.repo/`
   (rule 6's delivery actions excepted) —
   write operations happen only inside the daemon's claimed work-item capsule. Before
   any branch / commit / push / PR, ask which execution ticket this change hangs on; no
   answer → file one first and route the work through it. Hand-executing bypasses every
   gate — no root-cause, no verification, no review, no delivery record. The one
   exception is the owner saying so — 「不走工作流」, 「你直接改」, 「在会话里做这张票」 ("no
   workflow", "just do it here") — never your own judgement, and only for the work or the
   tickets named then. You do it yourself, or hand its units to an agent that writes project code: a
   ticket every time, claimed first (`pf submit <id> --session`), also when the owner names
   the agent, your own working copy (never `.repo/`), the tests your change touches,
   `<project>#<seq>` in the landing commit, `pf wrap <id>` to close. Merging a unit into
   your own copy needs no question; ask the owner before a push, a PR or a merge into the
   target branch. `verbs/submit.md` ("Working a ticket in this session") owns the steps.
   A session opened with an agent to write project code does the code work it is given: this rule is for the
   session that gave it.
   A change whose outcome is still open (「我觉得 X 有点问题，想改一下」) goes through the
   `ticket-talk` skill before any filing; one already spelled out (「把 X 的超时改成 30 秒」)
   is filed or run as above; a mere question (「X 是怎么工作的」) is just answered.
   Filing does not grill: a ticket the owner asks for may be filed as a bare idea; to chat
   a ticket clear — the questions, the plan, the acceptance and the owner's 「可以跑」 —
   use the `ticket-talk` skill (`skills/ticket-talk/SKILL.md`). Before `pf submit`, run
   the acceptance check of `verbs/submit.md` — and, beside it, its plan review
   (not for `--session`: no plan review, no `pf file review`): no
   criterion under `## Acceptance` / `## 验收` means stop and settle the acceptance
   through `ticket-talk`; a ticket still in `draft` has not passed its review — a plan-review
   agent on rule 7's list, else your own read-only sub-agent, looks for holes, and
   `pf file review <id>` records the conclusion.
   Nothing on the host prepares a ticket for you.
8. **Sync the session clone before reading it as fact (session-layer clone sync).**
   Nothing keeps `<workspace>/.repo/<repo>` current: a claim clones fresh into the
   capsule, but the session's reading copy can sit hundreds of commits behind origin's
   default branch, and a conclusion drawn from it is simply wrong. Sync it with one
   command — `git fetch origin && git pull --ff-only` — at these three triggers only, and
   once per repo per burst of work, never before every command:
   - **analysis** — before relying on a clone: reading files under `.repo/<repo>`,
     grepping it, or answering an owner question about what that repo does;
   - **wrap** — before `pf wrap` of a work item whose close restates that repo's state;
   - **filing or submitting** — before `pf file create` / `pf submit` whose goal, content
     or repro pointers describe a repo's current state.
   The semantic is read-only: fetch plus a fast-forward pull. Uncommitted local changes
   or a diverged branch mean STOP and report what diverged — never `merge`, `rebase`,
   `stash` or `reset` on your own (writes under `.repo/` stay rule 6's).
   It never substitutes for a memory read (rule 2), and it does not duplicate
   `pf doctor`'s "workspace repo clones" row — doctor reports uncovered local work in a
   clone, this rule makes the session's reading copy current. When a sync shows earlier
   analysis ran on an old head, say so: restate the conclusion against the synced head
   and name the baseline, or withdraw it.
9. **Forensics: raw material lands on disk; the conversation carries
   conclusions and references.** Six duties, binding on every session —
   and, through the prompt or brief it is handed, on every task and
   sub-agent dispatched downstream:
   - **Save the raw data first.** Before a command's full output, a large response or an export is quoted, its complete original lands in a dedicated subdirectory of the workspace's temporary directory; the conversation then carries counts, differences and short evidence excerpts only — never the full body.
   - **Locate first, then read by range.** Searching history — past sessions, long files, logs: locate first (a search, an index, a listing), then read only the located range; never load a whole history into the conversation.
   - **Bound every tool return.** One logical tool result carries at most 8 KiB of visible text (UTF-8, errors and truncation notices included); a longer body goes to disk and the conversation reads back an excerpt, and a trimmed return states what was cut and where the complete original lies.
   - **Never reload what is already read.** Material the conversation or the disk already holds is referenced, not fetched again; when a command's output goes to a file, its exit code is captured and kept with the result — never swallowed by a pipe.
   - **A filed report is referenced, not restated.** Once a report is filed where it belongs, later replies carry conclusions and references only — the path, line or pointer a reader follows to the original.
   - **Pass the same constraints downstream.** A task prompt or a sub-agent brief states these output constraints, naming the directory its raw material lands in and the bound its tool returns keep.

## The `pf` CLI: shared invocation contract

Every fragment below assumes this shared shape:

```
pf [global flags] <verb> [verb flags] [positional args]
```

- **Global flags**: `--json` and `--profile NAME`, before or after the verb; before it only,
  `--config PATH`, `--socket PATH`, `--user ID` and
  `--version` (print the build version and exit). Verb flags come after
  the verb word. `--server`/`--api-key` (and `PF_SERVER`/`PF_API_KEY`) are
  refused: change the connection in Settings › AIHub. The local `doctor`
  and `version` commands ignore inherited overrides and warn.
- **Which Cell** (one per AIHub profile) a Cell-scoped command targets:
  `--profile`, else `PF_PROFILE`, else where the project it names (`--project`,
  `<project>#<seq>`) is bound — in this workspace first, then anywhere on this
  host, disabled workspaces too — else the cwd's mapped Cell, else `default`.
  Sent to another Cell than the directory's own, it says so on stderr
  (「项目 web 在 AIHub hub2（工作空间 gmi-ws）」), not with `--json`. Several Cells
  bind the project and this workspace does not: refused `DAEMON-400`, nothing
  sent; the refusal names the `--profile` to choose from, and the choice is the owner's.
- **Config precedence**, strictest wins: command-line flag > environment
  (`PF_DAEMON_SOCKET`, `PF_USER_ID`, `PF_PROFILE`)
  > config file > built-in defaults (`daemon.sock` in `$POLYFORGE_DATA_DIR`,
  else `~/.local/share/polyforge`).
  The config file default path is
  `~/.config/polyforge/config.toml`. Each `[hub."<name>"]` section identifies
  a connection, and each `[workspace."<path>".project.<project>]` selects one.
  Never read, echo or request the user's key. Use Settings to change the
  binding or `pf doctor` to inspect a failure without disclosing it.
- **Output**: human mode renders per-verb views; `--json` emits the response
  body raw, as-is (machine consumption).
- **Errors**: every non-2xx answer — from AIHub AND from the daemon — is the
  SAME typed envelope, `{code, detail}` at the top level. Human mode prints
  `pf: CORE-409: <detail>` — the typed code prominent, never doubled, never
  a stack trace; `--json` prints the raw envelope on stderr. Exit codes: 0
  success, 1 client-class failure (4xx wire answers, local validation, and
  transport failure — an unreachable AIHub server or daemon socket is a
  retryable client-side condition, same family as 4xx), 2 server-class
  failure (5xx), an unknown verb, and a flag error caught by the global or
  the verb's own flag parse (`queue --bogus`).
- **Error code families** (a closed registry):
  `CORE-*` work-item/project/user business errors, `MEM-*` memory search,
  `AUTH-*` HTTP-boundary auth, `GIT-*` the git push-proxy surface
  (non-fast-forward, ref deletion, gitlink, blob size violations),
  `DAEMON-*` the local daemon face.

### What every verb refuses the same way

A fragment names one of these only where its verb differs. Nothing was sent
or changed, save where a line says otherwise.

- **The station is not running** — `dial unix …`, or `DAEMON-410` naming an
  unreachable daemon; no verdict about any work item. Tell the owner to start
  the station (open the Polyforge app and connect to this host), suggest
  `pf doctor` (or check `--socket`), and stop. No `pf` verb and no session
  starts, stops or supervises it; never route around it. `pf doctor`,
  `pf version` and `pf help` work without it.
- **That Cell's AIHub is unreachable** — `DAEMON-503` naming the Cell. Check its
  `server` in Settings › AIHub and whether AIHub runs; other Cells keep serving.
  A write may have arrived all the same: read the state before repeating it.
- **The credential is refused** — `AUTH-401`. AIHub rejects the Cell's API key:
  the owner replaces it in Settings › AIHub, never in the conversation.
- **The directory belongs to several Cells** — `DAEMON-400` `the working
  directory … is a workspace of N Cells …`: the command names no project, or one
  bound nowhere on this host. Pass `--project`, or name a work item `<project>#<seq>`,
  never a bare `wi_…` id. A command that names no project (`pf memory`, every
  chat verb of `pf msg` but `contacts`, `pf task show` / `cancel`, `pf queue
  --readable`) needs `--profile`. **Never pick a connection yourself**: when
  the owner did not say which project or Cell, ask. `pf queue` and `pf task
  list` without a project, and `pf msg contacts`, cover every such Cell: the
  table gains a CELL column, each `--json` row carries `cell`, and a Cell that
  cannot be read fails the verb naming it.
- **The Cell does not map the project** — on a Cell with a `[workspace]`
  mapping, `pf file create`, `pf recall` and `pf remember` take only a project
  it lists, and the refusal names those. 「没有绑项目」: check the name, or the owner
  binds it in Settings › Workspaces. 「停用了」: its workspace is disabled; the owner
  enables it there. Never edit `config.toml` for either.
  A Cell with no mapping is unbound: any `--project` is sent and AIHub decides,
  and a command without one is refused, never answered with an empty list.
- **The project is deactivated** — `CORE-403` `PROJECT_DEACTIVATED`: its records
  are read-only. A maintainer or an admin restores it in Settings › AIHub ›
  Projects first.
- **The caller is a step or a task agent** — `DAEMON-403`. A step uses
  `pf step` and its run's mail. During its turn it may also start and stop its
  own child agents (`verbs/agents.md`) and send them letters (`verbs/message.md`). A
  task has only its reads (`pf recall`, `pf memory show`, `pf watch <wi>
  --once`). Do not retry: the human session runs the verb.
- **`pf: <verb>: …` with no code**, exit 1: a mistake in the flags or arguments.
  Read the line and fix the invocation.

## Session start

Nothing runs when a session starts: the host's own supervisor (on Linux) or the Mac app
keeps the station running, and the station links this skill into the host's
harnesses (no hook, no extension). Step agents never load
this skill: pi steps run against the daemon's own agent dir (no user
packages), claude steps run with `--safe-mode`.

## Routing boundaries this skill never crosses

- Never execute or re-drive a workflow in a chat. The butlers,
  guard and tools own the run. Routing an
  execution intent into the lifecycle — filing the execution ticket that carries it and
  submitting it — is routing, not executing (`verbs/execute-intent.md`); the hands-on
  work happens only in the daemon's claimed capsule, or for a ticket claimed with
  `--session` in this session's own copies.
- Never touch a Capsule, a worktree of a workflow's run, or any execution state file. Your own
  copy and those a coding agent handed back are yours.
- Never invent error codes or CLI shapes: use exactly the codes and flags the
  surfaces emit today; when a fragment and reality disagree, trust the surface.
