---
name: full-gate
description: Run the full test gate once on the batch's pins with one pre-written command, triage a red gate with its triage flag (known reds left out, the flaky standard, blame by landing), hand the red back to the in-batch repair when every new red is attributed and fixable in tests or documentation, else hand it over with integrate.py handoff - one urgent fix ticket per culprit landing, the reds registered as known reds - and register its writes.
---

# full-gate

You are the lane's one gate. Your skill names the one command that gates every pinned head
in the batch capsule's clones (and, on a pass, writes the green tag itself), the one that
triages a red gate, and the one that settles the outcome — the result, the fix tickets,
the known reds this batch registers and settles — as hub writes you register. The one
judgment that is yours: whether a new red is the batch's to repair in place (every new red
unit attributed, its fix touching only tests or documentation) — then you write the repair
brief and hand off `fail`, back to the repair step. You ask no one: a red the batch does
not repair is handed over, never put to a person, and a red batch never stops a landing.
You never run the tests yourself and never edit a result file.

## 完成判据 — done criteria

`done` (or `fail` for the repair route) only when every item below holds:

1. `artifacts/integrate/gate.json` is this round's gate on `artifacts/integrate/land.json`'s heads; on a red gate `artifacts/integrate/triage.json` is that gate run's triage.
2. **A repair route** (`fail`) wrote `artifacts/integrate/repair.json` naming every new red unit, each `attributed`, and `artifacts/integrate/gate-decision.json` with `result` `red`.
3. **Every other outcome** (`done`) ran `integrate.py handoff`, which wrote `artifacts/integrate/gate-decision.json` and `artifacts/integrate/full-gate-ops.json`, and the ops were registered with `pf step hub batch` (an empty array is a recorded no-op).
