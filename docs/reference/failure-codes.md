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
| `DAEMON-516` | Re-claim clone refusal: the capsule clone failed for a work item with published progress (or its progress cannot be determined), so a local init — which would restart the workflow at step 1 — is refused. The claim is abandoned back to blocked. | Fix aihub reachability / credentials, then `pf resume <id>`. |
| `CORE-410` | Cross-machine holder deregistered (or the WI has no holder machine): the queried work item's machine row is gone. | The owner re-registers the machine or the WI is re-claimed elsewhere; `pf watch` will then resolve the new holder. |
| `CORE-413` | Message text/artifact over the bound (4096 bytes text; 4 MiB artifact). | Shorten the text or read a smaller artifact. |
| `CORE-422` | Secret-shaped message content (key prefix, 64-hex run, PEM private key, cloud/LLM key). | Remove the secret; nothing was stored. |
| `CORE-429` | Anti-flood cap: 60 messages per sender per rolling 60 s. | Wait and retry; excess stores no row. |
| `CORE-501` | The holder machine does not advertise the requested capability (`progress.query` / `artifact.read`). | Upgrade that machine's daemon; no fallback data is invented. |
| `CORE-503` | The holder did not answer the relayed query within 5 s (or the relay dropped it). | Retry `pf watch`; an aihub restart drops in-flight relays by design. |
| `CORE-504` | The holder machine's heartbeat is stale; stale progress is never rendered. | Restart/repair that machine (detail names it and the heartbeat age) or re-claim the work item. |
| `CORE-403` + `PROJECT_DEACTIVATED` | The work item's project is deactivated: the server refuses every write that does work on it — creating or modifying work items, comments, submits and claims (the daemon's auto-claim rides the same door; its ready queue proposes nothing of a deactivated project), resume execution, dependency writes, the machine face's attrs write and memory writes — naming the project; reads keep answering. | Restore the project (`pf projects restore <id-or-name>`, a maintainer or an admin — the console's project picker restores in place), then retry; nothing was written. |
| `CORE-409` + `NON_TERMINAL_WORK_ITEMS` | `pf projects deactivate` was refused: the project still has queued, running, paused or blocked work items, every one listed. Nothing was canceled or changed. | Let the work finish, or wrap / fail / cancel each listed ticket first, then deactivate again. |
| `CORE-409` + `LEASE_HELD` | A ticket's analysis round is held by another request (polyforge#246): `pf file analysis redo` or the create-time analysis met a round another machine registered. The `extra` names `machine_id`, `request_id` and `expires_at`; the daemon answers `DAEMON-409` with the same three. Nothing was queued or written. | Wait for that analysis (it ends with its task, the round with it), or — when that machine is gone — for the round to lapse at `expires_at` (5 minutes after its last renewal), then retry. |
| `CORE-409` + `LEASE_LOST` | A write fenced by an analysis round (the redo marker, a task's draft) came after the round lapsed, was released or another machine took the ticket over. The daemon answers the task `DAEMON-409`; the ticket is byte-identical and the write is not retried. | Nothing to repair: the current round's analysis carries on. To analyze again, `pf file analysis redo <id>` once no round holds the ticket. |
| `lock_busy` (a schedule run's result, not an error code) | A locked schedule's run found its AIHub lease (kind `schedule`, the project's) held by another host (`CORE-409 LEASE_HELD` underneath); the run's detail names that machine and when the lease lapses. No check ran, nothing was filed. | Nothing to repair: the holder runs it; the next fire tries again. A host that died holding it frees it within 120 s. |
| `CORE-409` + `IDEMPOTENCY_ABSENT` | A create that carried an idempotency key (a schedule's file action) reached an AIHub that ignores keys — it answered no `X-Pf-Idempotency` header. The refusal names the work item that AIHub may just have filed; the run stops there (`action_error`). | Upgrade the AIHub (deploy/sql/v0.3.5 and its release); until then the schedule's run files each time it fires. |
| `DAEMON-518` | A blocked work item's aihub capsule head is not the sealed head, and the claiming daemon is not the sealing one or (on the sealing machine) no quarantined scene holds the sealed head. | Continue it on the sealing machine (it continues from the sealed head), abandon with `pf cancel <id>`, or — when the sealed work is gone — `pf resume <id> --accept-lost-work` (clears the seal; recorded as a `blocked_seal_abandoned` event). |

## Blocked work items

A missing capsule is no longer a startup failure: only the affected work
item is set to the ordinary `blocked` status at restart (the reason note
names the cause — "capsule missing at <path>" or "project <p> is not in
the daemon's [workspace] mapping"; a `capsule_missing` /
`project_unmapped` event shows in `pf watch`); nothing is parked
locally, the daemon starts and every other work item recovers. Restore
the mapping if that was the cause, then `pf resume <id>`: a fresh
re-claim from the aihub capsule chain plus the task-repo carrier refs
(`refs/pf-task/<name>`); the dead scene is quarantined, completed steps
are not re-run, and work published after the last push is lost.

A blocked work item has exactly two exits: `pf resume <id>` (continue)
or `pf cancel <id>` (abandon). `pf wrap` / `pf wrap --fail` do not apply
to a blocked work item — there is no completed run to wrap or fail, and
the daemon refuses with DAEMON-409.

## The other human moves

The full set of human moves on a run that is not simply going (pause,
resume, cancel, the wrap verdicts) is the [user guide's when-things-go-wrong
section](../user-guide.md); the verb shapes are the commands' own
fragments ([commands](commands.md)).