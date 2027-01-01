# workflow — running one without a ticket, discovering and authoring lanes

## Triggers

- EN: run a workflow here and now without a ticket, run a workflow on a schedule, see, stop or continue such a run, list this host's lanes, inspect a workflow, try a workflow out, write or change a lane's copy, duplicate or delete one, or work in a workflow session
- 中文：开一个工作流（不建票）、每天早上或每周定时跑工作流、跑到哪了、暂停或接着跑、有哪些工作流、查看车道、试跑工作流、新建或修改工作流副本、复制一份或删除工作流、编辑工作流副本

## Commands

```
pf workflow start <lane> [--text <text|@file>] [--project <project>] [--param NAME=VALUE]...
pf workflow status [<run>]
pf workflow stop <run>
pf workflow continue <run> [--text <text|@file>]
pf workflow list
pf workflow show <lane|lane-dir>
pf workflow validate [<lane-dir>...]
pf workflow trial <lane|lane-dir>
```

The old name `workflows` still works.

## Running one without a ticket

`start` runs a lane in the workspace of the current directory, needs no AIHub, and answers at
once with the run's id (`run_3`, counted across the host) and its directory,
`<workspace>/capsules/run_3/`. The session that opened it gets a letter when the run is done, stopped or failed; do not
wait or poll. A run has a session of its own that decides the next step. Its steps have fixed addresses from the start and
write to each other: one whose turn has not come is woken by the letter and may answer, not hand off.

- **Who may start one**: a session the user opened, a session started by an agent's timer, an event
  listener turn with 「允许直接派发」 enabled, or the user on the page. A terminal or script, a
  session that was started by another one, an event listener turn with 「允许直接派发」 off (or a
  harness-started turn after an event turn ends), a step, a ticket butler and the session that runs
  a run may not.
- **What it is asked**: `--text` stands in the opening of the session that runs it and of every step.
- **Whose settings**: `--project <name>` or `<AIHub>/<name>` when the workspace has several; `--param` wins over them.
- **What needs a ticket**: an unregistered `tool:` step, `branch`, a `hub` with verbs, and `plan-fast`,
  `plan-light` or `plan-full` evidence. `start` names every such field at once and creates
  nothing; use `pf submit`. Script steps declaring `actions` that are not provided by this run or
  that are exclusive (`alone: true`) are also refused before anything is created. Other evidence is
  recorded with `pf step run --label <label> -- <command>` or a script's `record()`.
  `exclusive` means one run of that lane at a time in a workspace.
- **A question** is for the user and is sent to no session: the run waits, `status` shows what it asks,
  and `continue <run> --text "<the user's answer>"` takes it on with the answer. The user can also open the
  session that runs it and say it there: while it waits or is stopped, his words answer it or take it on.
- `stop` holds a run: no letter and no restart moves it until `continue`, whose `--text` reaches
  the session that decides, and letters to that session wait until then. A run stopped with a question
  open still needs the answer: its state stays `waiting`. A run that ended cannot be continued.
- `continue` from another session makes that session the run's opener: later letters come to it.
  A running step goes on undisturbed.
- `pf run show`, `check`, `evidence` and `stop` take a run's id where a ticket's goes. `pf run stop`
  stops only what runs now; a letter still wakes it.

### At a set time

A workflow has no schedule of its own, and a session should not set an in-session timer to run one.
When the user wants a workflow to run every morning, on set weekdays, or every few hours, use an
agent's 「定时启动」 instead:

- Pick the agent that carries the timer first: one the user has (`pf agent start` without arguments
  lists them), not the 联络员, and not one whose access is 「每件事先问」, which would stop and wait at
  the set time. None fits: make one with the `agent-authoring` skill.
- The page offers every day, chosen weekdays, and every 1, 2, 3, 4, 6, 8 or 12 hours. A shorter
  interval, a day of the month or a single run is not there: tell the user so.
- There is no CLI command to create or edit a timer, and a session cannot set one for the user.
  Name the agent, write out the four fields, and ask the user to turn on 「定时启动」 on its page
  under 「智能体」: when to run, which workspace, which project (omit when the workspace binds only
  one project or the agent is on duty), and the message to send.
- Write that message as:
  「运行 `pf workflow start <工作流> --text "…"`，开好就结束这一轮；结果来信了，用三句话说清」
  Add `--project <项目>` when the workspace binds several projects.

## Lanes

The format of `LANE.md` and the other lane files is `pf help workflow-format`; how to write one is the
[lane-authoring skill](../../lane-authoring/SKILL.md).
A host has one set of workflows, shared by every workspace and project: the
built-in lanes are read from the host package and change with a host upgrade;
custom lanes live in `<custom_dir>/<lane>/`, where `custom_dir` is a field of
`pf workflow list`. Each host sets for itself a project's default workflow
(Settings › AIHub › 项目 › 概况) and what a workflow does differently for one
project: the note and models of the agent that runs it, a step's models,
parameters, human merge and skip (the 工作流 page › 「按项目单独设置」).
Do not edit underscore entries under `<custom_dir>` by hand, except `_shared/`.
Built-ins can be edited directly into local versions (the first save creates a
new version; later saves can overwrite the active version or add a new one, and
you can switch back to official at any time), or duplicated under a new name,
and only `lane-authoring` / the 工作流 page writes the custom lane. Validate after
editing; review decisions and evidence requirements separately with the user.
New, duplicated or renamed custom lanes cannot take a built-in's name; editing a
built-in keeps its name and cannot be deleted. An existing custom lane with a built-in's name acts
as its local version, and a host upgrade notices when the official version
changed without overwriting local edits.
Saving and validating refuse a key the header or a step does not have, and a
`done:` entry no step `owes`; a lane saved earlier still reads and runs.
`pf workflow list` prints `format`, `custom_dir` and `lanes`, each with `name`,
`source`, `dir`, `header` and `errors`: a broken lane has a null header and does not
hide the others; without a station `lanes` is empty and `reason` says why. Its
`params` are the lane's defaults; one ticket's values are `pf override <wi>`.
`pf workflow show` prints `header`, `files` (the text of `LANE.md` and of each
brief) and `pin` (source, name, version and content hash). `pf --json workflow
validate` answers `{format, lanes, ok}`, each lane with its `errors`; any defect
exits 1.
Pass a directory such as `./notes` for an offline check that writes nothing;
passing `<custom_dir>/_drafts/<wf_id>` checks that edit copy, reading the lane
name from its `LANE.md` header. A brief under `_shared/…` is the copy's or
lane's own, else the one in `_shared/` of the directory that holds the lanes.
A name selects a lane of the host through the station; validation does not run
steps or call the registry.

`pf workflow trial` walks the lane's `trial.yaml` (four paths: normal, rework,
a step failing, nothing to do) in a few seconds through the engine's completion
and rework checks (with a throwaway repository and merge checks when the lane
requires a ticket or its `trial.yaml` uses `code`, and no Git
repository otherwise). No
session or model runs and no real repository or ticket is touched; a directory,
an edit copy's included, needs no station. It prints one line per path, where a
failed one stopped, and why: 「真工单的检查」 (or 「正式运行的检查」 for
non-ticket trials) is what the engine refuses,
「试跑另查的」 what only the trial looks at (something a step owes is missing, a
return without its `back` arrow, a step no path reaches). It exits 1 when a path
fails or the lane has no `trial.yaml`; `pf --json` prints the result the page's
「试跑」 shows. It does not check the prose, queueing, skipped steps,
permissions or time limits (nor, for ticket trials, sync conflicts, publish and
PR checks, the wrap registration or human merges), and never blocks a save. The agent writes `trial.yaml` with the
lane, without asking: the format is `pf help workflow-format`.

The 工作流 page opens create/edit/duplicate as a persistent workflow session bound
to a copy under `<custom_dir>/_drafts/<wf_id>/`: per-file autosave
writes only the copy, saving writes directly (creating a new version
`YYYYMMDD.N` in host timezone or overwriting the active local version when editing began),
history compares (including official updates), switches versions, returns to
official or starts from an older version, and unsaved copies are listed for discard.
It also deletes custom lanes, tries a lane or a copy out and runs analysis for a project.
Copies are not claimable until saved. A claim already in progress keeps its
pinned snapshot, and old pins recover exact content from the ticket's own
snapshot, the host's content library or the registry archive.
