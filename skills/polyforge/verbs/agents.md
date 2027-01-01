# agents — starting, stopping and finding agents (`pf agent`)

Starting, stopping, drafting and finding local agents is the `pf agent` face. For messages (`pf msg`),
letters and addresses, see `message.md`. An agent's inbox (`send` to an agent, `reply`, `status`, `done`,
`draft`, `inbox --agent`) is also in `message.md`.
`pf agent` and an agent's own mailbox are the local station's, and need no AIHub for agents of this host.

## Triggers

- EN: start an agent / have Pi review this / have Antigravity review this / get the review agent to look at it /
  let Codex run the tests / hand this to another agent / ask that reviewer again / stop that reviewer /
  list agents / find another agent / show agent templates
- 中文: 派个智能体去 / 让 Pi 看一下这次改动 / 让 Antigravity 看一下 / 叫代码审查查一遍 /
  换 Codex 跑一遍测试 / 再问问刚才那个审查 / 叫停刚才那个审查 / 列出智能体 / 找另一个会话

## Command

```
pf agent start --agent <name> [--project <name>] --text <task|@file> [--harness H] [--model M] [--effort E] [--about-wi <wi>]
pf agent start --harness <H> --text <task|@file> [--model M] [--effort E] [--about-wi <wi>]
pf agent stop <address|name>
pf agent start --role step <wi> <step> [--harness H --model M [--effort E]] [--resume] [--context TEXT|@file]
pf agent draft <directory>
pf agent templates
pf agent self
pf agent list [--wi …] [--project …] [--workspace …] [--cell …] [--role …] [--name …] [--all]
pf agent show (--to … | --member … [--wi …] [--project …] [--workspace …])
```

## Finding an agent

- `pf agent self` and `pf agent show` answer for this host. In a session, `self` also lists the
  projects this workspace binds, one line per AIHub (not with `--json`). `--to` and `--member` are
  exclusive. When none fits, or several do, `show` exits 1, with `--json` too (which still
  prints the answer).
- `pf agent list` joins this host's agents with those of other hosts that AIHub knows
  (yours, and the public ones of teammates), the last active first, and says whose each is
  and on which host. Internal sessions (draft-editing and tryout sessions) are excluded. A teammate's ticket butler that is not public shows only with `--wi`. An agent of another
  host is `busy`, `awaiting` (its owner's confirmation), `idle` or `lost` (its host); `--state` narrows
  this host's agents only and, like `--workspace`, leaves those out; `--all` adds this host's archived sessions. A last line says when an AIHub
  has more than its first page (50) or did not answer. When the workspace is bound to several
  AIHubs, a last column names the row's: the one to give `--profile`.
- Narrow the list with `--name`, `--project`, `--wi`, `--role`, `--harness` and `--model`;
  `--cell <name>` separates projects of one name in two AIHubs; `--role butler` lists the
  ticket butlers. A session is listed under every project of its workspace, with or without a
  ticket; `--json` names them in `projects`.
- On this host, `pf agent list --name "PR 评审"` matches all or part of the title on the
  page or a step name, ignoring case and treating runs of whitespace as one space. Add `--all`
  for archived sessions. A name someone gave a session (`title` in JSON) prints as is.
  Otherwise `「…」` shows the first 40 characters of the first message or, before that,
  the agent name (`autoName` in JSON, up to 160 characters). Write to the address you find
  with `--to`; a match on part of a title does not work with `--member`.
- `--member <name>` finds an agent by name: in their own ticket for a step or a ticket
  butler, among every agent for a session or a person. `--wi`, `--project` and `--workspace`
  narrow it (in a `send`, `--wi` and `--workspace` go only with `--member`; the ticket a
  letter is about is `--about-wi`). A session's `--member` goes on at AIHub when nobody of
  this host fits: a session's whole name, or `butler` with `--wi`. When several share the
  name the command lists them: pick one, never guess.
- A step sees the members of its run and the child agents it started. A ticket
  butler sees agents of its project.


## Having another agent do it (`pf agent start --agent`)

Opens a real session on this host, in this session's directory, and sends it the task. Which you
may start is in `SKILL.md`, 「Which agents a session may start」: an agent (智能体, the 「智能体」 page) or
a harness the user or an instruction of yours names, and one that rule 7 of the host's session
rules lists. Not for a session that is already open (`pf msg send`), and code of a project only as
said below for an agent that writes project code.

- `--agent` is the exact name, or the id. `pf agent templates` lists the saved ones, a name, a note
  and an id a line, and the harnesses. A name that was changed is refused with the names there are
  now: pick the one meant, or ask the user.
- `--project` is the name of a project bound to this workspace. Write it when several are bound
  (「这次做的项目」 in your prompt, or what the task is about): the started session keeps it and is
  listed under it. Left out, it takes the project of this session, else the only one bound here,
  else none. An ordinary session takes no `--project`.
- `--about-wi <wi>` names the ticket this task is for (slug or id). Pass it when this session holds
  several tickets at once so the started session is attached to the right one; when it holds only
  one ticket, leaving `--about-wi` out attaches to that one. An agent started from a workflow step
  always attaches to that step's ticket.
- An agent may have several models, the first one and backups. When one cannot be used, the next
  goes on with the task in a new session by itself, and its answer comes back as usual; the old
  address reaches that session. When none is left, the letter that comes says why for each.
- Leave `--harness` out, also for an agent the user names that rule 7 does not list. Write it when the
  user names a harness, or for an agent rule 7 lists without one. With it the agent begins at its first
  model on that one, and those behind it stay its backups; `--model` and `--effort` replace what stands
  there. A harness or a `--model` it does not have runs alone, without a backup. Without `--agent`,
  `--harness` opens an ordinary session. `pi`, `claude`, `antigravity` and `codex` all work.
  Antigravity cannot be kept off the network: work that must stay offline does not go there.
  It takes no `--effort`: its strength is part of the model's name.
- Write the task so that it stands alone: what to look at, what to answer. The other session
  sees the files, not this conversation. How the answer comes back is added by the host.
- Start an agent that writes project code on project code only for a ticket this
  session has claimed with `pf submit <id> --session`, also when the user names it. The task names the
  repository's directory, the commit to start from and a short name no other job uses, such as `886-a`;
  paths are absolute. That directory is your own copy, the one you work the ticket in, never the one
  under `.repo/`: a commit made in another clone cannot be merged into yours, nor its copy removed from
  there. Such an agent sees commits only: commit what the job needs in your own copy. Never commit what
  the user left uncommitted; ask when the job needs it.
- A session that may only look, not change files, never starts an agent to write project code: what it
  starts may not either. It writes to the user what is to be changed.
- When an agent works in a copy of its own (for example `<workspace>/.polyforge-worktrees/<repo>-<name>`),
  its answer names the directory, the branch and the commit. Merge only what it says is done, its checks
  passed: `git merge --no-ff <commit>` in your own copy. Otherwise keep its copy, write to it to go on
  or take over there, and start nothing that depends on it.
- Once merged, run `git worktree remove "<directory>"` and `git branch -d "<branch>"` from your own copy,
  each in a call of its own, with the names its answer gave. A refusal means that something is not
  committed or not merged yet: look, never force it.
- Then go on. **Do not wait or poll**: its last answer comes back as a letter and wakes this
  session, also when it failed or was stopped. Ask further with the `pf msg send` line the
  command printed; that answer comes back the same way. A result needs no thanks: a reply to it
  is a new task.
- To call it off, `pf agent stop <address|name>`: it ends the turn that runs and its background
  work and prints the last words written; no letter comes for that task. Only a session this one
  started can be stopped. It stays: a new letter starts it again, and so do words of the user in
  it. Letters that were still waiting are kept until then, and the command says how many
  (「还有 2 封信没送，…」); a stop on its page keeps them too.
- Do not stop one only because it is done: after 10 minutes at rest its process ends by itself, and
  a new letter starts it again with all it knew.
- When it starts it may do no more than this session may; a later change of either permission
  does not reach the other. It cannot start others. When it needs the user's confirmation, the
  card appears in this session and the user answers it here. One that waits for that during a host update does
  not go on by itself: the letter that comes says it was cut off.
- A workflow step may start one while it is its turn, and cannot hand off before each has answered; the refusal
  names those still open. One that it stops counts as answered, and its waiting letters are not kept.
- From a session that is public to teammates the other one changes things without asking when the
  user's own words, an agent's scheduled timer (「定时启动」), an event listener turn with
  「允许直接派发」 enabled, a local own session's letter (not working for a teammate), or the answer
  to an authorized task opened this turn. Turns opened by in-session timers, background work,
  handover, restart continuation, or model failover keep the previous turn's standing — except an
  event turn, whose dispatch authorization is revoked as soon as that event turn ends so a later
  harness-started turn (such as an in-session timer) never carries it. In an event turn whose
  「允许直接派发」 is off (public or private), in a turn opened by a teammate's letter, by another
  host's letter, or before anyone has spoken, the task is an ordinary letter: it asks the user
  before it changes anything.

| Refusal | What to do |
|---|---|
| 「只有会话里能派智能体、停派出去的会话。」 | A terminal cannot: run it in a session, to stop one in the session that started it. |
| 「还没轮到你，不能派。…」 | You are a workflow step that was only woken: say what you need with `pf msg send`. |
| 「没有智能体「…」。现在有：…」, 「写明 --agent 或 --harness。…」 | Named by the user: take the one meant from the list. Your own choice: take none of these, have the work done another way. |
| 「… 尚未就绪…现在能用的：…」 | Rule 7 lists the agent without a harness and the user named no harness: `--harness` with one of these. Any other: change nothing by yourself, tell the user when they named it, else have the work done another way. |
| 「有几个「…」，写编号。…」 | Use the id beside the one meant. |
| 「这个工作空间没绑项目「…」。绑了的：…」 | Take a name from the list. When none is bound, leave `--project` out. |
| 「--project 要和 --agent 一起写。」 | Name an agent, or leave `--project` out. |
| 「这个会话是别的会话派出来的，不能再派别人。…」 | Do it yourself, or say in the answer what should be started. |
| 「试用会话不能派别的智能体。」 | A tryout session cannot start other agents: close tryout or test from an ordinary session. |
| 「这个会话不能联网，派出去的也不能，Antigravity 做不到。…」 | As for 「… 尚未就绪…」 above, with Pi, Claude Code or Codex to choose from. |
| 「你派出去的会话里没有「…」。现在有：…」, 「有几个「…」，写地址。…」 | Take the address from the list. |
| 「你没有派出去的会话。」 | There is nothing of this session's to stop; the user can stop another in its page. |
| 「会话开了，任务没送进去：…」 | The session is there: send the task again with `pf msg send`. |


## Starting a step (`pf agent start --role step`)

A ticket butler starts by itself with its run and may only start steps of its own ticket; a
step cannot call this.

- An awake step is promoted in its session; an explicit `--harness` / `--model` closes that
  session and opens a new one.
- `--resume` continues the step's previous session, one a letter woke included; a step that
  never started opens a new one.
- A step whose `run` is a script is started the same way, without `--model`; the script reads
  `--context`, and its end wakes the butler with `tool.done`.
- `--context` adds text to the brief. For a step already in its formal round it goes into that
  session, in the same round, the same text once. When the session does not take it, the
  command fails with the reason (`DAEMON-409`) and the step keeps running: send the text with
  the `pf msg send` the refusal names, which queues.

A step a letter woke has `PF_ROUND=0`: it may read, run checks, reply to mail, create its own
checkout and write its own `artifacts/`. It does not change the code under review, commit, hand
off or record hub writes until it is dispatched — refusals say 「还没轮到 <step>，当前是
<current>；先用 pf msg send 说」. A tool step (sync, publish, merge) stops all awake members
before it starts. `pf run stop` stops them too, but only for that moment: later mail, and
letters already queued, wake them again; pause or park the ticket to keep them stopped.


## Handing over an agent to save (`pf agent draft`)

`pf agent draft <directory>` puts a new agent (智能体) on the 「智能体」 page as a draft; the user reads
it there and saves it. The directory holds `prompt.md` (the whole prompt) and `agent.json` (`name`,
`note`, and optionally `models`, `access`, `public`); what goes into them is in
`pf help agent-format`.

- It never saves and never changes a saved agent: each call adds a new draft.
- A file that is missing or a value that is not allowed (a name over 60 characters, an unknown
  permission) is refused with what is wrong, exit 1, and no draft is made.
- For the host's user and their sessions; a step or a ticket butler cannot call it.
