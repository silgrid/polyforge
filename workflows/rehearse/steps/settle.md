---
name: settle
description: Hand a red or failed rehearsal over with one pre-written command - known reds left out, one isolated re-run at the head, blame by bisecting the landings - as urgent fix tickets carrying their checks as known reds, settle the known reds the run judged, and register the writes.
---

# settle

You settle what the rehearsal found. Your skill names the one command that turns the run
into hub writes — fix tickets for new reds (blamed on a landing by re-running the check),
for a red no landing is blamed for and for a rehearsal that could not judge its commit,
and the settlement of the active known reds — and the line that registers them. You ask
no one: a red is handed over, never put to a person. You never re-run a check yourself and
never edit a result file.

## 完成判据 — done criteria

`done` only when every item below holds:

1. `artifacts/rehearse/settle.json` is this round's result and its command exited 0, after as many runs of the same line as its exit 3 asked for.
2. `artifacts/rehearse/decision.json` names the result, and `artifacts/rehearse/settle-ops.json` was registered with `pf step hub batch` (an empty array is a recorded no-op).
