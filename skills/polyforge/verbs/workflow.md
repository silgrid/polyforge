# workflow — discovering and authoring lanes

## Triggers

- EN: list this host's lanes, inspect a workflow, try a workflow out, write or change a lane's copy, clone or delete one, or work in a workflow session
- 中文：有哪些工作流、查看车道、试跑工作流、新建或修改工作流副本、克隆或删除工作流、编辑工作流副本

## Commands

```
pf workflows list
pf workflows show <lane|lane-dir>
pf workflows validate [<lane-dir>...]
pf workflows trial <lane|lane-dir>
```

For `LANE.md` use the shared [lane-authoring skill](../../lane-authoring/SKILL.md).
A host has one set of workflows, shared by every workspace and project: the
built-in lanes are read from the host package and change with a host upgrade;
custom lanes live in `<custom_dir>/<lane>/`, where `custom_dir` is a field of
`pf workflows list`. Each host picks a project's default workflow and the
models of its steps for itself (Settings › AIHub › 项目 › 工作流).
Do not edit underscore entries under `<custom_dir>` by hand, except `_shared/`.
Built-ins are read-only: clone under a new name to edit, and only
`lane-authoring` / the 工作流 page writes the custom lane. Validate after
editing; review decisions and evidence requirements separately with the user.
Saving refuses a built-in's name. When a host upgrade ships a built-in with the
name of an existing custom lane, the custom one keeps running until it is renamed.
Saving and validating refuse a key the header or a step does not have, and a
`done:` entry no step `owes`; a lane saved earlier still reads and runs.
`pf workflows list` prints `format`, `custom_dir` and `lanes`, each with `name`,
`source`, `dir`, `header` and `errors`: a broken lane has a null header and does not
hide the others; without a station `lanes` is empty and `reason` says why. Its
`params` are the lane's defaults; one ticket's values are `pf override <wi>`.
`pf workflows show` prints `header`, `files` (the text of `LANE.md` and of each
brief) and `pin` (source, name, version and content hash). `pf --json workflows
validate` answers `{format, lanes, ok}`, each lane with its `errors`; any defect
exits 1.
Pass a directory such as `./notes` for an offline check that writes nothing;
passing `<custom_dir>/_drafts/<wf_id>` checks that edit copy, reading the lane
name from its `LANE.md` header. A brief under `_shared/…` is the copy's or
lane's own, else the one in `_shared/` of the directory that holds the lanes.
A name selects a lane of the host through the station; validation does not run
steps or call the registry.

`pf workflows trial` walks the lane's `trial.yaml` (four paths: normal, rework,
a step failing, nothing to do) in a few seconds with a throwaway repository,
through the merge, completion and rework checks a real ticket meets. No
session or model runs and no real repository or ticket is touched; a directory,
an edit copy's included, needs no station. It prints one line per path, where a
failed one stopped, and why: 「真票的检查」 is what the engine refuses,
「试跑另查的」 what only the trial looks at (something a step owes is missing, a
return without its `back` arrow, a step no path reaches). It exits 1 when a path
fails or the lane has no `trial.yaml`; `pf --json` prints the result the page's
「试跑」 shows. It does not check the prose, sync conflicts, queueing, publish and PR
checks, the wrap registration, skipped steps, human merges, permissions or
time limits, and never blocks a save. The agent writes `trial.yaml` with the
lane, without asking: the format is in the lane-authoring skill.

The 工作流 page opens create/edit/clone as a persistent workflow session bound
to a copy under `<custom_dir>/_drafts/<wf_id>/`: per-file autosave
writes only the copy, saving needs explicit confirmation and a new version
(`YYYYMMDD.N`, UTC) is recorded when content changed, history compares and can
start from an older version, and unsaved copies are listed for discard. It also
deletes custom lanes, tries a lane or a copy out and runs analysis for a project.
Copies are not claimable until saved. A claim already in progress keeps its
pinned snapshot, and old pins recover exact content from the ticket's own
snapshot, the host's content library or the registry archive.
