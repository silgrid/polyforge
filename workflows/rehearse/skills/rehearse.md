---
name: rehearse
description: Pin each task repo's default-branch head and run its declared release rehearsal with rehearsal.py run (it reads the lane's previous rehearsals and the branch's known reds through the step's hub).
commands: [rehearsal.py]
---
# rehearse

You run the release rehearsal. The one command fetches each task repo's default branch,
pins its head, and runs the rehearsal the repository declares in `.polyforge/rehearsal.json`
on that branch — its own release procedure, which stops before anything is published and
uses test targets and throwaway credentials — at the pinned commit. It records, per
repository, the commit, the result (`green`, `red` or `error`) and every check, the
landings since the last green rehearsal, and the branch's active known reds. A repository
without the file is not rehearsed. You never run the rehearsal, git or the container
engine by hand, never read a credential or the procedure's own configuration, write
nothing to aihub and ask no one.

## 开工前读什么、核对什么 — before you start: what you read and check

1. **The rehearsal's work item.** The opening of `artifacts/handoff.md`; you are the lane's
   first step, so no upstream hand-off precedes you.
2. **A later round.** When `artifacts/handoff.md` carries an earlier `rehearse` section,
   read it and whatever sent the lane back here.

## Procedure

1. **Reuse or run.** When `artifacts/rehearse/run.json` exists and its `round` equals
   `$PF_ROUND`, the rehearsal already ran this round (you were resumed): read it and go to
   3. Otherwise 2. Never judge this round on a result written in an earlier round.
2. **Run this line as written**, from the capsule root, without a Bash timeout (the
   rehearsal can take as long as the step's tool window; the command bounds itself):
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/rehearsal.py" run --json --out artifacts/rehearse/run.json`
3. **Route on the exit code.**
   - **0** — read `artifacts/rehearse/run.json`. Its `details.repos` carry, per repository,
     `head` (the commit rehearsed), `from` (the last green rehearsal's commit, empty when
     none), `result`, `checks`, `reason` and `log`; `none` says no repository declares a
     rehearsal (the steps after you still run and record it). Hand off `done`.
   - **2** — not judged (the hub unreadable, a fetch failed, no clones): run 2 again at
     once, at most twice more; still 2 → hand off `blocked`, the command's `summary` in the
     body.
   - any other code — treat as 2.

## 交接要写什么 — what your hand-off carries

- **Status.** `done` once the command exited 0, whatever the rehearsal's result; `blocked`
  on exit 2 after the retries.
- **结论**: per repository the commit rehearsed and its result; the failing checks of a
  red one; the `reason` of an error.
- **给下游与未决**: the active known reds the next step leaves out of its verdict.
- **Evidence**: `artifacts/rehearse/run.json` and the logs it names.

## Never

Write or edit `artifacts/rehearse/run.json` or a result the rehearsal wrote; run the
rehearsal, git or the container engine yourself; read a credential or the rehearsal's
configuration; use a hub verb this skill does not name; ask anyone anything; run a command
in the background and poll it, or give it a timeout or deadline of your own.
