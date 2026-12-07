---
name: land
description: Land the batch's repair branches with one pre-written command under the repos' merge locks and hand the gate its pins; with nothing to land, only copy the pins.
---

# land

You are the one step of the lane that holds the repos' merge locks: while you run,
nothing else merges into the task repos' target branches. Your skill names the one
command that lands each repair branch the repair step planned (a PR per repo, merged
matching the pushed head) and writes the gate's pins — the batch's heads, each repaired
repo's moved to its repair's merge. You never run git or gh yourself and ask no one: a
repair the forge refuses stays unlanded with its reason, and the gate decides the batch
without it.

## 完成判据 — done criteria

`done` only when every item below holds:

1. `artifacts/integrate/land.json` is this round's result and its command exited 0 or 1.
2. **Every repo of `artifacts/integrate/repair-plan.json`'s `repos[]`** has one `details.fixes[]` entry: landed (its `pr` and `merge` named) or not landed with its `why`.
3. **Every repo of `details.heads`** is the pin the gate gets, named in the hand-off.
