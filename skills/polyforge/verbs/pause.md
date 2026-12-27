# pause — pause a running work item or stop host admissions

For an explicitly requested native host operation, use `pf pause --host`
with no id and no `--profile`. This is a host-account action, not a step
or task action. It stops new admissions, not running work. With `pf --json
pause --host`, exit 0 and `idle: false` mean the host is paused but still
busy; wait and repeat. Native startup with an outstanding host operation
starts paused. The operator or host operation reopens admission with
[`pf resume --host`](resume.md); there is no force flag. Do not infer host
scope from a missing work item.

Execution-plane verb: routed to the local daemon (the pause route: a close
of the current run with reason `paused`). The daemon seals the
capsule read-only and closes the session as `paused`; the work item
becomes `paused`. The session is KEPT (it is not cleared like a
wrap/fail/block). `pf resume <id>` continues it as it was, `pf answer <id>`
continues it with the owner's words: either clears `clean_pause` on the hub
and tells the holder daemon, which re-attaches to the kept session and
continues in place (a holder that was down attaches on its next start). A
parked work item continues only with `pf answer`.

## Triggers

- EN: pause it / stop it for now / hold on / park this one / freeze it
- 中文: 暂停 / 先停一下 / 挂起 / 停一停 / 先放一放

## Command

```
pf pause <id>
pf pause --host
```

With an id, the daemon performs the close itself: the final commit and the
push of the capsule's revision history, then its local run (the agent
process tree) stops. The hub keeps the work item's session, marked
`clean_pause`, so the holder daemon can re-attach it on `pf resume` or `pf answer`.

## Success

`pause requested for <slug>` (`--json`: the daemon's raw answer instead). The local run stops but the session is kept; the sealed capsule stays on
disk as the read-only scene a later resume continues from.

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| `DAEMON-404` | No local job for this work item on this machine | It is not running here — pause it on the machine that runs it. |
| `DAEMON-409` `… is wrapping up (its wrap step runs) …` | The lane's wrap step runs: the work item is wrapping up and a wrap step is never paused half-way | Let the wrap finish (`pf watch <id> --once`), or close the work item now with `pf wrap <id>` if the owner says so. |
| `DAEMON-400` `the working directory … is a workspace of N Cells …` | In a shared directory (one directory several Cells map, each with its own projects), the argument is a `wi_…` id (it names no project) or a slug whose project picks none of those Cells — local refusal, exit 1, nothing sent | Nothing was paused. Name the work item as `<project>#<seq>`; `--profile` only when the owner names the Cell — if the owner did not say which project or Cell, ask, never pick one yourself. |
| `DAEMON-409` `the close is parked …` / `the release of this work item is parked …` | The work item's previous driver Run did not stop within its bounded teardown and may still be writing the capsule, so the close (or pause) — or the daemon's release of a session that is no longer its own — waits: nothing is pushed, saved, sealed or quarantined next to it | Nothing to redo: the close finishes by itself once that Run exits (`pf watch <id> --once` shows `close_parked`, then the close's own events); a daemon restart also finishes it. Do not repeat the verb meanwhile — it gets the same answer. |
| `DAEMON-409` | The job's close is already in progress: it is retried with backoff up to the chain's bound (24 hours from the first retry), or the record is parked after a typed 4xx refusal or `retry_exhausted` — an exhausted chain's answer says `retry chain is exhausted` | Wait only while it is still retrying. If the answer says the retry chain is exhausted, or `pf watch <id> --once` shows `close_refused`, `session_verify_outage` or `retry_exhausted`, the close will not settle by itself: fix the credential or hub state and restart the station (the host's service manager runs it), which reconciles the record afresh. `pf cancel <id>` frees only the hub side. |
| `CORE-*` passthrough | The server-side pause was refused | Read the typed Core verdict — typically the session is no longer this daemon's; act per its detail. |
| any code, `session-end(paused) failed (record left paused; …)` | The local run stopped and the record is paused, but aihub did not take the pause | Run `pf pause <id>` again: it replays the pause once aihub answers (a station restart does too). Meanwhile a repeat answers `DAEMON-503` (aihub still unreachable, nothing changed), or `DAEMON-409` when the session is no longer this machine's (the record is released) or an operator resume cleared `clean_pause` in between. |
| `DAEMON-500` | The close failed on the daemon side | The job is left mid-seal, recorded as such; the next daemon start finishes the close. Check the daemon log before retrying. |
| `dial unix …` | The station is not answering | Nothing is executing here — tell the owner to start the station (the host's service manager runs it) (or check `--socket`). |

**Pause while the work item is still being claimed** (`pf watch --host` shows
`claiming`: the capsule and task repos are still cloning, no agent ran
yet): there is no scene to keep a paused record for, so the daemon
cancels the clone, quarantines the partial capsule and ends the session
**parked** (event `claim_paused_ended_blocked`). Continue it with
`pf answer <id>` — the parked door (owner/maintainer/admin) re-claims
it from the start; `pf cancel <id>` abandons it.

A paused work item is still visible through `pf file show`; its live
execution view is gone (the local job is sealed).
