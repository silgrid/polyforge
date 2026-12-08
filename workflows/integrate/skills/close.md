---
name: close
description: Check the gate step's decision against the gate files and assemble the batch's record with integrate.py close, and register it for the work item's wrap (pf step hub wrap-attrs integration_batch).
commands: [integrate.py]
---
# close

You end the batch. The one command checks the gate step's decision against the gate's
files and assembles the batch's record — the branch, its start (`from`) and end (`main`,
the next batch's start), its landings, the result, the green tags, the repairs that
landed, the culprits, the fix tickets filed (from the step call ledger), the known reds
settled, the tests judged flaky and every gate command's exit code and log location. You
register the record for the wrap; you never write to aihub otherwise, never tag, never
edit a result file and ask no one.

## 开工前读什么、核对什么 — before you start: what you read and check

1. **The upstream files.** `artifacts/integrate/batch.json` and
   `artifacts/integrate/gate-decision.json` exist and parse; the decision's `result` is
   `green`, `red` or `empty`.
2. **The steps before you.** full-gate's latest section (the result, the culprits, the fix
   tickets) and collect's (the branch and the landings).

## Procedure

1. **Reuse or run.** When `artifacts/integrate/close.json` exists, its `round` equals
   `$PF_ROUND`, and `artifacts/integrate/integration-batch.json` is beside it, reuse them
   and go to 3. Otherwise 2.
2. **Run this one line as written**, from the capsule root, without a Bash timeout (a named
   land, gate, triage, handoff or call-ledger file that does not exist — a step that never
   ran on an empty batch — is taken as absent):
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/integrate.py" close --batch artifacts/integrate/batch.json --land artifacts/integrate/land.json --gate artifacts/integrate/gate.json --triage artifacts/integrate/triage.json --handoff artifacts/integrate/handoff.json --decision artifacts/integrate/gate-decision.json --calls runtime-state/step-calls.jsonl --record-out artifacts/integrate/integration-batch.json --json --out artifacts/integrate/close.json`
3. **Route on the exit code.**
   - **0** — register the record, exactly this line:
     `pf step hub wrap-attrs integration_batch @artifacts/integrate/integration-batch.json`
     (the step declares `wrap_attrs: [integration_batch]`, so `pf step handoff --status
     done` is refused until this line was accepted). Then hand off `done`; your body — a
     red batch names its culprits and fix tickets, a batch whose record carries `fixes`
     the landings its repairs answered — is what the lane's wrap step, after you, sums up.
   - **2** — not judged (an input unreadable, every judged repo passed but one carries no
     tag, the gate decision contradicting the gate files): run 2 again at once, at most
     twice more; still 2 → hand off `blocked` with the command's `summary`. A passed batch
     without its tag, or a decision the gate files contradict, is the full-gate step's to
     redo: say so in the body.

## 交接要写什么 — what your hand-off carries

- **Status.** `done` on exit 0 after the registration line was accepted; `blocked` on exit
  2 after the retries.
- **结论**: the batch's result on its branch and how many landings it covered.
- **做了什么**: the command's `summary`; the green tags; the culprits on a red batch.
- **给下游与未决**: on a red batch, the fix tickets (urgent) and the known reds the next
  batches leave out until they settle.
- **Evidence**: `artifacts/integrate/close.json`, `artifacts/integrate/integration-batch.json`.

## Never

Write a green tag, run git or gh yourself; edit `close.json`, `integration-batch.json` or
any upstream result; register a write the command did not write, or any `wrap-attrs` but
the line above; use a hub verb this skill does not name; ask anyone anything; run a command
in the background and poll it, or give it a timeout or deadline of your own.
