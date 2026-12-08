# integrate — the integration lane

The second of three lanes: develop builds, reviews, light-verifies, publishes and merges
each work item into its target branch at the end of its own run; a session or a person may
land on the branch too. This lane gates the branch over everything that landed since its
last batch and marks the releasable commit; the release lane ships the newest marked
commit of the default branch. The `steps` array of its `workflow.yaml` is the only
execution order.

```
collect --> repair* --> review* --> land --> full-gate --> close
 (range)              (gate→repair) (merge lock) (heavy)   (record)
                                       ^            |
                                       +--- FAIL ---+  (the batch's own repair:
                                       (rewind_only: skipped until a FAIL covers them)
```

**A batch** is a work item on this bundle over one target branch — its attrs
`integrate.branch` (none: each repo's default branch). The default branch and every
open epic's children branch each carry their own line of batches: one unfinished batch per
branch at a time, branches side by side. The built-in schedule `integrate-trigger` files
them ready (`workflows/_schedules/integrate-trigger/`), on a host whose operator switched it
on (`pf ops schedules enable integrate-trigger`; off until then): a branch with no unfinished batch
gets one once `integrate.py count` sees enough landings since its last batch (three by
default; one once the default branch is frozen; one when no batch covered it yet). A person
may still file one (`pf file create --bundle integrate`, then `pf submit`). The lane declares `acceptance: none`: the gate is the check.

**A landing** is any first-parent commit of the branch (`pfstep/landings.py`): a lane's
merge, a session's, a person's. It belongs to the work item a landing record names
(`integration.merge_commits`), else the one its message names (`<project>#<n>`, or a
trailing `(#<n> …)` group), else to its committer. One work item landing in several repos
is one landing.

**Nothing waits on a person.** No step asks anyone. A red the batch does not repair in
place is handed over: one urgent fix ticket per culprit landing (on `develop`, relation
`fixes` to the culprit's work item, `claim_for` its reporter), one for the reds no landing
is blamed for (to the filing host's operator), each carrying its reds as attrs
`known_red`. A red batch closes like any other and never stops a landing; there is no
revert — a fix ticket's owner reverts in the fix ticket when that is the fix.

**Known reds** live on their fix tickets (`pfstep/knownred.py`): while `open` (or
`waived`, which only a release reads) a later batch on the branch still runs the test but
leaves it out of its verdict; a batch that sees every test pass settles it `fixed`; a batch
whose landings carry the fix ticket while a test is still red settles it `not_fixed` and
files the next fix ticket to the same person.

**Flaky** needs evidence: three isolated passing re-runs and a passing re-run of the
whole command under the gate's parallelism; a test an earlier batch on the branch judged
flaky is never flaky again.

It is a lane like any other: nothing in the daemon names it. The lane names no models:
every step runs on its step key in the workspace yaml (`steps.<project>.<step>.models`),
else the project default there, else the host default chain
([config](../../docs/reference/config.md)).

**How the steps connect.** Every step reads `artifacts/handoff.md` first and ends with one
`pf step handoff` (`workflows/_shared/step-header.md`). The pre-written commands read the
hub themselves, through the step's hub reads (`pf step hub get` / `list`). Every aihub
write a step leads to — a fix ticket filed, a known red written or settled — is a hub
write the step registers (`pf step hub batch @<ops file>`, each step only the verbs its
`hub` allows and only the attrs keys it names); the daemon makes them, in order, only when
the step hands off `done`, and drops them on any other status. The batch's record is
registered by `close` for the wrap (`pf step hub wrap-attrs integration_batch`). What a
later step's command needs travels in files, never in a body: `batch.json`, `land.json`,
`gate.json`, `triage.json`, `gate-decision.json`, `handoff.json`.

## What each step does

- **collect** (`integrate.py collect`; hub `get list`) — pins each task repo's target
  branch head in `artifacts/integrate/batch.json` and takes the range: from the end of the
  branch's newest finished batch (its record's `main`; none yet: the newest green tag in
  the branch, else no start) to the head now, every first-parent commit a landing. A repo
  with a landing is gated. Another unfinished batch on the branch refuses the batch
  (`refused`: nothing is pinned, the steps after it do nothing). It also reads the
  branch's active known reds and every test an earlier batch on the branch judged flaky.
- **repair** (`rewind_only`, no skill commands: it runs the repository's own checks; hub
  verbs none) — the gate handed the batch back over new reds every one of which is
  attributed and fixable by touching only tests or documentation: it fixes exactly those
  units, on one local branch per repo (`integrate/repair-<batch>`) off the pinned heads,
  runs each unit's own rerun command for the host green, and writes
  `artifacts/integrate/repair-plan.json`. A fix that would leave that scope is handed back
  (`repair-refused.json`): the gate's next run hands the red over. It never pushes and
  never opens a PR.
- **review** (`rewind_only`, a gate whose FAIL rewinds to repair, no skill) — the fresh
  judgment of the repair's branch: tests and documentation only, every brief unit fixed,
  no test weakened, the host green real. The re-run full gate alone decides the batch.
- **land** (`land.py`; the single-dispatch server landing lease, `resources: {locks:
  [merge]}`) — lands each planned repair branch (pushed, a PR
  opened and merged onto the repo's target branch matching the pushed head, each merge
  preceded by `pf step lock-check`) and writes the gate's pins
  (`artifacts/integrate/land.json`: the batch's heads, each repaired repo's moved to its
  merge). A repair the forge refuses stays unlanded with its reason.
- **full-gate** (the script `gate.py --isolation container --capsule --pins`, no tier;
  heavy admission; a gate; hub `get list batch file`, attrs `known_red, claim_for`) — runs the full gate
  once on every gated repo's pinned head, inside its verification container, with
  `--mark-green` and `--keep-going` (the gate runs every command, never
  stopping at the first failing one, so one red batch records every failing
  command and none is left `not_run`), so a pass writes the green tag itself.
  A repo that declares parallel groups in its `.polyforge/verify-scope.conf`
  runs them side by side, each group in plan order in its own container:
  the progress lines of two groups interleave (read a command's start and
  its PASS/FAIL by its `[i/n]` prefix, never by adjacency), while the
  result and the summary stay in plan order.
  A gated repo needs only `.polyforge/verify-scope.conf` and
  `.polyforge/Dockerfile.verify` (or, when the full-gate step's `image`
  parameter names a prepared image, no Dockerfile at all): the scope engine and the gate id each
  come from the lane when the tree lacks its own, and the image must carry `python3` (≥ 3.9), `git`, `bash` and `sh`
  beside the repo's own toolchain (a Go repo also `govulncheck`, one with
  an npm lockfile also `npm`, the container reaching the vulnerability
  databases — docs/reference/release.md, "The test gate"); which source
  served is in each repo's result and green tag. The
  full-gate step's `audit` parameter (the dispatch's `PF_PARAM_AUDIT`,
  default `on`) turns the lane's dependency audit off when the project's
  owner sets it to `off` (`steps.<project>.full-gate.params.audit` in the
  workspace config, or a ticket's `pf override` — a repository's own conf
  key can never do it): the engine is then asked `--audit off`, no full
  report plans the `audit` command, and each repo's gate.json and the green
  tag's record carry the closure note (the tag of the other audit state is
  never reused). A tree whose own scope engine predates the `--audit`
  option is blocked by name, not silently audited and not silently
  switched to the lane's engine; any other parameter value is a named
  error before any container starts (exit 2, the fixed mark
  `pf-audit-param-invalid`). The full-gate step's `e2e_env` parameter
  (`PF_PARAM_E2E_ENV`, default empty: none) names a shared environment the
  project's repositories declare: once every gated repo passed, and before
  any green tag, the gate has the station deploy the pins there and run its
  e2e (`pf step env deploy`: the station holds the environment's values and
  credentials and its AIHub lease, one batch at a time, and tears it down
  after); the gate records the outcome in `details.e2e`. A red e2e is a red
  gate (no tag): its triage names one unit (`e2e`, `env:<env>`) —
  unattributed, so it goes to the one fix ticket for the reds no landing is
  blamed for, or a known red when one carries it. A skip (this host lacks
  the environment's values), a held environment or a failed call is not
  judged (exit 2). The batch's record carries `e2e`. Nothing gated → result
  `empty`. Green → `green`. Red → `gate.py --triage` (known reds left out, the flaky
  standard, the baseline at the batch's start, attribution to the batch's landings,
  bisection); the agent judges whether the batch repairs in place — every new red unit
  `attributed`, its fix touching only tests or documentation, a repair not refused or
  unlanded, the claim's frozen step modes (`runtime-state/step-modes.json`) not naming
  `merge` `human` — then it writes the repair brief and hands off `fail`, charged, back to
  the repair step over the lane's one `max_rewinds` budget. Otherwise `integrate.py
  handoff` settles the outcome: the result (`green`, `red` — `new_red` false when nothing
  failed but active known reds — or `empty`), the fix tickets and known-red writes,
  and the known reds this batch settles; the step registers them.
- **close** (`integrate.py close`; hub `get`; wrap attrs `integration_batch`) — checks the
  gate step's decision against the gate files and assembles the batch's record
  (`artifacts/integrate/integration-batch.json`: `{result, branch, from, main, tags,
  new_red, landings: [{repo, sha, ticket, tickets, how, at}], landing_count, items, fixes,
  fix_tickets, culprits, known_red, flaky, refused,
  empty, closed_at, gates}` — `main` the batch's end per repo, the next batch's start;
  `gates` per gated repo the deciding gate run's commands, each with its exit code and
  its log as `<machine>:artifacts/…`, the machine label and the path inside the capsule,
  never a host path). The
  lane's wrap step, after it, wraps the work item up (the shared `wrap` step: the
  conclusion, the run notes' marks, the follow-ups, the wrap summary).

## Records

`artifacts/integrate/` in the batch's capsule: `batch.json` (collect's result),
`repair.json` (full-gate's repair brief), `repair-plan.json` (the repair's branch plan the
land step lands), `repair-refused.json` (the repair's hand-back), `land.json` and
`land-plan.json` (land.py's result and its resumable plan), `gate.json` and `triage.json`
(gate.py's results; the logs under `artifacts/integrate/logs/`), `gate-decision.json`,
`handoff.json` and `full-gate-ops.json` (the outcome, its details and its hub writes),
`close.json` and `integration-batch.json` (the record). Every hub write a step registered,
and what the daemon made of it, is `runtime-state/step-calls.jsonl`. A resumed batch
re-runs its current step from them: each command's result carries the round it was
written in, a filed ticket is never filed twice (its key), a half-done landing is finished
first.
