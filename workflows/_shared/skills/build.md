---
name: build
description: Build the change test first and record each unit's red-then-green run in artifacts/build/units.json - the run review replays red at the test commit and verification runs green again - asking no one - a choice or a doubt goes to the run notes, a decision only a person can take parks the work item.
commands: [fast_checks.py, facts.py]
---
# build

No daemon records your runs: the record is `artifacts/build/units.json`, and the steps after
you check it — `review` replays each unit's run on the tree of its test commit
(`facts.py build --replay`: it must be red there) and `verification` runs it again on the
final tree (`verify.py --unit-runs`: it must be green). Your job: read the ticket and what
came back to you, note what the work raises (the four cases below), build each unit red then
green, and record exactly what ran.

## 开工前读什么、核对什么 — before you start: what you read and check

1. **The ticket's acceptance.** Read the opening of `artifacts/handoff.md` and
   `runtime-state/work-item.json`. Its acceptance section (`## Acceptance` or `## 验收`) is
   the judged list. No such section, or an incomplete one (a criterion nothing could
   check, a bug ticket with no criterion on the reported failure, an integration fix
   ticket naming no red check) is case (d) below.
2. **A round a rewind opened.** When `artifacts/handoff.md` carries an earlier `build`
   section, this is a later round: read the 回退 section that sent the lane back here and
   the section of the step that FAILed — its 结论 and 发现的问题和风险, and its evidence
   files (`artifacts/review.md`; `artifacts/verify/result.json` and
   `artifacts/verify/report.md`; publish's quoted owner words) — and every owner message
   quoted in those headers. Keep the plan, `units.json` and the plan's `## Coverage`
   cumulative; every point raised gets an answer in your 回应上一轮.
   **The second rework of this step** (the daemon refuses your `done` otherwise, naming the
   commands): before you change anything, write down what the failed rounds both relied on
   and check each premise with `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/premises.py" run --id
   <ID> --premise "<one line>" -- <command>` (the script runs and records the check), retire one
   no longer relied on with `premises.py drop --id <ID> --why "<one line>"`, then `premises.py
   record --json --out artifacts/rework/premises.json`. A broken premise with no safe way
   around it is case 4 below.
3. **Your own earlier work.** `artifacts/plan.md`, `artifacts/build/units.json`,
   `artifacts/build/change-analysis.json` and
   `artifacts/self-review.md` as your earlier round left them; `artifacts/grill-qa.md` when
   it is there.

## Procedure

1. **A round a FAIL opened changes the tree — or units.json — or says why not.** Commit
   what the FAIL demands before you hand off; when it names a defect of a unit's record (a
   `<repo>:unit-run:<id>` check that missed its marker or ran the wrong argv or cwd),
   rewriting that unit in `artifacts/build/units.json` is the change. When you find nothing
   to change — a red you cannot reproduce, a finding you believe wrong — you may hand off
   on the same tree only with, per point, the evidence for that reading in 回应上一轮:
   `review` reads the commits the daemon stamps on your section and judges the reason. A
   point only a person can settle is case 4 of the step header (`blocked --park question`).
2. **Nobody answers a question: note it, or park.** The step header's four cases, read here:
   (a) the code reveals something the ticket did not decide — a dead end, a ticket that
   contradicts the code or itself: a reading that keeps the ticket's rulings and acceptance
   is a choice you note (`pf step note --kind decision`); none is case 4 (a defect you cannot
   reproduce: the evidence tried and the options — a clue, a separate diagnosis, or cancel);
   (b) the plan diverges from the ticket: a detail of how is a `decision`; a change of
   behaviour, an interface or a stored format the ticket does not ask for is case 4;
   (c) the ticket says `confirm_plan: true` and carries no approved plan (`## 已定`, or a
   confirmed analysis): case 4, right after `artifacts/plan.md`, before the first test, with
   the acceptance list and the units;
   (d) no acceptance section, or an incomplete one: case 4 (the acceptance is unclear), once,
   right after the plan, with the list you propose.
   Case 4 is `pf step handoff --status blocked --park question`, the case, your recommended
   answer and the evidence in the body. The person's answer is the message that wakes you
   (free text — "按你的建议来", "ok but drop AC3", a list): it is the decision, whatever its words.
   Fold what it changes into the plan's `## Acceptance` / `## Non-goals`; never judge against
   a list only you wrote. A message that calls the work off: hand off `cancel` citing it.
3. **Each unit red, then green, then recorded.** Commit the unit's test files alone
   (`test_commit`) and run its targeted command on that clean commit yourself: it fails on
   an assertion. The targeted command runs only that unit's test, filtered by the test
   runner's own name filter (`go test -run`, `pytest -k`, or the suite's own scenario
   whitelist); a suite that offers no filter is named in the hand-off, and the whole suite
   runs once, in the scoped command, and nowhere else. Implement until it is green, then
   commit the implementation (`impl_commit`): the tree is the one the green run saw (a bare
   commit changes no tree), so the command is not run again on it. Never amend (`git
   commit --amend`) or otherwise rewrite a commit you have made — no rebase, no reset past
   it: the daemon backs every commit up to aihub and cannot back up a rewritten history
   over it; a fix is a new commit. The red run just made is the build's own red evidence —
   beside it no manual worktree replay is made (the facts engine's replay is the record),
   and a command's result already in hand for its key — the same command text, the same
   working-tree hash of the root it runs in, the same declared prerequisites — is not
   re-run: a differently spelled command proves nothing new on it. A flaky failure is re-run only in
   the suite that failed, once, by the written fast-check command itself — the same rules
   verification runs — never by hand: the check already contains that one re-run, and a
   failure still red after it is red. A red-state run must exit non-zero within its limit
   — a unit self-reports `timeout` in units.json, else the default — and a run its limit
   kills is an evidence problem, never a pass: the waiting inside it is bounded and an
   assertion failure exits at once. A long command writes its output to a log file and records
   its exit code (`> log 2>&1; echo exit=$?`), and the log is searched after the run; a long
   command is never piped straight into grep, head or tail — the pipe eats the failure
   detail and the exit code. Then add the unit to `artifacts/build/units.json` — a JSON
   array, one object per unit in commit order, cumulative across rounds:

   ```json
   [{"id": "u1", "test_commit": "<full sha>", "impl_commit": "<full sha>",
     "run": {"repo": "<name under repos/>", "cwd": "<directory inside the repo, or .>",
             "argv": ["go", "test", "./internal/x/", "-run", "^TestAnswer$", "-count=1"]},
     "marker": "^--- PASS: TestAnswer "}]
   ```

   `run` is exactly what ran red and green — the repo, the directory you ran it from and
   the argv word by word (a pipeline or `&&` chain is `["bash", "-c", "<line>"]`). `marker`
   is required: a Python regular expression (`re.ASCII`, searched in each output line) one
   output line matches only when that test passed — never a line
   the red run also prints, never one a filter that matched no test prints (`ok  ` alone is
   not a marker: `go test -run NoSuchTest` prints it), never one the empty string matches
   (`.*`, `^`, `a*`: verification fails such a unit without running it).
   A unit may self-report `timeout` (a Go duration) — the limit its recorded run and the
   facts engine's red-state replay are bounded by (the default is 10m): a red run that
   needs longer raises it, and one that hangs is an evidence problem, never a pass.
   Both commit ids are the full output of `git -C repos/<repo> rev-parse <ref>`, taken right
   after each commit is made and saved where the unit is recorded — never hand-copied from a
   transcript or a log (`test_commit` and `impl_commit` each resolve their own commit the
   moment it is made; a `pre_existing_red` unit reports only `impl_commit`, taken the same way).
   A unit whose reproduction test already exists and is red before the change — an
   integration fix ticket: the test came with the batch, only the fix is this change —
   is not rewritten: it declares `"pre_existing_red": true` and reports no
   `test_commit`; its `impl_commit`, `run` and `marker` are the ordinary ones. Run its
   targeted command yourself at the head: green — its red evidence is the facts engine's
   replay on the tree of the change's base, and no manual worktree replay is made. The
   facts engine replays its run on the tree of that base and takes its
   red evidence from there; a run that is green there means the test was not already
   red — fix the record or the fix.
   A unit is not recorded until the written check has passed it: right after adding it to
   `artifacts/build/units.json`, run
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/fast_checks.py" --check-units artifacts/build/units.json --unit <id> --json --out artifacts/build/units-check.json`
   — it re-runs the unit's recorded run as written and checks its marker against that run's
   output by `verify.py`'s own rules (`pfstep/unitruns`: the one implementation, never a second
   copy). A red names the unit, its marker and the closest output line: fix the record (the
   marker, or the recorded run) and re-check; at the close (3c) run the same command over the
   whole file with no `--unit`. A red unit declared `pre_existing_red` is re-run once by the
   check, and a pass records it flaky; a unit this lane just wrote is never re-run there — a
   test just written must be stable, so red it stays.
4. **Coverage stays in the plan.** `artifacts/plan.md`'s `## Coverage` is the table review
   and publish read — one row per criterion of the judged list, every id once:
   `| AC | kind | ref |`, kind `test` (ref `<repo>/<test file>: <test name>`), `existing`
   (the test already pinning it) or `doc` (the file and the validator that shows it).
   Keep it current with every round.
   A unit's `Touched files` and `Coupled obligations` paths are repository-root relative; a
   path relative to a nested project root — a directory carrying its own tracked
   `.polyforge/verify-scope.conf` — names that root's file when exactly one root holds it, a
   repository-root path wins over the relative one, and an ambiguous relative path stays
   undeclared.
   A round that wrote the plan adds its `## 分析对照` section beside `## Units` — its own `##`
   heading, never inside it (the plan-conformance scan reads `## Units` up to the next `##`
   heading): on a ticket whose content carries a `## 分析` section, each item the analysis
   lists — each old test and document obligation, each risk, each decided point (`已定`) —
   mapped to the unit that carries it, or the stated reason it is not taken; a decided point
   takes precedence over the analysis's recommendation; an analysis written against a base that
   differs from the current one has its file:line references re-checked against the current
   base before the work starts; a ticket without `## 分析` writes `none` there. A round that
   keeps an inherited plan adds nothing to it.
   A round that wrote the plan maps the ticket's decided rulings too: on a work item whose
   content carries one or more sections opening `## 已定`, the plan also carries a
   `## 已定对照` section beside `## Units` — its own `##` heading — in which every item of
   every such section (numbered across the sections in order of appearance) is mapped to
   the unit that carries it, or carries `none — <reason>` (docs-only, or a confirmation of
   the state as it stands); a ticket without such a section omits the mapping. The close
   and review judge it by the same `facts.py plan-conformance` line: an unmapped ruling is
   red, named with its number and text (an unmaterialized work item reads as no decided
   ruling, a corrupt one is not judged).
5. **The close's checks.** The close's order is fixed: the scoped selection green, then the facts, then the self-review, then the hand-off. Last, after the whole-change fast check and the unit check, run
   the fast-check proof line once per touched repo — the same fast check with `--phase
   fast`, the final write of `artifacts/build/fast-checks/<repo>.json`, so each result's
   `heads` is the HEAD the hand-off gate compares against (the tree is unchanged since the
   whole-change run, so every green command is reused):
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/fast_checks.py" --repo <repo> --phase fast --json --out artifacts/build/fast-checks/<repo>.json`
   The plan runs group by group — a command's group is the group its report
   bound it to (polyforge#244) else its report's root, the groups side by side
   at most `--parallel N` at once (the repository's declared `full_parallel`,
   else default 2; one group, or `--parallel 1`, is the serial plan), each
   group's own commands in the plan's order.
   The daemon reads that file for every repo build changed and refuses `done` until each is
   a `pass` at HEAD. A red the change did not cause is the check's own to triage first: the
   run re-plays every unit still red after its one re-run on the change's baseline (the same
   judgment verification runs, `pfstep/preexisting.py`) and records each one's class in its
   result — a red the baseline proves pre-existing (the same failure there, its signature and
   the baseline commit in the result file) is no red of this change's, and the check passes.
   What is left — a this-change red, one the baseline could not settle, the default branch
   already red, an `error`/`partial` result, or a lane that planned no check — needs a person's
   release: hand off `blocked --park approval` naming the result file, and on the release (the
   message that wakes you) hand off `done` with `--per-owner <its at>`; the stamp records it. The step's close (3c) runs the build close's scoped selection once
   per touched repo — every work item's verification runs the light tier — `"$PF_PYTHON"
   "$PF_SHARED_DIR/scripts/fast_checks.py" --repo <name> --close-scoped --unit-runs
   artifacts/build/units.json --reuse
   artifacts/build/fast-checks/<repo>.json --json --out artifacts/build/scoped-close/<repo>.json`,
   after that repo's fast checks (a green run in the reuse file whose key — the command text,
   the root's subtree tree hash, the declared prerequisites — matches is evidence, not a
   re-run — on the host alone: a boxed close consumes no `--reuse` green evidence, the
   image and tool caches stay shared and an unusable file is still exit 2):
   the same light-tier selection verification plans, one shared implementation, over the
   final tree — in the repository's declared verification image when its HEAD carries
   `.polyforge/Dockerfile.verify` (the same isolation and image/tool-cache machinery
   verification uses; a repo without the declaration keeps the host close exactly as
   before, the per-unit runs always on the host), the result file recording which
   isolation ran (`details.isolation`, `host`/`container`) — its reds triaged on the same
   baseline (the close's `--unit-runs` protecting
   the files this change's test commits touched — a test this lane authored is never
   pre-existing), the selected commands in each group's own container when
   one was declared (one container per group: a container's reap kills every
   process in it after a command, so commands sharing one container would
   kill each other), the engine asks, the re-runs, the baseline triage and
   the whole-command confirmation in the close's own container: a container
   the close cannot build, start or keep is the run's error (exit 2, never
   a red of the change's, never a host stand-in). A red or `incomplete` result never hands off `done` without the owner's ruling —
   except a red result every entry of whose `reds[]` the run records `pre_existing` (its
   `details.baseline` naming the commit, the setup and the runs it judged on): that one is
   not this change's, and the close hands off `done` citing the result file, its `details.selected`
   status `pre_existing` the shared validator's green-equivalent evidence —
   fix the change and re-run it, a full-tier fallback being the owner's to settle (a repo whose
   conf pins `stack=none` is no fallback: its conf's own commands are its whole selection, run
   and judged like a light one), a residual the
   owner accepted keeping its record in the result file, cited in the hand-off — and a green
   or pre-existing result's `details.selected` merges into the change analysis's `selected`, keyed by
   the repo, verbatim. Once the close's scoped selection has run, a step that changes no code does not re-run it — the reuse key is the command text, the root's subtree tree hash and the declared prerequisites, so changing artifacts alone is not a code change; a step that does change code re-runs the selection only on the new tree, and on a host close the roots it did not touch are reused by `--reuse` (a boxed close consumes none). A red the scoped selection reports is reported from the result file's own baseline record (`details.baseline` and its `reds[]` classification); never reproduce it by hand on the base worktree. Then the step's close runs the facts lines review judges with, the same
   engine and the same replay —
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" plan-conformance --json --out artifacts/facts/plan-conformance.json`
   (a plan the lane inherited skips this line and runs only the
   replay) and
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" build --replay --isolation host --json --out artifacts/facts/build.json`
   and `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" carries --json --out artifacts/facts/carries.json`
   — the second each unit's commit facts (its ids resolving in a task repo, test-first shape)
   with its run replayed red on the tree of its test commit, the first the plan's two-way
   conformance with the diff and its `## 已定对照` mapping (an unmapped decided ruling red,
   named), the third the e2e carries. A red is fixed before the hand-off,
   never handed off on. Exit 2 on the first two lines is not judged: read the result's
   summary, run that line again at once, at most twice more; still 2 — its failure
   summary goes into the hand-off and the lane goes on to review, which re-runs the line
   itself (never `blocked` for it); exit 2 on `carries` is no pass either (fix the input it
   names; a real machine blocker is `blocked`).
   They are the build's own runs — review recomputes them fresh, so no file here is review's
   evidence. Then the change analysis's own facts
   line, `facts.py analysis` — the same shared validator `verification` calls; its red names
   the entry and the rule it violates, and the close check must be green before the hand-off.

   Then run the mechanical facts gate once per touched repo — the line the lane's `facts_proof`
declares, the summary `review` recomputes, over the final tree:
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" handoff --json --out artifacts/build/handoff-facts/<repo>.json`
   Exit 1 names the deterministic item the build must fix — a unit's commits or red-state replay,
   an undeclared write, an existing test outside the plan's write set, an e2e suite without
   `carries:`, a listed test that does not exist, a skip after the test commit — and `done` is
   refused until it is green; a sub-item it could not judge (exit 2) is recorded in
   `details.not_judged` and is no hit, except `carries`, whose exit 2 stays no pass.

## 交接要写什么 — what your hand-off carries

- **Status.** `done` only on a green build: every unit red then green, the fast checks and
  the close's scoped selection all green but the reds their baseline triage records
  pre-existing (the result files naming them), the close's facts checks (plan-conformance, build with the replay, carries)
  green, an exit 2 that stayed 2 after its retries disclosed in the hand-off with its summary,
  the close analysis check green,
  the self-review written; a fast check that turned green through a flaky re-run has its
  flaky units (with their first-red logs) listed in Status. A real blocker — the machine, not a choice — is
  `blocked` with `--reason` (`--park env`); a decision only a person can take is `blocked
  --park question`. `cancel` only on the owner's word (`--per-owner`).
- **回应上一轮** (a later round): each point of the FAIL or the owner's words, numbered as
  there — the commit or the units.json entry that answers it, or the evidence for leaving
  it as it was.
- **做了什么**: the plan's units, each with its `test_commit`, `impl_commit` and who built
  it (`main` or `subagent`, and why a big plan's unit is `main`); the fast checks run.
- **关键决定和理由**: every choice you noted (`pf step note`) and why; every owner message
  you acted on — its `at`, the words verbatim and how you read them (`review` checks your
  reading against the words the daemon quotes in your header); every change to a unit's test after its
  `test_commit`, with the finding that required it (`r<n>#<k>`); the memories you used.
- **验证**: each unit's red and green run (exit codes), the fast checks, `artifacts/self-review.md`.
- **给下游与未决**: an `owner-review:` line when one is declared; what `review` should look
  at first.
- **Evidence**: `artifacts/plan.md`, `artifacts/build/units.json`,
  `artifacts/build/change-analysis.json`, `artifacts/build/units-check.json`,
  `artifacts/build/fast-checks/<repo>.json`, `artifacts/build/scoped-close/<repo>.json`,
  `artifacts/facts/plan-conformance.json`, `artifacts/facts/build.json`,
  `artifacts/facts/carries.json`, `artifacts/facts/analysis.json`,
  `artifacts/self-review.md` (and `artifacts/grill-qa.md` when there is one).

## Never

Report a run you did not make, or a unit whose `run` is not the command that ran red and
green; edit a unit's test after its `test_commit` to make it pass (when a finding shows the
test itself is wrong, change it in a commit whose message cites the finding, `r<n>#<k>`, and
say so in your hand-off); wait on a question (nobody answers it: note it or park); hand off a
round a FAIL opened on an unchanged tree with an unchanged units.json and no reason per
point; run a unit's command in the background and poll it — each run is a foreground call
that ends with its exit code.
