# workflow — discovering and authoring lanes

## Triggers

- EN: list installed lanes, inspect a workflow, write or change a lane's copy, clone or delete one, update or reinstall a built-in, or work in a workflow session
- 中文：有哪些已安装工作流、查看车道、新建或修改工作流副本、克隆或删除工作流、更新或重装内置工作流、编辑工作流副本

## Commands

```
pf workflows list [--cwd <dir>]
pf workflows show <lane|lane-dir> [--cwd <dir>]
pf workflows validate [--workspace <dir>] [<lane-dir>...]
```

For `LANE.md` use the shared [lane-authoring skill](../../lane-authoring/SKILL.md).
All workflows are installed locally in the selected workspace: the host's
built-in lanes are initialized into `.polyforge/workflows/_installed/`
(read-only content library and manifest) and custom lanes live in
`.polyforge/workflows/<lane>/`. Do not edit underscore entries by hand.
Built-ins are read-only in place: clone under a new name to edit, and only
`lane-authoring` / the 工作流 page writes the custom copy. Validate after
editing; review decisions and evidence requirements separately with the user.
Saving and validating refuse a key the header or a step does not have, and a
`done:` entry no step `owes`; a lane that is already installed still reads and runs.
Pass a directory such as `./notes` for an offline check that never initializes
or writes a workspace; passing `.polyforge/workflows/_drafts/<wf_id>` checks
that edit copy, reading the lane name from its `LANE.md` header and preferring
the copy's or lane's own `_shared/…`, falling back to `.polyforge/workflows/_shared`
when it is absent. A name selects an installed
lane through the station; validation does not run steps or call the registry.

The 工作流 page opens create/edit/clone as a persistent workflow session bound
to a copy under `.polyforge/workflows/_drafts/<wf_id>/`: per-file autosave
writes only the copy, saving needs explicit confirmation and a new version
(`YYYYMMDD.N`, UTC) is recorded when content changed, history compares and can
start from an older version, and unsaved copies are listed for discard. It
updates/reinstalls/deletes built-ins and runs analysis.
Copies are not installed or claimable until saved; autosave never installs a
lane. There is no share button and no factory-restore/copy-overwrite flow; a
same-name custom lane is protected and a built-in deletion survives host
upgrades. A claim already in progress keeps its pinned snapshot, and old pins
recover exact content from the local library or registry archive.

## Reach

A management verb: a step or task agent is refused it (`DAEMON-403`).
