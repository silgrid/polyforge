---
name: full-gate
description: Gate the batch's pins with the gate script (a pass writes the green tag), triage a red gate with its --triage, hand a red back to the in-batch repair when every new red is attributed and fixable in tests or documentation, else settle the outcome with integrate.py handoff - one urgent fix ticket per culprit landing, the reds registered as known reds, the known reds this batch settles - and register its writes.
commands: [gate.py, integrate.py]
---
# full-gate

You are the lane's one gate. One script gates every pinned head in the batch capsule's
clones, every command inside each repo's verification container (and, on a pass, writes
the green tag itself); the same script with `--triage` triages a red gate — the branch's
active known reds left out, every other failing unit re-run against the flaky standard,
the baseline, attribution to the batch's landings, bisection. `integrate.py handoff` turns
the outcome into the batch's result and its hub writes. Your one judgment is whether the
batch repairs a new red in place. You ask no one: a red the batch does not repair is
handed over as fix tickets, and a red batch never stops a landing. You never run the tests
yourself, never edit a result file, and never write to aihub but through the registration
below.

## 开工前读什么、核对什么 — before you start: what you read and check

1. **land's hand-off.** `artifacts/integrate/land.json` parses as land.py's result (its
   `heads` are the pins, its `details.gated` the repos to judge, its `details.fixes` the
   repairs and whether each landed).
2. **The batch.** `artifacts/integrate/batch.json` (`details.landings`, `known_reds`,
   `flaky_seen`).
3. **An earlier round of this gate.** When `artifacts/handoff.md` carries an earlier
   `full-gate` section, read it: what was red and whether the repair route was taken. An
   earlier round's `artifacts/integrate/repair.json` is not this round's: rewrite it when
   this round's red is one the batch can repair (below), and never take the repair route
   over an `artifacts/integrate/repair-refused.json`: the hand-back always answers an
   earlier run's brief — the repair found those units out of the tests-or-documentation
   scope, so this round hands the red over and writes no new brief.

## Procedure

1. **Nothing gated:** when `details.gated` of `land.json` is empty, run no gate: go to 4.
2. **Reuse or run:** when `artifacts/integrate/gate.json` exists, its `round` equals
   `$PF_ROUND` and its `heads` equal `land.json`'s `heads`, the gate already ran on these
   pins this round — read it and continue at 3 with its exit code (`exit_code`); the same
   for `artifacts/integrate/triage.json` at the triage. A result from an earlier round, or
   on other heads, is not this round's. Otherwise run this line as written, from the
   capsule root, without a Bash timeout (it takes the full tool window; `--mark-green`
   writes the green tag itself when every repo passes):
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/gate.py" --isolation container --keep-going --capsule . --pins artifacts/integrate/land.json --mark-green --summary "integration batch $PF_WI_ID" --json --out artifacts/integrate/gate.json`
   (`--help` is the script's full reference). With the step's `e2e_env` parameter set, the
   same line, once every repo passed and before any tag, has the station deploy the pins to
   that shared environment and run its e2e (`details.e2e`): a red e2e is the gate's exit 1,
   a skip or a held environment its exit 2 — you never deploy or run it yourself. A repo that declares parallel groups in its
   `.polyforge/verify-scope.conf` runs them side by side, each group in plan order in its
   own container: the progress lines of two groups interleave, so read a command's start
   and its PASS/FAIL by its `[i/n]` prefix, never by adjacency; the result and the summary
   stay in plan order.
3. **Route on the gate's exit code:**
   - **0** — every repo passed: go to 4.
   - **1** — a repo's gate failed: run the triage, this one line as written:
     `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/gate.py" --isolation container --triage --keep-going --capsule . --pins artifacts/integrate/land.json --gate artifacts/integrate/gate.json --batch artifacts/integrate/batch.json --mark-green --summary "integration batch $PF_WI_ID" --json --out artifacts/integrate/triage.json`
     then route on the triage's exit code:
     - **0** — every failure was flaky and the gate passed again (`details.regate`): go to 4.
     - **3** — the gate passed again but a tag was not written: as the gate's 3.
     - **2** — the triage could not run: run its line again, at most twice more; then
       hand off `blocked`.
     - **1** — read `details.units`: each has `class` — `known_red` (an active known red,
       left out), `flaky` (passed its isolated re-runs and its parallel control),
       `pre_existing` (red at the batch's start too), `attributed` (`item` the landing it
       is blamed on, `commit` that landing's commit, `why`, `log`, `excerpt`) or
       `unattributed` (a red e2e is one such unit, `command` `e2e`: never the batch's to
       repair in place). With `details.new_red` false every red left is a known red: go to 4.
       Otherwise **the batch repairs in place when it can**: every unit that is neither
       `known_red` nor `flaky` is `attributed`, and the fix of every one touches only
       tests or documentation — a stale expectation, a test the landed change outgrew; you
       judge from each unit's `log` and `excerpt` and the file it names, and a fix that
       must change product behaviour, configuration or a generated file is not the
       batch's to make, nor is a red the dependency audit raised — UNLESS any of these
       holds, and then it is not the batch's either: the frozen step modes
       (`runtime-state/step-modes.json`) name `merge` `human` (a project whose PRs await a
       person merges none by machine); `land.json`'s `details.fixes` names a repair that
       did not land (its `why`); `artifacts/integrate/repair-refused.json` exists (3 above);
       the command refuses the `fail` because the rewind budget is spent.
       On the repair route write the brief `artifacts/integrate/repair.json`:
       `{"round": <$PF_ROUND, a number>, "heads": {"<repo>": "<sha>"}, "units": [{"repo", "unit", "item", "file", "log", "excerpt", "rerun"}]}`
       (the pins you judged, per new red unit its landing and its own `rerun` command off
       the triage), write `artifacts/integrate/gate-decision.json` as
       `{"round": <$PF_ROUND>, "result": "red"}`, and hand off `--status fail` — charged:
       the lane's one `max_rewinds` budget bounds the rounds. The repair step fixes the
       units on one branch per repo off the pins, its review judges the branch, the land
       step lands it under the merge lock, and your next run gates the pins that landing
       wrote. Otherwise go to 4.
   - **2** — not judged (the container engine, the image, a gated repo without
     `.polyforge/Dockerfile.verify` and no prepared image, a fetch or checkout, the
     deadline) — unless the command's `summary` carries `pf-verify-image-missing`: the
     image the step's `image` parameter names is not present on this machine and is never
     pulled — hand off `blocked` at once, no retry (a person prepares the image or clears
     the parameter; the summary names the image) — or carries
     `pf-audit-param-invalid`: the `audit` parameter's value is neither `on` nor `off` —
     hand off `blocked` at once, no retry (the owner fixes
     `steps.<project>.full-gate.params.audit` or the override; the summary names the
     value). Otherwise: run the
     gate line again at once, at most twice more; still 2 → hand off `blocked`,
     the command's `summary` and the last gate log's tail (`logs`) in the body. An environment
     problem is fixed on the machine; `pf answer` gates the same pins again.
   - **3** — every repo passed but a green tag was not written (`details.repos.<repo>
     .tag_error`): hand off `blocked`, naming the repo and the error; the next run of this
     step gates again (the gate finds the tag or writes it).
4. **Settle the outcome** — run this line as written, from the capsule root (`--gate` and
   `--triage` name files that may not exist: no gate ran, or the gate passed):
   `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/integrate.py" handoff --batch artifacts/integrate/batch.json --land artifacts/integrate/land.json --gate artifacts/integrate/gate.json --triage artifacts/integrate/triage.json --ops-out artifacts/integrate/full-gate-ops.json --decision-out artifacts/integrate/gate-decision.json --json --out artifacts/integrate/handoff.json`
   It decides the result — `green`, `red` (`new_red` false when nothing failed but active
   known reds) or `empty` — writes `gate-decision.json`, and writes the hub writes:
   per culprit landing one urgent fix ticket (relation `fixes` to the culprit's work item,
   `claim_for` its reporter, an acceptance naming every red test's re-run), one for the
   reds no landing is blamed for (unattributed: category `env_or_flaky`; pre-existing:
   `pre_existing`), each carrying the reds as its `known_red`; and the known reds this run
   settles — `fixed` when every test passed, `not_fixed` when its fix landed in this batch
   and a test is still red (a new fix ticket carries it to the same person). Route on its
   exit code: **0** — register it, exactly this line:
   `pf step hub batch @artifacts/integrate/full-gate-ops.json` — then hand off `done`;
   **2** — not judged: run it again at most twice more, then hand off `blocked`.

A `blocked` hand-off (exit 2 or 3) writes no decision: the gate decided nothing, and the
next run of this step decides. You never write `gate-decision.json` by hand but on the
repair route (`result` `red`).

## 交接要写什么 — what your hand-off carries

- **Status.** `done` once `handoff` ran and its writes were registered; `fail` on the
  repair route (charged); `blocked` on exit 2 or 3. This gate is not waivable.
- **回应上一轮** (a later round): the earlier round's red and what the repair changed.
- **结论**: the result, at which heads.
- **做了什么**: what was gated at which heads; each red unit with its class; the culprits
  and the fix tickets `handoff` filed; the known reds fixed, not fixed, still failing.
- **关键决定和理由**: why the batch did or did not repair in place.
- **Evidence**: `artifacts/integrate/gate.json`, `artifacts/integrate/triage.json` (when it
  ran), `artifacts/integrate/gate-decision.json`, `artifacts/integrate/handoff.json`,
  `artifacts/integrate/full-gate-ops.json`.

## Never

Run the tests or the container engine yourself; edit `gate.json`, `triage.json`,
`land.json`, `batch.json`, `handoff.json` or `full-gate-ops.json`; file a fix ticket or
write a known red by hand; revert anything; write the green tag by hand; use a hub verb
this skill does not name; ask anyone anything; run a command in the background and poll
it, or give it a timeout or deadline of your own.
