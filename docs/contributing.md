# Contributing — filing work items and change coverage

How to contribute: filing work items, and the change-coverage disciplines
that govern when new coverage must be added. The binding rules for any
agent working in this repository are the repository's own
[AGENTS.md](../AGENTS.md) — the sole binding rule list; this guide
restates no rule, it links. (The disciplines below are this guide's own
contract: they bind as change-coverage policy, not as project rules —
AGENTS.md stays the only rule list.) The terms (work item, bundle,
lane, gate) are defined on the [concepts page](concepts.md); the
release flow and the build/test surface are the [release
reference](reference/release.md).


Change coverage is tiered by the change's **behavior face**, not by a
"e2e on every ticket" blanket rule (owner ruling 2026-10-02). The existing
e2e suite (`make test`, or `sh test/e2e-parallel.sh` for the e2e package
alone) is the regression net for every
change — each ticket's verification step runs it — and the three disciplines
below govern when **new** coverage must be added. This guide is the authority (the original
Chinese record, `docs/design/polyforge-vnext/archive/v1.5-change-coverage-rules.md`,
is archived history).

**Discipline ① — changes observable behavior → file on an e2e-carrying
graph.** If a change alters observable behavior — a new endpoint, a
protocol/contract/semantics change, an ownership or fencing rule change, a
new external capability — the ticket must be filed with `bundle_name` set to
a graph that authors acceptance tests before the implementation: `develop`
(the default lane, its build writes each acceptance
criterion's test red before the implementation turns it green, review
judges that coverage criterion by criterion, and verification re-runs those
tests). Pure refactors, pure docs,
and obviously non-behavior chores keep the existing graphs (the existing
suite + verification is enough). Quick test: ask "after this merges, what
difference would users/callers perceive that the existing scenarios can't
detect?" — if you can answer, new scenarios are required. Edge case: a
ticket discovered mid-flight to touch a behavior face its acceptance does not
name (develop's deviation park: the plan diverges from the ticket, `blocked --park
question`) declares it in that park, and the owner decides between adding
the criterion and its e2e scenario to the ticket's acceptance and telling the
build to cancel (it hands off `cancel` citing the owner's words) to file it anew.

**Discipline ② — bug fixes → the repro must land as a regression test.** On
`develop` a defect ticket's first build unit is the reproduction test, committed
red before the fix — it is the regression test: the repro must be pinned
as a test that fails before the fix and passes after, lands in-tree, is run
by verification, and is watched by review.
Waivers must be explicit (`waived: <reason>`) and are review-visible and
challengeable. A bug fix without a test pinning it is an unfixed bug — the
next regression of the same bug is left to the naked eye.

**Discipline ③ — workflow-bundle / prompt-logic changes → real-WI observation
window before the next cutover-grade release.** Any merge touching
`workflows/*/steps/*.md` or
`workflows/*/workflow.yaml` (or a lane's `fragments/`) requires a real-WI observation window and gate
readings before the next cutover-grade release: a clean rig, ≥10 real
tickets of mixed bundle types (including ≥1 exercising the changed
surface), owner-resolved parks and run notes, and the readings (revision
chain, recovery/parked counts, orphan counts, the number of
verification runs that re-ran a bar the change had already made moot
("wasted verification runs"), and the distribution of review rounds per
ticket) compared against the
previous window — no regression passes, regression freezes merges until
fixed. The window ticket is registered at merge; it blocks cutover, not
merge. The report is filed on the window ticket and readings never
rewrite history.

**The develop lane's gates, in brief** (its contract: `workflows/develop/README.md`).
Filing does not grill: a ticket may be filed as a bare idea. Its acceptance is
settled before it runs: `pf submit` refuses an execution ticket (one with a
bundle) whose content lists no criterion under `## Acceptance` or `## 验收` (the
driver reads both headings the same), and the session grills the acceptance in
before submitting; `--allow-no-acceptance` submits it anyway, on the owner's
explicit say-so. The daemon's auto-pull (the daemon: the station's
execution engine on a host) skips such a ticket too: it stays
unclaimed and `pf queue` marks it 需要交互：缺验收 until its acceptance is
written in or it is submitted by hand. On the same lanes a pre-submit
analysis rides (polyforge#27): `pf submit` also refuses an execution ticket
whose content carries no `## 分析` (or `## Analysis`) section with content —
a dated 「免分析」 the session writes on the owner's explicit skip counts as
content — unless `--allow-no-analysis` is passed; the daemon's auto-pull
skips such a ticket too, and `pf queue` marks it 需要交互：未分析 (both
marks when both are missing). When `pf file create` files such a ticket
without the section, the daemon schedules an analysis task that writes its
9-item report into the ticket's `## 分析` section itself
(`pf task analysis-write`, the one write a task may make); when it finishes
the daemon decides the ticket — ready, an independent plan review first, or
waiting on the owner (auto-pull skips it, `pf queue` marks it
需要交互：分析待确认) until `pf file analysis confirm <id>` or
`pf file analysis answer <id>` (the ticket waits `needs_owner` meanwhile). An execution ticket in preparation or parked whose analysis was written before the current format, or
against a stale base, is re-scheduled with `pf file analysis redo <id>`: the
old `## 分析` section is archived verbatim in `## 历次分析` and the new draft
is decided the same way. The routing skill's
submit fragment owns the analysis flow (polyforge#72). The plan `build`
writes then maps that analysis — each old test and document obligation,
each risk, each decided point it lists goes to the unit that carries it or
a stated reason it is not taken (`## 分析对照` in `artifacts/plan.md`; a
decided point first, an analysis written against an older base having its
file:line references re-checked against the current one). `build` does not grill the ticket and asks no one: a choice that keeps the
ticket's rulings is a run note (`pf step note`), and it parks the work item only on a
person's decision, right after the plan and never at completion. Parks: a dead end or a
contradiction the code reveals that no ruling settles (a defect `build` cannot reproduce
included); the plan diverging from the ticket in behaviour; `confirm_plan` with no approved
plan (one park right after the plan, before the first test); the acceptance list when the
ticket has none or an incomplete one (never self-written; proposed in the park with the
plan); rewind exhaustion (2 in total); and publish's owner-review. The
owner's message that resumes the work item is free text `build` reads — its summary
states each choice and each owner message with its reading, which review checks against
the words. No daemon check settles `build`: it runs each unit red
then green itself and records the unit in `artifacts/build/units.json` — `[{id,
pre_existing_red?, timeout?, test_commit?, impl_commit, run{repo, cwd, argv}, marker}]`, the run
exactly as it ran (a unit whose reproduction test already exists and is red before
the change declares `pre_existing_red: true` and reports no `test_commit`, its red
evidence a replay on the tree of the change's base; a unit self-reports `timeout`
(a Go duration) to raise the limit its run and its red-state replay are bounded by,
the default 10m) —
and the steps after it verify that record. Review runs the workflow's `facts.py
plan-conformance`, `build --replay --isolation host`, `carries` and `analysis` (the change
analysis's own close check) and judges their facts: each unit's test
commit a one-parent ancestor of its implementation commit touching test paths only (the
mechanical bar's test files — `*_test.go`, `*.test.*`, `*.spec.*`, `test_*.py`,
`*_test.py`, a `test/` or `tests/` directory, the base conf's `test_glob=` lines — plus
`testdata/`, `__tests__/`, `e2e/` and the `go_harness` directory), each unit's run
replayed red on the tree of its test commit, on the host under the step's command
`PATH` (a run that passes there is a test the old code already passed), the plan's two-way
conformance, every change to a unit's test after its red commit, and every e2e suite the
build adds or changes declaring a well-formed `carries:` — matching a path it touched
under the suite's project root when the build added it or a unit's run names it — (the
engine's suites: an npm, python or rust root's `suite_glob=`, else its default
discovery); it checks the coverage table names every criterion once (the judged list:
the ticket's acceptance section, else the plan's `## Acceptance` the owner replied to),
the summary's decisions against the owner's own words, and a `confirm_plan` reply
before the first test commit. Verification runs each unit's recorded run again on the
final tree (`verify.py --unit-runs`). Review blocks, from its first round, only on five
classes — `bug`, `ac_gap`, `regression`, `ruling`, `project_rule` (defined once in
`workflows/_shared/steps/review.md`; a deviation or a self-written acceptance list without
an owner reply, or a reading of the owner's reply its words do not support, is `ruling`; a
test relaxed so it no longer catches what it caught is `regression`; the test-quality bar —
a unit's test-quality record, the settle duty, an e2e scenario timed by a fixed delay — is
the build's and its hand-off gate's). Every acceptance criterion is run to `pass`, `fail`,
`undetermined` or `unreachable`, a blocking finding is kept only with a reproduced run, and
the verdict is merge, fixup (a targeted fix step) or redo. Every other
finding is non-blocking, listed in the PR body for the owner to ticket or drop; no
sweep runs.

**Merge-review checklist**:

- [ ] Behavior face touched? → filed on an e2e-carrying graph, or new
  scenarios human-authored
- [ ] Bug fix merged? → its reproduction test landed (on develop, the first
  build unit, committed red before the fix), or a waiver reason accepted by
  review
- [ ] Skill face triggered? → observation-window ticket registered (blocks
  cutover-grade release, not merge)

## Upgrade notes: fragments

`docs/upgrade.md` is kept as a head plus fragments
(`.polyforge/fragments.conf`; AGENTS.md, "Coupled obligations"). A change
that needs an upgrade note writes its whole section — the bytes it would
have appended, a blank line, a `## v<version>, <title> (polyforge#<n>, <channel>)`
heading and its text, ending with a newline — into
`docs/upgrade.d/<n>.md`, or `<n>-<part>.md` for another change of the same
work item, and never edits `docs/upgrade.md`. Parallel changes therefore
never conflict on the notes.

- `go run ./tools/fragments compose docs/upgrade.md` prints the notes as
  a release assembles them: the file, then every fragment byte for byte,
  ordered by the leading number of their names, then the whole name. A
  test reads them the same way, through `docfrag.Compose`
  (`internal/docfrag`); `TestW254UpgradeAppendOnly` and
  `TestPF123UpgradeSectionsAfterTheLatestTagShareTheNextPatchVersion`
  judge that assembled text.
- `go run ./tools/fragments check` judges every fragment's shape and that,
  while any wait, `docs/upgrade.md` is byte for byte the latest tag's.
- `go run ./tools/fragments adopt` moves sections appended to
  `docs/upgrade.md` past the latest tag (or `-tag <tag>`) into fragments
  named by the work item their heading names, and cuts the file back; run
  it on a branch that appended directly (`-C <checkout>` works on another
  checkout), then commit the result.
- `go run ./tools/fragments composed [-with <path>]... '<command>'` runs a
  bash command on the tree a release will tag: a throwaway clone of HEAD
  (tags included, uncommitted changes not) with the assembly committed,
  each `-with` path (an untracked build output, `webui/dist` for the
  go:embed tree) copied from the checkout. The checkout is not touched and
  the clone is removed; a killed run leaves only its
  `$TMPDIR/fragments-composed-*` directory. The full tier's
  `check=fragments-composed` runs the notes' pins and every internal
  package through it.
- Release preparation runs `go run ./tools/fragments assemble`, which
  appends the fragments to `docs/upgrade.md` and deletes them, and merges
  that commit before the freeze; the release kit's preflight and freeze
  refuse a commit whose fragments still wait.

## Module boundaries

Run `node tools/archlint/archlint.mjs` after staging new files. The [architecture
check](../tools/archlint/README.md) in Q checks dependencies, duplicate sources
and test names. Name tests after behavior rather than work items or lanes.

## Comment provenance lint

`go run ./tools/commentlint <base> <head>` judges the comment lines a
change adds or edits (AGENTS.md, "Comments") under the rules of
`.polyforge/comment-lint.conf`: a `polyforge#<n>` or `#<n>` reference or a
ruling date (`owner <m>-<d>`, 裁定) fails, a version (`dev.<n>`, `rc.<n>`,
`v<x>.<y>.<z>`) is reported as a warning, a URL is allowed; docs,
conformance goldens, test data and fixtures are not judged. A comment line
that must keep such a reference carries `provenance-ok: <reason>`; the
marker without a reason fails. The local gate's `Q.comment-lint` item
(`tools/gate/`, below) runs it against the change's base; by hand, against
the branch's base:
`go run ./tools/commentlint $(git merge-base origin/main HEAD) HEAD`.
`go run ./tools/commentlint -all HEAD` counts the provenance already in
the tree (a backlog, cleaned as the code around it is touched; exit 0).

The same rules decide what a pull request title must carry: pf CI's
`ticket-ref` job (`.github/workflows/pf-ticket-ref.yml`) runs
`go run ./tools/commentlint -ticket-ref <base> "<title>"`, which passes
when a rule named `ticket` in the base commit's conf matches the title
(URLs taken out first) — `polyforge#<n>`, or `#<n>` of two to five
digits — and fails otherwise, and fails closed when the conf or its
ticket rule is missing. Prefer `polyforge#<n>: <summary>`: a forge's merge
commit carries the title in its body, where the landing count
(`.polyforge/landings.conf`) reads only the project-qualified form.

## Verification tiers

`develop` 的 build 逐单元只运行本单元定向测试，以及本单元写入路径所触及
root 的 `fast` 命令：使用 `fast_checks.py --repo <name> --phase fast`
加可重复的 `--root <dir>`（`.` 表示仓根）。同一命令文本、root 子树的
工作树 tree hash、声明的环境前提不变时，复用上次一次执行即成功的绿结果，
保留原日志；未选中的绿条目继续保留，红或经 flaky 重跑确认的结果不复用。
命令按组执行：组间并行、组内保持计划序，默认 2 路，`--parallel 1` 或只有一组时走旧的串行路径。
The commands run group by group — a command's group is the group its
report bound it to else its report's root — the groups side by side at
most `--parallel N` at once (default 2; one group, or `--parallel 1`, is
the serial plan), each group's own commands in the plan's order.
`scoped` 选择只在收尾对整个改动执行一次，`full` 门槛属于
`verification` 步骤。The
develop lane's build close runs the same light selection before its
hand-off (`fast_checks.py --close-scoped`): the existing tests the engine
selects run there, not first at verification, and a full-tier fallback
records `incomplete` and is the owner's to settle — a repository whose
conf pins `stack=none` excepted: it declares no analyzer, so the conf's
own commands are its whole selection and the close runs and judges them
like a light one. A lane's
verification step runs the tier it declares (`with: { tier: light }`, else
`full`); a work item chooses no tier (workflow contract 1). The
scope comes from the engine `workflows/_shared/scripts/verify-scope` (with
its dependency-audit helper `audit-deps` beside it), which is part of the
workflow: it travels in the lane snapshot every capsule carries
(`$PF_SHARED_DIR/scripts/verify-scope`, where a step's scripts — `verify.py`
among them — find it) and in the workflows dir the station names (the
host Bundle's `workflows/`), as
`<workflows-dir>/_shared/scripts/verify-scope`, where a hand run finds
it. A
snapshot's copy is read-only, never executable: run it as `python3 <path>` (the
engine is a python3 program). This
repository declares its specifics in `.polyforge/verify-scope.conf`; a
repository without that file gets the engine's conservative zero-config
defaults. The report of a diff and the commands to run:

```sh
<workflows-dir>/_shared/scripts/verify-scope [--base <rev>] [--full | --micro | --light] [--json] [--run] [--since <rev>]
```

**The light tier (develop).** The develop lane's
verification runs `verify.py --tier auto` — the light tier over every
ticket, an integration batch's fix ticket too:
`workflows/_shared/scripts/verify-scope --light` in each touched repo and in every nested engine root the diff
reaches (a subdirectory with its own tracked `.polyforge/verify-scope.conf`;
its commands run behind `cd <root> &&`), so the bar is
the fast gates, the affected unit tests, the e2e suites the change added or
changed or whose `carries:` meet it, plus the build's unit runs
(`--unit-runs`) and the change analysis's listed tests
(`--analysis artifacts/build/change-analysis.json`, the file develop's
build writes at its close; the union is add-only — the engine's selection
is never narrowed — under the analysis's `supplement_limit`, the lane's
cap, cut in listed order past it and named in the result; a listed test
that does not exist fails its check naming it; and the analysis's
`selected` records — the build close's scoped run writes them — are
judged the same way on both sides: a stale head, a non-green selection or
a command without green evidence fails its check, and a sync's merge
commits between the record's head and the verified HEAD leave it valid). Under
`--light` the conf's `forced_full=` globs and the `module_root=` spanning
rule force nothing, a changed path no `carries:` declaration covers is
diagnosed (the fast gates still cover it) instead of forcing full, and at a
nested root a changed path outside the root is left to the enclosing root;
the analyzer's own fallbacks (a stack config file such as `go.mod`, an
unbuildable package graph, a structural carries diagnostic, no analyzer)
still answer full, and the repo then runs its declared full plan. A
failing unit is re-run once (by the conf's `rerun=` template when the
command declares one), and a unit still red runs once on the baseline — the
default branch's commit the tested tree carries, `merge-base HEAD
origin/<default>` (the develop lane's `sync` merged the default branch
before it). The forced-full paths
stay the full gate's: the integration lane runs the full bar over what
landed.

- **Report.** stdout carries exactly one `mode: full|scoped` line, then one
  `path: <repo-relative path>` line per affected path (sorted, unique), then
  one `command: <command>` line per command in the fixed order. Diagnostics go
  to stderr. The default diff base is `git merge-base HEAD origin/<default>`;
  `--base <rev>` overrides it. The capsule baseline in `capsule.json` is never
  read. `--full` forces the full tier whatever the diff (it never narrows: a
  caller verifying a full-tier work item uses it to get the full command
  list).
- **Nested project root.** The repository is the engine's working directory.
  Run from a subdirectory of a git work tree that carries its own conf (a
  nested project root, such as `cd web`), the engine reports and matches
  the diff's paths relative to that directory, like every other path it
  reads — the conf's globs, the `carries:` declarations and the listed
  files — although git names them from the work tree's top. A changed path
  outside the nested root is reported as `../<path>`: no declaration of the
  root can account for it, so the report falls back to `mode: full` (and the
  full-tier e2e selection to the full tail), diagnosed. `--micro` reads the
  nested root's own conf at the base. At the work tree's top nothing changes.
- **JSON report.** `--json` replaces the line report with exactly one JSON
  object on stdout (diagnostics stay on stderr and are also collected in the
  object); python3 emits it (a `pf doctor` prerequisite), and without
  python3 `--json` exits 1. Schema 1:
  `schema` (`1`), `root` (the repository's absolute path), `stack`
  (`go|npm|python|rust|none|unsupported|ambiguous`), `analyzer`
  (`go|npm|python|rust|null`), `conf`
  (`present|absent`), `conf_changed_in_diff` (the conf is among the changed
  paths or differs between base and HEAD), `base` and `head` (resolved shas,
  `null` when unresolved), `default_branch`, `mode`, `paths`, `commands`,
  `test_glob`, `base_setup`, `runner` (`complete|null`),
  `e2e_runner` (the declared runner command or `null`), `suite_glob`,
  `e2e_map` and `diagnostics`; a repository that declares `smoke_suite=` also
  gets `smoke_suite` (the declared smoke suites) and `e2e_selection`
  (`{mode, suites, uncovered_paths, full_commands}` when a full-tier e2e
  selection was attempted, else `null`; see "Full-tier e2e selection" below),
  so a repository that declares none keeps the key set; likewise a
  repository that declares `micro_path=` or `micro_check=` (and every
  `--micro` report) also gets `micro_paths` (the declared patterns) and
  `micro_checks` (the declared extra commands), and a repository with an
  accepted `host_requires=` line also gets `host_requires` (its declared host
  prerequisites, `[{name, probe, hint}]` in file order); a `--light` report also gets
  `light: true`. Each `commands` entry is `{name, phase, cmd, requires_env,
  requires_cmd, timeout, report, rerun, source}`: `phase` is `fast`, `full` or `scoped` (the
  analyzer's selection), or `micro` under `--micro`, `cmd` is the `bash -c` string run from the
  repository root (no leading `cd` to the repository), `timeout` is the
  command's declared `check_timeout` (a Go duration) or `null` when none is
  declared (the engine sets no default, so the consumer's own default
  applies), `report` is the command's declared failure report
  (`{format: "junit", path}` from `report=`, `null` when none is declared),
  `rerun` is the command's declared unit re-run template (`rerun=`, below;
  `null` when none is declared) and `source` is `conf` or `default` (a full-tier report's last
  entry is the engine's `audit` gate, below). The JSON and
  the line report of one invocation carry the same mode, paths and commands
  in the same order.
- **Stack detection, conf first.** `go.mod` selects the Go analyzer,
  `package.json` the npm analyzer, `pyproject.toml` or `requirements.txt` the
  python analyzer and `Cargo.toml` the rust analyzer. A `stack=` pin in the
  conf overrides detection (it resolves a repo that carries two or more of
  them), and `stack=none` pins "no analyzer". The conf's commands are reported
  for every stack: with no analyzer — `stack=none`, an unsupported stack (no
  supported manifest), an unpinned multi-manifest repo (two or more supported
  manifests), or an npm manifest whose scripts cannot be read — the report is
  always `mode: full` with the conf's commands only (none at all without a
  conf), exits 0 and names the reason on stderr. A Helm or other-stack
  repository therefore declares its bar in the conf. A
  repository whose manifest's analyzer does not cover its whole bar (a Go
  module that also ships Python or shell CI) adds the missing commands to the
  conf — a phase's conf lines replace that phase's defaults, so it restates
  the default gates it keeps — or pins `stack=none` to verify on the conf
  alone, without a scoped tier. A scope that cannot be computed always falls
  back to `full`, never to a wrong `scoped`.
- **The declarative conf.** `.polyforge/verify-scope.conf` is line-oriented
  (`#` comments and blank lines ignored; a value runs to the end of its line,
  so there is no trailing comment on a value line) and is never
  evaluated. Its keys, each with its exact form, are listed once in
  [the config reference](reference/config.md#polyforgeverify-scopeconf--the-verification-bar):
  the analyzer pin `stack=go|npm|python|rust|none`, `go_harness=`, the commands
  (anonymous `fast_gate=` / `full_command=` lines, named
  `check=<name>|<fast|full>|<command>` lines, and their
  `check_requires_env=` / `check_requires_cmd=` / `check_timeout=` /
  `report=` / `rerun=` declarations), the tier triggers `forced_full=`, `module_root=`,
  `exclude=`, the carries keys `e2e_runner=`, `suite_glob=`, `e2e_map=` and
  `smoke_suite=` (below), the conditional scoped-selection command
  `scoped_command=` (polyforge#111: a changed path an `exclude=` match has not
  removed that matches the declaration's glob adds the command to the scoped
  tier after the analyzer's own — once per declaration, file order, the light
  tier included; `--full`, `--micro` and no-analyzer reports never carry it,
  and a malformed value fails closed like the carries keys'), the release
  checks `release_check=<name>|<globs>|<command>` (a check otherwise run
  only for a release: selected the same way when a change touches its
  paths, run by verification on the host and never skipped, echoed whole as
  the release seal's list; a malformed value fails closed),
  the light-tier threshold `e2e_start_threshold=` (not a
  carries key: a bad value is diagnosed and ignored, never fail-closed), which
  applies only with `e2e_runner=` in `--light`, and only when the selected
  suite count is strictly greater than it;
  the micro lane's `micro_path=` / `micro_check=`
  (the `--micro` bullet below), the keys the engine only echoes in its JSON report
  (`test_glob=`, `base_setup=`, `runner=complete`, `host_requires=`), and
  the component tool's keys (`component=`, `epic_components=`,
  `epic_units=`, `epic_files=` — the components.py tool's, read by no
  other conf reader, so the engine accepts their lines without the
  unknown-key diagnostic), and the environment keys `env_umask=` /
  `env_tool=` (`workflows/_shared/scripts/env-fingerprint`'s: the umask every
  check runs under and the tools a result's environment fingerprint names). Any
  fast-phase line replaces the analyzer's default fast gates and any
  full-phase line its default full tail; a phase's lines keep file order. The
  parser never sources or evaluates the file and has no hook-style keys
  (pre/post/exec); an unknown key, like a malformed line, is diagnosed and
  contributes nothing. A command value is an opaque string: it is reported as
  a `command:` line and, only with `--run`, executed by `bash -c` (command
  values are bash), with the same trust as this repository's own Makefile. A
  command value that *begins* with `$(` or a backtick is skipped with a lint
  diagnostic — that is a lint convenience, not a security guarantee, and it
  does not inspect the rest of the value. There is no line cap. This
  repository uses the fast gates `cd webui && npm ci
  && npm run build` (the console SPA build — the go:embed `dist` tree must
  exist before any `go build`, and a `webui/` change forces the full tier),
  `go build ./...`, `go vet ./...`, a
  clean `gofmt -l` over the tracked Go files
  (`test -z "$(gofmt -l $(git ls-files '*.go'))"`: an untracked tree, such
  as an older checkout's `pi-web/node_modules`, may carry stray `.go`
  files), the design-doc xref check
  `python3 -I docs/design/polyforge-vnext/tools/check-xrefs.py` (python3 is
  required — without it the gate fails loudly, it is never skipped), and
  the workflow step scripts' type check
  `cd workflows/_shared/scripts && python3 -m mypy --strict --python-version
  3.12 pfstep tests *.py` (the local gate's `Q.mypy` item, the same
  command, so the light and full tiers catch a type error before a merge;
  mypy `>=1.20,<2` is required — without it the gate fails loudly, it is
  never skipped; the verification image ships it); plus the named fast
  check `check=contract-scan|fast|…`, which runs the whole-repo
  contract package's tests (the bullet below); every `go` command carries
  `GOWORK=off`.
  Its full tail is `make test` split into its two commands — the unit
  packages' `go test` and `sh test/e2e-parallel.sh`, so a pre-existing
  failure can be excluded from the command that carries it (the harness takes
  `E2E_SKIP='^(TestA|TestB)$'`, an extended regexp (`grep -E`, while `E2E_RUN`
  is a Go regexp) of top-level tests not to run, which its trailer counts as
  excluded; the unit line's inner `go list` carries its own `GOWORK=off`;
  the harness drives this tree's TS pf and station, so it needs the root
  `npm ci`) —
  its forced-full
  paths include `go.mod`,
  `go.sum`, `Makefile`, `.polyforge/`, the `test/` infrastructure and
  `webui/`; its Go spanning roots are `cmd`, `internal/aihub` and
  `internal/common`, and it declares
  `go_harness=test/e2e-parallel.sh`.
- **Always-run contract checks.** Contract tests that scan the whole
  tree — they read only repository files, start no process and need no
  built artifact — are not served by diff-driven selection: no package
  analysis maps a change to a file such a test reads, so only the widest
  bar reaches them, and a change that breaks one lands as a red on the
  branch that merges it. The conf's named fast checks carry them instead:
  a `check=<name>|fast|<command>` line that runs the whole set makes the
  fast phase — which every tier runs, the light tier's included —
  execute them on every change, whatever the diff; the micro lane's fast
  phase, before its `micro_check=` lines, does the same. Declare the
  selection as the whole test package — a dedicated package every such
  test lives in, run without a `-run` filter — or as one shared name
  prefix the command's `-run` selects: one place, so adding such a test
  is that one change and needs no registration — neither the command
  nor anything that copies it verbatim changes with a test. Pin the
  convention with a guard test that fails when such a test appears
  outside the package (or without the prefix) and is not excluded with
  a stated reason, when an exclusion names no such test, and when the
  selection names tests by hand again; the
  same guard keeps the `micro_check=` lines from repeating what the check
  already runs, and a `micro_check=` line that carried such a test before
  drops it in the change that declares the check.
- **This repository's post-merge checks.** Three declarations reach what a
  merge used to leave for the release:
  - `scoped_command=*|GOWORK=off go run ./tools/affected-specs -run` runs
    the desktop page's Playwright specs (`apps/desktop/test/**/*.spec.ts`)
    the change reaches. `tools/affected-specs` reads the same diff as the
    scope engine (its `verify-scope --json` paths; `-base <rev>` or
    explicit paths instead) and selects a spec when a changed path is the
    spec, a runner file every spec runs under, a glob of its `carries:`
    header, a file of its import closure (relative and `@polyforge/*`
    imports, a fixture page named by string and that page's scripts — not
    the app's own entry), or a page source whose distinctive name (a
    PascalCase component, a hyphenated stem) stands as a word in the spec
    or its test files. Without `-run` it prints the specs (`-why` adds each
    spec's reason); with nothing selected `-run` runs nothing. The
    verification image ships the browser of the page's Playwright pin
    (`.polyforge/Dockerfile.verify`, kept equal to `package-lock.json` by
    `TestVerifyImageShipsThePageSpecsBrowser`). After a merge, run
    `go run ./tools/affected-specs -base <the merge's first parent>` and
    hand the list to `npm run test:browser --`.
  - `release_check=test-desktop` is selected by the desktop app's main and
    preload code (`apps/desktop/src/main/*`, `apps/desktop/src/preload/*`).
  - `check=fragments-composed|full|…` runs every internal package
    (`go test ./internal/...`) and the tests that pin the upgrade notes'
    text once more on HEAD with its fragments assembled (`tools/fragments
    composed`, the section above), so a test that reads a fragment's path,
    or an order only the assembled file has, is red before the release.
  The internal packages are also in the full tail's unit line (every
  package but `./test`); a hand check after a merge runs
  `GOWORK=off go test ./internal/...` on its own.
- **This repository's micro lane.** The root conf opts the docs into the
  micro lane: its `micro_path=` lines (the conf holds the exact list) cover
  the top-level guides one by one, the Chinese pages `docs/zh/*.md`,
  `docs/reference/*.md`, and the design
  docs `docs/design/polyforge-vnext/*.md` and its `archive/*.md`. They leave
  out `docs/upgrade.md` (append-only: a test pins its frozen prefix, and
  a change's note goes into a fragment, `docs/upgrade.d/`, which the micro
  lane does not take either) and the design directory's
  `tools/` (the xrefs check is a fast gate, which a micro change must not
  rewrite).
  Its `micro_check=` lines run the doc-reading tests that the
  whole-repo contract check does not already carry — the contract tests
  that read those docs joined `contract-scan`, the named fast check
  above, which the micro lane runs in its fast phase — (well under a
  minute in all; about 35 s measured on a 32-core host, longer on smaller
  ones), so a micro change that breaks a pinned sentence still fails
  `--micro --run` itself rather than the integration run's full bar. A new
  test that reads an in-scope doc, or a new docs directory, joins those
  lines in the same change — a `*_contract_test.go` test goes in the
  whole-repo contract package instead (the `contract-scan` check runs
  it).
- **This repository's group.** The full tail's two commands are its one
  declared group, `go` (`group=go|full-1`, `group=go|full-2`; the pi-web
  package's bar and its group left with `pi-web/` in polyforge#286 dev.30);
  the dependency audit belongs to no group (the full gate's groups, below).
- **The integrate gate and the release.** This conf's full tier, run inside
  the image built from `.polyforge/Dockerfile.verify` — or, when the step's
  `image` parameter names one, inside that prepared image — is the one
  gate definition, run by the workflow script `gate.py` (`python3
  workflows/_shared/scripts/gate.py --isolation container` from the
  clone's root), whose pass writes the green tag — written only by
  `gate.py --mark-green`, for the gate id and plan digest
  (`tools/gate-id`, `tools/green-tag check`). The release no longer runs
  it (polyforge#154): a green batch's own gate run is the test evidence
  its pins ship with, and the release reads no green tag. This repository
  gates itself: its tree
  carries the engine and the gate id the gate falls back to for a
  repository that carries neither. A change to a gate line of this conf or to the
  Dockerfile is a change to what a green tag means. `make test` is a developer
  subset and gates nothing. The contract is in
  [docs/reference/release.md](reference/release.md#the-test-gate).
- **The local gate.** The repository's full verification runs on a gate
  host the maintainers control, never in GitHub CI: `tools/gate/gate.sh`,
  run in a clean checkout of the commit, runs the groups of
  `tools/gate/groups.tsv` — the quick checks (`Q`, comment-lint and
  loc-report among them), the Go and Python units and the fast gates
  (`G0`, every `full_command=` line of the root conf), the dependency
  audit (`AU`), the CLI replays (`G1`), the Go acceptance harness (`G2`),
  the production-entry kill -9 and black-box suites (`G3`, `G6`), the
  native host recovery matrix and compatibility (`G5`), the release's own verify checks plus per-package
  units (`G8`), scenario replay (`SC` for releases or changes to execution,
  the handbook or scenarios), and, for a release, cross-implementation
  resume against the rollback target (`G4`). Groups that allow reuse take
  earlier green results on the same inputs and toolchain; package units
  include their transitive architecture dependencies. It writes one record per commit and signs a
  result of it with the release signing key; `tools/gate/post.sh` puts
  that result on the pushed commit (a commit comment and the `pf-gate`
  status). `tools/gate/README.md` has the groups, the record and the
  result. Every check the CI used to run is in `tools/gate/ci-coverage.tsv`
  with the gate item that runs it now, or why it is gone
  (`internal/contracttest/gate_ci_coverage_contract_test.go` keeps it so).
- **CI.** Two GitHub workflows, neither of which runs a test.
  `.github/workflows/pf-ci.yml`'s one job, `gate-verify`, on every push to
  `main` and every pull request, waits for the commit's signed gate
  result and is red unless it verifies with the pinned key
  (`tools/gate/release-public.pem`), is that commit's, holds every group
  and has every item 0 (a pull request's verifier comes from its base
  commit). `.github/workflows/pf-ticket-ref.yml` runs one job,
  `ticket-ref`, on every pull request's opening, title edit, push and
  reopening (the section below). Neither releases anything:
  `.polyforge/release.sh` is the only release entry.
- **The default branch's rules.** `main` cannot be deleted or force-pushed,
  takes changes through pull requests only, merges them as merge commits
  (squash and rebase are off), and requires the `ticket-ref` and
  `gate-verify` checks; the organization's admins (the maintainers) may
  bypass the rules, as a fast-forward of `main` to an already gated
  commit does. A maintainer's direct push still names a work item in its
  subject, in a form `.polyforge/landings.conf` reads (`polyforge#<n>`, or
  a session lane's `(#<n> LANE-TAG)`), so the landing is attributed.
- **A contributed pull request.** An outside contributor's pull request
  gets no green check from CI by itself. A maintainer reviews it, makes
  the merge commit locally (`git merge --no-ff` of its head onto `main`),
  runs `tools/gate/gate.sh` on that merge commit, pushes it to `main` and
  posts the result (`tools/gate/post.sh <commit>`); GitHub marks the pull
  request merged when its head is on `main`. GitHub's merge button is not
  used: the merge commit it makes was never gated. A maintainer who wants
  the pull request's own check green gates its head the same way and
  posts the result on it.
- **Go scoped selection.** The engine adds, after the fast gates: `go test` of
  the changed packages plus their reverse dependencies; a changed path maps to
  its nearest ancestor `go list` package directory, so a file under
  `<pkg>/testdata/` or another package subdirectory selects `<pkg>`. The
  reverse-dependency graph is the closure of each package's **test binary**
  (`go list -test`), so a package reached only through a `_test.go` import —
  directly or through that import's own dependencies — is selected as well. An
  unexpected `go list -test` output shape fails closed to `full`. The graph is
  listed with `go list -e`: an embed pattern that matches no file (such as
  `//go:embed all:dist` before the console build) is tolerated, because it
  changes no package's dependencies, and any other package error still fails
  closed to `full`. The engine
  also adds one `go test -run` per package whose `*_test.go` text names a
  changed path (and which is not already in that package command). A
  top-level `test/` package is an ordinary package — selected by the
  reverse-dependency graph like any other — unless the conf declares
  `go_harness=<path>`: then that harness's directory is kept out of the
  package graph, its `*_test.go` files are skipped by the `-run` selection,
  and the engine adds `E2E_RUN='^(...)$' sh <path>` with the test names whose
  source references a changed path and the test names of the harness
  directory's `*_test.go` files whose `carries:` declaration covers a changed
  path (polyforge#111 — a harness test's declaration is optional, a
  malformed one fails closed like the carries layer's own structural
  breaks; the names union into the one command). The filename is never
  assumed: a
  repository that ships a `test/e2e-parallel.sh` without declaring it still
  gets the ordinary-package behavior, and without a declared `go_harness`
  `carries:` headers stay the comments they were: an ordinary test package's
  are consumed by nobody.
- **npm scoped selection and full tier.** The npm analyzer reads the scripts
  `package.json` actually declares: it reports `npm run lint` and `npm test`
  only when those scripts exist, and `tsc --noEmit` only when TypeScript is
  configured (`tsconfig.json` or a TypeScript dependency). It installs with
  `npm ci` only when `node_modules/` is absent and selects its `e2e/*.mjs`
  suites through the carries layer (below) — never by a textual reference to
  a changed path. The full tier reports every declared script whose command
  runs an `e2e/*.mjs` suite and then the remaining suites (the carries
  layer's suite set: no imported helper, no `exclude=` match, no
  `e2e_runner=` target), so it stays a superset of the scoped tier.
  `package.json`, its lockfile, `tsconfig*` and lint configs force `full`,
  augmented by the conf's `forced_full=` globs; an `exclude=` glob is a
  repo-specific omission.
- **python scoped selection and full tier.** The python analyzer's fast gate
  is `python -m compileall -q`. Its scoped tier adds `pytest <files>` for the
  unit tests (pytest-collected `test_*.py` / `*_test.py` files outside the
  suite set) that import a changed module — directly, or through other
  repository modules; imports are scanned statically and resolved from the
  repository root, `src/`, or beside the importer — and then the carries
  suites. A changed module no test reaches is a low-confidence scope and
  falls back to `full` with a diagnostic, never a guessed narrow set. The
  full tier is `pytest`. `pyproject.toml`, `requirements*.txt`, `setup.py`,
  `setup.cfg`, `pytest.ini`, `tox.ini` and any `conftest.py` force `full`.
- **rust scoped selection and full tier.** The rust analyzer's fast gate is
  `cargo build --all-targets`. It reads the module tree from `mod <name>;`
  declarations and adds `cargo test --lib -- <path>::…` (or `--bins` for a
  binary crate) for the modules that contain unit tests and contain or `use`
  (`crate::<path>`) a changed module, then the carries suites. A changed
  file no crate's module tree reaches, a changed crate root
  (`src/lib.rs`, `src/main.rs`), or a changed module no unit test or
  integration test reaches falls back to `full` with a diagnostic. The full
  tier is `cargo test`. `Cargo.toml`, `Cargo.lock`, `build.rs`, the
  toolchain file and `.cargo/` force `full`.
- **Zero-config defaults.** With no conf the Go analyzer runs the three
  generic fast gates and a generic `go test` full tail; a Go change spanning
  two or more first-level directories forces `full`, while pure markdown/docs
  paths never count. The npm analyzer derives its gates and suites from
  `package.json`; a package that declares no lint or e2e script simply gets no
  such command.
- **Dependency-audit gate.** Every full-tier report of a repository with an
  analyzer ends in one engine-appended command, `{name: "audit", phase:
  "full", source: "default"}` with no prerequisites and a `null` timeout:
  `sh '<engine dir>/audit-deps' [--go] [--npm '<dir>']... [--npm-prod-level '<level>'] [--ledger '<path>']`, the
  `workflows/_shared/scripts/audit-deps` helper shipped beside the engine. Its surfaces are the
  root `go.mod` (`--go`: `GOWORK=off govulncheck -json ./...`, symbol mode —
  only a vulnerability reached through a called symbol is a finding, an
  imported-but-unreached package is not) and every `package-lock.json` /
  `npm-shrinkwrap.json` outside `node_modules/`, sorted (`--npm <dir>`: `npm
  audit --json --audit-level=high --package-lock-only --include=dev` — the
  whole lockfile tree, dev dependencies included; a high or critical advisory
  is a finding, moderate and low are not); a repository with no surface, and
  every no-analyzer report, gets no audit. The one conf key that reaches the
  gate is `audit_prod_level=` (polyforge#113), and it only tightens: a
  declared `moderate` or `low` appends `--npm-prod-level <level>` to the
  command and every npm surface runs a second, production-only audit
  (`--omit=dev`) whose findings at the level or above are findings, while dev
  dependencies stay at the high threshold; an empty or non-tightening value,
  or a second declaration, is diagnosed and ignored (the first valid
  declaration wins) and the command stays byte-identical. It runs after the conf's or
  analyzer's full tail and after the carries selection, and ends
  `e2e_selection.full_commands`, so the delivery re-run carries it; scoped
  and `--micro` reports never carry it. One conf key reaches it —
  `audit_prod_level=`, tightening only, as above; no other key does: `audit`
  and `audit-*` are reserved check names (diagnosed and ignored), a `check_*`
  line cannot bind a prerequisite or timeout to it, and `exclude=` does not
  narrow its surfaces. It is an ordinary command entry, so the `--json`
  shape and `schema` (`1`) do not move. The gate exits 0 only when every
  surface was audited and no unexempted finding remains, else 1, with one
  stderr diagnostic per line: `tool-missing:` (npm, go, govulncheck or
  python3 absent — red, never a skip), `db-unreachable:` (the advisory
  source could not be reached — red), `finding:` (advisory, package,
  surface), `ledger-invalid:` (a malformed exemption row — red),
  `ledger-expired:` and `stale:` (reported, never red on their own),
  `surface <name>:` (the per-surface summary, preceded by its
  `advisories fetched` line naming the fetch moment, UTC, and the advisory
  source) and `audit-deps:` (any other
  tool error — red). The only exemption is a valid, unexpired row of the
  repository's `.polyforge/audit-exemptions.conf` ([config
  reference](reference/config.md#polyforgeaudit-exemptionsconf--dependency-audit-exemptions)),
  at the top of the git work tree — a nested engine root's report names
  that same file (`--ledger '../.polyforge/audit-exemptions.conf'`, one
  `../` per segment of the root), so its audit reads it too —
  and a diff that adds or extends a row needs an owner ruling on record.
  A newly published advisory on an unchanged dependency fails the bar too:
  the mechanical bar's skip relaxation (a declared prerequisite) and
  pre-existing classification (a test unit that fails on the base) never
  reach the `audit` command, which declares no prerequisite and reports no
  test unit. The verify container (`.polyforge/Dockerfile.verify`) carries `npm` and the pinned `govulncheck`;
  a host that runs the bar outside it needs both on `PATH` ([install](install.md#dependency-audit-tools)) — a
  host's image carries neither — and `pf doctor`'s `audit tools` row warns when either is missing.
- **Execution.** The engine's report is the bar: the verification step's
  mechanical bar (below) runs its commands and nothing beside them — a
  repository whose bar the report misses declares it in its conf.
  With `--run` the engine prints the report and then executes the reported
  commands in order with `bash -c` from the repository root, stdin closed,
  stopping at the first failure and exiting non-zero; a command whose declared
  prerequisites are missing (a `check_requires_env` variable unset or empty,
  a `check_requires_cmd` item absent — a bare name looked up on `PATH`, a name
  containing `/` resolved against the repository root) is skipped with a
  stderr notice naming them, and `check_timeout` is reported, not enforced.
  The commands' output goes to stderr so stdout stays the report. That is
  for humans; the mechanical bar never uses it.
- **`--since` (has the upstream touched this change?).** `--since <rev>`,
  given a head verified earlier, adds one answer to the report: whether the
  changes from `<rev>` to HEAD — the upstream a delivery merged in, as a tree
  diff — touch the affected set of the work item's own diff (base..HEAD).
  It is symmetric: each side's affected set is computed the same way — for
  Go the changed packages plus their reverse-dependency closure (test
  binaries included, and unlike the scoped selection the `go_harness`
  package kept in the graph, so a package any harness test imports reaches
  it), the packages whose tests textually name a changed path and the
  declared `go_harness`; for npm, python and rust the suites the carries
  layer selects; for every stack the changed paths themselves — and the
  answer is whether the two meet, so an upstream change to a *dependency*
  of the work item's packages meets it as well as one to a dependent. A
  side that changes a forced-full path, a path in the `go_harness`
  directory (its tests drive the whole built program), a path outside a
  nested root or (carries) a path no declaration covers affects the whole
  repository. It fails closed: an upstream change to the conf, a malformed
  carries key or broken declaration, no analyzer, an unresolvable `<rev>`,
  an unreadable diff or an unbuildable package graph answer `intersects:
  true`. `--json` gains `since: {head, intersects, paths, reason}` (`head`
  the resolved sha, `paths` what both sides reach); without `--since` the
  report is unchanged. python and rust module closures are not followed:
  a changed module no carries declaration covers is uncovered (everything).
  The query only answers; the delivery's re-run rule does not read it yet.
- **`--micro` (the micro lane's evidence).** `--micro` reads the conf as it
  is at the diff base (`git show <base>:.polyforge/verify-scope.conf`; absent
  or unreadable there declares nothing, never a working-tree fallback, so a
  change cannot widen its own declaration), reports `mode: micro`, and
  restricts `commands` to the fast phase followed by the `micro_check=`
  commands (phase `micro`, named `micro-<i>` in file order) — never a scoped
  or full command. `--micro --run` executes exactly those in order from the
  repository root and stops at the first non-zero; under `--micro` a missing
  declared prerequisite, a repository that declares no `micro_path=` at the
  base, or an empty command list fails instead of being skipped. It is the
  micro `fix` step's self-check; `fix` writes the same list as its evidence
  plan (`artifacts/fix/evidence.json`) and the lane's `evidence` step re-runs it
  with `run.py --isolation host --plan-from`, line by line, on the host. Without `--micro` the report is unchanged.
- **The mechanical bar.** `verify.py` (the develop lane's verification
  step's workflow script, `workflows/_shared/scripts/verify.py`) runs the bar on the tree the sync
  step left: the engine's plan per touched repo, the whole plan (never
  stopping at the first failure), flaky re-runs, the pre-existing proof on
  the base and the untracked test-file checks are mechanical and land in its
  `result.json`.
  A failing suite of an aggregate e2e runner (its `FAIL e2e/<suite>:
  <scenario> — <message>` lines) is one unit re-run on its own, so flaky
  re-runs and the pre-existing proof work per suite: the runner's printed
  `re-run:` command is used verbatim, a `-- <suite>` re-run is derived only
  for the conf's simple `npm run <script>` aggregate, and anything else
  stays not re-runnable (a failure) — unless the conf declares the
  command's **unit re-run template**:
  `rerun=<name>|<template>`, `<name>` a declared conf command (a `check=`
  name or `fast-<i>`/`full-<i>`/`micro-<i>`), `<template>` a `bash -c`
  command run from the repository root like the command itself, containing
  `{unit}`, which is replaced by the failing unit's name as `result.json`
  names it (an aggregate runner's suite: `e2e/<suite>`), shell-quoted. Every
  located failing unit of that command (never the whole-command unit) is
  re-run by the template, at HEAD and on the base. The template must run
  one unit exactly the way the command runs it — the same assignments and
  flags — because its pass is what makes a red flaky; the engine checks only
  the shape (a missing `{unit}`, a `{unit}` inside single or double quotes —
  the name is already shell-quoted where it stands —, an undeclared name or
  a second template for one name is diagnosed and dropped; the first wins).
  In a run that reported a data race, a template without `-race` is no
  re-run: the red stays a failure, as for a derived re-run. This repository
  declares no template since its aggregate e2e command left with `pi-web/`
  (polyforge#286 dev.30). An aggregate runner's closing
  summary — after `===== summary =====` one `PASS|FAIL <suite> <secs>s` line
  per settled suite and a `<p>/<n> passed` tally matching them, `n` equal to
  the suite count the runner announced first (`e2e/all: <N> suite(s)`), each
  FAIL a located failing suite — proves the command complete the way the Go
  harness's trailer does, so a command whose failing suites were all
  explained needs no whole re-run. A command whose output no parser
  reads can declare its runner's JUnit report (`report=<name>|junit|<path>`):
  after a failing run the report this command wrote (a file it created or
  changed, by a stamp taken before it started — never one another command
  sharing the glob wrote) adds one unit per failed testcase the output's
  units do not cover (`<classname>::<name>`, its file from the XML; not
  re-runnable, so never flaky or pre-existing), while a re-runnable output
  unit keeps standing for the testcases it covers; a missing, unchanged,
  unparseable or failure-free report leaves today's output parsing — and,
  when that locates nothing, the whole command as the one unit — with the
  reason on the command's `report` entry in `result.json`.
  The verification agent routes the result (skill `verify`); a touched repo the engine
  plans nothing for is listed unplanned — declaring the bar in the repo's
  conf removes that case.
- **Who bounds the run.** `verify.py` runs the bar under an explicit
  whole-run deadline, its `--deadline` (default: two minutes under the
  step's tool window); the per-command default timeout (20m)
  and the e2e suites' own timeouts do not move. `result.json` records it as
  `deadline`.

### Carries — declaring what an e2e suite covers

The npm, python and rust analyzers select e2e/acceptance suites by
declaration, not by guessing — and, since polyforge#111, a Go repository
with a declared `go_harness=` selects its harness tests by the same
declaration. A suite (and, in such a Go repository, a harness test file of
the declared harness directory) declares the repository paths it covers
in its **opening comment block** — the leading blank and comment lines before
its first line of code:

```js
// carries: components/FilePanel*, lib/file-panel*
```

(`# carries:` in a python suite; several `carries:` lines union; globs are
separated by commas or blanks and use the conf's shell-case syntax, `*`
crossing `/`.) A `carries:` line after the first line of code is not a
declaration.

- **Suites.** The analyzer's default discovery — npm `e2e/*.mjs`, python
  `test_*.py` / `*_test.py` under `e2e/` or `tests/e2e/` (pytest's collection
  rule: `conftest.py` and `__init__.py` are not suites), rust top-level
  `tests/*.rs` (`tests/common/mod.rs` is a helper) — or the conf's
  `suite_glob=` globs, minus `exclude=` matches and the `e2e_runner=` target.
  A discovered file that another module imports (relative JS imports, python
  imports, rust `mod` declarations, followed transitively) and that declares
  nothing is a helper, not a suite. The layer is on only in a repository that
  holds at least one suite; a suite-less repository's report is unchanged.
- **Selection.** A changed path selects every suite whose globs match it; a
  changed suite selects itself; a changed helper selects every suite that
  imports it, transitively. The selected suites run as one `e2e_runner=`
  command (the suites appended in stable order) or, without the key, as one
  `node <suite>`, `pytest <suite>` or `cargo test --test <name>` each — after
  the analyzer's own scoped commands. A Go repository's declared harness
  directory has no suites: a harness test file's declaration selects that
  file's `func Test` names into the one `E2E_RUN='^(...)$' sh <go_harness>`
  command, beside (unioned with) the names its source references — a
  harness test without a declaration is an ordinary harness test, and a
  malformed declaration fails closed to `full` exactly like a suite's.
- **At most 3 suites per path.** Each path — the declared globs expanded to
  the repository's files — is declared by at most 3 suites, so a small change
  selects a few suites rather than dozens. A shared file (the locale tables,
  the app shell) is declared only by the 1–3 suites that exercise it
  directly; every other suite still runs in the full bar, and a shared
  file's own unit tests guard it in between. A repository enforces the rule
  with an ordinary unit test that fails on a path more suites declare and
  names them; the engine itself never falls back to the full tier over it.
- **Full-tier e2e selection (opt-in).** A repository opts in by declaring
  its smoke suites, one repeatable `smoke_suite=<suite>` line each; no
  `carries:` header alone opts a repository in. Only then, only when the
  caller asked for the full tier (`--full`, which full-tier verification
  passes) and only for a non-empty diff, the full tier's e2e phase is a
  selection instead of the full tail; its fast gates are unchanged. The
  selected suites are the carries selection above union the smoke suites,
  sorted, run as one `e2e_runner=` command (else one default command each),
  and the JSON `e2e_selection` records why, in one of three classes:
  `carries` — the carries-selected suites union the smoke suites; a changed
  non-documentation path no declaration covers is listed in
  `uncovered_paths` and does **not** force the full tail; `smoke` — every
  changed path is documentation or an `exclude=` match, so only the smoke
  suites run; `full` — a forced-full match (the analyzer's config files or a
  `forced_full=` glob), a changed path outside a nested project root, a
  change to `.polyforge/verify-scope.conf` itself, or
  a structural diagnostic (any reason of "Fail closed" below except the
  uncovered path, an analyzer without the carries layer, a `smoke_suite=`
  naming no discovered suite, an empty full tail) runs the full tail and each
  reason is diagnosed. `mode:` stays the tier fact (`full`), and
  `e2e_selection.full_commands` always carries the full tail (the full
  command the selection did not run; the integration lane's full gate runs
  the full bar over what landed). The scoped tier is
  unchanged whatever the opt-in — it adds no smoke suite and an uncovered path
  still sends it to `full` — and the release lane never runs this engine
  through the mechanical bar (it runs the repository's own release
  verification), so it is unchanged too.
- **Exemptions.** Only documentation paths (`*.md`, `*.txt`, `docs/`, …),
  `exclude=` matches, a changed suite itself and the helpers suites import are
  exempt from coverage. A unit test changed beside its source is not: a glob
  must cover it.
- **Fail closed.** Any one of these makes the report `mode: full`, each named
  on stderr and in the JSON `diagnostics`: an undeclared suite anywhere in the
  repository; a malformed declaration (an empty `carries:` value, or a
  `carries` line without its colon); an unresolvable import of the graph; an
  `e2e_map=` naming no discovered suite; a changed path that is neither
  documentation, an `exclude=` match, a suite, a helper nor covered by a
  declaration; a changed path outside a nested project root (`../<path>`);
  and an empty or malformed carries key (`e2e_runner=`,
  `suite_glob=`, `e2e_map=`, `smoke_suite=`) in the conf. In the opted-in
  full-tier selection above an uncovered path is listed instead, and every
  other reason here selects the full tail.
- **The full gate's groups.** `group=<name>|<full-N|command>` and
  `full_parallel=<N>` (polyforge#244) declare the full gate's parallelism:
  each `group=` line binds one full-phase command — by name or by its
  command text — to a group, the groups run side by side (each in its own
  container, each group's commands in plan order) and `full_parallel=` is
  the parallelism, default 2, an invalid value diagnosed and run serially.
  A repository that declares none keeps the serial gate and its plan bytes
  exactly as before; the gate's own flag is `--parallel <N>`. The develop
  lane's verification (`verify.py`) runs its full tier's declared groups the
  same way (polyforge#253) — each group in a container of its own, a group's
  commands in plan order, the results in plan order — and keeps the serial
  bar byte for byte for a repository that declares no group, one group,
  `full_parallel=1` or one that runs on the host.
- **Heavy commands.** `heavy=<name>` marks a declared command heavy: the
  report's entry carries `heavy: true`, and verification (a lane slot) and
  the full gate (the integration slot) run it holding one of the machine's
  heavy-test slots, `workflows/_shared/scripts/pfstep/heavy.py`, which is
  also a command line for a person or a session
  ([config.md](reference/config.md), `heavy`).
- **The conf keys.** `e2e_runner=` (the runner the selected suites are
  appended to), `e2e_start_threshold=` together with `e2e_start_prefix=` (a
  positive light-tier count and the prefix its strict excess puts before the
  runner: each is the repository's own declaration, so the engine names no
  repository's environment variable), `suite_glob=` (replaces discovery),
  `e2e_map=<glob>=<suite>` (replaces one suite's header outright) and
  `smoke_suite=<suite>` (the
  full-tier opt-in above), each with its exact form in [the
  config reference](reference/config.md#polyforgeverify-scopeconf--the-verification-bar).
  The same table's `not_runnable_rule=` is the replay judge's sibling: a
  repository declares the lines of its own toolchain's output that mean a
  run never reached its tests' assertions (`facts.py build --replay` reads
  them from the conf governing the replayed run's cwd), so the lane script
  itself names no repository's error text — the stack-generic rules (a
  build, setup, compile or import failure, a missing module) stay built in.
- **Authored suites.** On `develop`, `build` writes a suite as one of its
  units, and review's `facts.py carries` lists a suite it adds or whose run
  a unit records whose `carries:` is missing, malformed, or matches none of
  the paths the build touched under the suite's project root that are not
  test, documentation or forced-full paths, and a suite it only edits whose
  `carries:` is missing or malformed (a test-only change owes only the
  declaration) — the hand-off gate's item, refused at build's done. The workflow's
  readiness check, `workflows/_shared/scripts/scope_ready.py --repo
  <clone>`, names a repository's undeclared suites.

### Analyzer contract

Every analyzer has the same three-tier shape, and a future stack joins by
following it in the engine itself (there is no plugin loader or hook):

1. **Detection.** One manifest selects it; two or more supported manifests
   without a `stack=` pin are `ambiguous` and full with the conf's commands
   only. The manifest and the stack's build configuration force `full`.
2. **Fast.** Cheap static gates that need no test run (`go build`/`vet`/
   `gofmt`, npm lint/typecheck/unit, `python -m compileall -q`,
   `cargo build --all-targets`), replaced wholesale by any conf fast line.
3. **Scoped.** The unit tests a static scan resolves for the diff, then the
   carries-selected suites (the Go analyzer keeps its own harness selection,
   which consumes the harness directory's carries: declarations — the
   [Carries](#carries--declaring-what-an-e2e-suite-covers) section). When
   the scan cannot resolve a changed path's affected tests with
   confidence it reports `full` with a diagnostic, never a guessed narrow
   set.
4. **Full.** The stack's whole test command (`go test ./...`, the npm scripts
   and suites, `pytest`, `cargo test`), replaced wholesale by any conf full
   line.
5. **Suites.** A default discovery rule, an import scan that resolves helpers
   (an unresolvable import is full), and a default per-suite command.
