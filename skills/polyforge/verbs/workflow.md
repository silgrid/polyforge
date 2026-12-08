# workflow — which lanes this host has and their state; editing, saving and restoring them is the host page's

Lanes live on each host. A host's **installed lanes** are one lane tree
under its data directory, filled from its release at every station
start: a factory lane the owner never touched follows the release, an
edited one stays as edited, and the owner's own lanes stay. A workspace
may also carry **local lanes** (`<workspace>/.polyforge/workflows/<lane>/`),
kept by hand in its repository; an installed lane of the same name wins.
AIHub keeps no lane: a work item records the lane it ran (name and content
hash) when a host first claims it, and runs that host's lane of its name.

**Write discipline.** There is no `pf` verb that writes a lane. Editing a
lane, saving it to the installed lanes, restoring an edited factory lane
to its factory version, keeping an edit when a newer factory version
waits, and removing one of the owner's own lanes are the host page's
工作流 view, done by the owner (a save asks them to tick every script and
high-risk key, such as access looser than the default). Never edit the
installed lane tree's files directly; point the owner at that page.

## Triggers

- EN: what workflows are there / what's installed / which lanes did I
  change / is there a new factory version / restore the factory lane /
  keep my version / delete my workflow / publish this workflow / install a
  workflow
- 中文: 有哪些工作流 / 装了哪些工作流 / 我改过哪些车道 / 出厂版本有没有更新 /
  换成出厂版本 / 保留我的 / 删掉我的工作流 / 发布工作流 / 安装工作流

## Commands

```
pf workflows [--cwd <dir>]            # every installed lane (state), with --cwd the workspace's local lanes too
pf workflows show <lane> [--cwd <dir>]
```

- The listing's `state` of an installed lane (on a host whose release
  installs its lanes): `factory` (as shipped), `modified` (edited),
  `update` (edited, and a newer factory version waits), `user` (the
  owner's own), `retired` (a factory lane the release no longer ships).
  A development checkout's lanes carry none.
- Restoring, keeping, saving or removing: tell the owner it is done on the
  host page (工作流 › the lane › 换成出厂版本 / 保留我的 / 删除, or a draft's
  保存到已安装). A factory lane the release ships is never removed, only
  restored.
- "Publish" or "install" a workflow, or a workflow market: there is none;
  a lane meant for a team goes into the project repository as a local
  lane (`.polyforge/workflows/<lane>/`), which every host mapping that
  workspace runs.

## Reach

A management verb: a step or task agent is refused it (`DAEMON-403`).
