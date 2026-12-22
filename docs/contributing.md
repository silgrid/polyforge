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
alone) is the regression net. The planner selects checks for each change;
the three disciplines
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
name needs a decision. Hand off `ask` with the discrepancy; the butler
asks the owner and parks the ticket. The owner decides whether to add the
criterion and its e2e scenario or cancel and file anew.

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
`workflows/*/LANE.md` requires a real-WI observation window and gate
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

**The develop lane's gates, in brief** (see [develop](../workflows/develop/LANE.md)).
Filing does not grill you: start with a draft, then settle acceptance and
analysis before submission. On a lane requiring acceptance, `pf submit` refuses
an execution ticket without a criterion under `## Acceptance` or `## 验收`.
On creation without `## 分析` or `## Analysis`, the daemon schedules a
preparation task. Missing analysis is marked 需要交互：未分析.
`--allow-no-acceptance` and `--allow-no-analysis` bypass the respective CLI
prechecks only on the owner's explicit instruction. They do not supply
missing content or guarantee the station will accept the claim. When
analysis raises questions, the owner confirms recommendations or answers.
For a stale analysis use `pf file analysis redo <id>`; the old report goes
to `## 历次分析`. Use the ticket's actual rulings, not an agent's guess.
Map the analysis and the rulings to the plan, including tests and affected
documents. Ask before deviating from them or weakening a guarantee.

No daemon check settles `build`: the butler checks the handoff and evidence.
For each change in behavior, run the reproduction on the test commit
before fixing it. Use `pf step run --unit <id> --label unit-red --expect fail`
with `--` and the test command; repeat on the implementation commit with
`--label unit-green --expect pass`. Check that the red reached the intended
assertion. Record both IDs. In a fresh review compare the plan with the
actual changes, confirm test coverage and flag any missing evidence.
Review blocks on five
classes — `bug`, `ac_gap`, `regression`, `ruling`, `project_rule` (defined once in
`workflows/_shared/steps/review.md`; a deviation or a self-written acceptance list without
an owner reply, or a reading of the owner's reply its words do not support, is `ruling`; a
test relaxed so it no longer catches what it caught is `regression`).
The review handoff gives a verdict and the evidence behind each finding.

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
  (`internal/docfrag`); `TestDocSetUpgradeAppendOnly` and
  `TestUpgradeSectionsAfterTheLatestTagShareTheNextPatchVersion`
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
  each `-with` path (an untracked build output) copied from the checkout. The checkout is not touched and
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

The step agent asks `pf step plan` for commands. The planner reads the
repository and its `.polyforge/verify-scope.conf`, including nested roots.
It runs no planned check: the only commands it executes are the capability
checks declared by selected `release_check` entries (in the repository
checkout, with the host capability allowlist and timeout). Use
`pf step run` in the session to execute the returned argv in the returned cwd. Preserve the command exactly and cite
its evidence ID even if it fails. Use `--heavy` when the plan marks a
command heavy. Each such command, not the whole session, occupies a slot.

- **Fast** (`--tier fast`): build, lint and other low-cost checks. The
  repository may supply `fast_gate=` and named `check=` entries.
- **Light** (`--tier light`, the default): fast checks plus selected tests
  for changed paths relative to the repository base. Read diagnostics:
  unresolved scope can require the full tail. The planner adds tests from
  `artifacts/build/change-analysis.json`; it checks the repository, working
  directory, marker, argv and supplement limit. Supplements cannot subtract
  a planned check. Verify with `plan-light` evidence on the current heads;
  checks the plan lists in `deferred` for missing capabilities are not owed.
- **Full** (`--tier full`): integration checks including full commands and
  the applicable dependency audit. `group=` labels the declared groups
  that can run in parallel (polyforge#253);
  `full_parallel=` is the repository's parallelism declaration. Neither
  reduces the required evidence. With a tracked `.polyforge/Dockerfile.verify`
  the plan includes Docker build and run argv instead of a separate runner.
  See [the test gate](reference/release.md#the-test-gate).

### Repository checks

- **Fast gates.** Use the declarations in the repository, not a private
  copy of the command list. This
  repository uses the fast gates
  `go build ./...`, `go vet ./...`, a
  clean `gofmt -l` over the tracked Go files
  (`test -z "$(gofmt -l $(git ls-files '*.go'))"`: an untracked tree, such
  as an older checkout's `pi-web/node_modules`, may carry stray `.go`
  files), the design-doc xref check
  `python3 -I docs/design/polyforge-vnext/tools/check-xrefs.py` (python3 is
  required — without it the gate fails loudly, it is never skipped), and
  the named fast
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
  `go.sum`, `Makefile`, `.polyforge/` and the `test/` infrastructure;
  its Go spanning roots are `cmd`, `internal/aihub` and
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
    planner (or `-base <rev>` or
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
    Release checks run on the host in the checkout, and `check_capability=`
    binds them to `.polyforge/capabilities.json` capabilities; a host lacking
    one gets the check in the plan's `deferred` instead of `commands`.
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
  whole-repo contract check does not already carry. A new test that reads
  an in-scope doc, or a new docs directory, joins those lines in the same
  change. A `*_contract_test.go` belongs in the whole-repo package instead.
- **Dependency audit.** The planner can append `sh tools/audit-deps` for Go
  and npm surfaces, including the configured production threshold. An
  exemption must be current and recorded in `.polyforge/audit-exemptions.conf`.
  A failed tool or unavailable advisory source is not a clean audit.
- **The local gate.** The repository's full verification runs on a gate
  host the maintainers control, never in GitHub CI: `tools/gate/gate.sh`,
  run in a clean checkout of the commit, runs the groups of
  `tools/gate/groups.tsv` — the quick checks (`Q`, comment-lint and
  architecture lint and loc-report among them), Go units and fast checks
  (`G0`), dependency audit (`AU`), CLI replays (`G1`), Go acceptance (`G2`),
  the guard crash matrix, eight real restarts and remaining kill -9 checks
  (`G3`), native recovery and compatibility (`G5`), production entry (`G6`),
  release verification, reachability and package units (`G8`), and scenario
  replay (`SC` for releases or changes to execution, the handbook or
  scenarios). A red scenario blocks release unless the owner explicitly
  authorizes it in their own words. Groups that allow reuse take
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
  names them; the planner itself never falls back to the full tier over it.
- **Full-tier selection.** `smoke_suite=` opts a project into the union of
  smoke and selected suites on a nonempty diff when scope is reliable.
  Read `uncovered` and `diagnostics` before relying on a narrowed plan.
- **Fail closed.** Missing or malformed suite declarations, unresolved
  helper imports and invalid mappings can expand selection to the full
  tier. Check changes with `pf step plan --check-carries`; fix diagnostics
  rather than bypassing a suite. A Go file outside the declared harness
  is not a harness suite merely because its comments contain `carries:`.

### Analyzer contract

Every analyzer has the same three-tier shape, and a future stack joins by
following it in the planner itself (there is no plugin loader or hook):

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
