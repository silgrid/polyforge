# wrap — close a work item as terminal

Execution-plane verb: routed to the local daemon (the wrap route). `wrap`
is a terminal outcome: the session ends for good, the capsule is
sealed read-only and pushed, and no re-claim happens automatically.

Before wrapping a work item whose close restates a repo's state, sync that clone first:
SKILL.md session rule 8.

**A work item with no bundle** (a design, decision or tracking ticket
that never runs a workflow) has no daemon job. When the daemon is not
running or has no local job for it, the CLI reads it at AIHub; if it has no bundle and is
queued, paused or blocked, AIHub records the verdict: `wrapped` (or
`failed` with `--fail`), `closed_at` set, and a `work_item_closed` event
with the actor and `--note`. The same people as `pf cancel` may do this
(the reporter, a project maintainer or an admin). Use `wrap` for "it is
done"; `pf cancel` records *canceled* (abandoned). A work item with a
bundle is never closed this way, and an unbound parent only once all its
children are terminal; a bundle-bound parent is an execution ticket like
any other: it waits for its children to merge, runs its own workflow
and is closed by its daemon (`verbs/file.md`, Parents and children).

**Closes arbitrate.** The human path is this verb (or `pause`); the
workflow's own terminal exit is closed by the daemon's recovery engine.
Exactly one close wins: closes of one work item queue behind each other
on the daemon; a later one that finds the first close still retrying
answers `DAEMON-409`, and a close that finds the work item already
terminal answers gracefully
(`already_terminal`), never a hard error. The winner performs the final
commit+push and ends the session exactly once.

## Triggers

- EN: wrap it up / we're done / call it finished / mark it done / close this
  ticket / mark it failed / close it out / end it
- 中文: 收尾 / 完事了 / 结束 / 判完成 / 关掉这张票 / 标记完成 / 收工 / 判失败 /
  结束这个任务

## Command

```
pf wrap <id>          # close with reason=wrap  → terminal success
pf wrap <id> --fail   # close with reason=fail  → terminal failure
pf wrap <id> [--fail] --note "shipped in v2.16"   # a work item with no bundle: the note is recorded
```

`--note` is kept only when AIHub wraps a work item with no bundle; on a
daemon wrap the CLI says on stderr that it was not recorded.

No other outcomes exist on this verb. `--fail` is the owner's failed
verdict on a RUNNING job. It is not a door into a parked workflow: a
work item parked blocked is continued with `pf resume <id>` or abandoned
with `pf cancel <id>`, and `pf wrap --fail` on one is refused (`DAEMON-409`).

**Wrap while the work item is still being claimed** (`pf ops status` shows
`claiming`): the daemon cancels the clone, quarantines the partial
capsule and ends the session `wrapped` (or `failed`) with no seal push —
no agent ran, so the capsule chain is unchanged. If the hub refuses that
close, the daemon falls back to a blocked close: a typed 4xx parks it
(`close_refused`, no retry), and a transient failure is retried with backoff
only until the chain's bound (`retry_exhausted`).

## Success

A work item with no bundle: `<slug> closed at aihub (no bundle): status
wrapped` (or `failed`); `--json` prints AIHub's work item record.

Human mode: `wrap requested for <slug>` (or `fail requested for <slug>`);
`--json` prints the daemon's raw answer instead — `sealed`, or
`already_terminal` with the server-side status when the work item had
already closed. After the close lands, the work item is terminal
(`wrapped` / `failed`) and disappears from the local jobs list. A second
wrap answers the graceful `already_terminal` shape, not an error.

After a wrap is presented as complete, read the work item's delivered
follow-ups: run the Ingest and Present steps in `verbs/followup.md` (the PR
body's follow-up section or the capsule's `artifacts/delivery.md`; with no PR
and no delivery note, or neither reachable, say so and ask — never assume the
list is empty).

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| `DAEMON-404` | No local job and the work item is not blocked or terminal on the server | It is not running here — check `pf watch <id> --once`; if it runs elsewhere, wrap it there. |
| `DAEMON-409` `the work item is parked blocked …` | A close of a work item parked blocked on an incomplete result (polyforge#116) or by a pause during its claim: a parked workflow never completed, so there is nothing to seal — a `wrap` (success), a `--fail`, or a `pause` of a parked workflow is all refused; there is no hub verdict door for a parked `--fail` (the terminate door is deleted, polyforge#149) | Use `pf resume <id>` to continue it, or `pf cancel <id>` to abandon it — those are the only two exits of a parked workflow. |
| `DAEMON-404` with `<id> has no running job on this daemon; if it is parked blocked …` | `--fail` on a work item with no local job (most often one parked blocked on an incomplete result, polyforge#116). The CLI makes NO hub call, terminates nothing and exits non-zero (the wrap did not happen): a parked workflow has exactly two owner moves, and neither of them is this verb | Continue it with `pf resume <id>`, or abandon it with `pf cancel <id>`. The work item stays blocked until one of those runs. |
| `DAEMON-409` `the close is parked …` / `the release of this work item is parked …` | The work item's previous driver Run did not stop within its bounded teardown and may still be writing the capsule, so the close (or pause) — or the daemon's release of a session that is no longer its own — waits: nothing is pushed, saved, sealed or quarantined next to it | Nothing to redo: the close finishes by itself once that Run exits (`pf watch <id> --once` shows `close_parked`, then the close's own events); a daemon restart also finishes it. Do not repeat the verb meanwhile — it gets the same answer. |
| `DAEMON-409` | The job's close is already in progress: it is retried with backoff up to the chain's bound (24 hours from the first retry), or the record is parked after a typed 4xx refusal or `retry_exhausted` — an exhausted chain's answer says `retry chain is exhausted` | Wait only while it is still retrying. If the answer says the retry chain is exhausted, or `pf watch <id> --once` shows `close_refused`, `session_verify_outage` or `retry_exhausted`, the close will not settle by itself: fix the credential or hub state and restart the station (the workstation launcher runs it), which reconciles the record afresh. `pf cancel <id>` frees only the hub side. |
| `CORE-*` passthrough (e.g. `CORE-403`, `CORE-409`) | The server-side session end was refused | The typed Core verdict arrives verbatim — typically the session is no longer this daemon's to end; act per its detail. |
| `DAEMON-500` | The close failed on the daemon side | The job is left mid-seal, recorded as such; the next daemon start finishes the close. Check the daemon log before retrying. |
| `dial unix …` | The station is not answering | Nothing is executing here — tell the owner to start the station (the workstation launcher runs it) (or check `--socket`). A work item with no bundle needs no daemon. |
| `AUTH-403` | A work item with no bundle, and you are not its reporter, a project maintainer or an admin | Ask one of them to wrap it. |
| `CORE-409` `OPEN_CHILDREN` | A work item with no bundle that has child tickets not yet terminal (an unbound parent) | Wrap, fail or cancel the children first, then wrap the parent. |
| `CORE-409` / `CORE-410` | A work item with no bundle changed between the read and the wrap: a bundle was bound to it, or it became terminal | Check `pf file show <id>`: with a bundle it is an execution ticket (its daemon wraps it); if terminal, there is nothing to do. |
| `HTTP-404` `… upgrade aihub first` | A work item with no bundle, and the AIHub is older than this `pf` (no wrap route for it) | AIHub must be upgraded first (it ships before the CLI); until then the ticket cannot be wrapped. |
| `DAEMON-400` `the working directory … is a workspace of N Cells …` | In a shared directory (one directory several Cells map, each with its own projects), the argument is a `wi_…` id (it names no project) or a slug whose project picks none of those Cells — local refusal, exit 1, nothing sent | Nothing was wrapped. Name the work item as `<project>#<seq>`; `--profile` only when the owner names the Cell — if the owner did not say which project or Cell, ask, never pick one yourself. |

A `--fail` close is permanent for this work item: the CLI refuses any later
submit of it up front (`terminal (failed)`), and only a brand-new work item
can carry the work forward. Delivery is not a wrap concern (`verbs/ship.md`).
