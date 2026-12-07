# resume — continue a paused work item, or a parked one

Execution-plane verb with two doors; the hub status of the work item picks
the door. This is the human "continue" (the "abandon" of a parked or paused
work item is `cancel`). The
parked door is open to the task's reporter, a project maintainer, an
admin, or the current operator of the machine that last held the work item
(its latest claim or attach), as a project writer or maintainer. The paused
door stays a writer-level PATCH.

A work item parked because no model of its step was usable (`no usable
model: …`) needs no one: the built-in `stall-local` schedule on the host
that parked it resumes it by itself after 5, 10, 20, 40, then every 60
minutes (the next wait instead while a job on the same model is still
rate-limited), the same door and claim as below, its note `自动续跑：模型不可用，第 n 次`.
`pf resume` still resumes it at once.

## Door 1 — a paused work item (hub status `paused`)

The operator-pause move: a `clean_pause=false` PATCH on the hub, then the
CLI tells the local daemon (the `resume-paused` route). When this machine's
daemon is the work item's holder it re-validates the session (hub: the
session still holds the work item, status `paused`, `clean_pause` cleared),
re-attaches it and continues the current step IN PLACE — the same
semantics attaching after a daemon restart has, so a pending unanswered
question is re-posed and the step waits for the human answer before any
dispatch. A work item whose holder is a different machine (the local
daemon answers `DAEMON-404`) or whose holder is gone moves with `pf ops
end-session <id> --reason ...` then `pf submit <id>`; a holder that was
down attaches on its next start (the restart reconciliation — the same
attach, one daemon start later). A typed mid-flight failure (missing
capsule, unmapped project) answers `DAEMON-409` and the work item is
parked at aihub with the typed cause — never the restart copy.

Success: `resumed <slug>: clean_pause cleared; the holder daemon re-attached
the paused session and continues the current step in place`. When the
previous driver Run did not stop within its teardown bound, the answer says
the recovery is parked instead: nothing continues next to that Run, and the
work item continues by itself once it exits (`recovery_parked` /
`close_parked` in `pf watch`) — nothing to redo. `--json`: the raw answer
(`outcome`: `attached` / `already_live` / `closed` / `parked`).

## Door 2 — a parked work item (hub status `parked`)

A parked work item has two exits: another round (`ready`, the default) or a
new direction (`--replan`, back to `draft`).

Another round is two steps: the CLI first lands aihub's resume-parked door
(`to: ready`) with the HUMAN's
own api key (data plane, like `cancel`; the check is reporter / project
maintainer / admin / holder operator against the person typing, never the
daemon's machine key), then asks the local daemon to claim and start the
WI. A refused door (`AUTH-403`) stops there and the daemon is never
contacted. "Resume is a human verb" is a code convention: only this CLI
calls the resume-parked door and the daemon never does; the hub adds no
check that tells a human operator from that operator's own daemon.

The §6.4 owner move (polyforge#116): the workflow parked on an honest
`incomplete` step result — `workflow_status=blocked` in the capsule, the
current step frozen `in_progress`, the owner holding the next move. The
daemon re-establishes execution over the parked capsule: the hub's
resume-parked door returns the WI to `ready`, the daemon claims it back,
and the claim/start path's owner move unblocks the workflow — the frozen
current step re-dispatches IN PLACE as a fresh derivation (the spawn
journal and the step's prior output survive; the resumed lane continues
the parked capsule, never a pre-blocked re-derivation).

A step that cannot run its bar on this machine delivers `incomplete` with
why and the log tail (`pf watch --once` shows `blocked: incomplete`): fix the
machine, then resume. A gate FAIL on a spent rewind budget parks the work
item with a reason starting `rework exhausted:`: the FAIL already sent the
work back to the gate's target, so a resume is one more round from there
(any message the human gives rides into that step).
A `blocked: contract` work item is no resume: its lane snapshot targets another
workflow contract version than the daemon runs (a work item a contract
upgrade's drain left in flight), or carries keys this pf does not know (a work
item a newer pf claimed before the host went back), and resuming only parks it
again — tell the human to `pf cancel` it and file it anew (docs/upgrade.md names
the section), or to upgrade pf when the reason names unknown keys.

Success: `resumed <slug>: the work item was parked — the §6.4 owner move
re-established execution over the parked capsule`, then `(the frozen current step re-dispatches in place as a fresh
derivation; watch it with pf watch <id> --once)`. `--json`: the raw answer.

A new direction — the goal or the plan changed, so the next round must not
continue the frozen step:

```
pf resume <id> --replan
```

The same door with `to: draft`: aihub clears the parked seal in the same
transaction (the branch stays, as the next round's input), nothing is
claimed, and the work item goes back through preparation (its plan
rewritten, then handed over again): this machine's station is asked
for a replan analysis round (its notice on stderr when it could not
schedule one — then `pf file analysis redo <id>`), and the next claim
runs the lane from its first step on the kept branch. Success:
`replanned <slug>: back to draft for a new plan (…); nothing was
claimed`. Not with `--accept-lost-work` (the replan clears the seal
itself).

Sealed-head safety: a parked work item never continues without the
capsule head the sealing daemon recorded at block time. On the sealing
machine the resume continues from that head even when its last push did
not land: the fresh capsule takes the unpushed commits from the
quarantined previous scene (`capsules/<name>.quarantined.<ts>` and its
git-dir), its task repos come back from the same scene (unpushed commits
and uncommitted work), and the next publish pushes them. When a DIFFERENT daemon picks
it up, or the sealing machine no longer holds the head, the start is
refused (`DAEMON-518`, the claim is abandoned back to parked) unless the
aihub capsule head equals the sealed head — continue it on the sealing
machine, abandon with `pf cancel <id>`, or — when the sealed work is gone
for good — accept losing it:

```
pf resume <id> --accept-lost-work
```

The human states that the work the sealing machine committed but never
pushed is lost. Same door and same permission as a plain resume (reporter,
project maintainer, admin or holder operator); in the same aihub transaction the seal is
cleared and a `parked_seal_abandoned` event records who, when, the
abandoned capsule head and the machine. The claim that follows (on any
machine) continues from the chain aihub holds; the CLI prints the
abandoned head and machine on stderr; if aihub answers with the seal still
in place (an aihub too old for the flag) the CLI fails instead of starting
the claim. On a parked work item that carries no seal the flag just
resumes it (no event). Only for a `parked` work item — on
any other status the flag is refused before anything changes. Use it only
when the user explicitly accepts the loss; otherwise continue on the
sealing machine.

A parked work item on a public workflow (its pin names `public`,
`name@vN`) — stuck on a broken version, or parked because this machine has
not confirmed the version's looser access keys — has two more moves. A
version's looser keys (the parked reason lists `<step>.<key>=<value>`)
are confirmed on the work item's page on that machine, or by installing or
cloning that version there; then a plain `pf resume <id>`. To run another
version of the workflow instead:

```
pf resume <id> --lane-version v<M>
```

It re-pins the parked work item to version M (aihub records
`lane_repinned`, old version → new; the same permission as the door), then
resumes it, so the re-claim runs vM. Only for a `parked` work item — on
any other status it is refused and the pin is unchanged; aihub refuses a
pin that is not public, a version that does not exist, or the version it
already runs. The first claim froze the pin, so this is the only way to
move it; use it only when the user names the version.

A parked workflow must never answer the pause copy, and a plain claim
(`pf submit`) of a parked work item still refuses (`CORE-409
NOT_CLAIMABLE`) — the owner's moves go through this door, not through the
claim gate.

A work item whose capsule directory was missing at daemon restart, whose
project had no `[workspace]` mapping, or whose restart-time session verify
aihub refused (a typed answer, named in the reason note), is set to
this same `parked` status (the reason note names the cause; a
`capsule_missing` / `project_unmapped` / `session_verify_outage` event shows in `pf watch`). Restore the mapping if that was the cause, then `pf resume <id>`:
it is a fresh re-claim from the aihub capsule chain plus the task-repo carrier
refs (`refs/pf-task/<name>`); the dead scene (if any) is quarantined, completed
steps are not re-run, and work published after the last push is lost.
An aihub that was merely unreachable at restart does NOT park the work
item: the daemon keeps it `recovering` (visible in `pf ops status`) and
retries the verify on its own with a growing backoff, so it resumes in place
once aihub answers — no `pf resume` needed. That retry chain is bounded by
time (24 hours from its first retry, the backoff holding at one attempt a
minute), so an aihub outage of up to a day is ridden out; at the bound it
records a `retry_exhausted` event and leaves the record in its state for a
human — nothing retries until the daemon is restarted, and that start
reconciles the record afresh. A verify aihub refuses with a typed 4xx (a
revoked or rotated machine key) is an answer, not an outage. A `CORE-404` —
aihub has no such work item for this machine (it was deleted, aihub was
restored to an earlier snapshot, or the key can no longer read it) — releases
the local job instead: its process tree is stopped, its capsule is renamed
`<capsule>.quarantined.<time>` (nothing deleted), the job leaves `pf ops
status`, a `work_item_gone` event (`pf watch <wi_…id> --once` shows it) and a
log line `has no work item <id>` say why, and nothing is sent to aihub. The
30 s session revalidation does the same for a paused job, or one parked with
its close refused, without waiting for a restart. On any other refusal: on a
record whose close already ran (`end_pending`, `sealing`) the
refusal re-runs nothing: the record is parked in its state with a
`session_verify_outage` event and nothing retries it. On any other record —
running, or retained paused with a pending close or pending pause — it takes
the ordinary parked close once: `session_verify_outage` names the refusal,
the work item becomes `parked` at the hub (or, when that parked close is
itself refused with a typed 4xx, the record rests `end_pending` with a
`close_refused` event). A record that stays paused with a `close_refused`
event instead means its verify matched and the replay of its own close (a
terminal close or a pending pause) was refused. Fix the credential or the hub
state, then restart the daemon (it reconciles the record afresh); `pf cancel
<id>` frees the hub side, but this local record stays until a daemon start.

## Triggers

- EN: resume it / continue it / continue the paused one / it parked,
  continue it / bring it back / pick it up again / replan it from scratch
- 中文: 恢复执行 / 继续 / 把暂停的那个恢复 / 搁置了继续跑 / 重新跑起来 / 换个方向重新规划

Continue is `resume`; abandon is `cancel`.

## Command

```
pf resume <id> [--accept-lost-work] [--lane-version v<M>] [--replan]
```

Same CLI precheck as `submit`: an unknown id or a terminal work item is
refused before anything else happens.

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| `CORE-404` | Unknown or invisible id (CLI precheck) | No such work item — check the `wi_` id. |
| (no code) `submit: <slug> is terminal (<status>)` | The work item is done/failed/canceled | A finished work item cannot be resumed — file a new one. |
| `DAEMON-409` | The work item is already active or queued on this daemon, the `clean_pause` flag was not yet cleared at the hub, the paused resume was blocked by a typed mid-flight failure (missing capsule / unmapped project — the detail names the remediation), or the pause is still parked on a driver Run that outlived its teardown (`the close is parked …`) | `pf watch <id> --once` shows the state; for a parked one, fix the named cause, then `pf resume` again; a parked pause finishes by itself once that Run exits (`close_parked`), then resume. |
| `DAEMON-410` (`SHUTTING_DOWN`) | The daemon is shutting down | Wait for restart, then resume. |
| `AUTH-403` (from the resume door) | The caller is not the work item's reporter, a project maintainer, an admin or the holding machine's current operator (the detail names that machine when one is recorded) | Ask the task owner, a maintainer or the named machine's operator to continue it. |
| `DAEMON-503` (paused door) | The hub was unreachable while the holder daemon re-validated or re-attached the paused session | Nothing was resumed (`clean_pause` is already cleared, so the holder also attaches on its next start); retry `pf resume` once aihub answers. |
| (200, `deferred: true`) | The hub was unreachable when the daemon went to claim after the resume door | Not an error and no error code: the claim is queued in the daemon (persisted, retried with backoff) and `pf resume` answers `resumed ...: the hub is unreachable right now; the claim is queued`. Do not run `pf resume` again — it would only find the work item already queued (`DAEMON-409`). |
| `DAEMON-412` | The project has no `[workspace]` mapping on this machine (a claim/submit cannot place its capsule) | Re-add the project to a `[workspace."<path>"]` section (`pf doctor` checks it), then `pf resume`. |
| `DAEMON-400` `the working directory … is a workspace of N Cells …` | In a shared directory (one directory several Cells map, each with its own projects), the argument is a `wi_…` id (it names no project) or a slug whose project picks none of those Cells — local refusal, exit 1, nothing sent | Nothing was resumed. Name the work item as `<project>#<seq>`; `--profile` only when the owner names the Cell — if the owner did not say which project or Cell, ask, never pick one yourself. |
| `DAEMON-516` | The claim behind the resume could not clone the capsule for a work item with published progress; a local init would restart the workflow at step 1, so it is refused and the claim returns to parked | Fix aihub reachability / credentials, then `pf resume` again. |
| `DAEMON-518` | The aihub capsule head is not the sealed head, and the claiming daemon is not the sealing one or (on the sealing machine) no quarantined scene holds the sealed head | Continue it on the machine that sealed it, or abandon with `pf cancel <id>`; if the sealed work is gone and the user accepts losing it, `pf resume <id> --accept-lost-work`. |
| `CORE-409 NOT_PARKED` | The resume door on a work item that is no longer parked | The state moved — check `pf queue`/`pf watch <id> --once`; a paused WI unpauses with this same verb. |
| `CORE-409 SESSION_HELD` (from the resume door) | The parked WI still carries a session (a half-settled close) | Nobody may resume it until the holder settles — check the holder daemon, or an admin/maintainer ends the session with `pf ops end-session`. |
| `CORE-404` (from the resume door, on claim) | Another machine claimed the work item between the door and the claim | It resumed elsewhere — watch it there. |
| `dial unix …` | Daemon not running | The parked-door resume re-establishes execution, so a daemon must be involved — tell the owner to start the station (the workstation launcher runs it) (or check `--socket`). The paused-door resume still cleared `clean_pause` at the hub; once the holder daemon starts, its restart reconciliation attaches the paused session (to continue without it, `pf ops end-session` + `pf submit`). |

Do not route "continue / go on" of a **running** work item here — that is
`watch`. A parked work item is woken by your message (`pf answer`,
`verbs/answer.md`): tell its step to go on, to go back to an earlier step,
or to accept a waivable gate's FAIL, and it hands off accordingly. Continue
it as it stands here, or abandon it with `pf cancel <id>` — the two moves
for a park no agent can start.

## Watching after a resume

Nothing to re-arm: like a submitted one, the resumed work item's decisions
show in the host page's work item view, and progress is one
`pf watch <id> --once`.
