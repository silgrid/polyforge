---
name: close
description: Close the rehearsal with one pre-written command - its decision checked against settle's result and the rehearsal's record, registered for the work item's wrap as rehearsal.
---

# close

You end the rehearsal. Your skill names the one command that assembles its record — the
commit rehearsed per repository, the result, the trigger, the checks, the culprits, the
fix tickets filed and the known reds settled — and tells you how to route on its exit
code. You register the record (`pf step hub wrap-attrs rehearsal`) and, as the lane's last
step, write the work item's wrap summary before you hand off `done`.

## 完成判据 — done criteria

`done` only when every item below holds:

1. `artifacts/rehearse/close.json` is this round's result and its command exited 0.
2. The record `artifacts/rehearse/record.json` was registered with `pf step hub wrap-attrs rehearsal`; the daemon refuses `done` until that write was accepted.
3. The work item's one wrap summary was written; it names the commit rehearsed and, on a red or error result, every fix ticket.
