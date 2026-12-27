# watch — watch a work item's progress (`pf watch`)

Execution-plane verb: routed to the local daemon. One command for a work
item's snapshot, or one of its step agents' conversation. Nothing here is
resident: this verb starts no watcher, keeps no subscription and has no
wake-up line — the human sees what waits on them in the host page's work
item view. A session that promised the owner a follow-up starts its own
monitor under SKILL.md's follow-up rule (`Rules for you`, rule 4); that
monitor calls `pf watch <wi> --once`, never a resident mode of this verb.

A snapshot targets one Cell (one per AIHub profile): `--profile`, else
`PF_PROFILE`, else the cwd's mapped Cell, else `default` — never chosen by
you.

## Triggers

- EN: how's it going / show progress / what step is it on / any events /
  is it asking anything / what's the latest / keep an eye on it / what needs
  me / anything waiting on me / what did the agent do / show the step's
  conversation
- 中文: 看看进度 / 跑到哪了 / 观察一下 / 到哪一步了 / 它在问我什么吗 / 最新状态 / 盯着 /
  有什么要我处理的 / 有哪些在等我 / 这一步 agent 都干了什么 / 看看它的对话记录

## Command

```
pf watch --host
pf watch --events [--topics LIST] [--since EPOCH:SEQ] [--once]
pf watch <id> --once [--json] [--after N] [--events N] [--artifact <relpath>]
                                     # one snapshot of a work item
pf watch <id> --transcript [--step <id>] [--round N] [--spawn N] [--after N] [--limit N] [--max-chars N] [--json]
                                     # one step agent's conversation, from the capsule on this machine
```

`--once` is the pull, headed `work item:  polyforge#140 (wi_…)` (the slug,
the id beside it): status, in the work item state words `pf queue` shows
(`running`, `needs input`, `done`, `failed`, `parked`, `canceled`, `paused`,
or `queued/preparing` for a work item the daemon has not registered yet;
the `workflow:` line shows the reported outcome, e.g.
`completed` or `blocked`), the current step with its status and — only while
the step runs in a running workflow — how long it has run (`build
(in_progress, running 4m12s)`; a done step or one a blocked workflow parks
shows its status alone: `merge (done)`), the age of
the last work signal when known, the pending question's id and text, the
latest events, and last the run notes its steps recorded (`notes:` — how many,
how many pending, one line each: id, kind, state, title; nothing when there
are none; `notes: unavailable (<reason>)` when its AIHub cannot answer, exit
still 0). `--json` is the daemon's raw watch snapshot, without the notes
(`pf file note list <wi> --json` reads them). The station projects the current step, round and counted rework from
the run ledger. Use `pf watch --events` to follow topics; resume with
`--since EPOCH:SEQ` or fetch a fresh snapshot if history is unavailable.

A ticket waiting for the server landing lock (polyforge#245 epic 3/3) adds
one line after the status: `landing:    等待合入锁 #N — repo (branch)` with
its 1-based `position` and the lock keys. A snapshot whose source is older
than 15 s says `（陈旧）` and keeps its last position; a stale value with
no key shows no landing line at all (never a fabricated `#?`). No readable
snapshot says `锁状态不可用` and invents no position. The raw snapshot field
is `landing_lock` (state waiting|none|stale|unavailable, observed_at,
as_of, keys:[{repo, branch, position, since}]); a remote progress failure
may answer `lock_only: true` with a controlled `progress_error`, shown as
`progress:   不可用（<code>）`, and only this ticket's queue entries are
shown — never the holder, a token or another ticket id.

`--artifact <relpath>` (with `--once`) prints one capsule file,
`artifacts/<relpath>`, instead of the snapshot — from the local holder or
through the signed relay of a remote one; for a work item that is not
running it prints only the pointer.

`--transcript` prints one step agent's conversation instead of the
snapshot — its messages, its tool calls with their arguments and the
tool results, in order — read from the work item's capsule on this
machine (a running or a finished work item; none on another machine).
It selects one step's round (`--step`, `--round`; default the latest
dispatch's step and that step's latest round) or one dispatch
(`--spawn N`, not with the other two); the answer's `dispatches` lists
every dispatch (spawn, step, round, harness, `running`). Entries are
numbered `seq`; a page is `--limit` entries (default 200) above
`--after`, each text or tool input cut to `--max-chars` (default 4000)
and marked `truncated`. A running step shows what its harness has
written so far: repeat with `--after <next_after>` for what follows.
`--json` is the daemon's answer (docs/reference/commands.md has its
shape). Quote what it shows as the agent's record, not as a decision:
the snapshot (`--once`) stays the authority on the work item's state.

## What needs the human: `pf watch --host`, then `pf watch <wi> --once`

There is no machine-level feed of decisions. "What needs me?" is one
`pf watch --host` (the jobs this machine runs; a job asking a question shows
the question's id under QUESTION), then one `pf watch <wi> --once` for each
work item it shows waiting — the snapshot carries the status, the pending
question's id and text and the latest events. A work item that stopped
(parked, failed) is listed by `pf queue` with that status
(`verbs/queue.md`). Show each question verbatim; never answer it yourself (`verbs/answer.md`
takes only the human's own words). A `carrier_push_failed` event means the
work item's commits in that task repo could not be saved to aihub, so a
`pf answer` after a block may lose them; the git error (or the refusal
reason) is in the same events. A background task's terminal is no decision
to act on: `pf task list` shows it and `pf task show <id>` has the full
report — present it to the owner and let the owner decide.

`pf watch --host` and `pf watch <id> --once` name the work item by its
slug (`polyforge#140`); the id stands in only when no slug is known. Quote a
slug when you pass it back (`pf watch 'polyforge#140' --once`) — `#` is a zsh
glob character.

When a snapshot presents a work item as done, read its
delivered follow-ups before presenting the completion: run the Present step in
`verbs/followup.md` for it. Work closed by hand runs Ingest first (the PR body's
follow-up section or the capsule's `artifacts/delivery.md`; if neither is
reachable, say so and ask — never assume the list is empty). The snapshot carries no count and no list,
so this lookup is the session's own step, not a fact the daemon already
checked.

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| `DAEMON-400` | Bad cursor; `--transcript` with `--spawn` beside `--step`/`--round`, or a value out of range | Fix the invocation. |
| `DAEMON-400` `the working directory … is a workspace of N Cells …` | `<id> --once` or `<id> --transcript` in a shared directory (one directory several Cells map, each with its own projects) with a `wi_…` id (it names no project) or a slug whose project picks none of those Cells — local refusal, exit 1, nothing sent | Name the work item as `<project>#<seq>` (quoted); `--profile` only when the owner names the Cell — if the owner did not say which project or Cell, ask, never pick one yourself. |
| `DAEMON-403` (`--transcript`) | Run from a step process tree | A step never reads transcripts through the daemon; the human's session (or the workstation) runs it. |
| `CORE-404` (`--once`) `work item <id> is unknown or unreadable at aihub` | Neither aihub nor this machine knows the work item: no job, no capsule, no recorded event | Check the id. A work item this machine released because aihub no longer has it still answers its events (the last is `work_item_gone`, naming why) — but only by its `wi_…` id, since a `<project>#<seq>` no longer resolves. |
| `CORE-404` (`--transcript`) | No capsule of the work item on this machine | The conversation is on the machine that ran it; say so — never guess its content. |
| `dial unix …` | The station is not answering | Nothing is executing here — tell the owner to start the station (open the Polyforge app and connect to this host) and stop (or check `--socket`). |

Progress is never a second authority: the step fields are a live direct read of
the capsule's execution record; the events are news, not state.
