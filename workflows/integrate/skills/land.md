---
name: land
description: Land the batch's repair branches with land.py under the repos' merge locks and write the gate's pins; with nothing to land, only copy the pins.
commands: [land.py]
---
# land

You hold the repos' merge locks: while you run, nothing else merges into the task repos'
target branches. The one command lands each repair branch the repair step planned — its
branch pushed, one PR opened and merged onto the repo's target branch matching the pushed
head, each merge preceded by `pf step lock-check` — and writes the gate's pins: the
batch's heads, each repaired repo's moved to its repair's merge. Without a repair plan it
only copies the pins. You never run git or gh yourself and ask no one.

## 开工前读什么、核对什么 — before you start: what you read and check

1. **The batch.** `artifacts/integrate/batch.json` parses as collect's result.
2. **The repair plan.** `artifacts/integrate/repair-plan.json` when the repair wrote one this
   round (its `brief_round` equals `artifacts/integrate/repair.json`'s `round`), else none.
   A plan answering an older brief is history: pass none.

## Procedure

1. **Run this line as written**, from the capsule root, without a Bash timeout — with
   `--repair artifacts/integrate/repair-plan.json` only when 2 above found this round's
   plan:
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/land.py" --batch artifacts/integrate/batch.json [--repair artifacts/integrate/repair-plan.json] --json --out artifacts/integrate/land.json`
2. **Route on the exit code.**
   - **0** — every planned repair landed (or there was none): hand off `done`, naming the
     pins (`heads`).
   - **1** — a repair did not land (the forge refused its PR or its merge; `details.fixes[].why`
     names it): hand off `done` all the same — the pins stay at the batch's heads for that
     repo, and the gate, seeing a repair that did not land, hands the red over instead of
     repairing again.
   - **2** — not judged (an unreadable input, a missing clone, git or gh unreachable, the
     deadline): run it again at once, at most twice more; still 2 → hand off `blocked` with
     the command's `summary`.

## 交接要写什么 — what your hand-off carries

- **Status.** `done` on exit 0 or 1; `blocked` on exit 2 after the retries.
- **结论**: the pins the gate gets; each repair landed or not, and why not.
- **Evidence**: `artifacts/integrate/land.json`, `artifacts/integrate/land-plan.json`.

## Never

Run git or gh yourself; land a branch the repair plan does not name; edit `land.json`,
`land-plan.json` or another step's file; ask anyone anything; run a command in the
background and poll it, or give it a timeout or deadline of your own.
