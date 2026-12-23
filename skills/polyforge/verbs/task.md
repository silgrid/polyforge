# task — the daemon's one-shot task agents (`pf task`)

Execution-plane verb: the whole `pf task` face lives on the local daemon's
unix-socket face. A task is ONE fresh harness agent the daemon itself
starts from a free-text prompt — the pre-submit analysis (below) — running
under a hard wall-clock and token budget in a mapped project's workspace;
no session reuse, no resume. The session reads, and may cancel, the tasks
the daemon runs; it starts none: a read-only errand runs in the session's
own sub-agent (below), never through `pf task`.

## Triggers

- EN: outsource a research errand / have a fresh agent look into X / start
  a background investigation / what tasks are running / read that task's
  report / cancel that task
- 中文: 起个任务 / 外包给一个新 agent / 调研一下 X / 派个只读跑腿 / 让新 agent
  先看看 / 现在有哪些任务在跑 / 看那个任务的报告 / 取消那个任务

## Command

```
pf task list [--json]
pf task show <id> [--json]
pf task cancel <id>
```

A task id is `task_` + 16 lowercase hex.

## Errands: the session's own sub-agent

Research, analysis, a report or a pre-review the owner asks for is a
read-only errand: a read-only errand runs in the session's own sub-agent
(the harness's sub-agent tool — Claude Code's Agent tool, pi's subagents),
never through `pf task`. A sub-agent receives a brief, not the
conversation: whatever the brief leaves out it cannot ask about. Draft it
with these items:

- **目标** — the question to answer or the errand to run, in one sentence.
- **交付物** — what "done" looks like and the shape of the answer (a report, a
  comparison, a verdict, a pre-review).
- **范围** — which sources, trees or topics are in scope, and explicitly what
  is out of scope.
- **输出约束** — the brief states the sub-agent's output constraints
  explicitly (SKILL.md session rule 9's six duties, bound here to the
  session's own directories, session rule 2): raw material — full command
  output, logs, exports — lands complete in the session's raw batch under
  `scratch/raw/` and its other output under the session's run directory's
  `agents/<id>/`, both full paths named in the brief, and the report back
  to the session carries only a summary and an evidence index — paths,
  line ranges or JSON pointers, with hashes — that the session can read on
  from; no tool return exceeds rule 9's bound.

## Boundary: a read-only errand, never a code change

An errand — a sub-agent's or a task's — is research, analysis, a report or
a pre-review, never a code change. A code change, branch, commit or PR goes
through a ticket (`pf file create --bundle <lane>` + `pf submit`,
`verbs/execute-intent.md`); an errand owns no work item and produces no
deliverable.

The **pre-submit analysis** (polyforge#27, polyforge#72) is the one task
that writes: when `pf file create` files a ticket on a lane that requires
acceptance with no `## 分析` section, the daemon schedules an analysis task
over the ticket and the code it touches (queued when the task lane is full;
re-queued at most twice when interrupted). It follows the 9-item report
(the format lives once in `verbs/submit.md`, the analysis check), answers
what one run can answer with a small prototype in its scratch directory
(never in the workspace), and writes
its draft as it goes with `pf task analysis-write --content <text|@file|->`
— the ONE write a task may make, replacing only the analyzed ticket's
`## 分析` section (a task carrying no analysis binding is refused, as is any
other ticket). Each candidate model starts from the ticket as it stands, so
what an earlier candidate wrote is kept and continued. A stopped analysis
leaves a comment on the ticket naming the cause and how far it got; a
finished one is left by the daemon waiting on its owner in `needs_owner` (or
an independent plan review task first — that review is the other task that
writes, through the same command, into the ticket's `## 方案审查` section
only; after the owner confirms, the ticket becomes ready). Before it runs, the daemon refreshes each of the ticket's repositories'
default branch from its remote into the workspace clone's remote-tracking
refs (its working tree and local branches stay untouched), clones that head
into the task's scratch directory and names the clones in the prompt. When
the refresh fails, the analysis still runs from the cached head and the
prompt row marks that clone as possibly not the latest; the analysis lists its project's work items with
`pf task queue` (a running task's one project read), compares the ticket
with each in item 4 and ends it with `依赖：after #N` (or `依赖：无`) — the
daemon, and `pf file analysis confirm`, turn each `after #N` into a blocks
edge when the ticket is made ready. A sub-agent's analysis errand does not write the ticket: the session writes
its report (`pf file edit <id> --content @file`).

- The task process carries its scratch directories (polyforge#121):
  the daemon creates `scratch/tasks/<task id>/` and the task's own raw
  batch `scratch/raw/<yyyy-mm-dd-hhmmss>-<task id>-<unique suffix>/` before the
  dispatch and hands them both ways — `PF_SCRATCH_DIR` and
  `PF_SCRATCH_RAW_DIR` in the environment, and the same absolute paths
  in the prompt's closing `# Scratch` section. A task's disposable
  output (logs, downloads, intermediate extracts) goes there — raw data
  (batch JSON, logs, downloaded archives, history exports) into the raw
  batch — and nowhere else in the workspace. The directories are kept
  by the layout's retention: raw 3 days, tasks 14 days, whole
  directories, `pf doctor --prune-scratch` reclaims them.
- The task process carries `PF_TASK_ID` (with `PF_DAEMON_ID`) and its
  dispatch token `PF_TASK_TOKEN`: the station refuses every mutating
  unix-socket request carrying that token with `DAEMON-403`, and `pf`
  refuses every write verb locally before any config read or network call —
  except `pf task analysis-write` from a running analysis task (above). Its
  reads stay open (`pf recall`, `pf memory show`, `pf watch <wi> --once`,
  `pf task queue`).
- There is no supported bypass. Do not teach or attempt one — unsetting the
  markers, `setsid`/`env -i`, or a raw call to the hub are not a path. Treat
  `DAEMON-403` as a stop and route the code work into a ticket instead.
- Trust equals a session agent's: there is no OS-level sandbox, so the task
  may read and write what the human's session may on the same filesystem and
  network. Scope its prompt accordingly.
- Tool surface: a task gets the standard set (claude
  `Read,Glob,Grep,Bash,WebSearch,WebFetch`; pi `read,grep,find,ls,bash`).

## Lifecycle and retention

- `list` shows the retained tasks (id, project, state, age); its `--json`
  rows also carry `prompt_summary` (the prompt's first non-empty line, at
  most 120 code points; empty for an empty prompt), `reporter` and
  `report_tail`, and never the full prompt or the full report — those stay
  on `pf task show`.
  - In a shared directory (one several Cells map, each with its own
    projects, polyforge#291; no `--profile` / `PF_PROFILE` naming one)
    `list` covers every such Cell: the table is CELL, ID, PROJECT, STATE,
    AGE and every `--json` task carries `cell`; a Cell's read failure fails
    the verb naming it (`task list: Cell <name>: …`).
  - `reporter` is the spawner's display name as a human member of the
    task's project, else `machine`. Its trust is self-asserted: the id comes
    from `PF_USER_ID` (else `config.toml` `user_id`), the same trust as a work
    item's `origin.owner`, not an authenticated identity. It is a spawn-time
    snapshot: a later rename or an aihub outage does not change it.
  - `report_tail` is the report's last non-empty line (at most 200 code
    points, `…` + the last 199 when longer), unmasked, `""` while running or
    for an empty report — never the error. Read the full report with
    `pf task show <id>`.
  - `candidate` is the attempt's `<harness>:<model>` string (absent before
    the first attempt starts), and a **running** task's row and its
    `pf task show --json` document carry `context` (polyforge#230): `tokens`,
    `model`, `as_of` and, only when the harness reported that model's window,
    `window` and `percent`. It is the conversation's fill counted from the
    attempt's own stream with the same transcript fold the step lane's job
    `context` uses — not `tokens_consumed`, which is the cumulative fresh
    budget spend. The daemon clears it at the terminal transition, so a
    finished task never carries it; the human `pf task show` text output does
    not show it (a `--json` field only).
- `show <id>` prints the budget usage and the report (its
  `--json` also carries the full prompt); `cancel <id>` asks the daemon to
  stop a running task.
- States: `running`, then exactly one of `completed`, `capped` (a budget was
  hit — the partial report is kept and marked truncated), `failed` (every
  candidate errored) or `interrupted` (`cancel` or a daemon restart).
- At most `max_tasks` tasks run per Host (`[host]`, default 2;
  every Cell's tasks share it); an analysis task beyond the bound waits in
  the daemon's queue. Tasks take no `max_jobs` slot.
- Reports stay on this machine: the store keeps the newest 50 entries and the
  last 7 days, oldest removed first. Nothing is uploaded to AIHub or memory.
- A station restart marks a running task `interrupted` and never resumes
  it; an analysis task is re-queued at most twice (above).

## Presentation (回投呈现)

A finished task ends `completed`, or `failed` / `capped` / `interrupted`,
which count as needing the owner; `pf task list` shows its state and the
report's tail, `pf task show <id>` the full report. Nothing wakes the
session: a task's end **does not trigger an agent turn**. When the owner
brings it to you, present it like a message and let the owner decide; never
answer or retry on your own.

## Failure branches

| Code / refusal | When | What to tell the owner |
|---|---|---|
| `DAEMON-400` `the working directory … is a workspace of N Cells …` | in a shared directory (one directory several Cells map, each with its own projects): `show <id>` / `cancel <id>` (a task id names no project) without `--profile` — local refusal, exit 1, nothing sent | Nothing was canceled. Take `--profile` with the Cell the owner names (`pf task list` shows each task's CELL there) — if the owner did not say which Cell, ask, never pick a `--profile` yourself. |
| `DAEMON-409` `task is not running` / `DAEMON-404` `no such task` | cancel of an already-terminal or unknown task | Read `pf task show <id>` — it already ended (or check the id). |
| `DAEMON-403` | a write verb from inside a task or a step (cancel, and inside a task every verb but its reads) | The caller is a task/step process: the human session runs the verb; code work routes into a ticket. |
| `dial unix …` | the station is not answering | Nothing is running here — tell the owner to start the station (the host's service manager runs it) and suggest `pf doctor` (or check the socket path). |

A local `pf: task …` line (exit 1, no typed code) means a local refusal before
any wire call — an unknown action, a missing id.

## Notes

- This fragment is for the interactive session, not a step or task agent:
  `cancel` is a daemon write (refused there), and inside a task even
  `list` / `show` are refused — a task reads memories and watch snapshots
  only.
- Full detail of the surface (JSON fields, retention layout, guard wording)
  lives in `docs/reference/commands.md`; this fragment owns the
  session-operational discipline and the routing decision.
