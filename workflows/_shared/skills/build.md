---
name: build
description: Build the change test first, record each unit's red-then-green run in artifacts/build/units.json (review replays it red at the test commit, verification runs it green), push the branch after each verified unit, close with the reconcile file, and ask no one - a choice is noted, a person's decision parks the work item.
commands: [fast_checks.py, facts.py, branch_push.py]
---
# build

No daemon records your runs: the record is `artifacts/build/units.json`, and the steps after
you check it — `review` replays each unit's run on the tree of its test commit (`facts.py build --replay`: it must be red there) and `verification` runs it again on the final tree (`verify.py --unit-runs`: it must be green). Your step's text says what to do and when you are done; this
skill says how.

## 开工前读什么、核对什么 — before you start: what you read and check

1. **The ticket's acceptance.** `artifacts/brief.md` (the step's brief line writes it): its acceptance is the judged
   list. None, or an incomplete one (a criterion nothing could check, a bug ticket with no criterion
   on the reported failure, an integration fix ticket naming no red check), is case (d) below.
2. **A round a rewind opened.** When `artifacts/handoff.md` carries an earlier `build` section: read
   the 回退 that sent the lane back, the FAILed step's section and its evidence files, and every
   owner message its headers quote. Keep the plan, `units.json`, `## Coverage` and the reconcile file
   cumulative; every point raised gets an answer in your 回应上一轮. The second rework of this step:
   before any change, check each premise the failed rounds shared with `premises.py run --id <ID>
   --premise "<line>" -- <command>` (`drop` one no longer relied on), then `premises.py record --json
   --out artifacts/rework/premises.json` (the daemon refuses `done` without it); a broken premise with
   no safe way around it is case 4.
3. **Your own earlier work.** `artifacts/plan.md`, `artifacts/build/units.json`, `artifacts/build/change-analysis.json` and `artifacts/self-review.md` as your earlier round left them.

## Procedure

1. **A round a FAIL opened changes the tree — or units.json — or says why not.** Commit what the FAIL
   demands; a defect of a unit's record is fixed by rewriting that unit in `units.json`. Finding
   nothing to change, hand off on the same tree only with, per point, the evidence in 回应上一轮.
2. **Note it, or park — nobody answers a question.** The step header's four cases, read here:
   (a) the code reveals something the ticket did not decide (a dead end, a contradiction): a reading that keeps the ticket's rulings and acceptance is a `pf step note --kind decision`; none is case 4 (a defect you cannot reproduce: the evidence tried and the options);
   (b) the plan diverges from the ticket: a detail of how is a `decision`; behaviour, an interface or a stored format the ticket does not ask for is case 4;
   (c) `confirm_plan: true` with no approved plan in the brief: case 4, right after `artifacts/plan.md`, before the first test, with the acceptance list and the units;
   (d) no acceptance section, or an incomplete one: case 4, right after the plan, with the list you propose.
   Case 4 is `blocked --park question`: the case, your recommended answer and the evidence in the body. The person's message that wakes you ("按你的建议来", "ok but drop AC3", a list) is the decision, whatever its words: fold
   it into `## Acceptance` / `## Non-goals`; never judge against a list only you wrote. A message that calls the work off: hand off `cancel` citing it.
3. **Record each unit** in `artifacts/build/units.json` — a JSON array, one object per unit in commit
   order, cumulative across rounds:

   ```json
   [{"id": "u1", "test_commit": "<full sha>", "impl_commit": "<full sha>",
     "run": {"repo": "<name under repos/>", "cwd": "<directory inside the repo, or .>",
             "argv": ["go", "test", "./internal/x/", "-run", "^TestAnswer$", "-count=1"]},
     "marker": "^--- PASS: TestAnswer "}]
   ```

   `run` is exactly what ran red and green (a pipeline or `&&` chain is `["bash", "-c", "<line>"]`).
   `marker` is a Python regular expression one output line matches only when that test passed — never
   a line the red run also prints, never one a filter matching no test prints (`ok  ` alone is not a
   marker), never one the empty string matches. A unit may self-report `timeout` (a Go duration,
   default 10m). Never amend or otherwise rewrite a commit — no rebase, no reset past it: every commit
   is backed up and pushed, so a fix is a new commit. Each commit message ends with the line
   `$PF_COMMIT_TRAILER` holds (`git commit -m "<subject>" -m "$PF_COMMIT_TRAILER"`): it names the
   model you run on, and the author stays the identity this machine's git configuration gives the
   repository. The push line and the hand-off gate refuse a commit without it; one the push refused is
   not pushed yet — amend its message alone, the one exception, and take its new id. Both commit ids are the full output of `git -C repos/<repo> rev-parse <ref>`, taken right after each commit is made — never hand-copied from a transcript or a log (a `pre_existing_red` unit reports only `impl_commit`, taken the same way).
   A unit whose reproduction test already exists and is red before the change — an integration fix ticket: the test came with the batch, only the fix is this change — is not rewritten: it declares `"pre_existing_red": true` and reports no `test_commit`. Run its targeted command yourself at the head: green — its red evidence is the facts engine's replay on the tree of the change's base, and no manual worktree replay is made. The facts engine replays its run on the tree of that base and takes its red evidence from there; green there means the test was not already red — fix the record or the fix.
   A unit is not recorded until the written check has passed it:
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/fast_checks.py" --check-units artifacts/build/units.json --unit <id> --json --out artifacts/build/units-check.json`
   (verification's own rules; a red names the unit, its marker and the closest output line — fix the
   record and re-check; at the close the same command with no `--unit`). Then, when your step
   names the push line, push the branch: it records each push in `artifacts/build/pushes.jsonl`.
4. **The plan's records.** `## Coverage` is the table review and publish read: `| AC | kind | ref |`,
   kind `test` (ref `<repo>/<test file>: <test name>`), `existing` (the test already pinning it) or
   `doc` (the file and its validator). A round that wrote the plan adds its `## 分析对照` section beside `## Units` and its `## 已定对照`
   (the rulings numbered across the sections in order of appearance; `none — <reason>` for docs-only, or a confirmation of the state as it stands). A round that keeps an inherited plan adds nothing to it.
5. **The change analysis** (`artifacts/build/change-analysis.json`) — its keys are the machine's
   contract, each listed test's `why` and `evidence` are review's to judge:

   ```json
   {"supplement_limit": <the step's cap>, "changed": ["<each behavior, component and interface altered>"],
    "uncovered": {"<repo>": ["<each changed path its --light report leaves covered by no carries:>"]},
    "tests": [{"id": "a1", "repo": "<name>", "file": "<repo-relative file>", "name": "<test name>",
               "cwd": "<dir in the repo>", "argv": ["<the run that shows it passing>"],
               "marker": "<a line only its passing run prints>", "why": "<what of the change it pins>",
               "evidence": "<the selector, route, copy key or name you searched, and where it led>"}],
    "selected": {"<repo>": "<the scoped close's details.selected, verbatim>"}}
   ```

   `uncovered` comes from the engine's own report (`"$PF_PYTHON" "$PF_SHARED_DIR/scripts/verify-scope" --light --json`: `e2e_selection.uncovered_paths`, else its `carries:` diagnostics). Every
   `## Pinned tests` entry is one of `tests` (the gate checks it).
6. **The reconcile file** (`artifacts/build/reconcile.json`):

   ```json
   {"acceptance": [{"ac": "AC1", "check": "<command, test or manual step>", "result": "pass",
                    "changes_behavior": true, "can_fail": ["u1"]}],
    "behavior_changes": [{"what": "", "why": "", "who": "", "goldens": ["<changed golden file>"]}]}
   ```

   `result` is `pass`, or `manual` with a `reason` (a step no machine can run — it does not block the
   landing). `can_fail` names the units whose red replay shows the check fails without the change.
   Nothing observable changed: `"behavior_changes": {"none": "<why>"}`.
7. **A relaxed gate** carries its exception on its own line (or the comment line right above it):
   `pf-relax: <reason>; until=YYYY-MM-DD; by=<approver>; approval=decided:<n>` (the ticket's `## 已定`
   item n) or `approval=note:<id>` (a run note a maintainer agreed to). Without an approval, record the
   question — `pf step note --kind question --title "<the relaxation to approve>" <why>` — and hand off
   `blocked --park approval` naming the same.

## 交接要写什么 — what your hand-off carries

- **Status.** `done` only when your step's done criteria hold; a fast check that turned green through a flaky re-run has its flaky units (with their first-red logs) listed in Status. A real blocker — the machine, not a choice, or a relaxed gate awaiting approval — is `blocked` with `--reason` (`--park env`, a relaxed gate `--park approval`); a decision only a person can take is `blocked --park question`. `cancel` only on the owner's word (`--per-owner`).
- **回应上一轮** (a later round): each point of the FAIL or the owner's words, numbered as there — the
  commit or `units.json` entry that answers it, or the evidence for leaving it.
- **做了什么**: the plan's units, each with its `test_commit`, `impl_commit` and who built it (`main` or
  `subagent`, and why a big plan's unit is `main`); a docs-only ticket: 「文档票，无单元」.
- **关键决定和理由**: every choice you noted (`pf step note`) and why; every owner message you acted on — its `at`, the words
  verbatim and how you read them (`review` checks your reading against the words the daemon quotes in your header); every change to a unit's test after its `test_commit`, with the finding
  that required it (`r<n>#<k>`); the memories you used.
- **验证**: each unit's red and green run (exit codes), the fast checks, `artifacts/self-review.md`.
- **给下游与未决**: an `owner-review:` line when one is declared; what `review` should look at first.
- **Evidence**: `artifacts/plan.md`, `artifacts/build/units.json`, `artifacts/build/change-analysis.json`, `artifacts/build/units-check.json`, `artifacts/build/reconcile.json`, `artifacts/build/fast-checks/<repo>.json`, `artifacts/build/scoped-close/<repo>.json`, `artifacts/build/handoff-facts/<repo>.json`, `artifacts/self-review.md`.

## Never

Report a run you did not make, or a unit whose `run` is not the command that ran red and green; edit a
unit's test after its `test_commit` to make it pass (a test a finding shows wrong changes in a commit
citing the finding, `r<n>#<k>`); relax a gate without its sign-off; wait on a question (note it or park); run a unit's command in the
background and poll it; force-push, or push anything but the push line's branch.
