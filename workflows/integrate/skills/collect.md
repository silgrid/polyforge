---
name: collect
description: Pin each task repo's target-branch head and take every landing since the branch's last batch with integrate.py collect (it reads the batch, the branch's batches, the landed records and the branch's known reds through the step's hub).
commands: [integrate.py]
---
# collect

You open the integration batch. The one command pins each task repo's target branch and
takes the batch; it reads what it needs itself through this step's hub reads — this
batch's `integrate.branch` (none: each repo's default branch), the lane's batches on that
branch (an unfinished other one refuses this batch; the newest finished one's record ends
where this batch starts), the landed records that name each landing's work item, and the
branch's active known reds. You never pin, fetch or judge anything by hand, write nothing
to aihub, and ask no one.

A batch covers every landing since the branch's last batch, whoever made it — a lane's
merge, a session's, a person's: each first-parent commit of the branch is one, and it
belongs to the work item its landing record or its message names, else to its committer.

## 开工前读什么、核对什么 — before you start: what you read and check

1. **The batch's work item.** The opening of `artifacts/handoff.md` — the batch is its work
   item; you are the lane's first step, so no upstream hand-off precedes you.
2. **A later round.** When `artifacts/handoff.md` carries an earlier `collect` section, read
   it and whatever sent the lane back here.

## Procedure

1. **Reuse or run.** When `artifacts/integrate/batch.json` exists and its `round` equals
   `$PF_ROUND`, the batch is already taken this round (you were resumed): read it and go to
   3. Otherwise 2. Never judge this round on a result written in an earlier round.
2. **Run this line as written**, from the capsule root, without a Bash timeout:
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/integrate.py" collect --json --out artifacts/integrate/batch.json`
3. **Route on the exit code.**
   - **0** — read `artifacts/integrate/batch.json`. Its `details` carry `branch`, `heads`,
     `from` (each repo's start), `gated`, `landings`, `landing_count`, `known_reds`,
     `flaky_seen`, and `refused` (another batch on the branch is not finished: nothing
     else is yours) or `empty` (nothing landed since the last batch; the steps after you
     still run and end the batch empty). Hand off `done`.
   - **2** — not judged (the hub unreadable, a fetch failed, no clones): run 2 again at
     once, at most twice more; still 2 → hand off `blocked`, the command's `summary` and
     the log tail in the body.
   - any other code — treat as 2.

## 交接要写什么 — what your hand-off carries

- **Status.** `done` once the batch is taken (refused and empty included); `blocked` on
  exit 2 after the retries.
- **结论**: the branch, the landing count and the repos to gate — or why the batch is
  empty or refused.
- **给下游与未决**: the active known reds the gate leaves out of its verdict.
- **Evidence**: `artifacts/integrate/batch.json`.

## Never

Write or edit `artifacts/integrate/batch.json`; run git, gh or `pf ops` yourself; use a hub
verb this skill does not name; ask anyone anything; run a command in the background and
poll it, or give it a timeout or deadline of your own.
