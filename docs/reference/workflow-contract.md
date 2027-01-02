# Workflow contract — lane format 1

A lane tells the ticket butler how to run a work item. The host starts that
butler when it opens the ticket, and the engine checks what the lane says a
finished run must have before it closes the ticket. The header names the
steps and what to check; the Markdown tells the butler **when to act**. A
step brief addresses the agent doing one piece of work. To start from a
working directory, see [A user lane, end to end](#a-user-lane-end-to-end).

## 车道格式 1

`LANE.md` starts with a YAML mapping between two lines containing `---`.
Everything after the closing delimiter is Markdown. The wire type is
[`LaneHeader`](../../packages/contract/src/lane.ts). Change the format
number when the contract changes: readers reject a different `format`
rather than translating it. This number is independent of a published
lane's version and of a host Bundle's release number.

### Header keys

| Key | Required | Meaning |
| --- | --- | --- |
| `format` | yes | Integer `1`. |
| `lane` | yes | Directory name. Nonempty; no slash or backslash, no initial dot or underscore. `session` is reserved: it marks a work item the main session works, which no workflow runs. |
| `summary` | yes | Nonempty string describing the goal. |
| `steps` | yes | Nonempty list of step mappings. Declaration order defines the implicit sequential successor when a step omits `next`; explicit `next` edges define the actual DAG topology, and steps reachable only through conditional branches are excluded from main-path step counts. |
| `max_rework` | no | Nonnegative integer, default `2`. When the allowance is spent another counted return parks the item for the owner unless the decision cites the owner's permission (`--per-owner`). |
| `acceptance` | no | Ticket-registered field (`TICKET_LANE_FIELDS`). `required` by default. `none` removes the acceptance and plan-review requirement. |
| `exclusive` | no | Boolean. `true` limits the lane to one item at a time in a project. A second one is claimed but does not start (「启动失败」); click 「重试」 on its card when the first has ended. |
| `branch` | no | Ticket-registered field (`TICKET_LANE_FIELDS`). Child branch template, e.g. `epic/{seq}`. |
| `fits` | no | Ticket-registered field (`TICKET_LANE_FIELDS`). Mapping with a nonempty `conf_paths` string, e.g. `{conf_paths: docs_path}` for lane selection. |
| `params` | no | Parameter names to string defaults. Quote numbers and booleans; the step receives values as `PF_PARAM_*`. |
| `done` | no | What a finished run must have: a list written like a step's `owes`. Every entry must appear in some step's `owes`. See [Completing a run](#completing-a-run). |
| `pipelines` | no | Nonempty list of per-unit pipeline segments (`{steps, concurrent?, progress, label?}`). `steps` names at least two distinct `session` steps (disjoint across segments); `concurrent` is a subset of `steps` whose units run in parallel; `progress` is a capsule-relative file path (no empty segments, `.`, `..`, NUL, or drive prefix) holding format-1 JSON `{format: 1, units: [{id, step, state, label?, note?, waiting_for?}]}` where `step` is in `steps`, `state` is one of `waiting`/`running`/`done`/`rework`/`failed`, and extra resume fields are ignored; `label` is an optional single-line box title. Used for DAG rendering, unit progress display and validation; does not change engine dispatch. |

A ticket's plan is reviewed in the session and recorded with
`pf file review <wi>`; change the plan and review it again before the owner
confirms. The review checks the lane's `fits`.

### Step keys

| Key | Required | Meaning |
| --- | --- | --- |
| `id` | yes | Unique in the lane; matches `[a-z][a-z0-9-]*`. `session` and `butler` are reserved. Used in decisions, overrides and evidence. |
| `run` | yes | `session` for an agent, `tool:<name>` for a registered action (tickets register `tool:sync`, `tool:publish`, `tool:merge`, plus the inline script action `checks`), or `scripts/<name>.ts` for [your own script](#your-own-script). |
| `brief` | for sessions | Path to an existing Markdown file relative to the lane, without empty, `.` or `..` components. Sync may carry a conflict brief; a script step has none. |
| `budget` | for scripts | Positive duration such as `1h30m` (units `h`, `m`, `s`, `ms`); otherwise the host step timeout. On expiry the session or the script is stopped and the butler notified. |
| `interrupt` | no | Only on a script step, and only `never`: a host update waits for the script to finish, at most its `budget`. Without it the update stops the script. |
| `metric` | no | Ticket-registered field (`TICKET_LANE_FIELDS`). Summary column the step's rounds fill: `review`, `fixup` or `verification`. A `review` step's handoff `verdict` must be `merge`, `fixup` or `redo`; other steps' `verdict` is unrestricted. |
| `back` | no | List of existing step IDs. Draw return arrows and advise the butler; **not** a guard constraint. |
| `next` | no | Explicit forward successors: list of step IDs or `{to, when?}` objects (`when` is a single-line nonempty label). Omitted connects to the next item in `steps`; `[]` marks a terminal step; non-empty replaces the implicit sequential edge. Targets must exist, cannot self-loop or repeat, and the combined forward graph must be acyclic (use `back` for returns). When a step has >= 2 outgoing edges and at least one carries `when`, if another labeled branch reconverges to the first target then the first edge stays on the main path and all remaining alternatives are conditional branches; otherwise all outgoing branches are conditional. Steps reachable from entry only via conditional branches are conditional steps (excluded from main-path step counts). Used for DAG layout, conditional branch detection, main-path step counting and validation; **not** a guard constraint. |
| `inputs` | no | Declared step inputs (`param:<name>`, `handoff:<step>.<field>` or `file:<path>`, with optional trailing `?`), resolved when preparing the dispatch and recorded on the round (`handoff:` reads the step's latest round only when it ended `done`, regardless of version; `file:` resolves to an absolute path and checks existence); parameter changes after preparation take effect on the next round. Missing required inputs refuse the dispatch; saving and validation check that referenced parameters, steps and owed handoff fields exist, naming the line number. |
| `actions` | no | Only on a script step: list of registered non-exclusive action names the script may invoke with `call(action, input)` (tickets register `checks`, which returns the structured check plan for a tier). Checked before running (refusing unprovided or `alone: true` actions) and again on each call. |
| `owes` | no | List of required files, evidence labels or handoff fields; see [Checking a result](#checking-a-result). |
| `fields` | no | Rules per handoff header field, e.g. `{verdict: {in: [merge, redo], pass: [merge]}}`: `in` lists accepted values at handoff, `pass` lists values that satisfy `--done` and pre-merge checks (`pf run check` checks presence only). A step with `metric: review` keeps `verdict` restricted to `merge`, `fixup` and `redo`. |
| `access` | no | Dispatch permissions: `files` (`read-only`, `workspace`, `any`), `network` (`open`, `off`) and `deny` (list of `push`, `install`, `destructive` or `cmd:` rules). A harness that cannot enforce a value refuses the dispatch; Antigravity refuses the default `network: off` because its web tool requests no permission, and accepts explicit `network: open` when the Step's permissions can be met. For Claude Code and Codex `network: off` turns their web tools off; a command still reaches the network. |
| `hub` | no | Ticket-registered field (`TICKET_LANE_FIELDS`). `verbs` lists the permitted `pf step hub` operations; `attrs` lists writable attribute names. No grants by default. A batch needs `batch` and the individual operations. |

Saving a lane and `pf workflow validate` refuse a header or step key that is
not in the core keys or the registered field table passed to them (`TICKET_LANE_FIELDS`
for host and ticket lanes), naming the key and the ones available, and a `done` entry
that no step owes (「没有步骤会产出它」). Reading a saved lane does not
check either, so a lane installed earlier keeps working until its next save.

### Your own script

`run: scripts/collect.ts` names a TypeScript file in the lane directory. The
host runs it with its own Node.js, so the same file works on every system the
host does; there is no shell. A script step must state its `budget` and has no
`brief`, `access` or `hub`.

The file exports one function by default. It receives one object and returns
the step's result:

| Received | Meaning |
| --- | --- |
| `params` | The workflow's parameters, every value a string. |
| `inputs` | Resolved values declared in `inputs` (`param:`, `handoff:`, `file:` absolute path); optional missing entries are absent (`undefined`). |
| `dir`, `workspace` | This run's directory, which is also the working directory, and the workspace's directory. |
| `last` | The previous handoff, `{ step, status, text, fields }`; absent when there is none. |
| `context` | What the butler added to this dispatch with `--context`; absent when nothing. |
| `run(program, args, { cwd })` | Runs a program without a shell and resolves to its output; a nonzero exit throws. |
| `record(label, argv, options)` | Runs one command through the host's command channel, writes its own log and evidence row stamped at the version when it ran, respects `heavy`/`exclusive` slots, and resolves to `{ id, exit, log }`; a nonzero exit does not throw. |
| `records()` | Reads all evidence rows recorded so far in this run across steps and rounds. |
| `call(action, input)` | Invokes a business action declared in this step's `actions` and registered on the engine's action table (non-exclusive only); logs `{ action, input, result/error, started, ended }` in `scripts/<step>@<round>.calls.jsonl` (not in `ledger.jsonl` or `evidence.jsonl`) and resolves to the JSON result. |
| `log(...)` | Writes to the step's log, as `console.log` does. |

It returns `{ status, text, fields }`: `status` is `done`, `fail` or `ask`,
`text` a nonempty string, and `fields`, which may be left out, one-line values
that become the handoff's header fields. Failures distinguish three outcomes:
business failure (`status: 'fail'` without `cause`, details in `fields`),
execution failure (`cause`: `script_error`, `step.overtime`, `stopped`, or
`no_result`), and human decision (`status: 'ask'`). When a script returns
`done`, the host immediately checks every entry in its `owes` (and checks again
when settling after a restart); any missing file, missing/non-passing handoff
field or missing/failing round evidence flips the handoff to `fail` naming what
is missing.

The host writes the result as the step's handoff and as one host-synthesized
row of evidence marked `synthetic: true` and labelled with the step's id: exit
0 for `done`, 1 for `fail` and `ask`, stamped at the script's end version (or
start version if unavailable). Existing `{evidence: <step id>}` entries in
`owes` and `done` still match this row. Each `record()` call writes a real
command evidence row stamped when that command ran. In ticket lanes, pre-merge
and completion commit verification counts only real command evidence (from
`record()` or `pf step run`) and session `done` handoffs — never `synthetic:
true` script rows or script handoffs. A script that runs past its `budget`,
counted from the record of its start, is stopped, or exits without a result is
handed off as `fail` with `cause`, the reason and the last lines of its log;
what it returns after that does not count. Its process group id is stored in
the round's launch file so a host restart stops the whole group before
re-dispatching, and a script process whose host IPC channel disconnects stops
its own process group as well. One the host's own restart cut short has no
handoff and no host-synthesized step row (already-completed `record()` command
rows remain in `evidence.jsonl`), unless its result was already whole: then the
host rechecks `owes`, records it when it is back and does not run the script
again.
Only what the step's latest round brought counts.

The butler starts a script or a registered background `tool:<name>` action with `pf agent start --role step`, as it starts a session,
without `--model`; it takes one of the host's running slots, and its end wakes
the butler as `tool.done` with `tool` naming the action (for scripts, `tool: script` and the `result`). While it runs
no other step can be dispatched; non-exclusive actions leave awake steps running and letters wake the others, whereas exclusive actions (`alone: true`) stop awake steps and hold host upgrades. Ticket inline actions (`sync`, `publish`, `merge`) return directly and do not wake the butler again. A run in flight that uses a newly registered `run: tool:<name>` action or a script step cannot roll back to an older host version that does not recognize it — finish or stop the run before rolling back (runs using only session steps, `sync`/`publish`/`merge`, or `fields` can roll back directly). The script's environment is a session step's without any
token, and `pf` refuses calls that carry `PF_WI_ID` and `PF_DAEMON_ID` without
`PF_STEP_TOKEN` (`DAEMON-403`).

With a script step in the lane, every text file under `scripts/` is part of the
lane: it is saved, versioned and frozen with it. A script imports only `.ts`
files under `scripts/`, with the extension written out, and Node's own modules
under their `node:` names; it calls anything else the project has installed with
`run` or `record`. Node only removes the types: import a type with `import type`, and use no
`enum`. Saving and `pf workflows validate` only look for the file that `run`
names; an import Node cannot load fails when its step runs.

A script may be stopped halfway and run again, so write it to be repeatable. Do
not call `pf` in it: `pf` refuses calls without `PF_STEP_TOKEN`; use `record`
for commands, `call` for business actions, and return what the script found so
the butler acts on it. A script returning `done` without `record` does not
count as commit verification proof before a merge; a script that verifies code
must run its checks through `record` on the final commit.

### Body

Use these six headings. Write concrete rules, especially for the exceptional
paths. The validator checks format, keys and references, not the prose, feasibility
of a return or wisdom of a release rule.

1. `## 目标` — observable end result, including where to find it.
2. `## 正常路径` — usual order, conditional steps and finish condition.
3. `## 步骤` — when to open each session or call each tool, what to inspect next.
4. `## 何时问人` — decisions reserved to the owner and what to ask.
5. `## 硬底线` — evidence required before irreversible actions; what cannot be waived.
6. `## 返工与停票` — which failures count, how to retry, when to stop.

### The agent that runs it: `AGENT.md`

An optional `AGENT.md` beside `LANE.md` says who drives the run: a YAML
mapping between two `---` lines, which may be left out, then the prompt.

| Key | Required | Meaning |
| --- | --- | --- |
| `models` | no | Candidate chain, written as in the [project settings](config.md#models-and-parameters). |
| `access` | no | `allow-all` by default, or `look`: the tools that change files are refused, but a shell command can still write. |

Any other key or value fails saving, `pf workflow validate` and the trial. The
file belongs to the lane's content like a step brief: it counts in the hash,
is copied when duplicating a lane, kept in the history and frozen with each run. A lane
without it, or with an empty one, has the hash it always had.

The session that decides, with a ticket or without, opens with the built-in
handbook (for a ticket also the project's own), the prompt, the project's
`workflows.<lane>.agent.note`, the body of `LANE.md` and the address book. Its
models are the project's `workflows.<lane>.agent.models`, else the lane's, else
`host.default_models`. The note is read whenever its process starts; the models
when a run opens, the session is restarted by hand or the host restarts. A
different model, effort or access opens a new session.

## The step interface

### Environment

The session driver launches a step with an allowlisted environment and a
local dispatch token, not the AIHub key. Use the harness shell for project
tools. The station does not capture a user's interactive shell environment.
A session step works in its ticket's capsule,
`<workspace>/capsules/<project>-<seq>`, and reads the `AGENTS.md` of that
workspace. Pi
steps receive that file as an appended system prompt when Pi's native
ancestor context loader does not already load it (avoiding duplicates),
while retaining their independent agent directory, skill and tool
restrictions; managed Pi subagents receive the same rules once. A Pi or
Claude Code step's subagents run in the background by default: its reply can
end while they run, and the step waits for them (Handoff, below). Claude
Code steps keep their isolation flags and receive the workspace rules once
in the step brief. Antigravity steps receive the mapped workspace rules once
in the step brief as well, and run under its ACP policy with the
`_meta.antigravity.systemPrompt.append` step-instructions metadata plus the
step allow-list environment, its dispatch values and the two managed agy
switches, with no AIHub key. Codex steps receive them once in the step brief too; Codex asks the
host before each command, file change and MCP tool, and the host answers by the step's `files` and
`deny` without a card. They run on a configuration directory of the host's own, which shares only
the sign-in of the Codex account in use. Repository-local `AGENTS.md` files are still read by
the agent inside each repository. Global instructions in Settings are not
loaded by Pi/Claude/Codex steps or tasks; Antigravity's shared HOME exposes
`~/.gemini/AGENTS.md` to its steps too. Missing or empty workspace rules are skipped;
an unreadable or over-limit workspace rules file fails visibly instead of
being ignored.
A step can use `pf step recall`, `pf step remember`, `pf step memory`,
`pf step note`, `pf step followup` and the granted
hub operations in its own scope. Send a question to the ticket butler,
not to an arbitrary session. A step cannot make a run decision. The harness's concise output rule applies
to step, analysis and task inputs; do not override it in a lane.

The step starts in the capsule. These facts describe the dispatch, not extra
header keys.

| Variable | Meaning |
| --- | --- |
| `PF_WI_ID` | Work item ID. |
| `PF_CAPSULE` | Run directory. |
| `PF_LANE_DIR` | Frozen lane directory. |
| `PF_STEP` | Step ID. |
| `PF_ROUND` | Dispatch round; `0` for a step woken by ticket mail before formal dispatch. |
| `PF_STATION_WORKSPACES` | Registered workspace paths (JSON array) for sub-agent worktree isolation. |
| `PF_STEP_WORKSPACE_RULES` | Absolute path of the mapped workspace `AGENTS.md`; a Pi step and its managed subagents append it when the native ancestor loader does not already read it. |
| `PF_PARAM_<NAME>` | Effective string parameter, with the name uppercased. The opening also states the values of those the brief names. |
| `PF_DAEMON_ID` | This host's machine ID. |
| `PF_DAEMON_SOCKET` | Station socket `pf` connects to. |
| `POLYFORGE_CONFIG_DIR` | Host configuration directory, when the station has one set. |
| `PF_STEP_TOKEN` | This dispatch's local credential. `pf` reads it; never print it. |
| `PF_COMMIT_TRAILER` | `Co-Authored-By` line that names the step's model and harness. |
| `PF_STEP_ACCESS` | Only for a Pi step whose `access` limits files or denies actions: the limits its policy extension enforces. |
| `PF_TOOL_WINDOW_MS` | Tool-call silence window (`tool_hung` threshold), only when the station runs with `--tool-window`. Active `pf step run` commands are exempt while running; outside them, exceeding the window notifies the ticket butler with `step.stalled` for a formal step (leaving the step budget as backstop) and closes a woken member, and also bounds harness shell/gate tool timeouts. |

The host also sets `PATH`, `TMPDIR` (the ticket's own temporary directory)
and `NODE_COMPILE_CACHE`. A Pi step adds `PI_CODING_AGENT_DIR` and the
variables given to Pi in Settings › Harness › Environment variables; a Claude
Code step adds its switches and Bash time limits; an Antigravity step adds the
two managed agy switches above, and a Codex step `CODEX_HOME`.

### Plan and run

`pf step plan [--tier fast|light|full] [--repo NAME] [--check-carries]`
returns a plan and runs none of the planned commands; it executes only the
capability checks declared by selected `release_check` entries to decide
whether those checks belong in `commands` or `deferred`. The planner reads each repository's
`.polyforge/verify-scope.conf` and applies a nested project's own file
relative to that project's root. Without a declaration it uses stack
defaults, emitting default dependency installation in its own `setup` phase
ahead of `fast` checks. The default `light` tier selects checks for changed paths;
`fast` returns the quick checks and `full` requests the integration bar.
Read the diagnostics: if the planner cannot resolve the diff base, a
light plan falls back to the full checks instead of narrowing the tests.
`--check-carries` reports invalid suite coverage declarations as errors.
See [Verification tiers](../contributing.md#verification-tiers).

Keep each command's working directory and argument vector. For a nested
root, change to the planned directory and omit `--repo`, which would
select the repository root. For a shell expression, pass the shell explicitly.
For example, if the plan says to run `go test ./...` from the root of the
repo named `api`, the step calls:

```sh
pf step run --repo api --label plan-light --heavy -- go test ./...
```

`pf step run [--repo NAME] [--label LABEL] [--unit ID] [--expect pass|fail]
[--heavy] [--exclusive] -- PROGRAM [ARG ...]` runs in the step session, in the selected
repo or the caller's working directory. `--heavy` takes a shared slot for
this command. `--exclusive`, for a command the plan marks `exclusive`, runs
it alone on the host: it waits for the commands already running, and every
later command waits for it. Exit 75 with a line saying what the command
still waits for means it has not run: run it again unchanged. The CLI returns the command's exit code: `--expect fail`
records intent, not a conversion of a failed command to success.

The station assigns an evidence ID and a log under `artifacts/runs/<n>.log`.
The completed `evidence.jsonl` row records the step, round, session, label,
unit, expectation, argv, cwd, repository heads and cleanliness, start and
end times, exit and log SHA-256. A log by itself is not a completed row.
For red then green, use the same unit ID with `unit-red` and `--expect fail`
on the test commit, then `unit-green` and `--expect pass` on the fix. Cite
both IDs, not just the successful one. The earlier result can appear stale
against today's head. Use `pf run evidence <wi> --head <sha>` on each
commit to check the unit, command, commit order and actual exits. This
historical check never substitutes for current-head verification.

### Ticket members and wake-ups

Every session step and the ticket butler get a fixed agent address (`agent:<UUID>@localhost`)
when the run opens, recorded in the ticket's address book. A step's brief and the ticket
butler's opening brief include the address book: each member id, its address and its duty
(the first heading of its brief). The reserved step id `butler` names the ticket butler, and
the address book keeps the same addresses across resumes, rework sessions and restarts.
See [Agent mailboxes](../../packages/messaging/src/mailbox/README.md) for the mailbox rules.

A letter from a same-ticket member or the ticket butler to a sleeping step wakes it: a
sleeping step first gets its brief with a leading line saying it is not formally its turn
and who woke it (or only the letter when it continues an earlier session), then the letter.
The woken session's `PF_ROUND` is `0` and its credential proves the session and step; the
guard reads the formal round from the ledger. While not formally dispatched a step may
read, run checks, reply to mail, create its own checkout and write its own `artifacts/`
records, but does not change the code under review or commit. It cannot hand off, record
hub writes (`pf step remember`, `pf step hub` writes, `followup.add`); those
are refused with 「还没轮到 <step>，当前是 <current>；先用 pf msg send 说」. Evidence run while
woken is recorded at round 0 and becomes valid for the formal round only when it is still at
the current heads after promotion. Owner mail and other tickets' mail
only queue; letters queued while a tool step runs, or while the ticket is parked, wait.

A tool step (`tool:sync`, `tool:publish`, `tool:merge`) stops every awake member before it
starts and queues incoming mail until `tool.done`; its output lists the members it stopped.
A script step stops nobody and holds no mail back.
`pf run stop <wi>` also stops every awake member, but only for that moment: the ticket stays
active and later mail wakes members again (letters already queued and undelivered are
delivered and may wake them immediately). Pause or park the ticket to keep members stopped.

On a station restart or kill -9 the guard records the interrupted current step as
`station_restart` and waits for the ticket butler's `pf agent start --role step <wi> <step> --resume`.
What an interrupted script left running is ended first.
Live woken members are not started again automatically: their `live` mark is cleared and the
guard sends `member.failed` (cause `station_restart`) to the ticket butler once. Undelivered
letters stay `pending` and are redelivered after the station connects, waking their recipient
when the sender is a ticket member or the ticket butler; text already in the session history
is not delivered again.

### Sending out agents

The step whose turn it is may hand part of its work to an agent: `pf agent start --agent <name>`
or `--harness <harness>`, with `--text`. The agent works in the run's directory and answers with a
letter. A step that is only awake is refused, also when it writes or replies to an agent it sent
out before. One level only: a step may, a butler and the agents themselves may not.

The agent's permission is worked out once, when it opens: in each item the stricter of its own and
the step's `access`, what the step leaves out counted as `files: any` and `network: off`. For an
agent that needs the network, write `network: open` in the step.

The step cannot hand off while a task it gave has no answer; the refusal names the agents. A task is
answered when the agent replies, fails, or is stopped, archived or deleted, or when the letter cannot be
delivered; in the last cases the host answers for it, and that letter wakes the step. What the user writes to
the agent on its page is no task. A step that has said its last word and still waits is not over;
its `budget` goes on counting. When the step is stopped, its agents are stopped first; if one does not
stop, the command names it and the step goes on. When the step ends by itself, one that is too busy to stop
is stopped as soon as it can be. A restart of the host
leaves them: they go on, and the step gets their answers once it is back.

### Handoff

`pf step handoff --status done|fail|ask --body @file` requires nonempty
text. Use `done` for a result, `fail` for failure and `ask` when a decision
is missing. Explain what happened, cite evidence IDs and paths, and state
the outstanding question. A leading block delimited by `---` may supply
one `key: value` per line, e.g. `verdict: redo`; keys are unique and values
nonempty. The tool stamps and appends the handoff (`handoffs.jsonl`,
`handoff.md`). Use the [handoff outline](../../workflows/_shared/handoff.md)
and the [step checklist](../../workflows/_shared/step-header.md). Every
step's opening carries the [working principles](../../workflows/_shared/principles.md)
and that checklist, word for word. The agent
does not choose the next step. An ended session
without a handoff is not success. Only the step the ticket butler formally dispatches can hand
off; a woken step's reply is not a conclusion, and its handoff is refused until promotion.
Dispatching a step that is already awake promotes that same session (one ordinary
`step.started` in the ledger) and sends it a notice carrying the formal round, current step
and butler context; a request naming an explicit model closes the old session and starts a
new one, and `--resume` continues the previous session (including the session a letter woke),
or starts a new session when the step never started before. When a reply ends, a current
step that still has a background task, an undelivered notice, a replying sibling or ticket
butler, or undelivered member mail waits instead of being recorded as ended without result.

### Checking a result

For example, `owes: [{file: artifacts/report.md}, {evidence: plan-light},
{handoff: verdict}]` asks for three separate checks. Each entry is a
single-key mapping or a string such as `evidence:fast`.

- `file` — the named path exists in the capsule.
- `handoff` — the latest handoff for that step has this header field.
- `evidence` — a completed row for that step has this label on the current
  heads. For `plan-fast`, `plan-light` or `plan-full`, the current plan's
  commands must all be covered, matching cwd and argv. For `plan-light`, a
  plan with no commands and a non-empty `deferred` is not owed. When a
  repository cannot produce any checks (`no analyzer`, e.g. two manifests
  without `.polyforge/verify-scope.conf`), `pf run check` returns `missing`
  with `why: "这个仓库没有检查配置"`.

`pf run check <wi> <step>` returns `ok`, `missing` or `stale` per entry.
A changed head can invalidate evidence or a handoff; once a done ticket's
clones are deleted there is no head left, and what is present is `ok`. **Presence is not a
pass.** Use `pf run evidence <wi> [--step ID] [--label LABEL] [--head SHA]`
to check exits, expected failures and logs. The butler reads the actual
verdict and applies the lane's rules; a guard does not infer permission to
merge from a green-looking paragraph.

## Butler decisions

The host claims a submitted ticket and snapshots its lane. Read `pf run show <wi>` for the
current step and round, settings, recent results and open questions. A step or
ticket butler whose Claude subscription allowance is used up keeps its turn: a
minute after the reset the host tells the same session to go on, on the account
in use then, and `quota` says until when. The wait counts against no budget and
adds nothing to the ledger; pausing, stopping or canceling the ticket ends it.
`pf agent start --role step <wi> <step> [--context TEXT] [--resume] [--harness H --model M [--effort E]]` starts or
promotes a step session asynchronously, or starts the step's script: an awake step is promoted in the same session (an
explicit model replaces it), `--resume` continues its previous session (a step
that never started opens a new one), and without `--resume` a step that has already replied
and exited may open a new session. With `--context`, a step already running its formal round gets the
text in its running session, in the same round; a session that does not take it fails the command, and
the text goes by `pf msg send` instead. A resumed Step replays a formal owner answer before its
brief. After a station restart, the Guard ledger's direct continuation of the
same claim, ticket, session and step (`step.ended` with `station_restart`,
then `step.started` without an intervening decision or other dispatch)
replays one matching formal owner answer with its original
id and text before the brief unless history already echoes it, in which case it
is only marked delivered. An answer already recorded for execution is never
replayed. On ACP the resumed brief follows at the first response boundary,
before ordinary mail. Ordinary mail, other dispatches, and answers whose
Step was not directly resumed are not forwarded; they keep their ordinary
failure or execution `formalUndelivered` handling, and neither `--per-owner` nor
`sameDispatch` is relaxed. Ordinary mail waits until the brief is accepted and
never opens the first round ahead of it. On wake, reread the run and check the handoff.
`pf run stop <wi>` stops the current session or script and every awake member; the ticket stays active
and later mail can wake members again (letters already queued may wake them immediately), so
pause or park the ticket to keep it stopped.

Record one decision with `pf run decide <wi> --expect <step>@<round>
--why TEXT` and exactly one of `--next ID`, `--rework ID`, `--park`,
`--done`, `--fail`. Cite evidence with repeated `--evidence ID`; a
decision that cites none automatically references the step's latest
recorded evidence. A stale expectation is refused: reread before acting.
Only `--rework` spends the rework allowance; when it is exceeded the run
becomes `needs_owner` unless the decision cites the owner's permission
(`--per-owner`). Decisions go in the ledger and on the work item;
retry pending comments after a disconnect.

`--park` requires `--question TEXT`, takes repeated `--option LABEL` for
ready answers, and sends the question with them to the owner's inbox in the
same operation — exactly one message per park, never a separate send. The host keeps the ticket claimed (`paused` at AIHub)
and goes on with the answer in place. An owner question sent with `pf msg send --to
owner` does not park the item. When acting on permission, `--per-owner
MESSAGE_ID` names the owner's message. `--done` and `pf run merge` check it: anything but
the owner's formal answer on this item is refused. `--rework` records the ID
unchecked. Neither judges whether the words waive these particular failures:
the butler must read the referenced words. `pf step handoff` creates no private
message. Cancellation requires owner consent.

When the butler's turn ends while the ticket waits for it and nothing is
running, the host wakes it once with `run.stuck`. If the step, round and state
have still not moved, the host parks the ticket with a question to the owner.
A ticket that queues for the landing lock is left out: the grant wakes its butler.

A paused host (`pf pause --host`, an upgrade) refuses the next step, and
`pf run sync`, `publish` and `merge`, with `Host is paused`. The butler ends its
turn there: no park, no question, no rework. The step that runs goes on, its
`--heavy` commands too, but the host does not wait for it: an upgrade interrupts
it, and the butler resumes it afterwards. Only a sync, publish or merge that
already runs, and a script with `interrupt: never`, is waited for. Until the host
goes on, only `step.stalled`, `step.overtime`, `step.model_wait` and
`member.failed` wake the butler; then every ticket that waits for its butler
wakes it once with `run.recovered`.

`pf run sync` takes the landing lock. While another ticket has it, the tool
answers `waiting` at once, touches no repository and stays in the queue:
`landing.granted` wakes the butler, which runs sync again. A pause or
a restart of the host withdraws the ticket from the queue. After a
conflict use the brief and `--continue`. `pf run publish` pushes forward and opens or updates the PR.
A new PR is titled `<ticket>: <first line of the goal>`; an existing PR keeps
its title.

A remote that stops answering ends `sync`, `publish` and `merge` by itself. A
fetch or push fails after about a minute without data, however long one that
makes progress takes; a remote query (`git ls-remote`, also run before each
fetch) and each `gh` call have 60 seconds in all. A connection that hangs only
after its query was answered can take a few minutes, over SSH without end. The
error, also in the run's ledger, names the repository, the command and how long it
waited; nothing is retried, and the tool can be called again. A push keeps
the user's git hooks and SSH command. Stopping the host ends the command at once.

### Merge policy

A project setting such as `workflows.<lane>.step.merge.skip = true` is frozen on first claim.
Neither a re-claim nor `pf answer` changes that set. Editing the project
settings affects future claims, not an existing run. `skip` and `by` are
mutually exclusive on the same step. A ticket override cannot turn a
project skip off or change a tool step's merge mode.

After publish, the butler reads the frozen settings with `pf run show`: the
ticket workflow's `settings.step` snapshot of project setting
`workflows.<lane>.step.merge.*`. Record the route and its evidence with
`pf run decide` on the work item. For `develop`, distinguish these cases:

- **Automatic** (neither option set): recheck verification, then call
  `pf run merge <wi> --heads @file` with the verified head for each repo.
  The tool itself waits for the target branch's required checks and the butler
  does not watch all checks separately. If the tool returns `base-moved`,
  sync and verify again.
- **Human** (`settings.step.merge.by = "human"`): the same tool returns `waiting`
  while the PR is open. It does not merge on the person's behalf: the ticket
  butler parks the ticket and calls it again after the owner replies. Use
  **Create a merge commit**. The verified head must be the second parent
  of a merge commit in the target branch's history. **Rebase and merge**
  and **Squash and merge** do not qualify. If the PR closes without a
  merge or the contents differ, ask the owner.
- **Skip** (`settings.step.merge.skip = true`): go from publish to wrap without
  calling merge. Record `published`, not `landed`. An open PR does not
  enter an integration batch.

The merge tool waits for the target branch's required status checks from its branch rules (legacy branch protection counts as no required checks), polling every 5 seconds within one 90-second budget shared across repositories. A required check with no record on the commit counts as pending; `pass` and `skipping` pass and other finished states fail. A failed or timed-out required check is named in the error and never merged; an aborted call stops waiting. Non-required checks neither delay nor block the merge and are listed with their states in the merge result. After waiting it rechecks the landing lock and the target branch. A merged repository stays merged when fetching the target afterwards or deleting its branch fails: its row in the result says why in `cleanup`, and the next repository is merged.

#### Before a merge

Before the merge tool starts, and before the first of several repositories is
merged, it checks by the rules of [completing a run](#completing-a-run):

1. Each entry of the lane's `done` that a step before the merge step owes. An
   entry only a later step owes waits for `--done`.
2. For each repository still to be merged, this ticket has passing non-synthetic
   command evidence (from `pf step run` or a script's `record()`) or a session
   step's `done` handoff on its current head (a script step's `synthetic: true`
   host row and script handoffs do not count). A repository without changes, or whose PR
   is already merged, is not checked. Skipping the verify step does not lift
   this: a merge commit that sync made has no proof until the owner waives it.

A failure to read a pull request for this check is recorded like any failed
merge call.

With no repository left to merge neither is checked, so a repeated call can
finish recording a landing; `--done` still checks it. In human mode the check
comes before `waiting`. A refusal has the form shown below and changes nothing:
the tool does not start and the landing lock stays. Supply what is missing and
run the merge again.

`pf run merge <wi> --heads JSON --per-owner MESSAGE_ID` waives missing items; the
merge result lists them in `waived`, and `--done` needs the message again. It
does not waive a head that differs from `--heads`, a lost landing lock, a moved
target or a failed required check.

`--heads` says which heads to merge: one that is not the current head is refused.
Without `--heads`, the tool also takes the head of the last non-synthetic
evidence record, and refuses when that record did not pass, whatever passed
before it. With no non-synthetic evidence at all it takes the head of the last
session handoff that ended `done`.

#### After a merge

For either merge route, check `merged` and the returned `commit` for each
changed repository before reporting a landing. Confirmed landings enter
the next integration batch. A merge that returns a result, parking,
ending, going back to a step before sync or on to a step after merge releases
the landing lock. A merge that fails keeps it: call it again without a sync, and
it records what the failed call already merged.
`pf run wrap` records close-out attributes and follow-ups. The shipped
`develop` lane has no closing session step: the ticket butler writes
`artifacts/wrap.md` and `artifacts/wrap/wrap.json` and runs it once. It
refuses while a step or a tool is running (or a woken step is still live),
marks the work item `wrapping` before writing follow-ups, and with no
closing session takes the conclusion from `artifacts/wrap.md`; repeating it
is safe and writes no duplicate follow-up. The ticket butler then closes the
run with `pf run decide <wi> --done`.

### Completing a run

`--done` is checked before it is recorded, whatever the merge already checked.
Every lane gets three checks:

1. No step session or tool is running and no woken step is live.
2. The work item has a `wrap_report`.
3. For each repository that was merged, this ticket has passing non-synthetic
   command evidence or a session step's `done` handoff on the head that was
   merged.

A lane's `done` adds its own entries. An entry belongs to the steps whose
`owes` lists it:

| Entry | Satisfied when |
| --- | --- |
| `file` | The file exists in the capsule. |
| `handoff` | The owing step's latest handoff is `done`, has the field, and matches `fields.<name>.pass` when declared. For a ticket step owing `verdict` without `fields.verdict.pass`, `redo` does not count. The heads may have moved since, because sync can add a merge commit after review. |
| `evidence`, `plan-fast` / `plan-light` / `plan-full` | Every command of the current plan ran on the current heads and its last run passed. Commands match by cwd and argv; `--unit` is ignored. Commands outside the plan and checks in `deferred` do not count. An empty plan from a configured repository passes and the result says so; a repository with `no analyzer` and no commands fails with `这个仓库没有检查配置` until configured or waived with `--per-owner`. |
| `evidence`, any other label | In the owing step's last round, on the current heads, the last run of every check passed and there is at least one. Rows with the same `--unit` are one check, even when the command changed; rows without `--unit` match by cwd and argv. |

A run passes with exit 0, or with a nonzero exit under `--expect fail`. To
replace a mistyped command, run the corrected one with the same `--unit`; if
the first had no `--unit`, open another round of that step. Evidence such as
`unit-red` and `unit-green` is taken on commits along the way, never on the
final code, so it does not belong in `done`.

Entries owed only by steps the project settings skip are not checked. A step
the butler chooses not to run is still checked, so list only what every normal
path produces. A run uses the lane frozen when it was claimed; a lane without
`done` gets the three checks only.

A refusal is `DAEMON-409` and changes nothing: not the ledger, the ticket's
status or the mailbox. The butler supplies what is missing and calls `--done`
again. The lines have a fixed form:

```text
完成检查没过，缺 2 项
- 缺 evidence:plan-light：最后一次跑在 3f2a91c，现在是 8c07d5e
- 缺 file:artifacts/verify/report.md：没有这个文件
- 有 wrap_report
```

`--done --per-owner MESSAGE_ID` waives missing `done` entries and the third
check; the engine appends what was waived to the `--why` text. The first two
checks cannot be waived. An owner's own `pf wrap <wi>` closes a ticket without
these checks, and its decision says 「用户 wrap，未检查」.

## Running without a ticket

`pf workflow start <lane>` runs a lane with no work item
([the command](../../skills/polyforge/verbs/workflow.md#running-one-without-a-ticket)).
The format is the same; these fields mean something else or refuse the run:

| Field | Without a ticket |
|---|---|
| Unregistered `run: tool:*`, unprovided or exclusive `actions`, `branch`, `hub` with verbs | Refused before anything is created. |
| `evidence: plan-fast`, `plan-light`, `plan-full`, in `done` or a step's `owes` | Refused the same way. |
| `evidence`, any other label | The rows `pf step run --label` records; there are no heads to compare. |
| `exclusive` | One run of the lane at a time in a workspace. |
| `params` | The lane's defaults, then the step parameters of the project, then `--param NAME=VALUE`. |
| `acceptance`, `fits` | Not read. |

`--project` names whose [settings](config.md) the run uses, as `<AIHub>/<project>` or by name; left out, it is the
project of the agent that starts it, else the only one bound to the workspace, else the host's defaults. Its step models,
parameters and skips are frozen when the run opens.

The session that decides reads `workflows/_butler/run.md`, then the parts listed under [`AGENT.md`](#the-agent-that-runs-it-agentmd). A step reads `workflows/_shared/principles.md` (generic principles only; per-repository `AGENTS.md` / `CLAUDE.md` rules stay in the ticket's `step-header.md`) and `workflows/_shared/run-step.md` in place of the ticket's step header.
The run lives in `<workspace>/capsules/run_N/`, with a link to it in `<data-dir>/runs/`. It survives a
stop or a crash of the host as a ticket's run does.

## User lanes

A host has one set of lanes, shared by all its workspaces and projects.
Built-in lanes are read from the host package and can be edited directly: saving
writes a local version under `<custom_dir>/<lane>/` (keeping the same name; a
built-in cannot be renamed or deleted), and a host upgrade updates the shipped
built-in without overwriting the local version (flagging an official update
until the owner switches back to official or keeps their version). Custom lanes
live in `<custom_dir>/<lane>/`; `custom_dir` is `<state>/engine/custom-workflows/`,
printed by `pf workflow list`. Under it the station manages `_versions/`
(`lanes.json` holding each lane's id, source, version history, active version
`using`, last-known official hash `seen` and stashed `trial`, plus the immutable
content library), `_drafts/<wf_id>/` edit copies with `<wf_id>.json` metadata
(including the active version `began` when editing started), and `_butler/`.
New, copied or renamed custom lanes cannot take the name of a built-in. A custom lane already there with a built-in's name acts as
that built-in's local version.
An edit copy's `LANE.md` header lane name is authoritative (not its id), copies are never
claimed by a work item, and only an explicit save writes the lane.
Saving either creates a new version (`YYYYMMDD.N`, host timezone) or overwrites the
version that was active when editing began (keeping its label and timestamp);
switching versions, returning to official and keeping local versions update
`_versions/lanes.json` before changing the formal directory. Version history,
comparison (including `official` and `seen`) and starting from an older version
read those records. Check a copy offline with
`pf workflow validate <custom_dir>/_drafts/<wf_id>`. The format topic
`pf help workflow-format` gives the shapes this host reads; the
[authoring guide](../bundles.md) covers editing and recovery. The two butler
handbooks are the host's too: `<custom_dir>/_butler/{common,ticket}.md` when edited,
else the host package's. A ticket butler loads both, and the project's own handbook memory (`rule.butler-ticket`), at process start, before the parts listed under [`AGENT.md`](#the-agent-that-runs-it-agentmd).

### A user lane, end to end

Create `<custom_dir>/notes/`. Save each block at
the indicated path under that directory. The first file is `LANE.md`:

```markdown LANE.md
---
format: 1
lane: notes
summary: 根据工单写一份短说明，再独立核对。
max_rework: 1
steps:
  - id: draft
    run: session
    brief: steps/draft.md
  - id: check
    run: session
    brief: steps/check.md
    back: [draft]
---
# notes

## 目标
在工单里留下经过核对的短说明，不修改仓库。

## 正常路径
draft → check。核对通过后把说明和结论写回工单，结束。

## 步骤
draft 交接正文给出说明。check 对照工单目标核对正文，列出遗漏或确认相符。

## 何时问人
目标含糊时列出两种解读，问 owner 并停票。

## 硬底线
没有核对结论不得结束；不得推送或合并。

## 返工与停票
有遗漏时带核对意见退回 draft 一次，再有遗漏就停票问人。
```

`steps/draft.md`:

```markdown steps/draft.md
# draft
按工单目标写短说明，保存到 draft.txt。正文须能独立阅读。
用 pf step handoff --status done --body @draft.txt 交出全文。
```

`steps/check.md`:

```markdown steps/check.md
# check
读 handoff.md 中 draft 的说明，对照工单逐条核对，在 check.txt 写明结论。
相符时用 pf step handoff --status done --body @check.txt 交接；
有遗漏则用 pf step handoff --status fail --body @check.txt 列出差异。
```

Run `pf workflow validate <custom_dir>/notes`.
To try the lane out, add [trial data](#trial-data).
File with `pf file create --project <project> --bundle notes --goal <goal>`;
provide acceptance and a passed `pf file review <wi>` before `pf submit <wi>`. Expect two session
records on the normal path and a checked note in the work item.

## Trial data

`trial.yaml` beside `LANE.md` is optional. `pf workflow trial <lane|lane-dir>`
and the page's 「试跑」 walk it through the engine's completion and rework
checks; lanes that require a ticket or whose `trial.yaml` uses `code`
also create a throwaway Git repository and run their merge checks, while other
lanes create no Git repository. It is not part of
the lane's content hash: changing it alone saves without a new version, and no
ticket receives it.

```yaml trial.yaml
normal: [draft, check]
rework: [draft, {check: {status: fail}}, draft, check]
failed: [draft, {check: {status: fail}}, ask]
empty: [{draft: {status: ask}}, ask]
```

These four keys are all required. Each holds the steps in the order they run,
or one sentence saying why the path does not apply. A bare step name means that
everything it owes is there and passed; a mapping states what differs:

| Key | For | Meaning |
| --- | --- | --- |
| `code` | session, `tool:sync` (ticket lanes) | On a session, `true` commits a code change. A sync brings in new commits of the target by default; `true` means it brings in the code to merge, `false` that it brings in nothing. |
| `handoff` | session, script | Handoff fields to replace, such as `{verdict: redo}`. |
| `red` | session, script | Evidence labels that ran and failed. |
| `missing` | session, script | Entries of the step's `owes` not delivered, such as `file:artifacts/a.md` or `evidence:plan-light`. |
| `status` | session, script, tools | `fail`, or `ask` on a session or a script: hands off that way instead of `done`. |

The end of the list means the run completes; a last item `ask` or `fail` means
it stops there. The result has two kinds of findings:

- **真工单的检查** / **正式运行的检查** — what the engine refuses on a real
  run: for ticket trials (**真工单的检查**), before a merge, at completion, and
  a return beyond `max_rework`; for non-ticket trials (**正式运行的检查**), at
  completion and a return beyond `max_rework`. Going back to a session step
  counts toward `max_rework`; going back to a tool step or a script does not.
- **试跑另查的** — what only the trial checks: a step handed off as done without
  something it owes; a return the step's `back` does not list; a step no path
  reaches; and that each path is a real one. `normal` and `rework` must complete,
  `rework` with at least one counted return; `failed` needs a failure, a
  rejection or red evidence; every path but `empty` must have code to merge when
  it reaches `tool:merge`. `normal` always applies, and so does `rework` when a
  step's `back` names a session step.

Not checked: for non-ticket trials, the prose, queueing, steps a project skips,
permissions and time limits; for ticket trials, those plus sync conflicts,
whether publish and PR checks pass, the wrap registration and human merges. A
failing trial does not block a save.

## Installed lanes

A new claim takes the lane as this host has it; a name the host does not have
is refused. `lane_pin` contains `{source, name, version, hash}` with the full
content hash including `_shared` briefs: a built-in is pinned as
`factory` version 1, a custom lane as `workspace` version 0, and an
existing `registry` pin keeps its exact archive version in the AIHub registry. A
claim also stores the content in the content library. To claim a pinned
work item again, the station uses the snapshot in the ticket's directory, else the
content with that exact hash in the content library or the host package (the
registry archive for a `registry` pin). A
missing original or hash mismatch is an error, never a request for the latest
lane of the same name. Cross-machine adoption without the content fails
explicitly. Execution always uses
the frozen claim snapshot, and changing or deleting the installed lane cannot
change a running item. Neither can a host upgrade.

A lane installed from a shared AIHub is stored under `custom-workflows/<name>/`
with its origin metadata and official content hash recorded in
`_versions/lanes.json`. Until a local version is saved, claims and reads use
that installed official content; after local edits are saved as new versions,
switching back to official restores the recorded official content from the
content library. When a name conflict occurs at install time and the user
chooses another name, the host rewrites `lane:` in `LANE.md` to the new name,
and applies the same rewrite before comparing or adopting any newer version
published by the author.
