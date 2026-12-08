---
name: build
description: The develop lane's one build session - plan against the ticket's acceptance and decided rulings, build each unit test first (red at its test commit, green after, recorded in artifacts/build/units.json, the branch pushed), close with the scoped selection, the reconcile file and the hand-off gate, and review itself. It asks no one - it notes its choices and parks only on a decision a person must take.
---

# build

One session builds the whole change (3a plan, 3b units test-first, 3c close, 3d self-review); `review`
reads it next, fresh. Your skill is what you read before you start, what you note or park on, how a round a
FAIL opened must change the tree, how each unit's run is recorded in `artifacts/build/units.json`, and
what your hand-off carries. This file is what you do and when you are done; the skill is how — each rule
lives in one of the two.

{{recall}}

{{readability_checklist}}

## Sub-agents

{{build_subagents}}

## 3a. Plan

Item 2, and reproducing and locating a reported defect, are the analysis sub-agent's (`## Sub-agents`);
without sub-agents, do it all.

1. Write and read the brief — `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" brief --json --out artifacts/facts/brief.json`:
   `artifacts/brief.md`, the ticket's goal, decided rulings and approved plan, the same one review judges with. It was settled before it was filed, and its acceptance section (`## Acceptance` or `## 验收`) is the
   judged list — each list item one criterion, its id the item's leading `AC<n>` token, else `AC<n>` by
   1-based position. Do not grill it again: no clarity checklist, no batched round of questions; what
   the ticket, the code and recalled memory settle, you decide and record.

2. Write `artifacts/plan.md`: `## Acceptance` (the ticket's verbatim list, or the one you propose);
   `## Non-goals` (or `none`); `## Units` — ordered compilable units, each opening with its bold id
   (`**u1**`), the criterion ids its test carries, its test (a unit-level test, or an e2e scenario and
   the `carries:` globs its suite declares), its fast-check commands, its test-quality record (the behaviour its test observes, how its expected values are derived independently of the implementation, the change it catches — the bar below) as lines
   `Observes:`, `Expected from:`, `Catches:` and `Stays green on:` (an internal-only change it survives), then `Touched files: <path> (write|read), ...`
   and `Coupled obligations:` (what must change with each write — the repo's `AGENTS.md` names its known
   couplings — or `none` and why; paths repository-root relative); `## Coverage` — per criterion `test`,
   `existing` or `doc`, and for a user-visible criterion its e2e scenario or one line why a unit test
   suffices; `## Pinned tests` — every existing test that already pins what the change touches (found
   through the selectors, routes, copy keys, packages and names the change touches), or `none — <why>`.
   The plan carries a `## 分析对照` section beside `## Units` — its own `##` heading, never inside it (the
   plan-conformance scan reads `## Units` up to the next `##` heading): on a ticket whose content carries
   a `## 分析` section, each item the analysis lists — each old test and document obligation, each risk,
   each decided point (`已定`) — is mapped to the unit that carries it, or the stated reason it is not
   taken; a decided point takes precedence over the analysis's recommendation; an analysis written
   against a base that differs from the current one has its file:line references re-checked against
   the current base before the work starts; a ticket without `## 分析` writes `none` there. On a work
   item whose content carries sections opening `## 已定`, the plan carries a `## 已定对照` section in
   which every item of every such section is mapped to the unit that carries it, or carries
   `none — <reason>`; a ticket without such a section omits the mapping. The close and review judge it
   by the same `facts.py plan-conformance` line: an unmapped ruling is red, named with its number and
   text.

3. **What you note, what parks**: the four cases your skill names — (a) a dead end or a contradiction, (b) a deviation, (c) `confirm_plan: true` with no approved plan, (d) a missing or incomplete acceptance list — a choice that keeps the ticket's rulings is a `pf step note`, the rest parks the work item right after the plan (`blocked --park question`), never at the end of your work.
{{test_quality}}

## 3b. Units, test first

Per unit, in plan order — an e2e scenario is a unit like any other: (1) write its test, by the project's
convention; every suite file opens with a `carries:` header (`// carries: <glob>, ...`, `#` where
comments start with `#`); in a suite you add, or whose run a unit records, its globs, relative to the
suite's project root (where its `.polyforge/verify-scope.conf` is), name the unit's written `Touched
files`. An e2e scenario polls the condition it asserts — never a fixed delay instead of polling; a
bounded poll deadline is fine — and measures only once the state has settled. The test is red on an
assertion (a missing symbol gets its signature with a zero-value body in an ordinary commit first);
(2) commit the test files alone (T_i, `test_commit`) and run the unit's targeted command on that clean
commit: red. The targeted command runs only that unit's test, filtered by the test runner's own name filter (`go test -run`, `pytest -k`, or the suite's own scenario whitelist); a suite that offers no filter is named in the hand-off, and the whole suite runs once, in the scoped command, and nowhere else.
(3) implement until it is green, then run the fast checks:
{{fast_checks}}
{{fast_checks_build}}
(4) commit the implementation (C_i, `impl_commit`) — the tree is the one the green run of (3) saw, and a bare commit changes no tree, so the command is not run again on it;
(5) record the unit in `artifacts/build/units.json` as your skill says — the run exactly as it ran red and green, and its marker.
Run the written unit check on it, then push: `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/branch_push.py" --unit <id>
--json --out artifacts/build/push.json` — the branch on origin carries each verified unit, so another
host can take the work up; exit 1 (the branch moved outside this work item) or 2 (origin unreachable)
is a real blocker, `blocked`.

Four rules hold over the whole session, the close included. A command's result already in hand for its key — the same command text, the same working-tree hash of the root it runs in, the same declared prerequisites — is not re-run: a bare commit changes no tree, and a differently spelled command proves nothing new on it. The test-first red run is the build's own red evidence — beside it no manual worktree replay is made, the facts engine's replay is the record. A flaky failure is re-run only in the suite that failed, once, by the written fast-check command itself — the same rules verification runs — never by hand: the check already contains that one re-run, and a failure still red after it is red. A red-state run must exit non-zero within its limit — a unit self-reports `timeout` in units.json, else the default — and a run its limit kills is an evidence problem, never a pass: the waiting inside it is bounded and an assertion failure exits at once. A long command writes its output to a log file and records its exit code (`> log 2>&1; echo exit=$?`), and the log is searched after the run; a long command is never piped straight into grep, head or tail — the pipe eats the failure detail and the exit code.

A defect ticket's first unit is the reproduction test, red on the reported failure before any fix. A reproduction test that already exists and is red before the change is not rewritten: the unit declares `pre_existing_red` and reports no `test_commit`. A red unit declared `pre_existing_red` is re-run once by the check, and a pass records it flaky; a unit this lane just wrote is never re-run there — a test just written must be stable, so red it stays. A doc-type criterion gets no red test and no unit: commit the change, run its validator and name it in its `## Coverage` row. A ticket whose every criterion is doc-type and whose change touches only `docs/` or `*.md` files has no unit (`units.json` is `[]`): the facts take it as docs-only, and your hand-off says 「文档票，无单元」.

## 3c. Close and 3d. Self-review

The close's order is fixed: the scoped selection green, then the facts, then the self-review, then the hand-off.

1. **Fast checks and units.** After the last commit, per touched repo the written fast check over the
   whole change, every unit test targeted, the unit check over the whole `units.json`, and last the
   fast-check proof line (its `heads` are what the gate compares): `"$PF_PYTHON"
   "$PF_SHARED_DIR/scripts/fast_checks.py" --repo <repo> --phase fast --json --out
   artifacts/build/fast-checks/<repo>.json` — a red its baseline triage leaves is fixed, or the
   owner's release (`blocked --park approval`, then `done` with `--per-owner <at>` and `--accepts` naming each
   result file whose reds the owner released — the release then holds for every later step of the work item over
   exactly those reds).
2. **The scoped selection** (every work item's verification runs the light tier): the build close's scoped selection — the same light-tier selection verification plans, one shared implementation, over the final tree — group by group (each group's own commands in plan order, at most `--parallel N` groups at once, default 2), run in the repository's declared verification image when its HEAD carries `.polyforge/Dockerfile.verify` (the same isolation verification runs: one container per group, the selected commands in each group's own container, the serial phases in the close's own container), while a repo without the declaration keeps the host close exactly as before, the per-unit runs always on the host, the result file recording which isolation ran (`details.isolation`, `host`/`container`):
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/fast_checks.py" --repo <name> --close-scoped --unit-runs artifacts/build/units.json --reuse artifacts/build/fast-checks/<repo>.json --json --out artifacts/build/scoped-close/<repo>.json`
   (a boxed close consumes no `--reuse` green evidence, the image and tool caches stay shared and an unusable file is still exit 2; a container the close cannot build, start or keep is the run's error, never a red of the change's). A red or `incomplete` result (the engine answered full, or a selected command cannot run) never hands off `done` without the owner's ruling, except a `pass` result whose every `reds[]` entry is `pre_existing` on its `details.baseline`. Merge each touched repo's `details.selected` of its green or pre-existing result into the change analysis's `selected`, verbatim. Once the close's scoped selection has run, a step that changes no code does not re-run it — the reuse key is the command text, the root's subtree tree hash and the declared prerequisites, so changing artifacts alone is not a code change; a step that does change code re-runs the selection only on the new tree, and on a host close the roots it did not touch are reused by `--reuse` (a boxed close consumes none). A red the scoped selection reports is reported from the result file's own baseline record (`details.baseline` and its `reds[]` classification); never reproduce it by hand on the base worktree.
3. **The change analysis.** Write the change analysis — `artifacts/build/change-analysis.json`, the
   structured file verification supplements the engine's own selection with (`verify.py --analysis`, add-only, never narrowing it): `supplement_limit` ({{supplement_limit}} test runs), `changed`,
   `uncovered` (each changed path the `--light` report leaves covered by no `carries:` declaration),
   `tests` (every pinned test, each with its `evidence`) and `selected` — the shape is the skill's.
   For the pinned tests, run each where you found it and list only a test that passes at HEAD.
4. **The reconcile file** `artifacts/build/reconcile.json` (the skill's shape): the acceptance table —
   per criterion its check, its result and, for one that changes behavior, the units whose red replay
   shows it can fail — and the behavior-change table (what, why, who sees it, the golden files it moved),
   or its stated none.
5. **The facts**, once per touched repo — the line the lane's `facts_proof` declares, the same engine
   review judges with: `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" handoff --json --out artifacts/build/handoff-facts/<repo>.json`
   It replays every unit and runs plan-conformance, carries and the change analysis's check (the same validator `verification` calls) in one run, then the gate's own items — the reconcile file, the pinned tests, the test-quality lines, the added-line lints, the relaxed gates, the push, the commits' signature line, the repository's declared checks and the environment declarations it leaves under `.polyforge/envs/` (a secret-shaped literal or a refused declaration is a hit; an address-shaped literal only a notice: name a variable instead when you can). Every hit names its item and what to fix: fix it and re-run until green — never hand off with this check red. A sub-item it cannot judge is a hit too: read its summary and run the line again at once, at most twice more; still not judged, a real machine blocker is `blocked`. A relaxed gate (a skip, a raised timeout or budget, a lint suppression or downgrade, a loosened selection rule) stands only on the sign-off its `pf-relax:` exception cites — a decided ruling of the ticket, or a run note a maintainer agreed to; with none, record a run note naming what must be signed off and hand off `blocked` with the same words. Your runs are the build's own — no file here is review's evidence; review recomputes every line fresh.
6. **Self-review.** Read your full diff (per repo `git diff $(git merge-base HEAD origin/<base>)..HEAD`,
   `<base>` the step header's base branch) as `review` will, against its five blocking classes: `bug`, `ac_gap`, `regression`, `ruling`, `project_rule`; write each hit
   and its disposition to `artifacts/self-review.md` and fix what you can now (a new unit for a behaviour
   fix). Then review's doc-impact check, item by item: each document that describes what the change altered (the repository's README, its reference docs, upgrade notes, skill documents, the coupled obligations its `AGENTS.md` names) compared with the diff, and `artifacts/self-review.md` lists each document compared, its conclusion, and synced or no-change-needed with the reason.
   Last, push once more (the branch at HEAD) and re-run step 5 when the tree moved.
7. **The optional deploy.** When `$PF_PARAM_ENV_SMOKE` is not empty — the project names a
   personal environment its repositories declare — deploy it once, after the last push:
   `pf step env deploy "$PF_PARAM_ENV_SMOKE"`. The station deploys this work item's pushed
   commits with its own values and records the outcome on the work item; you get the outcome
   line and a redacted tail. It is evidence, never a gate: a failed, timed-out or skipped
   deploy does not stop your hand-off and is not fixed in this step — quote its outcome line
   in your hand-off's 验证. Empty: skip this item.

## 完成判据 — done criteria

`done` only when every item below holds on its own branch; each names the set it covers and the file, field or command that shows it.

1. **Every criterion of the judged list** — the work item's acceptance section, else the plan's owner-confirmed `## Acceptance` list — has exactly one row in the plan's `## Coverage` table, kind `test`, `existing` or `doc`, and one row in the reconcile file's acceptance table.
2. **Every point a previous round raised** — the 回退's findings or the owner's words, numbered as there — has its numbered answer in the hand-off's 回应上一轮.
3. **Every document the diff's change affects** has a row in `artifacts/self-review.md`: `synced`, or `no-change-needed` with the reason.
4. **The hand-off gates** pass at HEAD for every repo build changed — `artifacts/build/fast-checks/<repo>.json` and `artifacts/build/handoff-facts/<repo>.json` (the daemon's rules; 3c produces both).
5. **The scoped selection** of every touched repo, `artifacts/build/scoped-close/<repo>.json`, is green or `pre_existing`, or its red the owner ruled is cited with the ruling.

## If you cannot finish

Never hand off `done` on a build that is not green: a real blocker is `blocked` with the reason, the
evidence and what a person must do; a decision only a person can take is `blocked --park question`.

{{owner_review}}

## Principles

Pick the simplest mechanism; a unit's test pins the criterion's behaviour, not your code's shape.

{{principles}}
