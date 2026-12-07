---
name: close
description: Check the settle step's decision against its result and assemble the rehearsal's record with rehearsal.py close, and register it for the work item's wrap (pf step hub wrap-attrs rehearsal).
commands: [rehearsal.py]
---
# close

You end the rehearsal. The one command checks the decision against settle's result and
assembles the record: per repository the commit rehearsed (and the one the procedure
built from it), the range start, the result and every check; the result, the trigger
(from the work item's `rehearsal_start`, else manual), the culprits, the fix tickets filed
(from the step call ledger), the checks judged flaky and the known reds settled. You
register it for the wrap; you never write to aihub otherwise, never edit a result file and
ask no one.

## 开工前读什么、核对什么 — before you start: what you read and check

1. **The upstream files.** `artifacts/rehearse/run.json` and
   `artifacts/rehearse/decision.json` exist and parse.
2. **The steps before you.** settle's latest section (the result, the fix tickets) and
   rehearse's (the commits).

## Procedure

1. **Reuse or run.** When `artifacts/rehearse/close.json` exists, its `round` equals
   `$PF_ROUND`, and `artifacts/rehearse/record.json` is beside it, reuse them and go to 3.
   Otherwise 2.
2. **Run this line as written**, from the capsule root:
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/rehearsal.py" close --run artifacts/rehearse/run.json --decision artifacts/rehearse/decision.json --handoff artifacts/rehearse/settle.json --calls runtime-state/step-calls.jsonl --record-out artifacts/rehearse/record.json --json --out artifacts/rehearse/close.json`
3. **Route on the exit code.**
   - **0** — register the record, exactly this line:
     `pf step hub wrap-attrs rehearsal @artifacts/rehearse/record.json`
     (the step declares `wrap_attrs: [rehearsal]`, so `pf step handoff --status done` is
     refused until this line was accepted). Then, as the lane's last step, write the wrap
     summary (the step header's Memory section) — the commit rehearsed, the result, and on
     a red or error result its fix tickets — then hand off `done`.
   - **2** — not judged (an input unreadable, the decision contradicting settle's result):
     run 2 again at once, at most twice more; still 2 → hand off `blocked` with the
     command's `summary`. A decision settle's result contradicts is the settle step's to
     redo: say so in the body.

## 交接要写什么 — what your hand-off carries

- **Status.** `done` on exit 0 after the registration line was accepted; `blocked` on exit
  2 after the retries.
- **结论**: the result and the commit rehearsed per repository.
- **给下游与未决**: on a red or error result, the fix tickets (urgent) and the known reds
  later rehearsals leave out until they settle.
- **Evidence**: `artifacts/rehearse/close.json`, `artifacts/rehearse/record.json`.

## Never

Run git yourself; edit `close.json`, `record.json` or any upstream result; register a
write the command did not write, or any `wrap-attrs` but the line above; use a hub verb
this skill does not name; ask anyone anything; run a command in the background and poll
it, or give it a timeout or deadline of your own.
