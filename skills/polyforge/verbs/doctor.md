# doctor — the machine's single health face

CLI-meta verb: one command reports whether this machine can do its job —
the config, the `[workspace]` mapping (polyforge#113) and the three
connectivity faces (aihub server reach, local daemon socket, auth),
the effective tools and workspace policy, whether `/dev/null`
is still the null character device, whether the
dependency-audit gate's tools (`npm`, `govulncheck`) are on PATH, and
whether each mapped workspace keeps the runtime-artifact
layout (polyforge#177). It is a read face: nothing is
mutated, nothing is auto-fixed (remediation is manual, the check detail
names it) — the only writes are four explicit flags: `--prune-scratch`,
which removes the stale scratch batches inside the categories and lists them, `--prune-repos`,
which removes the `repos/` of the tickets the `capsule retention` row finds past
their retention and lists them, `--prune-capsules`,
which slims or removes the entries the `capsule retention` row calls
reclaimable or retired and lists them, and `--prune-rebuildables`,
which removes the declared directories the `rebuildable artifacts` row
counted and lists them with the declaration each was read from. The host
itself runs `pf --json doctor --prune-scratch --prune-repos` once a day, the
first time ten minutes after its start, and writes both rows to its log. The
daemon-down case names its remedy in the detail: start the station (open the
Polyforge app and connect to this host),
then `pf doctor` again.

The host's signed-in 健康检查 page runs `pf doctor --page`: 16 of the
checks, each shown as it ends, those of one subject and connection as one
row. The other ten run only on the command line: `workspace layout`,
`workspace repo clones`, `capsule retention`, `rebuildable artifacts`,
`light verification fallbacks`, `environment declarations`, `audit tools`,
`null device`, `config reload` and `disk watermark` — the page reads the
disks of the state directory, the installation and the workspaces itself.
On native Linux it also reports the host's services, unfinished host
operations and its own certificate's remaining days. Those are page-only
checks, not `pf doctor` rows. The page never prunes.

The doctor examines every Cell this machine carries (polyforge#20): the
default connection and each named connection in `config.toml`.
The Host-level rows — the machine's one socket, its build and its tools —
run once; every Cell-level row runs once per Cell, each of that Cell's
daemon reads (its `GET /status` and every `/aihub` proxy read) carrying
the Cell's `X-PF-Profile` — the default Cell rides the Host's unprofiled
route, which by protocol IS the default Cell — so two Cells never read
through one another's connection. The human output is the default Cell's full report — the rows
of old in their order — then one section per named Cell under a
`== Cell <profile>: <file> ==` header; `--profile` narrows nothing: the
doctor always examines every Cell.

For first-time setup see `docs/getting-started.md`; for everyday work see
`docs/user-guide.md`. Keep the workspace and device settings distinct.

## Triggers

- EN: is this machine healthy / something's wrong / why won't the daemon
  start / check the workspace mapping / diagnose this box / pre-upgrade
  check / is aihub reachable
- 中文: 体检 / 诊断 / 这台机器健康吗 / daemon 为什么起不来 / 检查映射 /
  升级前自检

## Command

```
pf doctor [--prune-scratch] [--prune-repos] [--prune-capsules] [--prune-rebuildables] [--page] [--json]
```

Exit codes follow the repo convention: 0 every check passes, 1 any check
fails, 2 usage errors. `--json` emits one machine document:
`{"ok": <bool>, "checks": [{"name", "status": "pass"|"fail"|"skip"|"warn",
"detail", "cell", "items"}]}` — the `cell` field names the Cell a Cell-level row
examined and is absent on the Host-level rows; `items`, absent when a row
has none, lists the row's parts one by one for a reader that acts on each:
`[{"subject", "name", "status", "detail", "hint"}]` (`subject`, `detail` and
`hint` absent when empty). Three rows carry them: `host prerequisites`, one
item per probed declaration (`subject` the repository and its workspace,
`name` the prerequisite, `status` `pass`|`fail`, `detail` the probe's first
output line or how it ended, `hint` the repository's install hint),
`repository checks`, one `pass` item per repository without declared checks
(`subject` the repository and its workspace, `name` the repository), and
`daemon command path`, one item per tool (`status` `pass`|`warn`, `detail`
where it resolves or why it does not, `hint` the fix the row names for it).
`detail` and the human report stay whole — plus, additively
(polyforge#142, 85a2), a top-level `cells` object: one entry per Cell of
the disk set (the default Cell and every named one, an invalid Cell
included with its parse refusal as the probe error), each carrying that
Cell's structured `harnesses` facts from the daemon's
`GET /status?harnesses=1` — the step harnesses' config roots, pi's
step-agent `auth.json` as `"credential": "set"|"unset"` (every Cell uses
the Settings › Harness credentials; claude's config root is the operator's
`~/.claude` for every Cell), claude's env-block facts as
set/unset, its permission rule counts (`settings_permissions`) and the
operator's OAuth login as `"credentials_file": "present"|"absent"`; antigravity
reports its managed or external `agy` binary, version, minimum and verification
without credential fields — and the Cell's `execution_disabled` reason. A daemon that does not answer (or
is too old for `?harnesses=1`) answers `probe_error`, never a faked fact.
Values never appear: set/unset, names and paths only. The human report
does not print the object.

`--page` is for the health page: only the checks it shows, each printed as
one JSON line when it ends, with the fields of a `--json` check. The last
line is `{"cells": …}`, the same object, or `{"cells":null}` when the config
does not load; without that line the run did not finish. The exit code
follows the checks it ran.

`pf [--json] workflows validate [<lane-dir>…]` checks
format 1 headers and referenced briefs, not the reasoning in a workflow.
Pass lane directories to check them offline without writing anything. Without
them, the station supplies the directories and the check reads every lane of
the host, built-in and custom; the result does not depend on the current directory.
`pf workflows show` reads one lane of the host or an offline directory. See
`verbs/workflow.md` for editing copies.

## The checks

| Check | What it proves | On fail |
|---|---|---|
| `config` | The host, hub and workspace sections of `config.toml` load and validate. | Report the failing key without disclosing values. Dependent checks skip rather than claiming success. |
| `daemon command path` | `pf`, `git` and applicable build tools resolve on the station's command path. | Check `host.command_path` and the actual tool installation; a shell profile need not apply here. |
| `workspace mapping` | Each hub has usable enabled mappings. An unbound hub still serves reads. | Map the project in Settings › Workspaces. Check nested roots and duplicate hub/project mappings. |
| `workspace dirs` | every mapped workspace pre-exists as a directory | the missing path(s), named |
| `workspace yaml` | This report name identifies the check of this host's project step settings; it reads each mapped project's own file and does not ask AIHub. | Review stale step IDs, undeclared parameters and placeholder models against the effective `LANE.md`; a file that cannot be used is named by its path, and its project claims no ticket until it is right. |
| `workflow lanes` | the host's lanes, built-in (the host package) and custom (`custom_dir` of `pf workflows list`), load through the one lane loader under the workflow contract — the same judgement as `pf workflows validate` — and no work item in preparation of a mapped project is bound to a lane this host does not have; `skip` while the daemon does not answer | `fail` naming every `WFC-*` defect of a built-in lane with its file:line and YAML path (a claim on such a lane is refused); `warn` naming every defect of a custom lane (`WFC-122` included: only that lane is unavailable), each custom lane that has the name of a built-in one (the custom one runs; rename it to use the built-in), and each queued work item bound to a missing lane (`WFC-123`: a claim refuses it and it stays queued; the reserved name `session` is not a missing lane) — fix the custom lane, re-bind the work item (`pf file edit <wi> --bundle <lane>`) or cancel it |
| `lanes available` | the host has a lane to run work items on, built-in or custom; `skip` while the daemon does not answer | `warn` when it has none — write one on the host page (工作流) |
| `aihub projects` | every mapped project is known to aihub and readable with the api key (its ready-queue read — the project-member face the daemon uses; no admin role needed) | the project AND its workspace, named (an ambiguous inverse or duplicate surfaces through the config check, both workspaces named) |
| `workspace repo clones` | no uncovered uncommitted change or unpushed local commit in the `.repo/` git clones of every existing mapped workspace and their linked worktrees (see below); `warn` at most — never `fail`, never moves the exit code; `skip` naming the unit and its reason when the covering WI state could not be read | the clone AND its owning workspace, named, with the remediation (see below) |
| `light verification fallbacks` | Reports when a light verification needed full checks. | Review the plan diagnostics and repository declarations. |
| `capsule retention` | reports, never fails; the row runs once per Cell: the external git dirs under `<data-dir>/cells/<profile>/git/` (`<wi>.git`, `<wi>.git.quarantined.<ts>` — the retired pre-migration root is never read), the staged adopt chains under `<data-dir>/cells/<profile>/adopt/` (`<wi>.git`, the copy `pf submit --adopt-capsule` stages; a claim removes it once the hub holds the chain, so one left belongs to a registration ticket no claim took — judged like the work item's external git dir) and the Cell's mapped workspaces' capsules, live (`capsules/<name>`) and set aside (`capsules/<name>.quarantined.<ts>`), counted as reclaimable (a live git dir or live capsule), retired (a set-aside dir), retained and unknown, with the size of the reclaimable and retired ones — what a prune frees. The row's own words call these renamed-aside dirs "set-aside scenes" (a Linux install's report carries no darwin Gatekeeper vocabulary; the on-disk names are unchanged). An entry is reclaimable or retired only when its work item's aihub state is `done`, `failed` or `canceled` (a live capsule: `done` only — a live capsule of any other work item is never touched), its newest change is older than the 14-day retention, the daemon's `GET /status` names no job for it, and — for a capsule, live or set aside — none of its `repos/*` task clones holds an uncommitted change or a commit neither the clone's own nor the mapped workspace's `.repo/<name>` clone's remote-tracking refs carry (a scene's own refs stop updating at quarantine time; the `.repo` clone keeps fetched); tags are not looked at, a stash and a change in a linked worktree outside the capsule count as unpushed. Such a capsule, whole, and the work item's git dirs, are `retained` and the detail names each kept path and why (an unreadable clone, or an unreadable `.repo` view, keeps it too — never a delete on an unproven clean); aihub unreachable, an unknown work item or an unreadable entry is `unknown` — counted, never deleted. The run reads only what a verdict needs, so its cost does not grow with the entries: a capsule already reduced to `artifacts/` + `capsule.json`, an entry whose own mtime is inside the retention, or one a daemon job names, is `retained` with no aihub read; the remaining work items are read with one list per mapped project, per id only for one no list names (and per id outright when they number no more than the mapped projects); and only an entry a prune may act on is walked, for its newest change and its size (a capsule to be slimmed counts only what the slim removes). `--prune-repos` removes only `repos/`, from the capsules, live or set aside, of `done`, `failed` and `canceled` work items past the same 14 days that no job runs and whose clones hold no unpushed work; everything else in them stays. The `--prune-capsules` act: a `done` work item's capsule, live or set aside, is slimmed to `artifacts/` + `capsule.json` (`repos/`, `runtime-state/`, `logs/`, `session/`, `workflows/`, `sync/`, the `.git` pointer and every other top-level entry go; `pf watch` then answers from the hub record and the artifacts stay readable); every other reclaimable or retired entry — an external git dir, a staged adopt chain, a `failed` or `canceled` work item's set-aside capsule — is deleted. The default run deletes nothing; `pf doctor --prune-capsules` slims or removes exactly the reclaimable and retired entries and lists each path, also removes the links to capsules that are gone (`<data-dir>/cells/<profile>/capsules/<wi>`, by which the station finds a capsule; a daemon job's link stays), and prunes nothing while the daemon is down. `warn` at most — never `fail`, never moves the exit code | `warn` with the counts, the reclaimable and retired sizes and the `--prune-capsules` pointer; after a prune the detail lists every removed and every slimmed path and every capsule kept for unmerged work |
| `rebuildable artifacts` | reports, never fails; the row runs once per Cell: the rebuildable build products a `--prune-rebuildables` may remove — per mapped workspace, the logical bytes of the declared directories that sit inside the `repos/*` task clones of the terminal work items' capsules (done, failed or canceled — live or set aside) no daemon job holds, what a prune frees. A repository declares them at its root (`.polyforge/capsule-gc.conf`, one `rebuild_dir=` line per repository-root-relative directory literal; unknown keys and unsafe entries reject the whole declaration; a repository that declares nothing changes nothing), and the declaration is read from the mapped workspace's `.repo/<name>` clone, its default branch's committed bytes (`refs/remotes/origin/HEAD`, no fetch, the commit recorded in the report — the owner's ruling of 2026-11-18: the retroactive view that reaches the backlog predating the declaration; a working tree is never read; a repository whose `.repo` view cannot be read is kept and named). A declared directory is removable only when everything under it is git-ignored and no tracked file, no untracked-not-ignored file, no nested repository sits under it, no path component of it is a symlink and none of it is the repository's own `.git` — anything else is kept and named with why, and a probe that cannot be made removes nothing. `artifacts/`, `capsule.json`, the git directories, the local commits and the git status are never touched (a repository with unpushed commits loses its ignored build products and nothing else); the 14-day retention stays exactly as it is — this row never slims a capsule and never removes a git dir. The default run deletes nothing; `pf doctor --prune-rebuildables` removes exactly the probe-passing declared directories, anchored to their clones, listing each removed path with the declaration's ref and commit, and removes nothing while the daemon is down (its live jobs unknown) or when a work item's state cannot be read. `warn` at most — never `fail`, never moves the exit code | `warn` with the per-workspace numbers and the `--prune-rebuildables` pointer; after a prune the detail lists every removed path with the declaration's ref and commit, and every kept path with why |
| `disk watermark` | for every existing mapped workspace, the filesystem holding it — used, total and the used percentage (`df`'s formula: used over used + available); a filesystem shared by several workspaces is reported once. Read-only. `warn` at most — never `fail`, never moves the exit code; `skip` when no mapped workspace directory exists | `warn` when a filesystem is used above 70% (free space before steps fail on a full disk: the `capsule retention` and `workspace scratch` rows name what `--prune-capsules` and `--prune-scratch` reclaim), or naming a workspace whose filesystem could not be read — never a faked green |
| pf build | the machine's own build answers: the version the binary carries, and — a development-channel build only (polyforge#136) — the source commit it was cut from (both stamped into bin/pf by its build, `apps/pf/scripts/build.mjs`), e.g. `v0.3.0-dev.31 from 05819e2… (development build)`; a release build shows the tag alone; Host-level, always `pass` — the row reports, it never fails; `skip` when the config does not load, like every config-dependent row | — (the row names the build; the config-free query is the `version` verb) |
| `null device` | `/dev/null` is the platform's null character device — `c 1,3` on Linux, `c 3,2` on macOS (`lstat` and the device number; reads only); `skip` when the config does not load, like every config-dependent row | `fail` naming what the path is instead (a regular file and its size, another device and its numbers, or missing) with the atomic recovery command, run as root: `mknod -m 666 /dev/null.new c 1 3 && mv -f /dev/null.new /dev/null` on Linux (`c 3 2` on macOS) — a fresh node is created beside it and renamed over it. Why it matters: once `/dev/null` is a regular file, every `2>/dev/null` redirect writes text into it, and any tool that reads it as an empty file — git reading it as a config file — fails on that text; the daemon's own git calls no longer read it, but shells, tools and hooks on the machine still do |
| `audit tools` | the full-tier bar's dependency-audit gate tools — `npm` and `govulncheck` — are each found on `PATH` (LookPath); `warn` at most — never `fail`, never moves `ok` or the exit code — the doctor never installs anything (the gate itself fails closed on a missing tool, so this row is the advance notice); `skip` when the config does not load, like every config-dependent row | each missing tool named with its install command (`GOBIN=$HOME/.local/bin go install golang.org/x/vuln/cmd/govulncheck@v1.10.0`; Node.js with npm: `brew install node` / `apt install nodejs npm`) — install it by hand, see docs/install.md |
| `host prerequisites` | Checks each `host_requires=` probe in the mapped repositories' `.polyforge/verify-scope.conf` using the station command path. | Name unmet prerequisites and their install hints; do not install them. |
| `environment declarations` | every environment a mapped repository declares — `.polyforge/envs/<name>.json` (format `pf-env/1`, docs/reference/config.md) in the working tree of a mapped workspace's `.repo/<name>` clone — reads as a declaration the hand-off gate would accept: no key or value `pf-env/1` does not know, no secret-shaped literal anywhere in it, a file name `^[a-z][a-z0-9-]{0,39}$`; `pass` lists the sound ones, or says no mapped repository declares one; `warn` names each field carrying an address-shaped literal (an IP, a URL's host, a `user@host`, a home path; loopback never counts) — never the literal itself; reads files only, runs no declared command | `fail` naming, per refused declaration, the repository (and its workspace), the file and every reason (the field and the secret shape, or the first shape defect) — fix the file; nothing deploys an environment whose declaration is refused |
| `repository checks` | reports, never warns or fails: names every `.repo/<name>` clone of the mapped workspaces whose root holds a `package.json`, `go.mod`, `pyproject.toml`, `requirements.txt` or `Cargo.toml` and no `.polyforge/verify-scope.conf` — its work items run the default checks only. Reads the clone's working tree; runs nothing | — (ask a session to onboard the repository: the `project-onboarding` skill writes the file; update the clone after it merges) |
| `git identity` | the station HOME's git identity — the one every commit on this host takes (Host-level: one row for the machine): `~/.gitconfig` (with its includes) names a default `user.name` and `user.email` — the capsule's own commits (their remote is the AIHub) and the seal pushes take it; every `.repo/<name>` clone of every Cell's mapped workspaces (each directory once) resolves a committer identity from its remote (`git var GIT_COMMITTER_IDENT`, as a commit would: the per-remote `includeIf "hasconfig:remote.*.url:…"` rules count); and, when `~/.gitconfig` has such rules, git is 2.36 or newer (an older git ignores them). The probes run with the invocation's HOME and the system config, every inherited `GIT_*` stripped; `warn` at most — never `fail`, never moves `ok` or the exit code; `skip` when HOME is unset | each gap named: the missing default key(s), the git version, each clone with git's own last line — set the default identity or a rule for the remote in 设置 › 主机 › Git 与 GitHub (or `git config --global user.name` / `user.email`) |
| `server reach` | the Cell's aihub answers at all (any HTTP answer counts; the row runs once per Cell, its read carrying the Cell's `X-PF-Profile`) | the dial failure |
| `daemon socket` | the local daemon answers GET /status over its unix socket (Host-level: one row for the machine) | the socket path and the dial error — the daemon is not running: start the station (open the Polyforge app and connect to this host), then re-run the doctor |
| config&nbsp;reload | the running daemon reports no restart-only changes pending for this Cell | `warn` names pending and flag-overridden keys; restart the station for pending changes. `skip` if the daemon or its reload state is unavailable. |
| `auth` | the api key gets past aihub's auth boundary (the same signed read the projects check uses; per Cell) | the typed 401/403 answer — fix the Cell's `api_key` (its own config file) |

Checks that cannot be proven (config unloadable, aihub unreachable) are
reported `skip` — a skip never pretends to be a pass.

A directory several Cells map (each with its own projects) is judged once
by the directory-level rows — `workspace layout`, `workspace scratch`,
`disk watermark`, `workspace repo clones`, `host prerequisites`,
`repository checks` — in the
first Cell of the report that maps it (the default Cell first, then the
named Cells by profile); a later Cell's row appends
`a workspace several Cells map is judged once, in the first Cell's rows: <dir> (Cell <p>)`,
or is a `skip` (`not run here: …`) when nothing is left to judge. There
the capsule rows (`capsule retention`, `rebuildable artifacts`,
`light verification fallbacks`) count only this Cell's capsules — by
`capsule.json`'s project, else the `<project>-<seq>` name. For an unbound
hub the execution plane is closed. Even on a machine whose every Cell is
unbound, the station still starts.

For stale step settings in this host's project settings, compare
`project.<name>.workflows.<lane>.step.<id>` and
`project.<name>.workflows.<lane>.step.<id>.params.<key>` with the effective lane header;
a workflow not in the lane list makes every step it lists stale.
An unknown step, undeclared parameter or placeholder first candidate is a
warning. Correct the ID, declare the parameter in the lane header or remove
its project value in Settings. A parameter value must be one line of at
most 256 bytes. If the station reports no workflows directory, configured
step keys are unchecked, not validated. An unreadable lanes directory
fails the check.
An absent `memory_policy` uses the built-in default; the check does not write it.

## Verification scope

Inside a step use `pf step plan --check-carries` to check coverage
declarations. Planning does not execute the checks.

## Workspace layout (polyforge#177 — `warn` at most, never moves the exit code)

Per mapped workspace that exists (a missing one is the `workspace dirs`
fail; `workspace layout` and `workspace scratch` judge a directory
several Cells map once, in the first Cell's rows —
[The checks](#the-checks)):

| Check | `pass` | `warn` | `skip` |
|---|---|---|---|
| `workspace layout` | The workspace has the expected managed layout. | Unexpected loose entries, misplaced documents or an outdated layout section. | Directory missing. |
| `workspace scratch` | the scratch/ category layout is kept (raw/ 3 days, tasks/ 14 days, sessions/ 14 days): no entry outside the categories. Batches (a category's immediate subdirectory, one directory per run) whose newest change — the later of mtime and ctime, of every path under the batch, so a download keeping old mtimes is not stale on arrival — is strictly past their category's retention are listed by path and are no warning: the host removes them once a day, `pf doctor --prune-scratch` at once. What the directory `scratch/keep/` takes is named, and in `items` as the exact bytes; it is never stale, stray or removed | every entry outside the categories — a loose top-level file, an unknown top-level directory, a category or `keep` occupied by a file or symlink, a loose file inside a category — each by its full path with no row cap, however old: move it by hand or delete it, `--prune-scratch` never removes them. Also a `scratch` that is a symlink or a file (never scanned or pruned), and an entry that could not be read (skipped, the rest still judged), and a batch more than 2 days past its retention: the daily cleaning did not get it away, the host's log says why | no mapping |

Without the flag the doctor only reports: it is a probe anyone may run at
any time.
Move legacy `.polyforge/*.md` documents into memories (docs/upgrade.md);
workspace registration creates `scratch/` with its fixed categories and
`keep/`, and `www/`, and writes the notes file's layout section; the host's
start brings that section up to date where the notes file has one.

## Workspace repo clones (polyforge#198 — `warn` at most)

One row (reported with each workspace's other layout checks, warn-only) scans every
git unit directly under each existing mapped workspace's
`.repo/`: a clone (its `.git` a directory) or a linked worktree of one (its `.git` a
pointer file — a worktree sitting directly under `.repo/` is itself a unit; a wrapper
directory like `app-worktrees/` is not, its member worktrees are reached through
the owning clone's `git worktree list`, wherever they live). Every unit is scanned
read-only (short-timeout git commands, no fetch, no optional locks); a command that
fails reports that unit "not checked" with the reason — never a silently clean face.

- **What is uncovered**: a unit's `git status --porcelain` non-empty (tracked
  modified/staged plus untracked non-ignored, the ruling-4 shape), or — never committed
  — a **local commit whose HEAD exists on no remote-tracking ref**
  (`git branch -r --contains HEAD` empty; remote-tracking refs only, no network: a
  repo with no remotes at all flags unpushed). Clean, pushed units pass.
- **What covers**: the unit checked out on its work item's **delivery branch**
  `polyforge/<project>-<seq>` and that WI read from aihub as **in flight**
  (any status but a terminal one: `draft` … `wrapping`). Everything else is uncoverage:
  any other branch or a detached HEAD, and a terminal delivery face (`done` /
  `failed` / `canceled`) or a 404 answer (the WI does not exist — a definitive fact,
  never an unknown) warn.
- **aihub-unreachable split**: without a reachable aihub, a delivery-branch unit's
  cover is not decidable — that unit is reported `skip` naming it (the row is `skip`
  when nothing locally decidable remains, `warn` annotating its skips when both fire);
  a locally decidable unit (any non-delivery branch, a detached HEAD) still warns.
- **Assignment facts (enrich only)**: the registry is read from aihub (`GET /projects/<p>`,
  each mapped project) only when a warning fires — and only for detail: `--project P
  --repo R` in the remediation when R is registered by exactly one project;
  "not registered in any mapped project" when every assignment face answered and R is
  recorded by none; the bare remediation when the assignment face went unread (the
  row notes the incompleteness). The assign face never moves warn/skip.
- **What the warning says** (each unit's sentence, nothing auto-done — the doctor
  stays read-only): file a WI first (`pf file create --project <P> --repo <R>`,
  the assignment facts), then carry the dirty work on its `polyforge/<project>-<seq>`
  delivery branch, or discard it. The companion chat-agent rule for the same fence
  is SKILL.md session rule 6 (polyforge#198).

## Success

`ok: true` means no failing check (exit 0). Report warnings and skipped
checks as such. Human mode prints one line
per check with its status and detail; `--json` prints the document only.

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| exit 1, `config` fail | Invalid configuration | Fix the reported section in Settings; do not print keys. |
| `workspace mapping` warn `unbound: …` | No enabled mapping for this hub | Register and bind the workspace in Settings. |
| exit 1, `workspace mapping` fail | a mapped workspace is unusable (missing, not a directory, `capsules/` not writable) | Fix the directory or the `[workspace]` key; the detail names it. |
| exit 1, `workspace dirs` fail | a mapped directory is missing | Create it (the daemon never does) or fix the `[workspace]` key. |
| exit 1, `aihub projects` fail | a mapped project is unknown to aihub, the key's user is not a member of it (aihub answers 404 for both), or the project read fails | File/register the project on aihub, add the key's user in the project's Members view, or fix the mapping; the detail names the project and its workspace. |
| exit 1, `server reach` fail | aihub unreachable through the daemon | Check the connection's configured `server` in Settings › AIHub and whether the aihub host is up. |
| exit 1, `daemon socket` fail | no live daemon | Start the station (open the Polyforge app and connect to this host), then re-run `pf doctor`. |
| exit 1, `auth` fail | the credential is rejected | Check the connection in Settings › AIHub. Never request a key in chat. |
| exit 2 | usage error (unknown flag) | Fix the invocation. |

A `dial unix …` inside the daemon-socket check's detail means the daemon
is not running on this machine — it is a finding, not a crash of the
doctor itself. The same holds for every execution-plane verb: on
`dial unix …` start the station (open the Polyforge app and connect to this host), then
retry the verb once.
