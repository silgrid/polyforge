# doctor — the machine's single health face

CLI-meta verb: one command reports whether this machine can do its job —
the config, the `[workspace]` mapping (polyforge#113) and the three
connectivity faces (aihub server reach, local daemon socket, auth), whether
the step scripts' interpreter is Python 3.9 or newer, whether `/dev/null`
is still the null character device, whether the
dependency-audit gate's tools (`npm`, `govulncheck`) are on PATH, and
whether each mapped workspace keeps the runtime-artifact
layout (polyforge#177). It is a read face: nothing is
mutated, nothing is auto-fixed (remediation is manual, the check detail
names it) — the only writes are three explicit flags: `--prune-scratch`,
which removes the stale scratch batches inside the categories and lists them, `--prune-capsules`,
which slims or removes the entries the `capsule retention` row calls
reclaimable or retired and lists them, and `--prune-rebuildables`,
which removes the declared directories the `rebuildable artifacts` row
counted and lists them with the declaration each was read from. The
daemon-down case names its remedy in the detail: start the station (the
workstation launcher runs it), then `pf doctor` again.

The doctor examines every Cell this machine carries (polyforge#20): the
default Cell (cli.toml) and each named Cell (the `cli-*.toml` beside it).
The Host-level rows — the machine's one socket, its build and its tools —
run once; every Cell-level row runs once per Cell, each of that Cell's
daemon reads (its `GET /status` and every `/aihub` proxy read) carrying
the Cell's `X-PF-Profile` — the default Cell rides the Host's unprofiled
route, which by protocol IS the default Cell — so two Cells never read
through one another's connection. The human output is the default Cell's full report — the rows
of old in their order — then one section per named Cell under a
`== Cell <profile>: <file> ==` header; `--profile` narrows nothing: the
doctor always examines every Cell.

## Triggers

- EN: is this machine healthy / something's wrong / why won't the daemon
  start / check the workspace mapping / diagnose this box / pre-upgrade
  check / is aihub reachable
- 中文: 体检 / 诊断 / 这台机器健康吗 / daemon 为什么起不来 / 检查映射 /
  升级前自检

## Command

```
pf doctor [--prune-scratch] [--prune-capsules] [--prune-rebuildables] [--json]
```

Exit codes follow the repo convention: 0 every check passes, 1 any check
fails, 2 usage errors. `--json` emits one machine document:
`{"ok": <bool>, "checks": [{"name", "status": "pass"|"fail"|"skip"|"warn",
"detail", "cell", "items"}]}` — the `cell` field names the Cell a Cell-level row
examined and is absent on the Host-level rows; `items`, absent when a row
has none, lists the row's parts one by one for a reader that acts on each:
`[{"subject", "name", "status", "detail", "hint"}]` (`subject`, `detail` and
`hint` absent when empty). Two rows carry them: `host prerequisites`, one
item per probed declaration (`subject` the repository and its workspace,
`name` the prerequisite, `status` `pass`|`fail`, `detail` the probe's first
output line or how it ended, `hint` the repository's install hint), and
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
operator's OAuth login as `"credentials_file": "present"|"absent"` — and
the Cell's `execution_disabled` reason. A daemon that does not answer (or
is too old for `?harnesses=1`) answers `probe_error`, never a faked fact.
Values never appear: set/unset, names and paths only. The human report
does not print the object.

To judge workflow lanes alone — a workspace's lane set (the installed lanes
and the workspace's own user lanes under `.polyforge/workflows/<lane>/`), or
a lane someone is writing — run the contract's validator, the daemon's own
loader:

```
pf [--json] workflows validate [--workspace <dir>] [<lane-dir>…]
```

With no lane directory it judges the lane set of the workspace
(`--workspace`, else the mapped workspace holding the working directory);
every defect prints with its `WFC-*` code, file:line and YAML path
(docs/reference/workflow-contract.md); any defect exits 1. It is read-only.
A path ending in `rehearsal.json` (a repository's
`.polyforge/rehearsal.json`) is judged as a release rehearsal declaration,
its defects with `RHS-*` codes.

A custom lane being written takes three more read-only verbs (the
bundle-authoring chapter, docs/bundles.md, "Checking and simulating a
custom lane"):

```
pf workflows show <lane> [--cwd <dir>]
pf [--json] workflows check <lane-dir> [--scenarios <dir>] [--cwd <dir>]
pf workflows simulate <lane-dir> [--scenario <file|dir>] [--auto]
```

`show` prints the lane as the loader read it (JSON); `check` is the
authoring lint (`WFL-*` codes, outside the contract; an error-level
finding exits 1) with the review list — every script of the lane with its
sha256, every high-risk key — that a person reads before the lane is
published; `simulate` runs the lane's test scenarios (`tests/<name>.yaml`,
`--auto` for generated ones) through the real driver over stub steps in a
temporary capsule — it runs no lane script and touches no repository, and
a scenario whose `expect` does not hold exits 1. Show the output; never
publish or edit a lane on the agent's own initiative. Publishing a lane to
AIHub, cloning, installing or deleting a published workflow is the `workflow`
routing verb (`verbs/workflow.md`).

## The checks

| Check | What it proves | On fail |
|---|---|---|
| `config` | the config loads (including the `[daemon]` table: every value validated); a warn names a retired `[model]` table the file still carries (never read — delete it, or `pf config unset model.source`) | the load error verbatim (an old-shape flat `project` key, a malformed mapping or a bad `[daemon]` value — `line N: [daemon] <key>: …` — names itself) plus migration guidance; every config-dependent check is then `skip` — never a faked green |
| `daemon command path` | the PATH every step process runs under — its scripts, `verify.py`'s bar and its scope engine `workflows/_shared/scripts/verify-scope`, and its `pf step …` (GET /status `step_path`: with `[daemon] command_path` set, the daemon's own `pf` directory and then the key's value, each entry once — a step also gets its harness binary's directory between them; unset, the PATH the station hands its engine — the station process's own with mise's shims first) — shown in the detail, and `pf` and the engine's own tools resolved under it: `pf` and `git` always, `go` when a mapped workspace's `.repo/<name>` clone is a Go repo for the engine (a `stack=go` conf pin, or no pin and `go.mod` its one manifest: the engine runs `go list` there) verified on the host — a clone carrying `.polyforge/Dockerfile.verify` verifies in its container, whose image provides `go`, and the detail says so instead of asking for it; `warn` at most — never `fail`, never moves `ok` or the exit code; `skip` when the daemon is unreachable (its PATH is unknown) | `warn` naming each tool that does not resolve and the PATH — a step's commands would exit 127 (its `pf step …` too) and the engine fall back to the full tier: set `[daemon] command_path` to a PATH that holds them (`pf config set command_path <dir:dir:…>`; the daemon puts its own `pf` directory in front; docs/reference/config.md), or start the daemon with them on its PATH — a toolchain only a shell profile puts on PATH is not on the daemon's. A tool mise has installed (`$MISE_DATA_DIR/installs/<tool>` or its shim; MISE_DATA_DIR else `~/.local/share/mise`) is named as mise's: the fix the row gives is mise's shims directory first in `command_path` (`pf config set command_path '<shims>:<rest>'`), or, with the key set, removing it (`pf config unset command_path`: unset, steps run under the PATH the station hands its engine, mise's shims first) — never write a tool's own version directory into `command_path` (mise's next version leaves it behind) |
| `workspace mapping` | the verdict is judged per Cell: a Cell without a `[workspace."<path>"]` section is unbound and warns (`unbound: … its reads are served, it executes no work item`) — its execution plane is closed (the daemon serves its data plane only), whatever the other Cells map; a machine whose every Cell is unbound (the fresh-install template included) warns on every mapping row the same way, and the station still starts (owner ruling 2026-12-01) | a mapped workspace the shared validator refuses, verbatim, plus the pointer to docs/extending.md (`pf help extensions`); an unbound Cell's warn names the shape to add (`pf config set '[workspace."<path>"]' projects=...`) |
| `workspace dirs` | every mapped workspace pre-exists as a directory | the missing path(s), named |
| `workspace yaml` | every mapped `.polyforge.yaml` loads, every candidate (yaml and installed bundles) is `<harness>:<model>`, every per-step key names a step of a lane of the workspace's lane set (the built-in lanes, its user lanes and — for a key they leave stale — the public workflows its AIHub installs; see below), and no resolved step would run on a placeholder model (a first candidate `<harness>:example-…`, a user lane's lane-level placeholders: a step-level placeholder list is undeclared and never outranks the project default; every step resolves through the dispatch's chain, the host default chain `[step_tiers]` `default` included — polyforge#286) | the refusal a claim would meet (DAEMON-414), file and key named, plus the pointer to docs/extending.md (`pf help extensions`); `warn` naming each stale per-step key — no step of a lane of the workspace's set, the retired `verify-judge` among them: it governs nothing — with the rewrite (a sub-definition's models are its dispatching step's: `verification` for the verify-judge) and the docs/upgrade.md section; `warn` naming each `<project>/<lane>/<step>` whose first resolved candidate is `example-…` with the level it came from — set the host default chain with `pf config set step_tiers.default '["…"]' --host`, or `steps.<project>.default.models` (or the step's key) in the workspace yaml; `warn` naming every place that still carries the retired capability tier — a workspace yaml's `tiers:` section, a lane's `model_tier` / `defaults.tiers` (bundle and directory named), a cli.toml `[step_tiers]` row other than `default` — accepted and never read: delete each; `warn` naming each project param value no lane of the workspace's set declares for its step — `steps.<project>.<step-id>.params.<name>`, worded apart from a stale step key (the step exists; the param is what no lane declares): it governs nothing — declare the param in the lane's step entry (`params`) or delete the value; `warn` naming each `schedules.<project>.<name>` that names no schedule of the Bundle or the workspace, and each `schedules.<project>.<name>.params.<param>` its schedule does not declare: it governs nothing — rename or delete it (a schedule a project installs from AIHub is not judged here); `warn` naming a workspace whose user lane root is unreadable (its keys are not judged; the built-in lanes still run); `warn` (never `fail`) naming each `steps.<project>` / `tiers.<project>` key whose project no Cell of the machine maps in that directory — `N project key(s) name a project no Cell of this machine maps in that directory and govern nothing: <yaml path>: <project>` — map the project there in a Cell's `[workspace]` section or delete its keys (a claim no longer refuses such a key; a directory several Cells map is reported once) |
| `workflow lanes` | the built-in lanes the daemon runs work items on (its workflows dir) and every mapped workspace's user lanes (`.polyforge/workflows/<lane>/`) load through the one lane loader under the workflow contract — the same judgement as `pf workflows validate` — no user lane is shadowed by a public workflow its AIHub installs, and no work item in preparation of a mapped project is bound to a lane its lane set does not carry (the built-in lanes, the AIHub's installed public workflows, the workspace's user lanes); `skip` while the daemon does not answer | `fail` naming every `WFC-*` defect of a built-in lane with its file:line and YAML path (a release defect; a claim on such a lane is refused); `warn` naming every defect of a user lane (`WFC-122` included: only that lane is unavailable), each **shadowed** user lane — `<dir> (its AIHub installs <name>@v<N>)`: the installed public version runs and the user lane never does; rename the user lane (its directory and name) or uninstall the public workflow (`pf workflows uninstall <name>`) — and listing each queued work item bound to a missing lane (`WFC-123`: a claim refuses it and it stays queued) — fix the user lane, re-bind the work item (`pf file edit <wi> --bundle <lane>`) or cancel it |
| `lanes available` | every mapped project has a lane to run work items on — one the daemon's workflows dir ships, one its AIHub installs, or a user lane of its workspace; a host Bundle ships no lane, so a new host has none until the official lanes its release names are installed; `skip` while the daemon does not answer | `warn` naming each project with no lane (with the AIHub unreachable, only shipped and user lanes count) — install the official lanes: `pf workflows market --init` (the host page: 工作流 › 初始化车道) |
| `aihub projects` | every mapped project is known to aihub and readable with the api key (its ready-queue read — the project-member face the daemon uses; no admin role needed) | the project AND its workspace, named (an ambiguous inverse or duplicate surfaces through the config check, both workspaces named) |
| `workspace repo clones` | no uncovered uncommitted change or unpushed local commit in the `.repo/` git clones of every existing mapped workspace and their linked worktrees (see below); `warn` at most — never `fail`, never moves the exit code; `skip` naming the unit and its reason when the covering WI state could not be read | the clone AND its owning workspace, named, with the remediation (see below) |
| `light verification fallbacks` | reads (never writes) the latest verify run of each live — not `.quarantined.` — capsule of every mapped workspace (`capsules/<name>/runtime-state/verify/<n>/result.json`, highest `<n>`) and, when light verifications ran full, reports `the latest light verification of N capsule(s) ran full — reasons: <category> ×k, …` (the `tier.reasons` entries by category: go package graph, stack config file changed, carries, conf, no analyzer, analyzer could not resolve, git, unplanned, unexplained, other) — a report only: always `pass`, never moves the exit code; `skip` when no mapped workspace directory exists (it rode the scoped-gates readiness row until that check moved into the workflow, see below) | — (`pass` with the counts; the scoped-gates readiness of a repo whose light runs fall back: `scope_ready.py`, below) |
| `capsule retention` | reports, never fails; the row runs once per Cell: the external git dirs under `<data-dir>/cells/<profile>/git/` (`<wi>.git`, `<wi>.git.quarantined.<ts>` — the retired pre-migration root is never read), the staged adopt chains under `<data-dir>/cells/<profile>/adopt/` (`<wi>.git`, the copy `pf submit --adopt-capsule` stages; a claim removes it once the hub holds the chain, so one left belongs to a registration ticket no claim took — judged like the work item's external git dir) and the Cell's mapped workspaces' capsules, live (`capsules/<name>`) and set aside (`capsules/<name>.quarantined.<ts>`), counted as reclaimable (a live git dir or live capsule), retired (a set-aside dir), retained and unknown, with the size of the reclaimable and retired ones — what a prune frees. The row's own words call these renamed-aside dirs "set-aside scenes" (a Linux install's report carries no darwin Gatekeeper vocabulary; the on-disk names are unchanged). An entry is reclaimable or retired only when its work item's aihub state is `done`, `failed` or `canceled` (a live capsule: `done` only — a live capsule of any other work item is never touched), its newest change is older than the 14-day retention, the daemon's `GET /status` names no job for it, and — for a capsule, live or set aside — none of its `repos/*` task clones holds an uncommitted change or a commit neither the clone's own nor the mapped workspace's `.repo/<name>` clone's remote-tracking refs carry (a scene's own refs stop updating at quarantine time; the `.repo` clone keeps fetched). Such a capsule, whole, and the work item's git dirs, are `retained` and the detail names each kept path and why (an unreadable clone, or an unreadable `.repo` view, keeps it too — never a delete on an unproven clean); aihub unreachable, an unknown work item or an unreadable entry is `unknown` — counted, never deleted. The run reads only what a verdict needs, so its cost does not grow with the entries: a capsule already reduced to `artifacts/` + `capsule.json`, an entry whose own mtime is inside the retention, or one a daemon job names, is `retained` with no aihub read; the remaining work items are read with one list per mapped project, per id only for one no list names (and per id outright when they number no more than the mapped projects); and only an entry a prune may act on is walked, for its newest change and its size (a capsule to be slimmed counts only what the slim removes). The prune's act: a `done` work item's capsule, live or set aside, is slimmed to `artifacts/` + `capsule.json` (`repos/`, `runtime-state/`, `logs/`, `session/`, `workflows/`, `sync/`, the `.git` pointer and every other top-level entry go; `pf watch` then answers from the hub record and the artifacts stay readable); every other reclaimable or retired entry — an external git dir, a staged adopt chain, a `failed` or `canceled` work item's set-aside capsule — is deleted. The default run deletes nothing; `pf doctor --prune-capsules` slims or removes exactly the reclaimable and retired entries and lists each path, and prunes nothing while the daemon is down. `warn` at most — never `fail`, never moves the exit code | `warn` with the counts, the reclaimable and retired sizes and the `--prune-capsules` pointer; after a prune the detail lists every removed and every slimmed path and every capsule kept for unmerged work |
| `rebuildable artifacts` | reports, never fails; the row runs once per Cell: the rebuildable build products a `--prune-rebuildables` may remove — per mapped workspace, the logical bytes of the declared directories that sit inside the `repos/*` task clones of the terminal work items' capsules (done, failed or canceled — live or set aside) no daemon job holds, what a prune frees. A repository declares them at its root (`.polyforge/capsule-gc.conf`, one `rebuild_dir=` line per repository-root-relative directory literal; unknown keys and unsafe entries reject the whole declaration; a repository that declares nothing changes nothing), and the declaration is read from the mapped workspace's `.repo/<name>` clone, its default branch's committed bytes (`refs/remotes/origin/HEAD`, no fetch, the commit recorded in the report — the owner's ruling of 2026-11-18: the retroactive view that reaches the backlog predating the declaration; a working tree is never read; a repository whose `.repo` view cannot be read is kept and named). A declared directory is removable only when everything under it is git-ignored and no tracked file, no untracked-not-ignored file, no nested repository sits under it, no path component of it is a symlink and none of it is the repository's own `.git` — anything else is kept and named with why, and a probe that cannot be made removes nothing. `artifacts/`, `capsule.json`, the git directories, the local commits and the git status are never touched (a repository with unpushed commits loses its ignored build products and nothing else); the 14-day retention stays exactly as it is — this row never slims a capsule and never removes a git dir. The default run deletes nothing; `pf doctor --prune-rebuildables` removes exactly the probe-passing declared directories, anchored to their clones, listing each removed path with the declaration's ref and commit, and removes nothing while the daemon is down (its live jobs unknown) or when a work item's state cannot be read. `warn` at most — never `fail`, never moves the exit code | `warn` with the per-workspace numbers and the `--prune-rebuildables` pointer; after a prune the detail lists every removed path with the declaration's ref and commit, and every kept path with why |
| `disk watermark` | for every existing mapped workspace, the filesystem holding it — used, total and the used percentage (`df`'s formula: used over used + available) — and the bytes under its `capsules/` (one walk that follows no symlink); a filesystem shared by several workspaces is reported once. Read-only. `warn` at most — never `fail`, never moves the exit code; `skip` when no mapped workspace directory exists | `warn` when a filesystem is used above 70% (free space before steps fail on a full disk: the `capsule retention` and `workspace scratch` rows name what `--prune-capsules` and `--prune-scratch` reclaim), or naming a workspace whose filesystem or `capsules/` entries could not be read — never a faked green |
| pf build | the machine's own build answers: the version the binary carries, and — a development-channel build only (polyforge#136) — the source commit it was cut from (both stamped into bin/pf by its build, `packages/pf-cli/scripts/build.mjs`), e.g. `v0.3.0-dev.31 from 05819e2… (development build)`; a release build shows the tag alone; Host-level, always `pass` — the row reports, it never fails; `skip` when the config does not load, like every config-dependent row | — (the row names the build; the config-free query is the `version` verb) |
| `python3` | the interpreter a workflow's step scripts run under (`PF_PYTHON`) resolves and is Python 3.9 or newer, by the rule the daemon applies at its start: `[daemon] python` when set (never replaced by the `PATH`'s), else `python3` on this shell's `PATH`, asked for its version (`python3 -I -c …`); the detail names the version, the path and the source; `skip` when the config does not load, like every config-dependent row | `fail` naming the source, the path and what it answered (not on `PATH`, no answer, or the version older than 3.9) — the daemon refuses to start on the same finding (exit 78): install Python 3.9 or newer, or point the daemon at one with `pf config set python <absolute path>` (docs/reference/config.md, `[daemon] python`) and restart it |
| `null device` | `/dev/null` is the platform's null character device — `c 1,3` on Linux, `c 3,2` on macOS (`lstat` and the device number; reads only); `skip` when the config does not load, like every config-dependent row | `fail` naming what the path is instead (a regular file and its size, another device and its numbers, or missing) with the atomic recovery command, run as root: `mknod -m 666 /dev/null.new c 1 3 && mv -f /dev/null.new /dev/null` on Linux (`c 3 2` on macOS) — a fresh node is created beside it and renamed over it. Why it matters: once `/dev/null` is a regular file, every `2>/dev/null` redirect writes text into it, and any tool that reads it as an empty file — git reading it as a config file — fails on that text; the daemon's own git calls no longer read it, but shells, tools and hooks on the machine still do |
| `audit tools` | the full-tier bar's dependency-audit gate tools — `npm` and `govulncheck` — are each found on `PATH` (LookPath); `warn` at most — never `fail`, never moves `ok` or the exit code — the doctor never installs anything (the gate itself fails closed on a missing tool, so this row is the advance notice); `skip` when the config does not load, like every config-dependent row | each missing tool named with its install command (`go install golang.org/x/vuln/cmd/govulncheck@v1.10.0`; Node.js with npm: `brew install node` / `apt install nodejs npm`) — install it by hand, see docs/install.md |
| `host prerequisites` | every host prerequisite a mapped repository declares for its verification rules — `host_requires=<name>\|<probe>\|<hint>` in the `.polyforge/verify-scope.conf` at the root of a mapped workspace's `.repo/<name>` clone, listed by the scope engine the daemon's lane set ships (`<workflows_dir>/_shared/scripts/verify-scope --json --base HEAD`, its `host_requires`; the doctor parses no conf and names no tool of its own) — is met on this host: each probe runs with `bash -c` from the clone's root, stdin closed, under the PATH a step runs under (GET /status `step_path`: the repository's fast gate runs there too), bounded by 30 s; `pass` shows each probe's first non-empty output line (its version), or says no mapped repository declares one; `warn` when the engine cannot list a clone's declarations (those prerequisites are unknown); `skip` when the daemon is unreachable or reports no `workflows_dir` or `step_path` (the engine and the PATH are then unknown, never guessed); the doctor never installs anything | `fail` naming, per unmet prerequisite, the repository (and its workspace), the prerequisite's name, the probe and how it ended (`exited <n>` with its first output line, or `timed out after 30s`) and the repository's install hint — install it by hand (the repository's fast gate fails on this host until then), then re-run the doctor; the met ones are listed after |
| `environment declarations` | every environment a mapped repository declares — `.polyforge/envs/<name>.json` (format `pf-env/1`, docs/reference/config.md) in the working tree of a mapped workspace's `.repo/<name>` clone — reads as a declaration the hand-off gate would accept: no key or value `pf-env/1` does not know, no secret-shaped literal anywhere in it, a file name `^[a-z][a-z0-9-]{0,39}$`; `pass` lists the sound ones, or says no mapped repository declares one; `warn` names each field carrying an address-shaped literal (an IP, a URL's host, a `user@host`, a home path; loopback never counts) — never the literal itself; reads files only, runs no declared command | `fail` naming, per refused declaration, the repository (and its workspace), the file and every reason (the field and the secret shape, or the first shape defect) — fix the file; nothing deploys an environment whose declaration is refused |
| `git identity` | the station HOME's git identity — the one every commit on this host takes (Host-level: one row for the machine): `~/.gitconfig` (with its includes) names a default `user.name` and `user.email` — the capsule's own commits (their remote is the AIHub) and the seal pushes take it; every `.repo/<name>` clone of every Cell's mapped workspaces (each directory once) resolves a committer identity from its remote (`git var GIT_COMMITTER_IDENT`, as a commit would: the per-remote `includeIf "hasconfig:remote.*.url:…"` rules count); and, when `~/.gitconfig` has such rules, git is 2.36 or newer (an older git ignores them). The probes run with the invocation's HOME and the system config, every inherited `GIT_*` stripped; `warn` at most — never `fail`, never moves `ok` or the exit code; `skip` when HOME is unset | each gap named: the missing default key(s), the git version, each clone with git's own last line — set the default identity or a rule for the remote in 设置 › 主机 › Git 与 GitHub (or `git config --global user.name` / `user.email`) |
| `server reach` | the Cell's aihub answers at all (any HTTP answer counts; the row runs once per Cell, its read carrying the Cell's `X-PF-Profile`) | the dial failure |
| `daemon socket` | the local daemon answers GET /status over its unix socket (Host-level: one row for the machine) | the socket path and the dial error — the daemon is not running: start the station (the workstation launcher runs it), then re-run the doctor |
| `auth` | the api key gets past aihub's auth boundary (the same signed read the projects check uses; per Cell) | the typed 401/403 answer — fix the Cell's `api_key` (its own config file) |

Checks that cannot be proven (config unloadable, aihub unreachable) are
reported `skip` — a skip never pretends to be a pass.

A directory several Cells map (each with its own projects) is judged once
by the directory-level rows — `workspace layout`, `workspace scratch`,
`disk watermark`, `workspace repo clones`, `host prerequisites` — in the
first Cell of the report that maps it (the default Cell first, then the
named Cells by profile); a later Cell's row appends
`a workspace several Cells map is judged once, in the first Cell's rows: <dir> (Cell <p>)`,
or is a `skip` (`not run here: …`) when nothing is left to judge. There
the capsule rows (`capsule retention`, `rebuildable artifacts`,
`light verification fallbacks`) count only this Cell's capsules — by
`capsule.json`'s project, else the `<project>-<seq>` name — and a capsule
no Cell's project there names only in the first Cell. No row is added.

**Scoped-gates readiness is the workflow's own check** (it was a doctor
row until the verification engine moved into the workflow):
whether the engine `workflows/_shared/scripts/verify-scope` (and its
`audit-deps` beside it) is there and a repository's clone is scoped-ready —
its manifests and `.polyforge/verify-scope.conf`, read only, never
executed: a `stack=` pin or one supported manifest, else a conf declaring
a command (full tier only); for npm, python and rust the carries layer
(undeclared or malformed suites, `e2e_map=` and `smoke_suite=` naming no
discovered suite, an empty or malformed carries key). Run it on a clone —
the lane set's `workflows/_shared/scripts/scope_ready.py`, under the
workflows dir the daemon runs its lanes from (the `workflows_dir` that
`pf workflows` prints):

```
python3 "<workflows_dir>/_shared/scripts/scope_ready.py" --repo <workspace>/.repo/<repo>
```

Exit 0 ready; 1 not ready, each problem named with the fall-back-to-full
fact and the pointer to docs/contributing.md『Verification tiers』 — a repo
that is not scoped-ready gets no narrowed selection; 2 when no clone is
named or one is not a git clone (never faked green). `--help` is its
reference.


## Workspace layout (polyforge#177 — `warn` at most, never moves the exit code)

Per mapped workspace that exists (a missing one is the `workspace dirs`
fail; `workspace layout` and `workspace scratch` judge a directory
several Cells map once, in the first Cell's rows —
[The checks](#the-checks)):

| Check | `pass` | `warn` | `skip` |
|---|---|---|---|
| `workspace layout` | the root holds only `.repo/`, `capsules/`, `scratch/`, `.polyforge/`, `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `go.work` / `go.work.sum` (a Go workspace tying the `.repo/` clones together) and dot-entries (`.polyforge.yaml`, `.gitignore`, `.pi`, `.claude`, `.mcp.json`, … — harness/tool owned), and `.polyforge/` only `repo-map/` and `watchers/` (legacy v1 artifacts nothing generates any more — tolerated, safe to delete) | each other entry, with its destination: a document (`.md`, `.txt`, `.pdf`, `.html`, …) → aihub (`pf file edit <wi> --content @f` while the work item is open, else `pf remember --type doc.design\|doc.review\|doc.decision\|doc.audit`); a `.polyforge.yaml.*` backup or other file → `scratch/`; a directory holding `.git` → `.repo/`; another directory → `scratch/`. Also the notes file (`AGENTS.md` when it exists, else `CLAUDE.md`) whose `polyforge:managed` block has no `<!-- polyforge:layout -->` section — run `pf init <ws>` (a workspace with neither file is not flagged) — or carries an outdated layout section, an older convention's text (a pre-category one, polyforge#121) — `pf init <ws>` refreshes it in place; and a `CLAUDE.md` beside a separate `AGENTS.md` that carries a duplicate `polyforge:managed` block — `AGENTS.md` is canonical, remove the block from `CLAUDE.md` by hand (a block-less `CLAUDE.md`, e.g. an `@AGENTS.md` import, is not flagged). Nothing is moved or deleted | no mapping |
| `workspace memory policy` | every mapped workspace path declares a `[memory_policy."<path>".<entry>]` block in cli.toml (the yaml is no source) | a path without a block — the step prompts then carry the built-in default policy; run `pf init <ws>` to write an editable copy into cli.toml (doctor itself never writes it). A `.polyforge.yaml` still carrying `memory_policy:` or `summarize:` is the `workspace yaml` check's fail (the file and the key), not this row's | no mapping |
| `workspace scratch` | the scratch/ category layout is kept (raw/ 3 days, tasks/ 14 days, sessions/ 14 days): no entry outside the categories and no batch past its retention (or `--prune-scratch` removed the stale batches — the detail lists each path) | every entry outside the categories — a loose top-level file, an unknown top-level directory, a category occupied by a file or symlink, a loose file inside a category — each by its full path with no row cap, however old: move it by hand or delete it, `--prune-scratch` never removes them. Batches (a category's immediate subdirectory, one directory per run) whose newest change — the later of mtime and ctime, of every path under the batch, so a download keeping old mtimes is not stale on arrival — is strictly past their category's retention; run `pf doctor --prune-scratch` to remove them. Also a `scratch` that is a symlink or a file (never scanned or pruned), and an entry that could not be read (skipped, the rest still judged) | no mapping |

Stale scratch is reported, not removed, by default: the doctor is a probe
anyone may run at any time, so deletion stays an explicit act.
Move legacy `.polyforge/*.md` documents into memories (docs/upgrade.md);
`pf init` (see `init.md`) creates `scratch/` with its fixed categories
and writes the notes file's layout section.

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

## Workspace yaml

The `workspace yaml` check loads every mapped workspace's `.polyforge.yaml`
with the daemon's own loader, so it fails exactly where a claim would be
refused (DAEMON-414): a malformed shape (each entry is
`steps.<project>.<default|step-id>: { models: [...] }`, beside which a
step's entry may carry `skip: true` (a bool; switches off a step its lane
declares `skippable`, never on `default` or `task`), and a step's entry may also carry `params: { <name>: <value> }`
(the project's values of the params its lanes declare on the step: each
value one line of at most 256 bytes, never on `default` or `task`), an
entry declaring none of these is empty — a leftover `attrs` is refused
naming its removal), a
retired root `summarize:` or `memory_policy:` section (both moved to cli.toml,
where their values belong; refused like any unknown top-level key, the fail
naming the file and the key), a candidate that
is not `<harness>:<model>` (`pi:` or `claude:`; the detail names the
entry and index), a leftover `harness` key (with the rewrite hint), a
leftover pre-#169 top-level `models:` section (with the migration
hint). A `steps.<project>` or (retired) `tiers.<project>` key whose project no Cell
of the machine maps in that directory does not fail it (the
directory may be several Cells' workspace; a claim reads only its own
project's keys): it governs nothing and the check warns naming the yaml
path and the project — map the project there in a Cell's `[workspace]`
section or delete its keys. A per-step
key that is no step id of the daemon's installed lanes (nor `default` or
`task`) does not fail it: the key is stale — it governs nothing, a claim
loads the yaml anyway — and the check warns naming each one (file and
key), the rewrite (the retired `verify-judge` key becomes `verification`,
the id of the step that dispatches the judge) and the docs/upgrade.md
section of the first public release. A project param value
(`steps.<project>.<step-id>.params.<name>`) on a step that exists but on
which no lane of the workspace's set declares the param governs nothing
either: the check warns naming each one in its own wording — declare the
param in the lane's step entry (`params`) or delete the value. It also loads the daemon's
installed bundles: a bundle whose `model_candidates` are not prefixed
(or that still declares `harness`) fails, naming its file and step — a
claim of a work item on that bundle is refused until it is fixed. Step ids and
bundles are judged against the workflows dir the daemon reports on its
socket; with the daemon down (or too old to report it) the check is a
`warn`, never a faked pass. No mapped workspace carrying a yaml is a
pass.

## Success

`ok: true` and every check `pass` (exit 0). Human mode prints one line
per check with its status and detail; `--json` prints the document only.

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| exit 1, `config` fail | old-shape or malformed config | Follow the printed migration steps: replace the flat `project` key with a `[workspace."<path>"]` section (`projects = [...]`), then re-run. |
| `workspace mapping` warn `unbound: …` | the Cell has no `[workspace]` section (every Cell of a fresh install) | Not a failure: the Cell serves reads and executes no work item. To run work items there, add a mapping with `pf config set '[workspace."<path>"]' projects=...` — the running daemon opens the Cell without a restart. |
| exit 1, `workspace mapping` fail | a mapped workspace is unusable (missing, not a directory, `capsules/` not writable) | Fix the directory or the `[workspace]` key; the detail names it. |
| exit 1, `workspace dirs` fail | a mapped directory is missing | Create it (the daemon never does) or fix the `[workspace]` key. |
| exit 1, `aihub projects` fail | a mapped project is unknown to aihub, the key's user is not a member of it (aihub answers 404 for both), or the project read fails | File/register the project on aihub, add the key's user to the project (`pf projects members add`), or fix the mapping; the detail names the project and its workspace. |
| exit 1, `server reach` fail | aihub unreachable through the daemon | Check the Cell's configured `server` (`pf config get server`; a different server is a new profile, never an in-place edit) and whether the aihub host is up. |
| exit 1, `daemon socket` fail | no live daemon | Start the station (the workstation launcher runs it), then re-run `pf doctor`. |
| exit 1, `auth` fail | the credential is rejected | Fix the api key (the Cell's config `api_key`). |
| exit 2 | usage error (unknown flag) | Fix the invocation. |

A `dial unix …` inside the daemon-socket check's detail means the daemon
is not running on this machine — it is a finding, not a crash of the
doctor itself. The same holds for every execution-plane verb: on
`dial unix …` start the station (the workstation launcher runs it), then
retry the verb once.
