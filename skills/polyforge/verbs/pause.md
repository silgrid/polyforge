# pause — pause a running work item or stop host admissions

For an explicitly requested native host operation, use `pf pause --host`
with no id and no `--profile`. This is a host-account action, not a step
or task action. It stops new admissions in every Cell (submits, claims, the
next step of a running work item, and `pf run sync`, `publish` and `merge` are
refused `DAEMON-409`), not running work, and leaves work items' own pauses alone.
`pf --json pause --host` answers `{"paused":true,"idle":…,"busyCells":[…]}`:
exit 0 and `idle: false` mean the host is paused but still busy; wait and repeat.
Without `--json` it says whether a sync, publish or merge is still running.
Only a sync, publish or merge the host's own tool runs (`pf run sync`,
`publish`, `merge`) keeps it busy. Everything else runs on while the host is
paused, does not keep it busy, and is cut short when the host stops: a step, a
ticket butler's round, a background task, a session, and what a session types
itself, a `git merge`, a `git push`, a release script or a gate.
After the restart a work item goes on by itself. So does a session that was
answering or had background work when a paused host stopped (`pf pause --host`
and then a restart, or an upgrade): it is told to look at how far it got and go
on. One that waited for the user's answer, was stopped or was idle is left alone,
and a background task is recorded `interrupted`. Without the pause, a restart or a
crash tells no session. Native startup with
an outstanding host operation starts paused, except for a readdress: queued
claims and crash recovery wait, and ticket butlers are woken once the host
resumes. The operator or host operation
reopens admission with [`pf resume --host`](resume.md); there is no force
flag. Do not infer host scope from a missing work item.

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

With an id, the daemon performs the close itself: it stops the step that
runs, records the pause and pushes the capsule's revision history. The hub keeps the work item's session, marked
`clean_pause`, so the holder daemon can re-attach it on `pf resume` or `pf answer`.

## Success

`pause requested for <slug> (parked until resumed)` (`--json`: the daemon's raw answer instead). The local run stops but the session is kept; the sealed capsule stays on
disk as the read-only scene a later resume continues from.

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| `DAEMON-404` | This machine has no run of the work item; one it is still claiming (the repos are being cloned) has none yet | It is not running here — pause it on the machine that runs it. One still being claimed: pause it once `pf watch --host` lists it. |
| `DAEMON-500` `Run is busy` | A tool step (sync, publish or merge) runs, and it is not stopped half-way | Not paused. Run it again once that step has ended (`pf watch <id> --once`). |
| `DAEMON-500` `Run is done` / `Run is fail` | The run has already ended | Nothing to pause. |
| `DAEMON-409` `… only a held session claim pauses` | A work item this session works by hand: its claim is not confirmed yet, or its wrap has begun | Run `pf submit <id> --session` again for the first, `pf wrap <id>` again for the second. |
| `DAEMON-409` `… AIHub no longer holds this session claim …` | A session claim that was ended elsewhere; this host dropped it | Nothing to pause; read the work item with `pf file show <id>`. |
| `CORE-*` passthrough | AIHub refused the pause. A run has already stopped here all the same | Read the typed Core verdict — typically the session is no longer this daemon's; act per its detail. |

For a run, an AIHub that cannot be reached is no error: it stops here, and the host
tells AIHub again every few seconds until it answers.

A paused work item is still visible through `pf file show`, and
`pf watch --host` lists it as `paused`.
