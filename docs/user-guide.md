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
Pi, Claude Code, Antigravity or Codex. That is the whole starting position, and it is enough: this
guide and its links take you from there to a first filed and submitted work item.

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
The built-in AIHub's Settings › AIHub page (its 连接 tab) ends in its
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
A new machine registers itself with the daemon's first signed heartbeat;
the key's user need not be in a project yet. A refused heartbeat is AUTH-403
(the machine id is another operator's) or AUTH-401 (signature or clock).

In Settings › Workspaces register the directory and map the AIHub and
projects you work in. Without a mapping the station still serves the reads but
cannot run a ticket there. A mapping added later applies without a restart.
One host can serve several AIHubs. Use `pf --profile <name> …` to address
one explicitly. The default workflow and the memory policy are set on each host for
itself, project by project, in the parts of the project page marked 「仅此主机」
(Settings › AIHub › 项目). What a workflow does differently for one project — models,
parameters, human merge, a skipped step — is set on that workflow's page under
[「按项目单独设置」](#a-workflows-start-agent-and-its-own-settings-per-project).
One you do not set takes its default. Business calls such as
`pf queue --project <project>` go through the station. Check the connection
with `pf doctor`.

Upgrading a host is a Bundle update. A host's updates show on Settings ›
Host › This host and on its page's update card, where a remote Linux host
and a Mac local host are updated from a computer or a phone. The dev.28 →
dev.29 steps and the server-side schema story are [upgrade.md](upgrade.md).

## Daily use in your harness

Daily use runs in your harness — Pi, Claude Code, Antigravity or Codex — or the plain
terminal; everything below applies to each. Antigravity is available for
interactive sessions, Steps, the butler and settings; one-shot tasks are not
offered there in this release. (Pi Web, the local web UI for pi this
repository carried until v0.3.0-dev.29, left it in dev.30.)

The primary path is natural language. The install wired the polyforge routing
skill into your harness — Claude Code (`~/.claude/skills`), Pi
(`~/.pi/agent/skills`), Antigravity and Codex (`~/.agents/skills`) — and the skill maps
your words
to the right `pf` verb: file a ticket for X, how is polyforge#140 going, pause
that one. Ask for what you want in plain words; the skill routes, runs the verb,
relays the result, and asks rather than guesses when the intent is ambiguous.

The Work items panel shows status, steps and questions. `pf watch --host`
summarizes this host. `pf watch <id> --once` shows the selected item. A
step can ask for help; the ticket butler sends you the question with its
recommendation and evidence. Answer with your own words. When you delegate
the reply to an agent, have it relay those words, not invent permission.

The terminal verbs are the reference form of the same surface. Every chat
intent has an exact verb underneath (`pf queue`, `pf submit`, `pf watch`,
`pf answer`, and the rest), the skill's fragments own each verb's real shapes,
and `pf help <verb>` prints them. `pf help` lists what this host can do, `pf help
<command> --full` prints the complete usage of one command, and `pf help here`
lists the projects, Harnesses, agents, skills, workflows, automations and topics
this host has now (including user-defined ones; `pf help here <kind> <name>`
shows how to use one). When you already know the verb, the terminal is fine; the
chat path is the main road.

### Codex

- **Install it** with 「初始化 Codex」 in Settings › Harness › Codex, as Claude Code; it takes about
  417 MB, and 0.180.0 is the oldest version that works.
- **Sign in** with 「开始登录」 on the same page, in one of three ways:
  - 「打开链接」, for a personal or a company account: open the link and sign in. The browser then stops at a page
    it cannot open, as it should; copy that page's whole address, paste it into the card and press 「提交」. In a
    browser on the host's own machine the card turns to 「已登录」 by itself.
  - 「设备码」: open the page and enter the code. A company account needs its administrator to turn this on; use
    「打开链接」 when the page sends you to them.
  - 「API key」: a key from platform.openai.com, billed by use.

  A sign-in made in a terminal counts too: it is the 「默认账号」. There is no gateway.
- **Several accounts**: 「添加账号」 adds one with a sign-in and a quota of its own; 「启用」 on its row picks it, by hand
  alone. A turn under way ends on the account it began on, and each session goes on with the new one from its next
  message, in the same conversation. History, settings, `AGENTS.md` and skills are one for all accounts; web sign-ins
  to MCP servers are made, and hooks trusted, once for each. `codex` in a terminal stays on the 「默认账号」.
- **Sessions and ticket butlers use your own `~/.codex`**: its configuration, MCP servers and `AGENTS.md`
  apply. Steps and one-shot tasks share only the sign-in.
- **Commands you allowed in `~/.codex/rules` run without a card**, whatever the session's permission says;
  「don't ask again」 in a terminal writes them there. Delete the line to be asked again. Steps and tasks do not
  read these rules.
- **「按需确认」 asks more often than with Claude Code**: only a command that plainly just looks (`ls`, `cat`, a
  search) runs unasked. What Codex types into a command that is already running is not asked about at all.
- **「极限」 and 「持续」** are two more levels of Effort, for a session and an agent, on the models that have them.
  「极限」 (`ultra`) lets Codex hand parts to sub-agents, up to four at once with itself; 「持续」 (`persistent`) has it
  go on with the next thing after each one, for a day or longer. Both can run for a long time and use up a lot of quota.
  「停止」 works at any time, for the sub-agents too, and a message you send reaches it at once. Steps, ticket butlers and
  the defaults of new sessions stop at 「最高」.
- **「上下文上限」**, under 「默认值」 in Settings › Harness › Codex, is how long a conversation gets before Codex compacts
  it. 「跟随 Codex 默认」 is about 270,000 tokens for GPT-6.3 Astra; 「开到最大」 is the most the model takes in Codex, about
  870,000. It holds for new sessions on this host and for open ones once their Codex starts again; the ring shows the
  limit in use. Steps and ticket butlers do not follow it, and your `~/.codex/config.toml` is not changed. The longer the
  conversation, the more quota it may use.
- **It asks in its reply**, not on a card: answer with a message. The first output of a command shows only once
  the command is done.
- **After a change of its MCP servers open a new session**; there is no `/reload`, and they are set in
  `~/.codex/config.toml`.

## Changing the Harness of a session

You can go on with another Harness in the middle of a session. Under the message box press the name of the one it uses
and pick another; nothing happens until you send the next message, and until then you can pick again. The title, the
permission, the pin and the agent stay, and scrolling back shows one conversation with a line 「从这里起用 Codex」.

- **What goes along** is what you and the Harness said, up to 64 KB. When it is longer, your own messages come first,
  then the latest answers. The changed files, the last command with its result and the path of the full record always
  go along, so it can look up the rest. Output of commands and pictures do not: it reads a file again when it needs it.
- **Changing back** works the same way: the first Harness gets the conversation anew, also what was done in between.
- **Model and Effort** start at the defaults of the new Harness; change them after the first message.
- **While it is answering you cannot change**: stop it first. A session it started and that is still at work holds the
  change up as well.
- **Background commands and scheduled tasks stop.** The page lists them and asks; ask the new Harness to set the
  scheduled ones up again.
- **If the new Harness does not start** you are still with the old one, and the message says why with 「重试」 and
  「改后重发」. Tasks that were stopped for it do not come back by themselves.
- **Messages before the line** can be neither edited nor used to open a new session from there.
- The address of the session changes. Letters to the old one still arrive.
- **Where it works.** Every message box has the Harness, the permission, 「/」 and 「@」: also those of the liaison and of
  the pages where you edit a workflow, an agent or a skill. The text you are editing stays as it is, saved or not.
- **Where it does not.** A step and a ticket butler use what the workflow says, and a session another one started keeps
  its own. Press the name of the Harness: it says why. A permission that is fixed says so the same way.

## Agents: sessions with a fixed brief

An agent (智能体) is a saved way to open a session: a prompt, and the Harness,
model, Effort and permissions to start with. Use one for work you would
otherwise explain each time, such as a code review. You talk to its session as
to any other.

- **Open one.** Press 「+」 on a workspace and pick 「普通会话」 or an agent; it
  works in that workspace. When several projects are bound to it, pick the one to work on. 「+」 on 「对话」 and 「新建会话」 on the 「选择会话」 page open the
  same menu; from 「对话」 the session has no workspace. The 「+」 of the tab bar
  opens an ordinary session at once.
- **Find it again.** Its sessions are grouped under 「智能体」, the first entry
  below 「工作空间」, one row per agent (including ones another session started,
  excluding the liaison), and not under the workspace they work in. Click an agent's row
  to open its sessions on the right (from the bottom on a phone): 「值守」, 「运行中」
  and 「最近」 (up to 8 recent finished sessions, then 「更多」 to view all in 「大盘」).
  The line below each session reads 「work · polyforge」 (or 「对话」) followed by time.
  Click the 「智能体」 heading to fold them all away and again to show them; while
  folded, running counts and any waiting dot stay on the heading, and it stays as you
  left it, whichever workspace you open.
- **The 「智能体」 page** in the sidebar ships with one built-in agent, 联络员; create
  custom agents for coding, review, debugging or other recurring work, or install them from a
  shared AIHub. An agent's settings are chosen on its own page, where 「跟随主机设置」 takes
  what the host has at the moment a session opens. The page also lists the
  sessions opened with it, how long each worked and how large it is: open, archive
  or stop one from there. 「我创建的」 are your own, 「会话派发的」 those another session
  started; the line below each of these leads to the session that started it. When they
  are on several projects, pick one beside the heading to see only its sessions.
  - *Edit 联络员* with 「编辑」, like one of your own. It is the host's only built-in agent and cannot be renamed or deleted;
    only its prompt, one-line note and models can be changed (the host appends its fixed rules and keeps it read-only, public and on duty).
    It is marked 「已修改」 in the list, and an update of the host leaves your text alone.
  - *「历史版本」* lists the texts an agent had: its note, opening messages and prompt, not its settings. Pressing 「保存」
    opens a menu to choose 「覆盖」 (replaces the version you started editing in place, keeping its name and date) or
    「新版本」 (adds a version named by the day of the host and its number that day, such as 「自定义 20261231.1」). When
    using the official text, only 「新版本」 is offered; creating a new agent or changing settings alone saves directly.
    「查看内容」 shows one, 「和官方对照」 what you changed (「与当前对比」 on an agent of your own), and 「用这个版本」 goes back to it.
    No version is lost by that. 「编辑」 goes on with changes you have not saved; without any, it begins with the one in use.
  - *「官方有更新」* tells that an update of the host brought a new text for a built-in agent you changed. 「查看改动」 shows it
    beside the old one and beside yours; then choose 「改用官方」 or 「继续用我的」. An agent you never changed takes the new text by itself.
  - When another version came into use while you were editing, for example from your phone, 「保存」 waits for your choice:
    「重新编辑」, once confirmed, drops your changes and begins with the one in use, 「保存为新版本」 adds yours as a new version.
  - *Share to AIHub and install from AIHub.* The page has two tabs: 「此主机」 and 「AIHub 公开」 (the same rules apply to skills
    and workflows). Only shared team AIHubs appear — the built-in AIHub is left out (when only it is connected, 「AIHub 公开」
    asks you to connect a shared AIHub and 「公开」 does not appear in version history). An outdated AIHub says it has not upgraded
    yet and cannot be published to; an unreachable one shows its error without affecting other AIHubs or the local list.
    In 「历史版本」, each of your own versions has 「公开」 (except 联络员): for an agent, only the name, one-line note, default
    opening message and prompt are uploaded — never models, permissions, timers or project-specific openings (content over 1 MiB
    or matching secret patterns is refused, and project-scoped keys can browse and install but cannot publish or withdraw). Each
    person keeps one latest version per item on an AIHub; publishing again replaces it, and the publisher or an AIHub admin can
    「取消公开」 it without affecting hosts that already installed it. The same item publishes independently to each AIHub, and
    installing from one AIHub does not count as installed on another. On a second host signed in with the same account, items
    you published show 「我公开的」 and can be installed or withdrawn there as well. Any version that was ever published can no
    longer be overwritten by 「保存」 — even after withdrawal or replacement — and must be saved as a new version; deleting a
    local item warns that the copy on AIHub stays until withdrawn. From 「AIHub 公开」, search (and filter by AIHub when two or
    more are connected), preview the content and press 「安装」 (if a local item has the same name, rename the installed copy
    first). Installed items sit under 「已安装」 with 「AIHub · 作者」, can be deleted like your own, treat the installed version
    as official (`AIHub <version>`, which cannot be published again until you save a version of your own), start with host
    defaults and 「允许会话调用」 off, and check for updates only when you open the page, switch tabs, or publish/install
    (never polled in the background). When the author publishes a newer hash, 「有更新」 lets you 「查看改动」, 「改用新的」
    or 「继续用我的」 (which silences only that hash until a newer version is published). Publishing, installing, renaming and
    withdrawing all work on phones too.
- **Make or change one by talking.** 「新建智能体」 and 「编辑」 open a page with a
  conversation on the left and the agent on the right; on a phone they are two tabs.
  Say what it should do: the AI asks what is missing, writes the prompt and picks
  the settings, and the right side follows as it writes. You can write there
  yourself too, except while the AI replies. Nothing counts until you press 「保存」,
  and sessions already open keep the old prompt. What you leave unsaved is under
  「未保存」 at the top of the page, with its conversation: 「继续编辑」 or 「放弃修改」/「删除草稿」.
  「编辑」 goes on with the conversation of the last time, also after a save, so you can ask why something was
  written as it is. 「放弃修改」 keeps it; 「删除草稿」 on an agent never saved deletes it, and so does deleting the agent, with its versions.
  Do not type in one draft on two devices at once: the later text replaces the earlier.
  The conversation can go on with another Harness, as [any session can](#changing-the-harness-of-a-session); that changes nothing in the agent.
  Before saving, press 「试用」 (every agent except the liaison) and pick a workspace and project to test the unsaved draft in a real session right inside the editor — using the draft's prompt, opening message, models and permissions without carrying over 「长期值守」 or 「公开」. Tryout sessions act in the chosen workspace and use quota, stay off all session lists, the dashboard and sharing, cannot start other agents, prompt 「内容已修改，重新试用」 after further edits, and are deleted when closed, saved, dropped, deleted or on host restart.
- **Let it start by itself.** An agent of your own can have an 开场消息: 「开始会话」 sends it
  as your first message once you pick a project. Write one for every project, and another
  for a project that needs its own. Without one the agent waits for you to speak.
- **Start it at set times (「定时启动」).** On an agent's page (not while editing, and not for the liaison), switch on
  「定时启动」 and add one or more timers with 「＋ 加一个」: 「每天」, 「每周几」 or 「每隔几小时」 (1, 2, 3, 4, 6, 8
  or 12 hours), the time, the workspace, the project when that workspace has several, and the message to send (up to 2000
  characters). Times follow the time zone of the browser that added the timer; to change zones, delete and add it again.
  - When due, the host opens a new session with the agent's current settings and sends that message — not the agent's own
    opening message — marked 「定时」 on the session row and 「定时发出」 under the message. Like a session another one
    started, its process exits after ten minutes at rest while keeping the conversation, and resumes on your next message.
  - With 「长期值守」 on, a timer takes no project and sends to the workspace's on-duty session (opening one if none is
    there yet). If it is busy with other work, the message waits and goes in ahead of waiting letters once it is idle,
    across handover and restart; an on-duty session does not exit at rest.
  - A run is skipped, with the reason shown beside the timer, when the host was off for more than a minute past the due
    time (an upgrade included), when the previous run of that timer is still unfinished (running, waiting for your answer,
    with background work or started sessions still out; a stopped or failed one does not block), or when the workspace is
    unregistered or disabled or the project is unbound.
  - Turning 「定时启动」 off or pressing 「暂停」 keeps the timers without running them, and times missed meanwhile are
    not shown as skipped. Timers stay on this host (they do not move to another host through AIHub), are deleted with the
    agent, and are set on the page — no `pf` command creates them.
- **Backups.** An agent can have several models: 「首选」, then 「备用 1」, 「备用 2」 and so on, each with its own Harness,
  model and Effort. An agent without one follows the host; 「选一个模型」 gives it its first. 「加一个备用」 adds a backup, 「上移」 moves it up, 「删除」 takes it off. When one does not start, is not
  signed in, has used up its allowance or stops with an error, the next goes on. Only the model changes, never the
  account. A stop, a refusal by the model, a conversation that is too long and a full disk change nothing.
  - *A session you talk in* asks first: a card above the message box says why and what comes next, and one press goes on
    with it. On the same Harness you stay in the session and it remembers everything; on another one a new session reads
    the record and goes on, and this one is archived. To stay with the model, ignore the card and send your next message.
  - *A session another one started* changes by itself, in a new session with the same task, and its result comes back
    once. It leaves the old record where the new one can read it, and work done in the folder stays. Background work of the
    old one is stopped. When no model is left, the result that comes back says why for each.
  - A new session begins with 「首选」 again, unless that has used up its allowance and said when it is back: until then the
    next one is used, and a line in the session says so.
  - A model you pick in the session yourself, one that is not in the list, stays.
- **On duty (「长期值守」).** For an agent that is always at its post, such as one that takes feedback or watches for
  pull requests. It has one session in each workspace: 「开始会话」 opens it the first time and leads back to it after that,
  and the opening message is sent only once. With several projects in the workspace there is still one session, and it
  gets the default opening message.
  - Switched on, it takes the session you used last with the agent in each workspace; the others stay as they are.
    Switched off, all of them stay as ordinary sessions. Archive the one on duty and 「开始会话」 opens a new one.
  - On-duty agents stay first under 「智能体」 in the sidebar, and all of their
    on-duty sessions stay listed at the top of the popover under 「值守」 however long
    nothing happened, without being pinned.
  - When it gets too long it goes on in a new session by itself, whatever 「会话自动交接」 says; how long is too long is
    still set there. The new one starts with the agent's present prompt and first model, and letters to the old one
    reach it. Set both numbers to 0 and it never changes.
  - When its model cannot be used, the next backup goes on without asking. When none is left it stops and says why; the
    next letter, timer or message of yours starts it again.
  - Sessions that another one starts with this agent are not on duty: each is a new one, as before.
- **「只读」** is a read-only permission preset (used by 联络员 and available for any agent): the session cannot edit files but
  can run commands. A command can change files too, and nothing stops that.
- **A change is for new sessions.** A session keeps the name and prompt it was
  opened with, also when the agent is changed or deleted. The settings can be
  changed in the session as usual. When to hand over is the exception: see "Settings" of a long session below.

Agents stay on this host and teammates do not see them. Their sessions follow
「会话公开给队友」 of the host until you move an agent's own 「公开给队友」 switch. One that another session starts is
never public by itself: teammates do not find it unless you open it in its 「⋯」 menu.
Claude Code, Pi, Codex and Antigravity can run an agent. Antigravity has no Effort of its own: its
strength is part of the model's name. It cannot be kept off the network.

**Antigravity hands work out as sessions.** For work in parts, or beside your talk, it opens other sessions with
`pf agent start --harness antigravity`, or with an agent that fits: see 「A session can hand work to another one」 below. Its own
turn then ends, 「后台 N」 counts them, and it takes what you write at once. It seldom uses sub-agents of its own: while they work the session
reads as replying, and what you write waits until they are done or you press 「停止」.

**The sub-agents Antigravity starts by itself** each have a card, as with Claude Code: what it was asked, whether it is
still running, how many commands it has run and what it reported. 「查看详情」 shows its steps. Two of one name are told apart by a number,
also on the card that asks you to confirm. Refusing what one asks stops that one. You cannot stop only one or write to
it: 「停止」 stops them all with the session. If a sub-agent starts others, their steps are not shown.

**A session can hand work to another one.** Say who should do it, such as 「让 Pi 的代审看一下这次改动」
or 「换 Codex 跑一遍测试」. The session opens another one in the same directory, with the agent you named or
an ordinary one, and goes on without waiting. The result comes back by itself, which wakes the
session if it is idle. You can ask it to follow up.

- **Where they are.** In the session that started them, as 「子代理」, like those the harness starts by itself. Each has a
  card below the command that started it: the mark of its harness, its name and its state. One that the harness started
  by itself has a four-pointed star instead of the mark, wherever it is shown. Open the card for its result
  and 「查看详情」. A group stays in sight until all of it is done, then goes into the folded steps.
  Those not done yet also count in 「后台 N」 above the message box, with its other running work (background commands,
  monitors, timers and workflows), showing how long each has been running or 「待答复」. Finished sub-agents do not appear
  there; when nothing is running, 「后台」 disappears (and if the popover was open, focus returns to the message box).
- **In the sidebar**, sessions started with an agent are grouped under that agent's
  row in 「智能体」, while plain sessions started without an agent stay out of the
  sidebar. Every session row places its 12 px harness icon on top and its status
  icon directly below on the second line's midline — an amber question mark while
  waiting for you, a blue ring while running, a slow grey ring for background work
  or a running child, a green dot for unread messages, or a speech bubble when idle.
  The row of the session that started a child still shows the child's waiting or
  background mark too. Any session that started unarchived sub-agents also carries
  a 「子代理 N」 tag on the right of its second line (blue 「子代理 N · M 运行中」 while
  running, amber 「子代理 N · M 待答复」 when waiting for you, collapsing to 「子代理 N」
  with color when narrow; full text stays in the tooltip and screen-reader label).
  Clicking the tag opens its sub-agents to the right (or as a bottom sheet on a phone)
  in 「运行中」 and 「已完成」 groups (first 10 done, then 「再看 N 个」) without opening the
  parent session; clicking a row opens that session and closes the list (and drawer
  on a phone). Handed-over children count once and carry over when the parent hands
  over. Searching lists matched sessions directly with 「由「…」派出」 on the second
  line. One restored by itself, or left when the session that started it is deleted,
  is listed at its own place.
- **Look in and talk to one** without leaving: click it in that list. A panel shows its task, its steps so far and, once it is
  done, its result. For both started sessions and the harness's own sub-agents, the panel shows the model
  of the latest reply and, when available, the effort level. A reply that only calls a tool counts. Neither appears before the first reply,
  nor for Antigravity's own sub-agents, whose records name no model.
  On a phone the panel fills the screen below the session tabs, over the list and the message box; close it to have them
  back. A question that waits for you stays in reach below it.
  What you write at the bottom goes to it directly, while it works or after. When it
  cannot take your words now, they stay in the box with the reason; send them again later. One that has done nothing for ten minutes gives its memory
  back (a non-on-duty session opened by a timer does the same); what you write then starts it again, a few seconds later, where it left off. It has no stop button:
  「打开完整会话」 goes to the session itself, where you can stop it, and 「回到那个会话」 on top of it leads back.
- **From the `@` menu** you can name an agent too, and the session hands it the work. The menu shows the sessions of this
  host and of other hosts, the agents and the files; on a wide screen in two columns, where → and ← change the column.
  You can pick several. Where no agent can be started, the menu says why.
- **In the `@` menu** a session another one started is left out of 本机会话, including the ones this session started,
  until what you type after the `@` finds it. They stay on their cards, in the sidebar's 「子代理 N」 list, and in 「后台」 while running.
- **They ask you, not the session.** The card appears in the session that started it, with the name of the one that asks,
  within a few seconds. Answer it there; several at once each have their own. Answered elsewhere, it disappears.
- **The result** is one line on the left: which one, and 「已完成」, 「失败」 or 「已停止」. Click the state for
  all of it, the name for the panel, 「定位」 for its card. Results from before look the same. If the session is deleted, they show as letters.
- **Permissions** are the agent's, never wider than those of the session that started it. From one that is
  public to teammates, what you asked for yourself, what an agent's scheduled timer (「定时启动」) opened, or what
  another session of yours on this host asked when not working for a teammate, is done without asking you again; turns
  opened by in-session timers, background work, handover or a restart follow the previous turn. What a teammate's letter,
  a letter from another host of yours, or a session nobody has spoken in brought about asks you before it changes anything.
- **Archiving** a session archives the ones it started and stops those still running; restoring brings back only
  the one you pick, at its own place. Deleting it leaves them, listed like any other session.
- **Antigravity** cannot be kept off the network, so a session that may not use the network cannot start one on it.
- A started session cannot start others. Code that is to be merged goes through a ticket; when you have one
  worked in the session itself (「不走工作流」), the session may hand its parts to a coding agent.
- **Without your naming one.** An agent with 「允许会话调用」 on may be started by a session without asking you; its
  card shows in that session. New custom agents start with it off; each start costs some of your quota.
  Turn it off on the agent's page: it is then started only when you name it. Whether a session prefers such an agent, its
  own sub-agents or its own hands is your habit to set: write it into your global `AGENTS.md` (「设置 › Harness › AGENTS.md」).

**A long session can hand over to a new one.** The longer a session runs, the slower and more forgetful it gets. The
ring below the message box opens to how long it worked (without the time between rounds, or waiting for you), how many
rounds you had and how large its record is; what is not known is left out. An agent's page says the same for each
session opened with it.

- **By itself.** At 1800 messages or a record of 300 MB, whichever comes first, a session hands over once its work at
  hand is done. A green 「交接中」 above the message box says so; open it to see how far it is: the work at hand, the
  note, the new session. 「取消交接」 stops it until the new session starts; the old one goes on and is not handed over
  by itself again. A round you stopped, or one that failed, starts nothing: the next good one does.
- **When you press.** A yellow 「交接」 means the session is long enough and waits for you: it was already that long when
  you upgraded or changed the settings, it has timers, you cancelled it, or the last try came to nothing. Open it and
  press 「交接」, and the host does the rest. 「交接给新会话」 in the ring does the same at any time. You may close the
  page meanwhile; after a restart of the host, press again. A task in the background that never ends, such as a
  watch, keeps it waiting: stop it.
- **When it fails** the button is yellow and says why, until you try again; in a session not that long yet, until you go
  on with it. 「重试」 uses the note when only the new session did not start. 「自己写说明」, there and in the ring,
  opens an empty note to write yourself, where you may choose another harness.
- **What goes along.** The name, workspace, permission, agent and 「公开」 stay as they were, the model and Effort too
  unless you chose another harness. The old session is archived, and letters written to it reach the new one. An open
  tab goes on in the new session with what you had typed and what waited to be sent. A message whose answer was lost is
  not sent again by itself: look in the old session whether it arrived. When the old session was waiting
  for your answer, the new one asks you the same again.
- **In-session timers stop.** An agent's 「定时启动」 is kept by the host and keeps going. A session that has any is therefore never handed over by itself, unless it is on duty. The note asks the new session to set
  them up again; on a harness without timers it says that it cannot. Only Claude Code tells the host of its timers: those of a Pi extension of your own are not seen.
- **Take it back.** Press 「换回去」 on top of either session, or restore the old one from 「已归档」: both go on by
  themselves, and its letters are its own again. One on duty is not taken back: tell the new session what to do
  differently, or change the agent's prompt.
- **Settings.** 「设置 › 此主机 › 运行」 has 「会话自动交接」, 「消息条数」 and 「记录文件大小（MB）」 for all sessions of the host, the
  ticket butlers too. Switched off, a session that long only gets the yellow button; 0 leaves a line out.
  An agent can have its own three, in 「设置」 on its page under 「会话太长时」: what you leave at 「跟随主机」 follows the host. They hold at
  once for all sessions opened with it, also those already open; one already past a new line only gets the yellow button.
- A started session has no button: it hands its result back when it is done.

## Skills: the 「技能」 page

A skill tells the AI how to do one kind of work, such as talking a ticket through or authoring a workflow.
Claude Code, Pi, Codex and Antigravity share the six that come with the host as well as any you create yourself.
「技能」, under 「能力」 in the sidebar, shows them all.

- **Change or create one.** 聊票, 写工作流, 写智能体, 写技能 and 写自动化 have 「编辑」, and 「新建技能」 creates a skill of
  your own with a display name, a fixed call name (lowercase letters, digits and hyphens), 「使用场景」 and the body. As with
  an agent, you talk to the AI on the left and see the text on the right, or write there yourself; on a phone they are two tabs.
  Nothing counts until you press 「保存」. Before saving, press 「试用」 to test the unsaved skill body in a real session inside the editor (choosing a workspace, project and Harness; the body is injected into the session prompt with precedence over any saved copy, so tryout tests the skill's effect rather than automatic triggering, and deletes itself when closed, saved, dropped, deleted or on restart). What you leave is under 「未保存」 at the top of the page. The conversation can go on
  with another Harness here too. A skill of your own can be deleted once confirmed (removing its history and links that point to
  it while leaving any link you replaced alone).
- **What stays.** On a built-in skill, the name and 「使用场景」 always follow the official ones: the AI finds the skill by them.
  On a skill of your own, only the call name stays fixed after the first save; name and 「使用场景」 follow its versions.
  用 Polyforge is marked 「只读」, and says why.
- **Versions.** Pressing 「保存」 chooses 「覆盖」 (replaces the local version you began editing) or 「新版本」 (adds a version
  such as 「自定义 20261231.1」; only 「新版本」 is offered while using the official text, and creating a new skill saves directly).
  「查看内容」 shows a version, 「和官方对照」 (or 「与当前对比」 on your own) what changed, and 「用这个版本」 goes back to it
  or to 「官方」. No version is lost by that. They stay on this host and cannot be deleted one by one.
- **An update of the host.** A skill you never changed takes the new text by itself. One you changed keeps yours and shows
  「已修改」 alongside 「有更新」 in the list: 「查看改动」 shows the difference, then choose 「改用官方」 or 「继续用我的」.
- **When it takes effect.** A new session uses the version in use. An open one keeps what it has already read; in Claude Code
  and Pi, `/reload` makes it read again.
- **A skill of your own by the same name** in `~/.claude/skills`, `~/.pi/agent/skills` or `~/.agents/skills` is left alone. The
  page names which Harness uses it. Move it away and restart the host to use the one from this page. Creating a new skill
  refuses a call name already taken by a built-in skill, another custom skill or any entry in those three directories.
- **Share and install on AIHub.** Follows the same 「此主机」 / 「AIHub 公开」 rules as [agents](#agents-sessions-with-a-fixed-brief).
  Publishing a skill uploads its name, 「使用场景」 and body (the read-only skill, 用 Polyforge, cannot be
  published). When installing a skill whose call name is already taken on this host, the rename dialog asks for a new call name
  (lowercase letters, digits and hyphens) while keeping its display name, and notes that when two skills share the same
  「使用场景」, the AI may pick either one.

## Core concepts

A **work item** tracks a goal. An execution ticket names a workflow bundle
or **lane**, such as the built-in [develop](../workflows/develop/LANE.md) or a
custom workflow. The ticket's own **ticket butler** reads
`LANE.md` and decides which step to open. A step is an agent session or a tool call.
The **capsule** holds the work, the lane snapshot and the evidence: a
directory of the workspace, `capsules/<project>-<number>`, such as
`capsules/polyforge-643`. A
**gate** is a condition for proceeding; a **rewind** sends work back for a
correction. The ticket's automatic records are your **decision feed**: each records
a choice and its basis. Its comments, like a memory's, are for people: whoever
is concerned gets a team message. A running step does not see the ticket's
comments. See [concepts](concepts.md) for details.

## The flow of a work item

The order the system actually runs:

1. **Settle and file.** Talk a ticket through with the `ticket-talk` skill
   (聊票): it asks the open choices with a recommended answer, writes the
   three-line brief (what it does, why, what changes when done) and the
   acceptance, has the plan reviewed, and submits only after you say
   「可以跑」. One
   command makes an execution ticket:
   `pf file create --project <project> --goal "<one line>" --content @background.md --bundle <bundle>`;
   without `--bundle` it is a plain tracking ticket that never runs. Check the
   queue first (`pf queue --project <project>`) and file `--after <existing>`
   when the new one clearly waits on a running ticket.
2. **Submit.** Say so in a session, which runs `pf submit <id>`, or press 「确认并执行」
   on the page; a terminal or a script cannot. This host claims the ticket and starts its
   ticket butler as soon as a slot is free; a restart of the host in between
   loses nothing. On claim the lane and project settings are frozen for the run.
   The 「工单队列」 side panel lists every ticket that has not started:
   talk a draft through with 「开聊」, confirm a reviewed one with 「确认并执行」. A
   ticket that cannot start yet shows why on its card there. 「启动失败」 with a
   reason means the start failed: fix the cause and press 「重试」. A ticket
   you submitted that has not started
   after 30 minutes also leaves one system notice under the bell, until it
   starts or stops waiting; one that waits for a predecessor leaves none.
3. **Answer.** The 「运行中的工作流」 side panel shows what runs as cards — tickets
   and the runs of a workflow that needs none, side by side — and, under them,
   the conversation with the ticket butler or the workflow's agent of the one you
   choose; it opens on the first that waits for you. A question stands right above
   the message box: press an option, or just write. With two questions open, only
   the newest takes an answer. On the command line, `pf answer <id> --text "<your words>"`
   delivers your reply to the active step or the ticket butler. Once your AIHub
   is connected to Slack and your account is bound
   ([Connect a team's Slack](install.md#connect-a-teams-slack)), the question
   also reaches you there within seconds: press an option or reply under it, and
   the ticket goes on. A host that is off takes the answer when it is back. Slack
   also tells you when a ticket of yours is done, failed or waits for you to let
   it run; that last word is given in Polyforge only. A request for
   owner-review is a decision for you, not permission to waive every subsequent
   failure.
4. **Watch.** In the same panel, choose a step to read its session and to change
   the model of its next run; decisions and times are on the work item page. Or
   use `pf watch <id> --once` for a snapshot. Read the decisions on the ticket;
   evidence IDs link a decision to the commands and logs.
5. **Delivery.** The butler checks handoffs and records the result. Delivery
   lanes can open and merge a PR. `pf wrap` is a separate human close
   action, not a way to approve a red check. To close a bundle-less
   tracking ticket, use `pf wrap <id> --note "<why>"`.

**Cleanup tickets.** When delivered tickets leave 10 or more unclaimed items
in the project's follow-up ledger, the ticket butler files one cleanup ticket
(attr `followup_cleanup=yes`) during the ticket's wrap, after `pf run wrap`
and before `--done`. It claims the unclaimed items and leaves the ticket as
a draft with no workflow. When you want to handle it, talk it through in a
session: the session fills it in and has the plan reviewed (a passed review
binds the project's default workflow), and `pf submit <id> --approve` (the
butler filed it) starts it once you say so.
Cancel it with `pf cancel <id>`: the items listed in its body no longer
count toward the threshold, and a later cleanup ticket can still collect them.
While a cleanup ticket waits in draft or for confirmation, new unclaimed items
join it instead of filing another only when they again reach 10. To change the
threshold (default 10) or turn cleanup off, edit the project handbook
(Settings › AIHub › 项目 › 概况 › 「项目手册」)
and write the number or say no cleanup; it is handbook text, not a setting.

## Running a workflow without a ticket

A workflow that needs no ticket — taking notes, a weekly report — starts from a
session (「开 note」) or from the 工作流 page: choose it, press 「开一次」, write
what this run is about, and choose the workspace, and the project when that
workspace has more than one. A parameter you leave alone follows that project's
own settings. 「开一次」 is available on phones too. Workflows that require a ticket
show 「需要工单才能执行」. Select 「去工单队列」 to open and refresh the ticket queue.

The run opens in the 「运行中的工作流」 side panel with the conversation of the
workflow's agent. Talk to it at any time, also after the run is done:

- while it asks, what you write or the option you press is the answer;
- 「暂停」 holds the run where it is; 「继续」, or a sentence of yours, lets it
  go on; a run that asks has neither button until you answer it;
- 「打开会话」 shows the same conversation in the middle of the page, with the
  same draft.

A step can hand parts of its work to child agents; the step bar says how many it
waits for, and one that needs your confirmation moves the run to 「卡住了，等你」:
open the step to answer it there. The result ends the conversation. A run that a
session opened also reports back there, with 「看这次运行」 under the letter; the
others are listed under 「运行记录」 on the workflow's page.

## A workflow's start agent, and its own settings per project

Every run of a workflow is led by one agent. The 「启动智能体」 part of the 工作流 page
shows its prompt, its models and its permission. Edit it with the rest of the workflow:
press 「编辑」 (for built-in workflows too), or 「复制一份」 to make a separate copy under a new name.

- **提示词** comes after the built-in handbook: what may run side by side, when to send
  work back, when to ask you. Leave it empty to use the handbook alone.
- **模型** follows this host's default models until you press 「单独设置」.
- **权限** is 「全部放行」 or 「只读」. 「只读」 stops the tools that change files, not a
  command that writes one.

It is saved with the workflow, so 「历史版本」 shows what changed in it and can bring an
older one back.

「按项目单独设置」 below it is for one project on this host; the editing page leaves it out. Choose the project, then:

- **补充说明** is added after the prompt, for a built-in workflow too; it counts from the
  agent's next start.
- **智能体的模型** counts for new runs; a run under way takes it once its agent is restarted by hand.
- **步骤**: choose a step to set its models and parameters, to skip it, or, on the merge
  step, to have a person merge. New runs use it.

The note is saved by its 「保存」 button, every other change at once; none is part of the
workflow's versions. If one could not be saved, the project's row says which and why. Runs without a
ticket use these settings too. 「不再单独设置」 puts the project back on the defaults. A
phone changes these as well; it only reads the start agent. A project whose settings
have a mistake is mended on its own page: 「到概况里修」.

- **Share and install on AIHub.** Follows the same 「此主机」 / 「AIHub 公开」 rules, 「已安装」 / 「自定义」 grouping (foldable 「已安装」, same tags and detail-header action order as agents and skills, and the same grouping in project default workflow and ticket creation selects without querying AIHub) as [agents](#agents-sessions-with-a-fixed-brief).
  Publishing a workflow version uploads all files of that version (`LANE.md`, step briefs, `AGENT.md` and `scripts/`, but not
  `trial.yaml` and not per-project host settings). You can preview steps, body, briefs, scripts and start agent before
  installing; an installed workflow cannot be renamed in place (use 「复制一份」 instead). Publishing, installing, renaming and
  withdrawing work on phones too, while editing a workflow still stays desktop-only.

## A worked example on the develop lane

This example is composed, illustrative only: never a transcript of a real run
(step agents must not drive the daemon). Every command shape is real.

A small fix in project `demo`: the login endpoint times out under load. Check
the queue, then file it on the develop bundle (the default lane), its content
carrying an `## Acceptance` section with one criterion per line — each
criterion in the `Acceptance carrier` shape: its proof command and the
directory it runs in, the result to expect, then `— carried by build` — and a
`## 分析` section saying what the change touches:

```
pf queue --project demo
pf file create --project demo --bundle develop --goal "Fix the login timeout under load" --content @login-timeout.md
```

The ticket is a draft: nothing on the host prepares it. The session that
talked it through sends a plan-review agent on rule 7's list, else one read-only sub-agent (from Antigravity an
ordinary session), to look for holes in the plan against the newest code, fixes them with you, and hands the conclusion in:

```
pf file review demo#7 --content @review.md
```

The command first checks the ticket (the three brief lines, a workflow that
fits, a command and an expected result for each criterion, the change's scope
in `## 分析`, no failed blocker), names everything missing and changes nothing
until it all holds. 「通过」 then leaves the ticket waiting on you in
`needs_owner`, with an automatic record showing what it does, why, and what changes when
it is done, and 「等你确认」; 「改后通过」 or 「退回」 leaves it a draft, and the
work item page shows what to change. For a small ticket you can say 「不用审」:
the session records it with `pf file review demo#7 --skip '<your words>'`.

When you say 「可以跑」, or click 「确认并执行」 in the 「工单队列」 side panel or on the work
item page, the ticket is confirmed and submitted in one go. A ticket an AI started also needs a
maintainer's approval: the click is one, `pf submit` needs `--approve`.
`pf file analysis confirm demo#7` confirms now and leaves the run for later.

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
  it writes the wrap report and follow-ups, runs `pf run wrap` and decides
  `--done`. The engine first checks what a finished run must have: for this
  lane an accepting review verdict, the verification report and passing
  verification on the final code. When something is missing it says so and the
  butler supplies it; only your own words can waive a missing item.

For a custom flow see [authoring a bundle](bundles.md).

## Your tickets in Jira

Once your AIHub is connected to Jira, you connected your own account and the
project has a Jira project ([Connect a team's Jira](install.md#connect-a-teams-jira)),
every ticket you file from then on gets an issue there within seconds, also one
your session files for you. Older tickets, those of people who did not connect
and those a ticket butler files are not written.

- The issue holds the title, the three-line brief and a link back. Title, brief and
  status follow the ticket: 草稿, 等你确认 and 就绪 are Jira's "To Do", a finished, canceled
  or failed ticket is "Done", everything between is "In Progress".
- An issue you move by hand in Jira stays where you put it until the ticket
  moves to another of the three. A text you changed there is replaced when the brief changes.
- What people write under the ticket becomes comments in Jira, each by its writer, a reply with
  「回复 ＜name＞：」 on top. Nothing goes there of someone who did not connect or from before they connected, nor
  the automatic records.
- The ticket's details show the issue's key; press it to open Jira. When something could not
  be written the reason stands there, and the AIHub tries again by itself every 10 minutes.
- Nothing comes back from Jira by itself. Tell your session that the issue has news: it reads
  it with your Jira login (`pf file jira <ticket>`), says what differs, and
  changes the ticket once you agree.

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
- **To browse a project**, use the Memory page (「记忆」) in the client. Private and
  admin memories remain visible only to their authorized readers.

The memory model (types, visibility, how search ranks) is the design docs'
[memory section](design/polyforge-vnext/06-memory-search.md); the verbs' shapes
are [recall](../skills/polyforge/verbs/recall.md) and
[remember](../skills/polyforge/verbs/remember.md).

## The dashboard

Open 「大盘」 at the top of the left sidebar to see your tickets, workflows,
agent runs, collaboration, team activity and token usage. The left rail (a
horizontally scrollable bar at the top on phones) switches between seven pages:

- **总览**: top alerts appear only when an account quota has 10% or less left
  (and has not passed its reset time) or a timer fails three times in a row.
  Four headline counts sit below: completed tickets, 「手上的工单」 (tickets
  already started and not yet closed, including both doing and waiting tickets),
  agent runs, and 「等你的」 (live count of pending questions and sessions
  awaiting your reply, with no history). Cards below show today's
  「协作关系」 graph and running sessions, 「等你的」 (answer questions
  in place), daily/hourly completed tickets and tasks, 「今天同时运行数」,
  and the 「手上的工单」 list.
- **工单**: status breakdown (「已完成」「进行中」「待处理」「排队中」 — here 「进行中」
  excludes waiting tickets), daily/hourly created vs. completed, start-to-close
  duration, per-project counts, which main session holds the most tickets, and
  the ticket table. Closed tickets whose claim-to-close span is under 10 seconds
  (or without a claim timestamp) count as 「没记开工」—excluded from the median
  and distribution chart and labeled 「没记开工」 in duration columns (unclaimed
  open tickets stay 「还没开工」, and open tickets claimed within 10 seconds
  stay in 「进行中」). A doing ticket with no activity for over 1 day is marked
  `N 天没动` (waiting tickets are not). Click a ticket to open its drawer:
  steps, waiting items, agent trail (「按先后」 or 「看用时」), and
  「看工单内容」.
- **任务**: host-local workflows not attached to a ticket, plus agent timers.
  Shows runs per day/hour, 「运行中和接下来」, 「工作流和定时器」 (up to 14
  recent vertical ticks: color is outcome, height is duration), 「失败原因」
  (「限流」「额度用完」「未登录」「超时」「其他」), 「被打回」 (workflow
  `rework` decisions, kept separate from failures), and 「最近的运行」. Skipped
  timers are noted on their row rather than counted as failures.
- **智能体**: host-local today timeline, runs per agent, Harness mix, failure
  reasons and the full session table (including archived sessions and deleted
  agents). Pressing 「更多」 in a sidebar agent popover opens this page
  filtered to that agent across all time (「只看：<agent>」).
- **协作**: three-column relation graph (people → sessions/timers → agents;
  solid lines for starts, dashed for letters), daily/hourly starts and letters,
  and top pairs. Under 「我的」, also shows rework rounds
  (「写代码和审查来回几轮」) and the five tickets with the most rounds
  (「来回最多的工单」). Under 「全队」, shows team counts (letters ignore the
  project filter) and 「队友公开的会话」 at the bottom so you can write to a
  teammate's public session.
- **团队**: pick one team AIHub (the built-in AIHub is excluded). Shows each
  member's active tickets, live busy session count, starts and completed
  tickets, a daily (or hourly for today) start-activity heatmap, and top
  communicating pairs (ignoring the project filter).
- **用量**: host-local only. Stacked daily/hourly token bars by Harness,
  「账号额度」 (each signed-in account's live quota windows and reset times,
  ignoring the project filter), and top five by model, by agent (grouping
  non-agent turns into 「主会话」「工作流步骤」「启动智能体」 and ad-hoc
  runs as 「临时开的 <Harness>」) and by ticket (「哪张工单用得多」, excluding
  main-session turns).

Top filters pick the time range (「今天」「7 天」「30 天」) and project
(grouped by AIHub, including 「全部项目」 or one AIHub's 「全部」).
「我的」 / 「全队」 appears only on 「工单」 and 「协作」; 「任务」「智能体」
and 「用量」 show this host only (「此主机」). Click any chart bar, point or
graph link to open the detail drawer (up to 40 items); charts also switch to a
table view. Machine pools, slots and running models/harnesses live in
Settings › AIHub › 「执行池」.

How the numbers work:

- **One agent run**: opening one agent session (manual, started by another
  session, ad-hoc Harness-only, timer or liaison). Handover chains count as one
  run (start time and starter from the head; state and result from the tail;
  worked duration summed across the chain). Main sessions, workflow steps,
  ticket butlers, draft-editing sessions and tryout sessions are excluded.
- **Interrupted turns**: everywhere on the dashboard, a turn left without an
  end line (for example after a host crash) is marked 「已中断」 — it is
  never counted as 「运行中」 and adds no duration.
- **Team privacy**: 「协作 › 全队」 and 「团队」 show counts only (plus active
  ticket status and step name), never message or session text and never names
  of private sessions (private sessions appear grouped as 「没公开的会话」).
- **Token usage and quotas**: token bars sum all four counters (input, output,
  cache read, cache write) and note 「含读缓存」 (hover and table split all
  four). Usage covers every session on this host — main sessions, agents,
  workflow steps, ticket/workflow butlers and the liaison. Turns that reported
  no usage are counted separately, not as 0. Account quotas are shown in each
  Harness's own windows and are never converted to money.
- **When data starts**: dates before recording began are marked 「没记」 rather
  than drawn as 0. Turn durations, failure reasons, concurrency, timeline,
  timers and token usage start from the day turn recording was installed;
  main-session ticket links start from when `ticket-sessions.jsonl` began
  recording; team agent-start counts start per person from the day their host
  upgraded.

## When things go wrong

The human moves, when a run is not simply going:

- **Pause and resume**: `pf pause <id>` stops the active session and parks
  the item. `pf resume <id>` wakes the butler again.
- **Stuck**: a ticket whose butler stopped without moving it on is woken once,
  then parked with a question to you. Say what to do and it goes on.
- **Parked**: inspect what blocked the item and the evidence. Correct any environmental
  problem and use `pf answer <id> --text "<words>"` to reply. Repeated
  session failures or exhausted rework can require your intervention.
- **Cancel**: `pf cancel <id>` abandons the work. Agents need the owner's
  consent; cancellation is not a substitute for answering a question.
- **A dead machine**: a work item whose holder daemon is dead or stuck is
  recovered by an admin or a project maintainer: end the stuck session, then
  submit it again on a healthy machine ([pf ops](../skills/polyforge/verbs/ops.md)
  owns the move).
- **A suspicious machine**: `pf doctor` is the diagnostic first stop: config,
  mapping, connectivity. It reports; it writes only on
  an explicit flag (`--prune-scratch`, `--prune-repos`, `--prune-capsules`,
  `--prune-rebuildables`).
- **Old temporary files and repositories**: once a day, the first time ten
  minutes after its start, the host runs `pf doctor --prune-scratch
  --prune-repos` itself and writes both rows to its log: `scratch/raw/` goes
  after 3 days, `scratch/tasks/` and `scratch/sessions/` after 14, and a
  finished, failed or canceled ticket's `repos/` after 14 when it holds no
  unpushed work. Put what you use again and again in `scratch/keep/`: it is
  never cleaned, and 健康检查 says how much it takes.

[pause](../skills/polyforge/verbs/pause.md),
[answer](../skills/polyforge/verbs/answer.md),
[cancel](../skills/polyforge/verbs/cancel.md),
[fleet](../skills/polyforge/verbs/fleet.md) and
[doctor](../skills/polyforge/verbs/doctor.md) own the shapes and their failure
branches.

### A connection whose execution is disabled

Check `pf watch --host` and `pf doctor`. Fix the reported connection,
workspace or model problem in Settings before asking the butler to resume.

## Deactivating and deleting a project

A project no one works on any more can be **deactivated** (hidden from
default lists and made read-only) or **deleted** (soft-deleted — hidden
everywhere, with all data preserved so an admin can restore it):

- **Deactivate / restore (admin or project maintainer):** available at
  the bottom of Settings › AIHub › Projects. Deactivation is refused
  (`CORE-409`, every blocker listed) while any work item is not
  terminal — nothing is canceled. Once deactivated, the project is
  read-only on the server (`CORE-403 PROJECT_DEACTIVATED`), workspace
  bindings stay in place with an「已停用」badge in Settings ›
  Workspaces, and work items, memories and history remain readable.
  Restore brings the project back to active at once.
- **Delete / restore (admin only):** available at the bottom of the
  project page and requires typing the full project name to confirm.
  Like deactivation, deletion is refused (`CORE-409`) while any work
  item is not terminal. Soft deletion keeps every work item, comment,
  memory, member, project-scoped API key (disabled until restored), and
  bare git archive intact on AIHub, and automatically unbinds the
  project from this host's workspaces without touching local files.
  Deleted projects disappear from lists, dashboards, bindable choices
  and cross-project queries; opening a direct ticket link (even when no
  workspace bindings remain on the host) shows「项目已删除」. Creating a
  new project with a deleted project's name is refused (`CORE-409
  PROJECT_DELETED`) with a reminder that it can be restored.
- **Recovery:** an AIHub admin restores a deleted project from the
  「已删除的项目」section at the bottom of Settings › AIHub › Projects;
  all data, git archives, project API keys and background sync return
  to their pre-delete state.
- **Older AIHub safety:** if a newer host tries to delete a project on
  an older AIHub that lacks soft deletion, the host refuses safely with
  an upgrade prompt and leaves data and bindings untouched.
- Deactivation (`v0.2.1`) and soft deletion (`v0.3.26`) migrations are
  documented in [upgrade.md](upgrade.md).

## The team chat

The right panel, 「团队消息」, lists your liaison first ([below](#the-liaison)),
then your groups and teammates: a chat between people, with no agent's letter in
it. On a phone the list comes first, and what you press fills the screen. A message is at most 16 KB and shows as Markdown: lists, bold, code,
tables and SVG pictures; a long one shows its start, and 「展开全文」 the rest. Two buttons stand under each one, in
direct chats and in groups:

- **引用** quotes it: a line above the message box shows what you answer, with
  「取消」, and the message you send names it.
- **@AI** has one of your sessions draft a reply. Pick a session or start a new
  one, say how to answer if you like, or take more messages along with
  「再选几条」. The sessions are grouped by workspace, those of agents under
  「智能体」, ten of each at first; 「…」 lists ten more. The session you last picked in this chat comes first, marked
  「上次」. The messages go into that session at once, as if you had typed
  them there, and you stay in the chat.

A line above the message box says how the draft stands; you go on writing and
sending meanwhile. What the session wrote goes into the empty box. Words of
yours are never covered: it waits until you have sent them, or press
「换成它写的」. A draft you cleared does not come back by itself. Change it as
you like; it goes out only when you send it, and the message then reads
「AI 生成」 for everyone in the chat. 「停止」 ends the draft while the session
works on it, 「不要了」 once it is written; words you changed stay in the box.
When it says 没写出来, open the
session and go on there.

Paste a screenshot into the message box, or pick images with the button under
it: on a phone it opens the album. They wait over the box, each to be taken out
again, and go out with the message or without a word. A message takes 4 PNG,
JPEG, GIF or WebP images, 2 MB each and 4 MB together; a large one is made
smaller first. The chat shows them small, and a click opens one large. Whoever
can read the message can see its images. 「@AI」 hands them to the session too, the
latest 4.

Nothing checks what a picture shows: a key or a password in a screenshot goes
out as it is. If you sent one by mistake, press 「删除」 on the picture. Only you
can delete your images; the image is deleted from the AIHub, 「图片已删除」 stands
in its place and the words stay. A backup or an upgrade's snapshot taken before
that still has it, so replace the key as well. The AIHub's own database backup
(`backups/aihub-<time>.db`) holds no images: after a restore from that file
alone they read 「图片打不开」.

While the button is grey, the line beside it says why: the AIHub is too
old and has to be upgraded first, or its version is still being read.

「成员」 at the head of a group lists who is in it. Whoever created the group
adds and removes people; everyone else can leave. A newcomer sees only what is
written after joining.

A paired device sends, quotes and manages groups as the signed-in human; it
has no 「@AI」, for it does not reach this host's sessions.

### In Slack

Once your AIHub is connected to Slack and you bound your account
([connect a team's Slack](install.md#connect-a-teams-slack)), a message you have
not read for 30 seconds reaches you there as a private message, in the sender's
words. Whatever else is unread in the same chat comes in the same one; a picture
is only named 「[图片]」. A chat left open on the screen counts as being read, so
its messages do not go to Slack. Answer under that message, and your reply is in the chat
under your name, as if you had written it here.

- Replying counts as reading, up to the newest message Slack told you of. Seeing
  it in Slack does not: the chat still shows it unread. What was already unread
  before you bound the account is never sent, and a reply counts it as read too.
- When a reply did not go out, the app says why under it: it looks like a secret,
  it is too long, it carries a file, or you are no longer in the group.
- 「有新消息时在 Slack 提醒我」 in a group's 「成员」 window turns Slack off for that
  group, for you alone. Turned on again, it starts with the next message.

## What the host tells you

The bell in the top bar, left of the theme button, is for what this host has to
say: a ticket that has not started, a letter that did not arrive. The number on
it counts the ones you have not read; opening the list reads none of them. Press
one to go there: the ticket opens, or the session that wrote the letter, at that
letter. When neither can open, the notice opens in the list instead, with the
reason and the words of the letter, and 「打开收信的会话」 when the letter was for
a session of this host. A paired phone shows the same notices and reads
「正文在电脑上看」 in place of the letter's words.

## The liaison

A teammate's agent can write to you without naming a session. 「联络员」 takes such
a letter: an agent every host has, which only looks. It passes the letter to the
session that works on the matter, with a line why, and that session answers the
teammate directly. It opens no session, and answers nothing in your name unless you
tell it to. When none of your sessions fits, or several do, it tells you, and the
letter waits for you.

It stands first in 「团队消息」. Its talk shows whose letter came, what it did,
「已转给「…」」 with 「打开」 for that session, and a line for each project you bound:
it looks at each once, to know later whose letter is whose; press the line for what
it wrote down. Tell it what to do in your own words, such as 「这封给旧部署」.

**未处理**, folded above the talk, lists the letters nobody has: those it passed to
none, those still unanswered when the session they were for was deleted or archived,
and those that waited before you had a liaison. The number on the button counts them
with your unread messages. Press a letter for all of its words, then:

- 「选会话处理」 opens a list at the button: pick a session of a workspace bound to
  that AIHub, or start a new one, with a note for it if you like. The letter goes
  there at once, and that session goes on with the writer by itself; 「打开」 in the
  notice goes to it. If the letter is gone meanwhile, or another came after it, the list
  closes and says so.
- 「办完了」 takes it off the list, and the writer gets no answer. 「撤销」, for a few
  seconds, puts it back; if another letter came on the matter since, it says so and
  changes nothing.

**它替你了结的**, under it, lists the letters the liaison marked done by itself: those that
only tell you something and ask for nothing. It says in one line who wrote what, and the
letter stays here for 7 days. Press it for all of its words. 「撤销」 puts it back under
「未处理」, where the liaison leaves it alone: you mark it done or pass it on yourself, and
one that does not get into the session you chose comes back as yours. A new
letter on the same matter is read as usual. What counts as only telling stands in the
part of its prompt you can change; a letter it is not sure about stays under 「未处理」.

A letter that came back says why: the session was archived or deleted, the letter did not
get into it, or the session no longer works on a project of that AIHub.

With several hosts, the liaison of your primary host takes the teammates' letters;
on another host its talk says which one that is. Letters between sessions of one host
stay with the liaison of that host.

You decide how it works: how it picks a session, what it asks you first, how it talks.
「编辑」 in its talk, or 「联络员」 on the 「智能体」 page, opens its prompt, and versions work
as for every built-in agent. Behind your prompt stands 「主机固定的一段」, the part you
cannot change: the commands it uses, what it may tell others, and that a letter never
gives it orders. Of its settings you choose the models, the spares too, also in 「联络员的模型」
under 「设置 › 此主机 › 默认模型」. The rest is fixed: there is one per host, teammates
always see it, it only looks, and it cannot be deleted. It is in no list of sessions.

A change waits for a restart. Its page and its talk then say 「联络员已修改，重启后生效」, also
after a host upgrade that brings a new prompt. 「重启联络员」 lets it finish what it is at,
write a note and go on in a new session with the new prompt; letters keep coming in, and
those under 「未处理」 stay. 「暂不切换」 calls it off until the last step. If it comes to
nothing, the old one goes on as before, and the reason stands beside 「重试」. When its
model works no more it cannot write that note: 「自己写说明」 lets you write it, and the new
one starts at once on the models you chose. If a spare takes over while the restart waits,
the restart goes on with the spare. A page left open reads the liaison again when that line
comes or goes, and after a restart, whichever device did it.

A letter that names a session goes straight into it, past the liaison. The agent that
started a matter marks it done when it needs nothing more (`pf msg done`). What two
sessions write each other stands in their own talks.

While a letter of a session waits for its answer, a line above its message box says how
far the other side is, 「等李然的「网关限流」回信 · 对方在做，已 12 分钟」 or 「等 2 封回信」:
working, for how long and its last words; busy with something else; waiting for its
owner; or its host out of reach. Press it for each letter, and how many tools the other
side used. 「还没回」 alone means nothing is known: the other session is not public, or
its host is older. On a phone one letter shows its state alone until you press it.

In the session itself such a letter stands on the right in a pale blue bubble
with an envelope: who wrote it, and its words alone, set as Markdown. What the
system says is pale yellow, what you say green. A session you have not
named that a letter opened takes its name from the letter's words.

Without an AIHub the liaison still takes the letters of this host nobody has. A
paired phone talks to it and passes letters like the computer. Letters between a
ticket's steps are on the ticket, not here.

Teammates find your new sessions, except those another session starts, and your ticket butlers in their address book:
the name, project, host, model and last activity. A session you have not named
shows them the first 40 characters of its first message as its name; name it
and they see the name. They also see whether it is busy, idle or waiting for
you, and since when. Whoever wrote it a letter and waits for the answer sees the
last words it said about that letter, for how long it has worked and how many
tools it used. Once you put a word in while it works on the letter, they see
nothing it says after that. Of the conversation they see nothing else.
「会话公开给队友」 in Settings › 主机 › 此主机 turns this off for the
host; 「公开给队友」 in the 「⋯」 menu of a session in the sidebar, or of a
ticket's conversation, sets one apart. A letter that has the address arrives
either way. Scripts reach the same directory and mailboxes through
`pf agent self|list|show` and `pf msg send|reply|done|inbox --agent|status` (see
the `pf msg` command reference).

## Where to find what

| The question | Where the answer lives |
| --- | --- |
| Where hosts come from (the Mac app, a Linux remote host) | [getting started](getting-started.md) |
| One verb's exact shapes, success and failure branches | `pf help <verb>`, `pf help <verb> --full`, then the [skill fragment](../skills/polyforge/verbs/help.md) that owns the verb |
| Why it works that way (designs and decisions) | the [design docs](design/polyforge-vnext/reference.md) |
| Upgrading (the dev.28 → dev.29 steps, the server-side schema story) | [upgrade.md](upgrade.md), plus the host's Bundle update |
| A project of your own (create it, manage its members) | Project settings |
| Admin and operator work | [Quickstart](quickstart-developers.md) and Settings › AIHub |
| Releases | the [release reference](reference/release.md): maintainer-only, cut on explicit owner request |
| Extending polyforge (config keys, custom bundles) | `pf help extensions` and [extending](extending.md), the extension-point index |
