---
name: close
description: Close the batch with one pre-written command - its result checked against the gate files and the batch's record, registered for the work item's wrap as integration_batch.
---

# close

You end the batch. Your skill names the one command that checks the gate step's decision
against the gate files and assembles the batch's record — the branch, its range, its
landings, the result, the culprits, the fix tickets filed and the known reds settled —
and tells you how to route on its exit code. You register the record (`pf step hub
wrap-attrs integration_batch`) and, as the lane's last step, write the work item's wrap
summary before you hand off `done`. You never tag and never edit a result file.

## 完成判据 — done criteria

`done` only when every item below holds:

1. `artifacts/integrate/close.json` is this round's result and its command exited 0.
2. The batch's record `artifacts/integrate/integration-batch.json` was registered with `pf step hub wrap-attrs integration_batch`; the daemon refuses `done` until that write was accepted.
3. The work item's one wrap summary was written; on a red batch it names every culprit and fix ticket.
