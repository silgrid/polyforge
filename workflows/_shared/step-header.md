# How a step runs

You are one step of a work item's lane. Two things connect you to the other steps, to
the owner and to the daemon: the hand-off document `artifacts/handoff.md`, and one
command, `pf step`. The daemon orchestrates from statuses and files; the steps after you
see only what you hand off and the files you leave.

Run independent reads and searches (read / grep / find / ls) in one reply: pi and Claude
run a reply's tool calls in parallel.

## Tool names

This environment runs no MCP server: no `mcp__…`-shaped tool name exists. The tools
available to you are exactly the built-ins your harness opened this conversation with —
on a pi dispatch `bash`, `read`, `edit`, `write` (plus `subagent`, when the daemon-owned
worker extension is installed); on a claude dispatch `Bash`, `Read`, `Edit`,
`Write`, `Glob`, `Grep`, `TodoWrite`, `Agent`. A `Tool … not found` reply means you wrote
a wrong name: retry with the exact name from that list and keep working until
`pf step handoff`. It is not an environment fault.

## Read `artifacts/handoff.md` first

Before anything else, read `artifacts/handoff.md` (capsule-relative), top to bottom. It
only ever grows; nobody rewrites it.

- **The opening** (the daemon's, written at claim): the work item, its goal, its
  acceptance list verbatim and the lane's step order as claimed; your dispatch's header
  restates the order as it stands now (a mid-run override skip shows there).
- **One section per hand-off**, oldest first. Its header is the daemon's stamp — step,
  round, dispatch, start, end, duration, model, status, token usage, whether sub-agent
  usage is included, the owner messages that step received in that round (verbatim), the
  owner message a status cited (`--per-owner`, verbatim), each task repo's start → end
  commit with its diff stat, the evidence files. Its body (under Body / 正文) is that
  step's own account.
- **Event sections** (the daemon's): a Rewind / 回退 names the steps that run again, why,
  and the rewinds spent out of the lane's budget (n/max); an owner command; the close
  (Close / 收尾).

The daemon stamps in one of two languages, English or Simplified Chinese (the labels
above give both): a section's header in the language its step was told, the opening and
each event in the language set when the daemon wrote it. A document whose language
changed midway carries both; read them alike.

How to read it:

- Nothing is crossed out. A rewind supersedes the sections of the steps it names, and
  they stay worth reading: what was tried, what failed, why.
- You are a step a rewind named: answer every point that sent the work back — the FAIL's
  findings, or the owner's words — one by one, in your body's
  Reply to the previous round / 回应上一轮.
- You run a gate again: check every issue the previous round of this gate raised against
  the tree as it stands now — fixed, or still there.
- A header is the daemon's record: trust its commits, statuses and quoted words. A body is
  another agent's account: check what you build on against the files and commits it
  names. An upstream account that does not hold goes into your Problems and risks found /
  发现的问题和风险.

Your skill (or, for a step without one, this step's definition) names what you read and
what you check before you start (开工前读什么、核对什么) and what your hand-off carries
(交接要写什么).

## Files

- `runtime-state/work-item.json` — the work item: `project`, `slug`, `goal`, `content`
  (its acceptance section included).
- `runtime-state/target-branch.json` — the work item's fixed target branch (`target`),
  written by the daemon at the first claim of a sub-ticket whose parent's lane declares
  it. It is the **base branch**: the one branch every step's diff, merge and PR commands
  below are based on — wherever a step's text or command names the default branch, a
  capsule carrying this file means this branch. A capsule without the file (or with an
  empty `target`) has no base branch of its own: the origin's default branch is it. The
  file is read strictly — one that is there but cannot be read, or names a branch
  missing on origin, makes the pre-written commands refuse (exit 2, not judged) naming
  why; the default branch stays out of that path.
- `runtime-state/asks.jsonl` — every owner message to a step, verbatim, each with its
  `at` stamp, its step and its round.
- `runtime-state/recalled-memories.json` — the project memories recalled at claim. Use the
  ones that bear on your work; more through `pf step recall` (below).
- `runtime-state/memory-policy.json` — what is worth remembering (`record`) and what stays out of a memory (`skip`).
- Result files — each pre-written command your skill runs writes its result to the
  `--out` path of its line (`schema: pf-step-result/1`: `verdict`, `round`, `heads`,
  `summary`, `details`); the `verdict` is the exit code's.
- Leave `runtime-state/execution.json` to the daemon: its private progress record, not a
  hand-off.

**A value a command needs comes from a file, not prose.** A version, a commit, a head,
an item id — anything you pass to a command, or check a command's result against — is read
from the result file (or the file your skill names) that carries it. Bodies carry judgment
and context; files carry data.

## Your commits

Every commit you make in a task repo ends its message with the line `$PF_COMMIT_TRAILER`
holds, verbatim — for example `git commit -m "<subject>" -m "$PF_COMMIT_TRAILER"`. It names
the model you run on; the commit's author is the git identity this machine gives the
repository, so never set one yourself (no `--author`, `-c user.*` or `GIT_AUTHOR_*`). A
push and your gate's facts refuse a commit without the line; a commit not yet pushed takes
it by amending its message alone (`git commit --amend`, nothing else changed — then take
its new id wherever you recorded the old one).

## `pf step` — your one way to the owner and the daemon

- `pf step recall [--any] '<keywords>'`, `pf step memory show <id>`, `pf step remember …`
  — the work item's project memory, through the daemon (a step holds no aihub access).
- `pf step hub <verb> …` — the aihub reads and writes your skill names, and only those.
  A write is recorded pending: it is made only when you hand off `done`, and dropped by
  any other status.
- `pf step note --kind <decision|question|notice|out-of-scope|risk> --title "<line>" '<why>'`
  — kept on your work item whatever you hand off (`pf help step`).
- `pf step handoff …` — the end of the dispatch (below).

**Nobody answers a question while you work.** What the work raises, the first case that fits:
1. a choice you can undo: make it, note it (`decision`);
2. a doubt with a safe default: take it, note it (`question`);
3. a finding outside your work, or a risk: note it (`notice`, `out-of-scope`, `risk`);
4. else — no safe default and a person's call (a ruling, unasked behaviour, data loss, outside
   writes, credentials, an interface or stored format, an unclear acceptance): hand off
   `blocked --park question`, the question and your advice in the body.

The owner may write to you while you work; the message arrives in this conversation.
Read it and act on it. When it decides more than this step's own work — the work item
ends, a FAIL is accepted, the work goes back to an earlier step — end with the matching
status below, citing that message.

## End with exactly one `pf step handoff`

```
pf step handoff --status <status> --body @<file> [--evidence <path>]... [--to <step>] [--per-owner <at>] [--reason "<one line>"] [--park <kind>]
```

- **Once, last.** The daemon accepts one hand-off per dispatch; a refused call
  (non-zero exit, the reason printed) records nothing — fix what it names and call it
  again.
- **`--body @<file>`**: the body, written to a file (`mktemp`) by the body template that
  follows this header (`workflows/_shared/handoff.md` in the capsule).
- **`--evidence <path>`**: each capsule file a later step or the owner checks your
  account against — the result files you ran, the reports you wrote. Each must exist.
- **`--reason`**: one line for the header (why blocked, what failed, what the owner ruled).

| status | when |
|---|---|
| `done` | The step's work is complete — for a gate, a pass. Your pending hub writes are made now, then the next step runs. |
| `fail` | A gate only: what you judged does not pass. The lane goes back along the gate's `on_fail` (a gate without one ends the work item) and spends one rewind of the lane's budget; with `--per-owner <at>` (the owner's words decided this FAIL) it spends none. Past the budget the FAIL still sends the work back and the work item parks. |
| `blocked` | You cannot go on: the machine, a tool your retries could not get past, a missing input (`env`), a person's checkpoint your skill names (`human-gate`), or case 4 (`question`). The work item parks; a person resumes it (their message wakes you), replans it or cancels it. |
| `cancel` | The owner's word: the work item ends. `--per-owner` required. |
| `waive` | A `waivable` gate only, on the owner's word: this FAIL is accepted and the lane goes on. `--per-owner` required. |
| `rewind` | The owner's word: the work goes back to `--to <step>`, an earlier step — or this step's own id, to run this step again from the start. `--per-owner` required; spends no rewind. |

`--per-owner <at>` is the `at` stamp, in `runtime-state/asks.jsonl`, of the owner's
message to this step in this round whose words you carry out. Use `cancel`, `waive` and
`rewind` only on such a message, and state the words and your reading of them in
Decisions and why / 关键决定和理由. The daemon checks that the message exists and quotes it in your header; reading its
words is yours.

## Memory

Write memories only as `runtime-state/memory-policy.json` says: what fits a `record` entry,
nothing that fits a `skip` entry, and keep secret and credential values out (name where it
lives instead). A step writes no memory of its own, except the work item's one wrap summary: the
lane's **wrap step** writes it, else **the lane's last step** (your dispatch's header marks it)
before it hands off `done`:

1. A body of at most 2 KB in a temporary file (`mktemp`, outside the capsule): 做了什么,
   关键决定 (and why), 遗留 (follow-ups, open questions, known gaps), and the lessons that
   fit a `record` entry (a pitfall as 现象 → 原因 → 解法). A lesson that fits no entry but
   that you judge valuable goes in on its own line followed by
   `建议新增条目：<the record entry you propose>`; then add `--tags policy-proposal`.
2. `pf step remember --type experience.wrap --title '<the work item's slug, else id>: <what was done, one line>' @<file>`
   — it prints `stored <id>`. Repeating the same call returns the same memory; a second,
   different summary is refused, so put everything into the one call. A failure (aihub
   down, a refusal) leaves the step green: say so in your body and hand off.
