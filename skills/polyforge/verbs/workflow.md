# workflow — publish, clone, install, upgrade, uninstall or delete a published workflow; the market's switch

Data-plane verb: the AIHub workflow registry. AIHub keeps the workflows
users publish — a name unique across the AIHub that every key of it
sees, versions that never change once published — and **one install per
lane for the whole AIHub**: an installed lane is choosable by every
project's new work items. The built-in lanes are not in it (they ship
with the host Bundle). In one line: **the name, its versions and the
install live in AIHub, the pin lives on the work item, and the run
happens on whichever host claims it.** Every call goes through the
running station's /aihub proxy to the routed Cell's AIHub; an AIHub
without the registry is refused with one of three sentences — its
program predates public workflows (`extra.reason` `REGISTRY_ABSENT`), its
database awaits the registry upgrade (`REGISTRY_NOT_MIGRATED`), or neither
could be confirmed (`REGISTRY_UNCONFIRMED`) — report it as said and stop;
only the first asks for an AIHub upgrade.

**Write discipline.** Publish, clone, install, upgrade, uninstall,
delete and the market switch change shared state (a published version, the AIHub's installs, a
work item's pin) or write files: run one only when the owner explicitly
asks for that act on that workflow — the same discipline as `file` and
`remember`. Never publish, install or delete on your own initiative,
never confirm looser access (`--yes`) or an install with the first
publish (`--install`) for the owner, and never answer a refusal by
retrying with a different name or base the owner did not choose. Writing
or editing a lane is not this verb: the host page's workflow editor
(`SKILL.md`, "write a workflow"). Copying a lane from another AIHub's
market is the host page's 工作流市场, not this verb.

## Triggers

- EN: publish this workflow / publish a new version / clone that workflow /
  make my own copy of the develop lane / install it / upgrade the installed
  workflow / uninstall it / delete my workflow / what workflows are there /
  what's installed
- 中文: 发布这个工作流 / 发个新版本 / 克隆那个工作流 / 基于 develop 做一个自己的 /
  安装工作流 / 升级工作流 / 卸载工作流 / 删掉我发布的工作流 / 有哪些工作流 /
  装了哪些工作流

## Commands

```
pf workflows --public                                  # the AIHub's workflows
pf workflows --installs                                # its lane installs (newest version, author deleted)
pf workflows show <name>@v<N>                          # one public version, read by this host's loader
pf [--json] workflows publish <lane-dir> [--install] [--derived-from <record>] [--dry-run]
pf [--json] workflows publish <lane-dir> --base v<N> [--dry-run]
pf [--json] workflows clone <name>[@v<N>] --as <new-name> --out <dir> [--yes]
pf [--json] workflows install <name>[@v<N>] [--no-repin] [--yes] [--dry-run]
pf [--json] workflows uninstall <name>
pf [--json] workflows delete <name> --yes
pf [--json] workflows market [--open | --close | --init [--url <market>]]
```

- **publish** judges the lane directory the way a claiming host will
  (validate and check over this host's built-in shared tree), refuses a
  built-in lane's name, and prints the whole diff against the newest
  version and the review list (every script, every high-risk key). The
  name is the lane's name. A new workflow takes no `--base`; with
  `--install` its v1 is installed for every project at once (an admin or
  a project maintainer only — ask the owner when they did not say). A
  new version names the newest version it was reviewed against
  (`--base v<N>`): a stale one is refused — show the owner the new diff
  (`--dry-run --base v<newest>`) before publishing again. Only the
  original publisher adds versions; anyone else clones.
- **clone** writes a built-in lane of this host (`<name>`) or a public
  version (`<name>@v<N>`, the newest when none is named; a deleted
  workflow's versions too) as `<dir>/<new-name>/`, a new workflow of the
  cloner's; nothing is written to AIHub. It prints the publish that
  creates the name with its derivation record (`--derived-from`). Relay
  that line to the owner.
- **install** makes one version of a lane choosable by every project's
  new work items; the same command upgrades or moves it. It takes an
  admin or a project maintainer, with a key not scoped to one project.
  By default the work items pinned to another version of it and never
  claimed are re-pinned in the same step (`--no-repin` keeps them) — in
  every project for an admin, in the projects a maintainer maintains
  otherwise; a claimed work item keeps its pin. There is no automatic
  upgrade.
- clone and install judge the version on this host: access looser than
  the default is written only with `--yes` — show the owner the looser
  keys the refusal names and let them decide. A confirmed public
  version's keys are recorded on this host, so its pinned work items run
  here instead of stopping blocked. An install of a version this host's
  release names as official (the plan says `official: released with
  <release>`) needs no `--yes`.
- **uninstall** removes the lane's install: a new work item can no
  longer choose it; its pinned work items keep running it.
- **delete** (the publisher or an admin) takes the workflow out of the
  catalog for good: no new install, no new pin, its name never reused;
  its versions stay readable and pinned work items still run. Show the
  owner what it removes before running it with `--yes`.
- **market** reads this AIHub's market switch; `--open` (an admin) lets
  anyone who reaches the AIHub read its active lanes without a key,
  `--close` stops it. Only when the owner asks; opening exposes every
  published lane of the AIHub — say so before running it.
  `--init` gives a host its first lanes: every official lane its release
  names (a host ships no lane) is copied from the market (`--url`, else
  the public AIHub) into this AIHub at that version and installed for
  every project; a lane already there is left as it is, and any lane it
  cannot take exits 1 naming why. It writes the AIHub: run it when the
  owner asks, or when `pf doctor`'s `lanes available` row warns and the
  owner agrees.
- **Schedules** (a directory holding a `schedule.yaml`: a timed check
  that files, submits, comments or messages) take the same publish,
  clone and delete; the kind is read from the directory or the registry.
  A schedule installs per project: install and uninstall name
  `--project <p>`. Its install prints what its check runs on the hosts
  that serve the project and needs `--yes`: show the owner that review
  and let them decide; it then runs on this host, and on any other host
  once its operator confirms it there (`pf ops schedules enable`). An
  AIHub that keeps no schedules is refused (`extra.reason`
  `SCHEDULES_ABSENT`): report it and stop.

## Errors

Refusals keep AIHub's code (`CORE-404` a workflow, version or install
that does not exist; `CORE-409` with a reason — `WORKFLOW_BASE_STALE`,
`WORKFLOW_NAME_TAKEN`, `WORKFLOW_DELETED`, `WORKFLOW_SAME_CONTENT`,
`WORKFLOW_KIND_MISMATCH` (a lane installed into one project, a schedule
installed for the whole AIHub, or a version of another kind than the
workflow's); `AUTH-403` not the publisher, a machine user or a
project-scoped key — or, on a lane's install and uninstall, neither an
admin nor a project maintainer, on a schedule's not the project's
maintainer or an admin; `CORE-403` a deactivated project) and add the
next move. Relay the refusal verbatim. Exit 1 on any refusal, 2 on a
server-class failure.

## Reach

A management verb: a step or task agent is refused it (`DAEMON-403`) —
a step holds no AIHub key, the station's /aihub proxy refuses its token,
and `pf step hub` carries no registry route.
