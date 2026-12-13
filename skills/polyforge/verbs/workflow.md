# workflow — discovering and authoring lanes

## Triggers

- EN: list lanes, inspect a workflow, write or change a lane, restore the factory version
- 中文：有哪些工作流、查看车道、新建或改工作流、恢复出厂版本、安装或发布车道

## Commands

```
pf workflows [--cwd <dir>]
pf workflows show <lane> [--cwd <dir>]
pf workflows validate <lane-dir>
```

For `LANE.md` use the shared [lane-authoring skill](../../lane-authoring/SKILL.md).
Edit `.polyforge/workflows/<lane>/` in the selected workspace. Its copy takes
precedence over a factory lane with the same name. Validate after editing;
review decisions and evidence requirements separately with the user.

The 工作流 page also supports editing, installing from AIHub, publishing and
restoring. Confirm before replacing a local copy. A claim already in progress
keeps its snapshot.

## Reach

A management verb: a step or task agent is refused it (`DAEMON-403`).
