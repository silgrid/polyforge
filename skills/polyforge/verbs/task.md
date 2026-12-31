# task — the daemon's one-shot task agents (`pf task`)

Execution-plane verb: the whole `pf task` face lives on the local daemon's
unix-socket face. A task is ONE fresh harness agent the daemon itself
starts from a free-text prompt — today only the page's analysis of a lane's
past runs — running under a hard wall-clock and token budget in a mapped
project's workspace; no session reuse, no resume. The session reads, and may
cancel, the tasks the daemon runs; it starts none: a read-only errand runs in
the session's own sub-agent (below), never through `pf task`.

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

Research, analysis or a report the owner asks for, no agent named, is a
read-only errand: a read-only errand runs in the session's own sub-agent
(the harness's sub-agent tool — Claude Code's Agent tool, pi's subagents),
in Antigravity in a session of its own (`pf agent start --harness antigravity`),
never through `pf task`. A second look at a change is for an agent the
host's session rules list (rule 7, those with 「会话可以自己派它」 on), such as
代码审查 (`verbs/message.md`), and a pre-review here when none fits; the order is
`SKILL.md`, 「Who does a piece of work」. A sub-agent receives a brief, not the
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

A ticket's plan review goes to the agent 审方案 (`plan-review`), else to a
sub-agent as such an errand (`skills/ticket-talk/SKILL.md`, step 5): neither
writes the ticket, and no task prepares one.

- The task process carries its scratch directories:
  the daemon creates `scratch/tasks/<task id>/` and the task's own raw
  batch `scratch/raw/<yyyy-mm-dd-hhmmss>-<task id>-<unique suffix>/` before the
  dispatch and hands them both ways — `PF_SCRATCH_DIR` and
  `PF_SCRATCH_RAW_DIR` in the environment, and the same absolute paths
  in the prompt's closing `# Scratch` section. A task's disposable
  output (logs, downloads, intermediate extracts) goes there — raw data
  (batch JSON, logs, downloaded archives, history exports) into the raw
  batch — and nowhere else in the workspace. The directories are kept
  by the layout's retention: raw 3 days, tasks 14 days, whole
  directories, the host's daily cleaning reclaims them. What must outlast
  that goes to `scratch/keep/`.
- The task process carries `PF_TASK_ID` (with `PF_DAEMON_ID`) and its
  dispatch token `PF_TASK_TOKEN`: the station refuses every mutating
  unix-socket request carrying that token with `DAEMON-403`, and `pf`
  refuses every write verb locally before any config read or network call.
  Its reads stay open (`pf recall`, `pf memory show`, `pf watch <wi> --once`).
- There is no supported bypass. Do not teach or attempt one — unsetting the
  markers, `setsid`/`env -i`, or a raw call to the hub are not a path. Treat
  `DAEMON-403` as a stop and route the code work into a ticket instead.
- Trust equals a session agent's: there is no OS-level sandbox, so the task
  may read and write what the human's session may on the same filesystem and
  network, `config.toml` and its key included. The refusals guard against
  accidents; they are no boundary. Scope its prompt accordingly.
- Tool surface: a task gets the standard set (claude
  `Read,Glob,Grep,Bash,WebSearch,WebFetch`; pi `read,grep,find,ls,bash`).

## Lifecycle and retention

- `list` shows the retained tasks (id, project, state, age); its `--json`
  rows also carry `prompt_summary` (the prompt's first non-empty line, at
  most 120 code points; empty for an empty prompt), `reporter` and
  `report_tail`, and never the full prompt or the full report — those stay
  on `pf task show`.
  - `reporter` is `machine`: the station itself starts the tasks.
  - `report_tail` is the report's last non-empty line (at most 200 code
    points, `…` + the last 199 when longer), unmasked, `""` while running or
    for an empty report — never the error. Read the full report with
    `pf task show <id>`.
  - `candidate` is the attempt's `<harness>:<model>` string (absent before
    the first attempt starts), and a **running** task's row and its
    `pf task show --json` document carry `context`: `tokens`,
    `model`, `as_of` and, only when the harness reported that model's window,
    `window` and `percent`. It is the conversation's fill counted from the
    attempt's own stream with the same transcript fold the step lane's job
    `context` uses — not `tokens_consumed`, which is the cumulative fresh
    budget spend. The daemon clears it at the terminal transition, so a
    finished task never carries it. `max_duration_ns` and `wall_consumed_ns` are
    integer nanoseconds; while a task runs the second is the time since its start.
- `show <id>` prints the budget usage, each ended candidate (`stuck:` or
  `failed:`, `attempts` in `--json`) and the report (its `--json` also carries
  the full prompt); `cancel <id>` asks the daemon to
  stop a running task.
- States: `running`, then exactly one of `completed`, `capped` (a budget was
  hit — the partial report is kept and marked truncated), `failed` (every
  candidate errored) or `interrupted` (`cancel` or a daemon restart).
- Budgets, fixed: 40 minutes and 1000000 fresh tokens (uncached input, cache
  writes and output; a cache read is not charged again), killed on crossing.
- The candidates are `host.default_models`, in order; Antigravity cannot run a
  task and is skipped. A rate limit or an unavailable upstream runs the same
  candidate again after 1 s, then 2 s, then moves on; a stuck one or any other
  failure moves on at once; the last candidate keeps backing off until the
  budget ends (`capped`).
- At most `max_tasks` tasks run per Host (`[host]`, default 2;
  every Cell's tasks share it). Tasks take no `max_jobs` slot.
- Reports stay on this machine: the store keeps the newest 50 entries and the
  last 7 days, oldest removed first. Nothing is uploaded to AIHub or memory.
- A station restart marks a running task `interrupted` and never resumes
  it.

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
| `DAEMON-409` `task is not running` / `DAEMON-404` `no such task` | cancel of an already-terminal or unknown task | Read `pf task show <id>` — it already ended (or check the id). |
