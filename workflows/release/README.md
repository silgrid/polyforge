# release - release lane

This is the flow-level narrative for the workflow (workflow contract 1). It explains how
the three steps compose; it is not itself a structural schema - the `steps` array of its
`workflow.yaml` is the *only* execution order. Nothing here overrides it.

This is the ONLY lane that releases or deploys. The delivery lanes (`develop`, `micro`)
end at their daemon `merge` step (after `publish`'s push and PR)
and never release or deploy; shipping is a separate WI bound to this bundle,
so it always acts on the project's most recent green integrate batch (what the
full gate judged, exactly as it judged it) and is gated, evidenced and auditable on its own.

That WI is its milestone's **version ticket** (attrs `release.milestone`): the
version's scope and rulings live in its content, and it reaches this lane only
through the release gate. While it is a draft, the host checks it — the
milestone's tickets all terminal, the latest batch green with no known red left
unwaived, no unresolved run note, every ruling of its `## 已定` reconciled, every
manual acceptance check concluded — and only then hands it to a maintainer, whose
confirmation binds it to this bundle and makes it ready. Nobody else binds a work
item to this bundle, and nobody is asked anything while the lane runs.

The bundle is project-agnostic. The release and deploy procedures belong to the project
repositories (`.polyforge/release.sh`, `.polyforge/deploy.sh`); this lane only
dispatches to them, then checks their result independently. The release OBJECT is
never a branch head: it is the project's most recent green integrate batch, resolved
by the lane's own command (`workflows/_shared/scripts/release.py`) and handed to the
procedure with `--pins`; without a releasable batch the release stops before any
version is claimed.

## Shape of the flow

```
release --> verify --> deploy
```

| step | gate | checks first | resources | budget | what it does |
|---|---|---|---|---|---|
| `release` | yes | — (the ticket names a bump, or none) | heavy admission | tool 120 min / wall 135 min | resolves the latest finished integrate batch of the default branch and the branch's known reds (its own command, the step's read-only hub), stops on the named refusals, then runs the repo's `.polyforge/release.sh [bump] --pins <file>` itself |
| `verify` | yes | `release-record.json` parses and names V and its tag's commit | — | wall 30 min | fresh-context audit of what `release` claims, by its own commands, then `release.sh --verify <version>` |
| `deploy` | yes | `verified-version.json`'s V equals `release-record.json`'s version | heavy admission | tool 60 min | runs `.polyforge/deploy.sh <version> --confirm <version>` itself, for the verified version only; deploys nothing (and says so) when the project has no deploy procedure |

**Downstream checks upstream.** Every step reads `artifacts/handoff.md` first and ends
with one `pf step handoff` (`workflows/_shared/step-header.md`). None of the three has a
skill: each step definition says what the step reads and checks before it starts and what
its hand-off carries. A check that does not hold is the gate's FAIL, which ends the lane
like any other (no `on_fail`). The version each step checks is read from a file, never
from a hand-off body: `deploy` checks `verify`'s `artifacts/verified-version.json` against
the release step's own record (`artifacts/release-record.json`'s `version`), so its
version check rests on two independent records, never on `verify`'s file alone.

**Models.** The lane names none: every step — `release` and `deploy`, which run a
procedure and report it, and `verify`, the lane's judgment gate — runs on its step key in
the workspace yaml (`steps.<project>.<step-id>.models`), else the project default there,
else the host default chain set once per machine.

Every step is `gate: true` (fresh context, a `fail` hand-off is routed as a gate failure)
and none is waivable (`waivable: false`): a FAIL ends the work item and there is no
waiver to hand off. Each step's agent runs its commands — the checks,
the git and gh calls, the procedure — itself, in the owner repo, and reports what they
printed; the daemon records no command and judges none. The two procedures run inside
ONE tool call, under the step's own tool window (`budget.tool_minutes`: 120 minutes for
`release`, sized for a procedure that builds, audits and publishes; 30 for `deploy`),
under the step's own `PATH` — the daemon's command PATH, the one its own in-process
commands run under — and the output teed into the capsule (`artifacts/release.log`,
`artifacts/deploy.log`). `release` and `deploy` declare `resources: { admission: heavy }`:
the daemon takes a heavy-run admission slot (the queue its verification runs wait in)
before the step's process starts and gives it back when the process is gone, so a
release waits for running verifications and no verification starts beside the procedure.

## Artifact flow between steps

Each step reads the upstream file by its path convention under `artifacts/`:

| step | writes | read by |
|---|---|---|
| `release` | `artifacts/release-record.json` (version, release commit, default branch, the green batch's id and whole pins, the default branch's head at release time, pre-release remote tag list, notes location, resumed), `artifacts/release-batch.json` and `artifacts/release-pins.json` (the resolver's result and its pins file) | `verify` (by path), `deploy` (its `version`, as a check) |
| `verify` | `artifacts/verified-version.json` (only on pass: the verified version), `artifacts/release-audit.md` (each check and its evidence) | `deploy` (by path; checked against the release record's version) |
| `deploy` | its hand-off (which version is serving, or the rollback report), `artifacts/deploy.log` | (terminal) |

`deploy` never resolves "latest" and never takes a version from a hand-off body: its only
version input is the file `verify` wrote after its checks passed. A project without a
deploy procedure hands off `done` with nothing deployed, saying so.

## Failure policy: no rewinds; parked before the claim, failed after it

No step declares `on_fail`, and none rewinds. Published tags, releases and images are
immutable: rewinding `verify` or `deploy` back into `release` would try to publish a
second release for the same intent. What ends a step is split by one line, the
version's claim (its tag on the batch's pinned commit):

- **Nothing published** — a refusal, a precondition, the machine, a procedure that
  stopped before its claim, a deploy procedure that refused before touching
  production: the step hands off `blocked`, the work item is parked with the step's
  hand-off as the record, and once a person has fixed the cause the same work item
  runs again from the top.
- **Something published** — a failure after the claim, an audit that does not pass, a
  deploy that rolled back or went partial: the step hands off `fail` (`failed_gate`),
  and the work item ends with the failing step's hand-off, quoting what its commands
  printed, as the record.

Retrying is a property of the `release` step, not a rewind: a version is claimed once
and never burned. Running the release again, once the cause is fixed, RESUMES the version
on the batch's pinned commit: a complete release is adopted without running the
procedure, a partial one gets only its missing parts, and no second version of one
pinned commit is ever cut. A new version needs a new green batch.

### What the lane refuses before any version is claimed

The release step's resolver answers before the procedure runs, and every
refusal is a `blocked` hand-off whose `--reason` begins with its named code:
`PF-RELEASE-NO_GREEN_BATCH` (no integrate batch of the default branch has
finished - a release object is never invented), `PF-RELEASE-BATCH_RUNNING` (a batch
of the branch is not finished), `PF-RELEASE-LATEST_NOT_GREEN` (the latest finished
batch is red), `PF-RELEASE-KNOWN_RED` (a known red of the branch is neither fixed nor
waived with a reason, a signer and an end not yet reached), `PF-RELEASE-ALREADY_RELEASED` (the
owner pin carries two or more release tags, or a release tag appeared on another
commit after the pre-release list was recorded), `PF-RELEASE-PIN_OFF_DEFAULT` (a
batch pin is no longer on its repo's origin default branch), `PF-RELEASE-UNPINNED_OWNER`
(the batch's main names no commit for the owner repo), `PF-RELEASE-AMBIGUOUS_OWNER`
(two or more owner candidates) and `PF-RELEASE-PROCEDURE_CONTRACT` (the procedure's
`--help` does not declare `--pins`: an old-convention script would read the pins file
as a bump or ignore it and release a branch head). A capsule repo the green batch
does not cover is not part of the release (the resolver names it); the release
proceeds with exactly the batch's pinned group. In particular:

- `release` BLOCKED: nothing was published and no version was claimed; FAIL: only part
  of a release was published, and the version is claimed and resumable. Its hand-off
  says exactly what exists; nothing is ever deleted or overwritten automatically.
- `verify` FAIL: a release exists but did not pass the audit; `deploy` is never reached.
- `deploy` BLOCKED: the procedure refused before touching production (production is
  untouched). FAIL: it rolled back (production is on the previous version and safe), or
  the rollback itself failed (loud manual instructions are in its hand-off). Either
  needs a human to look; a failed WI ends failed, not "done".

### Redeploying after a failed deploy

A failed `deploy` ends the WI failed, and production is on the OLD version (the
procedure rolled back automatically). The release itself
is already published and verified, so fixing the cause (the environment, not the code)
and deploying again is a deploy-only action: a human or an agent runs the project's
procedure directly, `.polyforge/deploy.sh <version> --confirm <version>`, for the
already-verified version. Filing the release WI again is the lane route to the same
place: its `release` step adopts the complete release (no procedure runs, no second
version is cut), `verify` audits it again and `deploy` deploys it. A deploy that was
refused before touching production parked the WI instead: resuming it runs the same
three steps.

## Budget guidance

`release` declares `budget: { wall_minutes: 135, tool_minutes: 120 }`: the tool window is
the bound on one tool call — the procedure's run, which includes the repo's full test
gate, the build and the publish — and rides the step process as `PF_TOOL_WINDOW_MS` (a
claude step's Bash default timeout equals it); the wall is an estimate, not a limit, and
has to hold the window (`tool_minutes` ≤ `wall_minutes`). The daemon bounds a step's
total runtime across its dispatches at T = max(3 x its `budget.wall_minutes`, the
daemon's `--step-timeout`, default 90 minutes), so `release` gets 405 minutes. `verify`
declares a 30-minute wall (inert under that rule: the 90-minute default applies) and no
window (the daemon's global one). `deploy` declares a 60-minute window (one run may deploy several targets) and no wall
(the 90-minute default).

A process killed mid-procedure (a daemon stop, a kill -9) takes the procedure with it;
nothing is resumed by the daemon. The step's next dispatch starts from section 3 of its
text: it reads what was published and resumes the claimed version — the procedure's own
contract — never cutting a second one.

## Procedure contract (what a repo provides)

(The release lane resolves the release object itself, before any of this:
the most recent green integrate batch, its pins handed to the procedure. The
procedures below run only once a green batch exists.)

- `.polyforge/release.sh [bump] --pins <file>` - releases the green integrate
  batch's pinned commit of this repo and exits
  non-zero on any failure; on success prints `version=<tag>`, `commit=<sha>` and
  `notes=<path or url>` lines. The pins file is the batch's whole group
  (`{"batch": "<id>", "repos": {"<repo>": "<sha>", ...}}`); the clone must sit
  at its repo's pin, on the origin default branch's history, and the
  procedure's `--help` output must declare `--pins` (a script whose `--help`
  does not is refused `PF-RELEASE-PROCEDURE_CONTRACT` before it runs). On a
  pinned commit that already carries its release tag it RESUMES that version:
  it checks what is published, keeps it, publishes only what is
  missing and reports that version (a procedure without resume refuses instead, and the
  step reports `PF-RELEASE-INCOMPLETE`). It must support `--verify <version>`, a read-only audit of
  a published release (format, ordering, artifacts, integrity) that exits 0 only when
  everything checks out. The release runs no test gate of its own (the batch's own
  full-gate run is the test evidence); what it still checks itself - the pins'
  shape, the cross-reference gate, the PR-only and workflow-contract checks, the
  machine preflight, the dependency audit - is the repo's own contract.
- `.polyforge/deploy.sh <version> --confirm <version>` - deploys that published version
  and ends with production either on that version or rolled back to the previous one;
  a rollback must exit non-zero.
- A step process runs with its work item's Cell facts, and its deploy follows
  them: it carries its Cell's facts (`PF_CELL`, `PF_CELL_SERVER`, `PF_DEPLOY_ENV` —
  `PF_DEPLOY_ENV` the deploy configuration file that Cell's deploys read,
  `deploy.env` for the default Cell, `deploy-<profile>.env` for a named one) —
  and the procedure reads that file, refusing before any work when it does not
  exist, and checks the deploy target against the Cell's server before any
  network work. A run by hand, without the Cell facts, skips the target check
  and says so.
- A step process also carries every serving Cell's facts (`PF_CELL_TARGETS`:
  one line per Cell — its profile, its server and its deploy configuration
  file). A procedure with several deploy targets deploys them all in one run:
  one deploy target per Cell whose deploy configuration file exists, the work
  item's Cell first, one after another, stopping at the first failure; it
  prints one `target:` line per target and sums them up on its last line. A
  run where some targets serve the version (deployed or already deployed) and a later
  one failed is `partial`, a failure.
- `.polyforge/deploy.sh --preflight` (optional) - a read-only check of the deploy
  machine and target that reports every problem in one message and exits 0 only
  when the deploy could run. When it exists, the `release` step runs it before
  anything is published (`PF-RELEASE-PREFLIGHT` on failure), so a deploy that
  cannot run never follows a freshly claimed version.
- Both procedures run on the step's own machine, by the step's own agent, against the
  task-repo clone, under the daemon's command PATH (the step's own `PATH`: `[daemon]
  command_path`, the daemon's own PATH when unset). They read
  LOCAL git tags (the steps run `git fetch --tags origin` first), and whatever else a
  repo's procedure needs on that machine (tools, registry and ssh access, writable
  backup space) is the repo's precondition: the repo documents it next to its scripts,
  and a procedure checks its own preconditions before it publishes anything (the
  release procedure before its gates, the deploy procedure in `--preflight`), so a
  missing one costs a lane but never a version.
