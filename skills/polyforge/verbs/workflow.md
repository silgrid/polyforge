# workflow — discovering and authoring lanes

## Triggers

- EN: list installed lanes, inspect a workflow, write or change a lane, clone or delete one, update or reinstall a built-in, install from AIHub, or work in a draft
- 中文：有哪些已安装工作流、查看车道、新建或修改工作流、克隆或删除工作流、更新或重装内置工作流、从 AIHub 安装工作流、编辑草稿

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
Pass a directory such as `./notes` for an offline check that never initializes
or writes a workspace. A name selects an installed lane through the station;
validation does not run steps or call the registry.

The 工作流 page supports draft-based create/edit/clone, explicit save, install
from AIHub, built-in update/reinstall/delete, and analysis. Drafts are not
installed or claimable until saved; autosave never installs a lane. There is
no share button and no factory-restore/copy-overwrite flow; a same-name custom
lane is protected and a built-in deletion survives host upgrades. A claim
already in progress keeps its pinned snapshot, and old pins recover exact
content from the local library or registry archive.

## Reach

A management verb: a step or task agent is refused it (`DAEMON-403`).
