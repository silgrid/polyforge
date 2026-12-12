# answer — speak to the current step's agent

The one way to talk to a running work item: a message to its current step,
which also continues a parked or paused one. The butler uses it; a person
asks the butler (anyone may still run it — nothing refuses them).

Execution-plane verb: routed to the local daemon (the answer route). The
daemon hands the words to the work item's in-process Go driver; it never
rewrites them. `pf answer <id> --text "..."` goes to the current step's
agent at any time — an interjection while it runs, or the words that wake a
parked work item (the park's question is in its reason, `pf watch --once`);
the words are recorded in the capsule first, then relayed verbatim into that
agent's own conversation (the live process, or the session its next dispatch
resumes), and the daemon reads none of them — no question id, no option, no
reserved word. To send the
work item back to an earlier step, to let a waivable gate's FAIL through, or
to abandon it, say so in your words: the step's agent reads them and hands
off `rewind --to <step>`, `waive` or `cancel` itself, citing your message
(there is no owner command for the first two). `pf cancel` (`cancel.md`)
abandons a work item directly.

A **parked** or **paused** work item is answered too: the message wakes the step the park belongs to — its own
session after it handed off `blocked`, the step that timed out or kept
exiting without a hand-off, the current step after a pause, a replay of
failed hub writes, and after a `cleanup_failed` park the step-end
process sweep re-runs first and the lane continues the way the park's
reason says (a kept hand-off settles without re-running the step, a
failed dispatch retries with the words). The command opens the work item's door with your own
key first (aihub's resume-parked door; a paused one's `clean_pause`
cleared), then the daemon records the words and claims the work item.
Between the door and that claim the work item is ready at aihub: when this
machine's own pull (the butler's watcher) claims it first, the words go to
that run like an interjection, and an answer that arrives while the park's
close is still sealing waits for the close — neither is refused. A
work item this machine holds no scene of — parked on another machine,
paused with no session here, paused before its workflow started — is
continued by a claim first (the same door, then this machine's claim, or
the holder's in-place resume), and the words then go to its running step;
the command says on stderr how it continued, and when the step does not run
yet it says the words were not recorded (send them again). A park whose
agent could not start (no usable model, a snapshot of another contract or
with keys this pf does not know) is continued the same way after you fix
the cause: the claim composes the step again and parks again when it still
cannot run; or `pf cancel`.

There is no replan move: to change direction tell the step to go back
(`rewind`), or `pf cancel` it and file it again.

**Sealed-head safety.** A parked work item never continues without the
capsule head the sealing daemon recorded at block time; another machine is
refused `DAEMON-518` unless aihub holds that head. When the sealed work is
gone for good and the user explicitly accepts losing it, `pf answer <id>
--text "..." --accept-lost-work` clears the seal in the door's own aihub
transaction (a `parked_seal_abandoned` event records who, when, the head
and the machine) and this machine continues from aihub's chain. Parked
work items only — any other status is refused before anything changes.

## Triggers

- EN: answer the question / reply to the step / here's my answer / tell
  it X / respond to what it's asking / resume it / continue the paused or
  parked one
- 中文: 回答问题 / 它在问我 / 答一下 / 回复它 / 告诉它…… / 恢复执行 / 继续 /
  搁置了继续跑

## Command

```
pf answer <id> --text "..." [--by user] [--accept-lost-work]
```

`--text` is your words — required, verbatim (an owner's `/foo` reaches the
agent as words). `--by` is the answerer's user id recorded with the
message, defaulting to the config's `user_id` / `PF_USER_ID` (the daemon
does not cross-check it against the caller); the CLI refuses locally if no
identity is resolvable. `--by daemon:auto-recommendation` is refused
`DAEMON-400` and nothing is recorded: that author is reserved for the
automatic replies older capsules may carry (the daemon no longer writes
any), which are never an owner authorization (`--per-owner`, waive/rewind/
force-fail, attrs reject them).

## Success

`reply to ask <at> recorded for step <s> (dispatch <n>, at <at>): delivered
to the step's agent` — or `… queued by the step process (a turn is
running); delivered at the turn's next boundary`, `… no step process is
alive; the daemon resumes the session to deliver it`, `… the step process
did not take it (<why>); the step's next dispatch carries it`; `message
recorded for step …` for an interjection (`--json`: `{status, at, kind,
ask_at?, step, spawn_n, delivered, disposition?, note?}`). The agent reads
the words in its next turn and goes on, or parks again; the
daemon never judges whether they answered the question. `pf watch <id>
--once` lists `owner_message` and `delivered` among the events. A woken
park prints `… recorded for step <s> (dispatch <n>, at <at>): the parked
work item is woken — <how it continues>`.

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| `DAEMON-409` (no driver handle) | The work item has no live driver handle (the workflow is between derivations) | Retry shortly, after the daemon re-derives the workflow. |
| `DAEMON-409` (no step agent) | No step agent can be talked to: the workflow is terminal, or no step is in progress under a dispatch | Nothing is running to talk to — check `pf watch <id> --once`. |
| (parks again) `WAKE_CANNOT_START` | The work item is parked and its agent cannot start (no usable model, a failed candidate composition, a lane snapshot of another contract or with keys this pf does not know); the answer's claim parked it again and the words were not recorded | Relay the reason; fix it (e.g. the step's models in `.polyforge.yaml`), then answer again, or `pf cancel <id>`. |
| `DAEMON-518` | The aihub capsule head is not the sealed head, and this machine is not the sealing one | Continue on the machine that sealed it, or `pf cancel <id>`; if the sealed work is gone and the user accepts losing it, `--accept-lost-work`. |
| `AUTH-403` (from the door) | The caller is not the work item's reporter, a project maintainer, an admin or the holding machine's current operator | Ask one of them to continue it. |
| (door refused) `answer: <id> is parked …; opening its door was refused` | aihub refused the resume door with your key (you are not the reporter, a maintainer, an admin or the machine's operator) | Nothing was recorded; ask someone who may resume it. |
| `DAEMON-409` (disabled Cell) | The Cell's execution plane is closed (the error names why) | Nothing was recorded; fix the Cell's cause first. |
| `DAEMON-400` (empty or oversize message) | The `--text` words are blank or over 64 KiB; nothing was recorded | Say it in words, at most 64 KiB (split a longer message). |
| `DAEMON-400` (reserved author) | `--by daemon:auto-recommendation` — the retired automatic-reply identity; nothing was recorded | Use your own user id. |
| `DAEMON-400` (an unknown field) | The request carried a field besides the words and the author (an older client) | Answer with `--text` alone; the step's agent reads the words. |
| `DAEMON-400` `the working directory … is a workspace of N Cells …` | In a shared directory (one directory several Cells map, each with its own projects), the argument is a `wi_…` id (it names no project) or a slug whose project picks none of those Cells — local refusal, exit 1, nothing sent | Nothing was recorded. Name the work item as `<project>#<seq>`; `--profile` only when the owner names the Cell — if the owner did not say which project or Cell, ask, never pick one yourself. |
| `DAEMON-403` (step process — the only 403) | The caller runs inside a step agent's process tree (polyforge#122: the daemon checks the UDS peer, its ancestors and its process group for the step markers) | Questions are a human's to answer — a step agent never answers; answer from your own session. |
| `DAEMON-404` | No local job for this work item | The work item is not running on this machine — answer from the machine that runs it. |
| (no code) `answer: --text is required` / `… identity required` | Local usage refusal | Fill in the required flags; no request left the machine. |
| `dial unix …` | The station is not answering | Tell the owner to start the station (the host's service manager runs it) (or check `--socket`). |

A step asks no question while it runs: a decision only a
person can take parks the work item, its question in the park's reason, and
your message wakes it (above); the daemon itself asks nothing.
