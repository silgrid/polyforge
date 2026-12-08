# Failure codes — the recovery and re-claim paths

The typed failure codes an operator meets when a work item's execution
is interrupted and has to be recovered or re-claimed. The work-item
state machine, session fencing and the full error-code registry
(`CORE-*`, `MEM-*`, `AUTH-*`, `DAEMON-*`, `GIT-*`) live in the code
(`internal/common/api/errors.go`) and the design docs' reference §6;
this page carries the operator-facing meaning of the two recovery-path
codes and the moves they ask for. The concepts (work item, claim,
capsule) are defined on the [concepts page](../concepts.md).

| Code | Meaning | Operator move |
| --- | --- | --- |
| `AUTH-403` | A machine heartbeat is not from the machine's operator (another Bearer, a third party, or an unsigned beat from anyone else), presents a key that differs from the bound `machines.public_key`, or names a `machine_id` that another operator already registered. A wiped `<data-dir>` regenerates the key under the same default id and lands in the second case. | A `machine_id` collision does not name the existing operator; start that daemon with a different `--machine-id`. An admin who needs the owner finds the mapping in the machine inventory (`pf machines`). A wiped or replaced key is rebound by an admin: `pf machines rekey <machine>` (the machine's local public key) or `--public-key <base64>`. No field of the refused row changed. |
| `AUTH-401` | A machine heartbeat carries no signature (every heartbeat must be signed: a first registration, the claim of a legacy row without an operator, a refresh of a row with a bound key), an invalid signature, a timestamp outside the ±300 s window, or a signature replayed byte-for-byte. | Check the machine's clock and `<data-dir>/machine-key`; a first registration must present its `public_key`. Nothing was written — retry with a fresh timestamp. |
| `DAEMON-516` | Re-claim clone refusal: the capsule clone failed for a work item with published progress (or its progress cannot be determined), so a local init — which would restart the workflow at step 1 — is refused. The claim is abandoned back to parked. | Fix aihub reachability / credentials, then `pf resume <id>`. |
| `CORE-410` | Cross-machine holder deregistered (or the WI has no holder machine): the queried work item's machine row is gone. | The owner re-registers the machine or the WI is re-claimed elsewhere; `pf watch` will then resolve the new holder. |
| `CORE-413` | Message text/artifact over the bound (4096 bytes text; 4 MiB artifact); a feedback report over 256 KiB of text or a 1 MiB screenshot. | Shorten the text or read a smaller artifact. |
| `CORE-422` | Secret-shaped message or feedback report content (key prefix, 64-hex run, PEM private key, cloud/LLM key). | Remove the secret; nothing was stored. |
| `CORE-429` | Anti-flood cap: 60 messages per sender per rolling 60 s; the feedback intake's report limits (`FEEDBACK_RATE_LIMIT`, `extra.retry_after` in seconds). | Wait and retry; excess stores no row. |
| `CORE-501` | The holder machine does not advertise the requested capability (`progress.query` / `artifact.read`). | Upgrade that machine's daemon; no fallback data is invented. |
| `CORE-503` | The holder did not answer the relayed query within 5 s (or the relay dropped it). | Retry `pf watch`; an aihub restart drops in-flight relays by design. |
| `CORE-504` | The holder machine's heartbeat is stale; stale progress is never rendered. | Restart/repair that machine (detail names it and the heartbeat age) or re-claim the work item. |
| `CORE-403` + `PROJECT_DEACTIVATED` | The work item's project is deactivated: the server refuses every write that does work on it — creating or modifying work items, comments, submits and claims (the daemon's auto-claim rides the same door; its ready queue proposes nothing of a deactivated project), resume execution, dependency writes, the machine face's attrs write and memory writes — naming the project; reads keep answering. | Restore the project (`pf projects restore <id-or-name>`, a maintainer or an admin — the console's project picker restores in place), then retry; nothing was written. |
| `CORE-409` + `NON_TERMINAL_WORK_ITEMS` | `pf projects deactivate` was refused: the project still has work items that are not terminal (in preparation, running, paused, parked or wrapping), every one listed. Nothing was canceled or changed. | Let the work finish, or wrap / cancel each listed ticket first, then deactivate again. |
| `CORE-409` + `LEASE_HELD` | A ticket's analysis round is held by another request (polyforge#246): `pf file analysis redo` or the create-time analysis met a round another machine registered. The `extra` names `machine_id`, `request_id` and `expires_at`; the daemon answers `DAEMON-409` with the same three. Nothing was queued or written. | Wait for that analysis (it ends with its task, the round with it), or — when that machine is gone — for the round to lapse at `expires_at` (5 minutes after its last renewal), then retry. |
| `CORE-409` + `LEASE_LOST` | A write fenced by an analysis round (the redo marker, a task's draft) came after the round lapsed, was released or another machine took the ticket over. The daemon answers the task `DAEMON-409`; the ticket is byte-identical and the write is not retried. | Nothing to repair: the current round's analysis carries on. To analyze again, `pf file analysis redo <id>` once no round holds the ticket. |
| `lock_busy` (a schedule run's result, not an error code) | A locked schedule's run found its AIHub lease (kind `schedule`, the project's) held by another host (`CORE-409 LEASE_HELD` underneath); the run's detail names that machine and when the lease lapses. No check ran, nothing was filed. | Nothing to repair: the holder runs it; the next fire tries again. A host that died holding it frees it within 120 s. |
| `CORE-409` + `IDEMPOTENCY_ABSENT` | A create that carried an idempotency key (a schedule's file action) reached an AIHub that ignores keys — it answered no `X-Pf-Idempotency` header. The refusal names the work item that AIHub may just have filed; the run stops there (`action_error`). | Upgrade the AIHub (deploy/sql/v0.3.5 and its release); until then the schedule's run files each time it fires. |
| `CORE-409` + `OPEN_LIMIT` | A schedule's file action met its `limits.open` bound: the project already holds that many unfinished work items the schedule filed (`extra` `open`, `max`). A rerun with the same idempotency key is never refused — it finds its work item first. The run is `limit_reached`; nothing was filed. | Finish or cancel the open ones, or raise `limits.open` in the schedule (a new version, confirmed again). |
| `CORE-409` + `SESSION_CHANGED` | A force-end carrying `holder_offline` evidence (the built-in `stall-watch`) found the work item held by another session or machine than the one named — the holder came back and re-claimed, or another host already returned it. Nothing changed. | Nothing to repair: the next look reads the work item again. |
| `CORE-409` + `HOLDER_NOT_OFFLINE` | A force-end carrying `holder_offline` evidence named a machine whose last heartbeat, as AIHub recorded it, is younger than the machines staleness threshold (default 5 minutes), or AIHub has no heartbeat for it. Nothing changed. | Nothing to repair: the holder is alive (or just came back); a maintainer may still end the session by hand (`pf ops end-session`). |
| `CORE-409` + `ILLEGAL_TRANSITION` | A status move the work-item table (`conformance/tables/wi-status.json`) does not give that door — a claim of a work item that is not `ready`, a cancel of a `running` or `wrapping` one, a pause of a `wrapping` one, `done` straight from `running`, an operator pause moved to `wrapping`. The detail names both statuses and the door. Nothing changed. | Read the status (`pf file show <id>`) and take the move that status allows (`verbs/` of each verb); pause or end the session before a cancel. |
| `CORE-409` + `STATUS_CHANGED` | The preparation door's compare-and-set: the work item is no longer in the `from` status the caller read (another write moved it first). Nothing changed. | Read it again and retry from the status it has now. |
| `CORE-409` + `RELEASE_NEEDS_CONFIRM` | A write that would bind the release lane otherwise than by a release confirmation: a create on it, a PATCH binding it without the transition `needs_owner` → `ready`, a move of a bound release work item into `ready` from anywhere but `needs_owner` or `parked`. Nothing changed. (A confirmation by a caller who is neither a project maintainer nor an admin is `AUTH-403`.) | Prepare the version ticket unbound and confirm it with `pf file release confirm <id>` (a maintainer). |
| `CORE-409` + `RELEASE_BOUND` | A move of a work item bound to the release lane back to `draft` or `needs_owner` (a transition or `resume-parked` to `draft`). Nothing changed. | Resume it to `ready` (a maintainer) or cancel it. |
| `CORE-400` + `KNOWN_RED_WAIVER_RESERVED` | A create, an attrs write (a step's `pf step hub attrs` included, refused when the daemon applies it) or a done session end whose `known_red` carries a `waived` other than the stored one: the waiver is a maintainer's only. Nothing changed. | Leave `waived` out or carry the stored one as read (a rewrite of the known red keeps the stored waiver); a maintainer waives with `pf file release waive`. |
| `CORE-400` + `ANALYSIS_FACTS_RESERVED` | A create, an attrs write (a step's `pf step hub attrs` included, refused when the daemon applies it) or a done session end carrying the attrs key `components` or `foundational`, a delete (`null`) included: both are the analysis round's facts. Nothing changed. | Leave both keys out; the analysis round writes them (`PUT /work-items/{id}/analysis-facts`). |
| `CORE-409` + `ANALYSIS_LEASE_NOT_HELD` | An analysis-facts write signed by a machine that does not hold the work item's live analysis lease (none taken, another machine's, or expired). Nothing changed. | Take the work item's analysis round first; a round another machine holds is its to write. |
| `CORE-409` + `CLAIM_HELD` | A claim (a host's auto-pull or `pf submit`) of a ready work item from a machine that is not its executor's primary host (its assignee, else its `claim_for` user, else its reporter), or that a project-wide hold stops: one of its analysis `components` is taken by a running, wrapping or paused work item; it is not foundational and a ready or in-flight foundational work item shares a component with it (unless that one waits on it); or the project's running and wrapping work items reach its `max_running`. The detail says which (the ready row's `held_by`). Nothing changed. | Not the executor's host: let it run there (it waits while that host is offline), or change the executor (`pf file edit <id> --assignee <usr>`) or the primary host (`pf machines primary <machine>`) when the owner says so. Otherwise wait: the hold lifts when the holder finishes or the foundational work item has gone first. Raise the cap with `PATCH /api/v1/projects/{p}` `{"max_running": N}` (a maintainer). |
| `CORE-409` + `NO_KNOWN_RED` | A waiver (`pf file release waive`) of a work item that carries no known red, or whose known red is fixed already. Nothing changed. | Name the fix ticket that carries the red (`pf queue` shows it; `pf file show <id>` its `known_red`). |
| `CORE-409` + `NOT_PARKED` | `pf resume` (or `--accept-lost-work`, `--lane-version`) on a work item that is no longer `parked`. | Read the status; a paused one resumes with the same verb, one in preparation is submitted. |
| `CORE-400` + `READY_NEEDS_SCHEDULE` / `READY_NEEDS_BUNDLE` | A create asked for `ready` without being a scheduled filing (`source` `schedule:<name>`) or without a lane. | File it as `draft` (the default) and hand it over the usual way. |
| `DAEMON-518` | A parked work item's aihub capsule head is not the sealed head, and the claiming daemon is not the sealing one or (on the sealing machine) no quarantined scene holds the sealed head. | Continue it on the sealing machine (it continues from the sealed head), abandon with `pf cancel <id>`, or — when the sealed work is gone — `pf resume <id> --accept-lost-work` (clears the seal; recorded as a `parked_seal_abandoned` event). |

## Parked work items

A missing capsule is no longer a startup failure: only the affected work
item is set to the ordinary `parked` status at restart (the reason note
names the cause — "capsule missing at <path>" or "project <p> is not in
the daemon's [workspace] mapping"; a `capsule_missing` /
`project_unmapped` event shows in `pf watch`); nothing is parked
locally, the daemon starts and every other work item recovers. Restore
the mapping if that was the cause, then `pf resume <id>`: a fresh
re-claim from the aihub capsule chain plus the task-repo carrier refs
(`refs/pf-task/<name>`); the dead scene is quarantined, completed steps
are not re-run, and work published after the last push is lost.

A parked work item has these exits: `pf resume <id>` (another round),
`pf resume <id> --replan` (back to `draft` for a new direction) or
`pf cancel <id>` (abandon). `pf wrap` does not apply to a parked work
item with a bundle — there is no completed run to wrap, and the daemon
refuses with DAEMON-409.

## The other human moves

The full set of human moves on a run that is not simply going (pause,
resume, cancel, the wrap verdicts) is the [user guide's when-things-go-wrong
section](../user-guide.md); the verb shapes are the commands' own
fragments ([commands](commands.md)).