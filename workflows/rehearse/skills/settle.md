---
name: settle
description: Hand the rehearsal's red over with rehearsal.py handoff - active known reds left out, one isolated re-run at the head, blame by bisecting the landings with the declared re-run - as urgent fix tickets carrying their checks as known reds, settle the known reds the run judged, and register the writes with pf step hub batch.
commands: [rehearsal.py]
---
# settle

You settle the rehearsal. The one command reads the run and decides:

- **green** — every check passed (or a failing check passed when re-run once alone at the
  head and was never judged flaky before: it is recorded flaky);
- **red** — a check failed that is not an active known red of the rehearsal source; it is
  blamed on a landing by bisecting the landings since the last green rehearsal with the
  repository's declared re-run, and one urgent fix ticket is filed per culprit landing
  (relation `fixes` to the culprit's work item, `claim_for` its reporter); a red the range
  start already had, or with no start, is one ticket of category `pre_existing`;
- **error** — the rehearsal could not judge its commit: one ticket of category
  `env_or_flaky`;
- **none** — nothing was rehearsed.

Every ticket carries its checks as attrs `known_red` (source `l3`), so later rehearsals
leave them out of their verdict and a release waits on them. The command also settles the
active known reds the run judged: `fixed` when every check passed, `not_fixed` when the
fix ticket landed in the range and a check is still red (a new fix ticket carries it to
the same person). A red rehearsal is handed over and never stops a landing.

## 开工前读什么、核对什么 — before you start: what you read and check

1. **The upstream file.** `artifacts/rehearse/run.json` exists, parses and is this
   round's.
2. **The step before you.** rehearse's latest section: the commits and results.

## Procedure

1. **Reuse or run.** When `artifacts/rehearse/settle.json` exists, its `round` equals
   `$PF_ROUND` and it exited 0, go to 3 with its files. Otherwise 2.
2. **Run this line as written**, from the capsule root, without a Bash timeout:
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/rehearsal.py" handoff --run artifacts/rehearse/run.json --ops-out artifacts/rehearse/settle-ops.json --decision-out artifacts/rehearse/decision.json --json --out artifacts/rehearse/settle.json`
   Route on its exit code:
   - **3** — the re-runs left do not fit this tool window: the answers so far are kept
     (`artifacts/rehearse/reruns.json`). Run the same line again at once; repeat while it
     answers 3, at most 30 times, then hand off `blocked` with its `summary`.
   - **0** — go to 3.
   - **2** — not judged: run it again at most twice more, then hand off `blocked` with its
     `summary`.
3. **Register the writes**, exactly this line:
   `pf step hub batch @artifacts/rehearse/settle-ops.json` — then hand off `done`.

## 交接要写什么 — what your hand-off carries

- **Status.** `done` once the command exited 0 and its writes were registered; `blocked`
  on exit 2 after the retries, or 3 past its repeats.
- **结论**: the result, at which commits.
- **做了什么**: each red check with its culprit landing (or its category), the fix tickets,
  the checks judged flaky, the known reds fixed, not fixed and still failing.
- **Evidence**: `artifacts/rehearse/settle.json`, `artifacts/rehearse/decision.json`,
  `artifacts/rehearse/settle-ops.json`, `artifacts/rehearse/reruns.json` when it exists.

## Never

Re-run a check, run git or the container engine yourself; edit `run.json`, `settle.json`,
`decision.json`, `settle-ops.json` or `reruns.json`; file a fix ticket or write a known red
by hand; revert anything; use a hub verb this skill does not name; ask anyone anything;
run a command in the background and poll it, or give it a timeout or deadline of your own.
