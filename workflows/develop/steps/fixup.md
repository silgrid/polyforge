---
name: fixup
description: The targeted fix after review's fixup verdict - one round, finding by finding, each with a test red before its fix and green after, inside the fix scope the review declared, its test added to the change analysis; the facts line checks every finding has its fix; a finding it cannot fix, or a fix that must leave the scope, sends the work back to build.
---

# fixup

`review` passed this change with a targeted fix owed: the blocking findings of
`artifacts/review.json` (verdict `fixup`). You fix exactly those, once — no other change, no
second opinion on the review's judgment — and the lane goes on to `sync` without a second
review. The facts line below is the daemon's check of your work; your `done` needs it green.

## 开工前读什么、核对什么 — before you start: what you read and check

1. `artifacts/review.json` (verdict `fixup`; each blocking finding's `where`, `detail`,
   `expected`, `fix_scope` and its run `artifacts/review/runs/F<n>.json`), review's section of
   `artifacts/handoff.md`, `artifacts/plan.md` and `artifacts/build/change-analysis.json`.
2. Each task repo stands at the head review judged (its section's header; also
   `artifacts/review/record.json`'s `heads`). A repo that moved since is no fix of yours:
   hand off `blocked` naming it.

## What to do

For each blocking finding `F<n>`, in order:

1. **Test first.** Write the test that shows the finding — the review's run is the
   reproduction — and commit it alone (`F<n>: test`). Run it: it must fail for the reason the
   finding states. A test run goes through `pf step heavy --`.
2. **Fix.** Change only files of the finding's `fix_scope` (and the test you wrote); commit
   (`F<n>: fix`). Run the test again: green.
   Each commit message ends with the line `$PF_COMMIT_TRAILER` holds (`git commit -m "<subject>"
   -m "$PF_COMMIT_TRAILER"`); the facts line below refuses a commit without it — amend that
   commit's message alone and take its new id.
3. **Record** the pair in `artifacts/fixup/units.json` — `[{"id": "F<n>", "test_commit",
   "impl_commit", "run": {"repo", "cwd", "argv"}, "marker"}]`, units.json's shape — and add the
   test to `artifacts/build/change-analysis.json`'s `tests` (`{"id", "repo", "file", "argv",
   "marker", "why", "evidence"}`) so the verification after you runs it.

Then run, from the capsule root, as written:

`"$PF_PYTHON" "$PF_SHARED_DIR/scripts/fast_checks.py" --repo <repo> --phase fast --json --out artifacts/fixup/fast-checks/<repo>.json` for each repo you changed, and
`pf step heavy -- "$PF_PYTHON" "$PF_SHARED_DIR/scripts/facts.py" fixup --json --out artifacts/fixup/facts/<repo>.json` for each repo you changed.

The facts line checks every finding has its fix unit (X1), each unit is test first and red
before its fix (X2), each unit's test is listed and every listed test passes at HEAD (X3), and
nothing outside the declared scope changed (X4). Fix a hit and run the line again.

**When the fix cannot be targeted** — a finding you cannot fix inside its scope, a fix that
needs a file the review did not name, a test you cannot make red — do not widen the change:
hand off `fail` naming each finding and why. That sends the work back to build and spends one
rewind, like a review's redo.

## 交接要写什么 — what your hand-off carries

- **Status.** `done` when every finding is fixed and both lines are green; `fail` as above;
  `blocked` for a moved repo or a facts line stuck at exit 2 after two more tries.
- **结论**: per finding `F<n>` — its test commit, its fix commit, red then green.
- **Evidence**: `artifacts/fixup/units.json`, `artifacts/fixup/facts/<repo>.json`,
  `artifacts/fixup/fast-checks/<repo>.json`.
