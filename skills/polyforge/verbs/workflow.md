# workflow — publish, clone, install, upgrade, uninstall, widen or delete a published workflow

Data-plane verb: the AIHub workflow registry. AIHub keeps the workflows
users publish — a name unique across the AIHub, a **scope** (global:
every key sees it; or one project's: only that project's readers see it
and only that project installs it), versions that never change once
published, and per-project installs; the built-in lanes are not in it
(they ship with the host Bundle). In one line: **the name and its
versions live in AIHub, the choice lives in the project (its install),
the pin lives on the work item, and the run happens on whichever host
claims it.** Every call goes through the running station's /aihub proxy
to the routed Cell's AIHub; an AIHub without the registry is refused with
one of three sentences — its program predates public workflows
(`extra.reason` `REGISTRY_ABSENT`), its database awaits the registry
upgrade (`REGISTRY_NOT_MIGRATED`), or neither could be confirmed
(`REGISTRY_UNCONFIRMED`) — report it as said and stop; only the first asks
for an AIHub upgrade.

**Write discipline.** Publish, clone, install, upgrade, uninstall, widen
and delete change shared state (a published version, a project's choices, a
work item's pin) or write files: run one only when the owner explicitly
asks for that act on that workflow — the same discipline as `file` and
`remember`. Never publish, install, widen or delete on your own initiative,
never choose a workflow's scope (`--project <p>` or `--global`) or confirm
looser access (`--yes`) for the owner, and never answer a refusal by
retrying with a different name, base, scope or project the owner did not
choose. Writing or editing a lane is not this verb: the host page's
workflow editor (`SKILL.md`, "write a workflow").

## Triggers

- EN: publish this workflow (to the project / for everyone) / publish a new
  version / clone that workflow / make my own copy of the develop lane /
  install it in the project / upgrade the installed workflow / uninstall it /
  make it global / delete my workflow / what workflows are there / what's
  installed in this project
- 中文: 发布这个工作流（只给本项目 / 给所有人）/ 发个新版本 / 克隆那个工作流 /
  基于 develop 做一个自己的 / 装到项目里 / 升级工作流 / 卸载工作流 / 放宽为全局 /
  删掉我发布的工作流 / 有哪些工作流 / 这个项目装了哪些工作流

## Commands

```
pf workflows --public                                  # the workflows you can see, each with its scope
pf workflows --project <p>                             # the project's installs (scope, newest version, author deleted)
pf workflows show <name>@v<N>                          # one public version, read by this host's loader
pf [--json] workflows publish <lane-dir> (--project <p> | --global) [--derived-from <record>] [--dry-run]
pf [--json] workflows publish <lane-dir> --base v<N> [--dry-run]
pf [--json] workflows clone <name>[@v<N>] --as <new-name> --out <dir> [--yes]
pf [--json] workflows install <name>[@v<N>] --project <p> [--no-repin] [--yes] [--dry-run]
pf [--json] workflows uninstall <name> --project <p>
pf [--json] workflows widen <name> --yes
pf [--json] workflows delete <name> --yes
```

- **publish** judges the lane directory the way a claiming host will
  (validate and check over this host's built-in shared tree), refuses a
  built-in lane's name, and prints the whole diff against the newest
  version and the review list (every script, every high-risk key). The
  name is the lane's name. A new workflow names its scope — `--project <p>`
  (only that project's readers see it; AIHub installs it there with v1) or
  `--global` — and takes no `--base`; ask the owner which scope when they
  did not say. A new version keeps the scope and names the newest version
  it was reviewed against (`--base v<N>`): a stale one is refused — show the owner the new diff
  (`--dry-run --base v<newest>`) before publishing again. Only the
  original publisher adds versions; anyone else clones.
- **clone** writes a built-in lane of this host (`<name>`) or a public
  version (`<name>@v<N>`, the newest when none is named; a deleted
  workflow's versions too) as `<dir>/<new-name>/`, a new workflow of the
  cloner's; nothing is written to AIHub. It prints the publish that
  creates the name with its derivation record (`--derived-from`); the
  scope is the owner's to add. Relay that line to the owner. A project
  workflow is cloned only by who can see it.
- **install** makes one version choosable by the project's new work
  items; the same command upgrades or moves it. By default the project's
  work items pinned to another version of it and never claimed are
  re-pinned in the same step (`--no-repin` keeps them); a claimed work
  item keeps its pin. There is no automatic upgrade. A project workflow
  installs in its own project only.
- clone and install judge the version on this host: access looser than
  the default is written only with `--yes` — show the owner the looser
  keys the refusal names and let them decide. A confirmed public
  version's keys are recorded on this host, so its pinned work items run
  here instead of stopping blocked.
- **uninstall** removes the project's install: a new work item can no
  longer choose it; its pinned work items keep running it.
- **widen** (the original publisher) makes a project workflow global:
  every key sees it and any project may install it. A scope never narrows
  again — show the owner that before running it with `--yes`.
- **delete** (the publisher or an admin) takes the workflow out of the
  catalog for good: no new install, no new pin, its name never reused;
  its versions stay readable and pinned work items still run. Show the
  owner what it removes before running it with `--yes`.
- **Schedules** (a directory holding a `schedule.yaml`: a timed check
  that files, submits, comments or messages) take the same publish,
  clone, install, uninstall, widen and delete; the kind is read from the
  directory or the registry. A schedule's install prints what its check
  runs on the hosts that serve the project and needs `--yes`: show the
  owner that review and let them decide; it then runs on this host, and
  on any other host once its operator confirms it there (`pf ops
  schedules enable`). An AIHub that keeps no schedules is refused
  (`extra.reason` `SCHEDULES_ABSENT`): report it and stop.

## Errors

Refusals keep AIHub's code (`CORE-404` a workflow, version or install
that does not exist — a project workflow the caller cannot see answers
exactly the same; `CORE-409` with a reason — `WORKFLOW_BASE_STALE`,
`WORKFLOW_NAME_TAKEN`, `WORKFLOW_DELETED`, `WORKFLOW_SAME_CONTENT`,
`WORKFLOW_PROJECT_SCOPED` (a project workflow into another project),
`WORKFLOW_KIND_MISMATCH` (a version of another kind than the workflow's);
`CORE-400` a scope a new version does not keep;
`AUTH-403` not the publisher, a machine user or a project-scoped key —
or, on install and uninstall, not the project's maintainer or an admin;
`CORE-403` a deactivated project) and add the next move. Relay the
refusal verbatim. Exit 1 on any refusal, 2 on a server-class failure.

## Reach

A management verb: a step or task agent is refused it (`DAEMON-403`) —
a step holds no AIHub key, the station's /aihub proxy refuses its token,
and `pf step hub` carries no registry route.
