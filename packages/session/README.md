# Session

`@polyforge/session/service` supplies `sessions({ state, workspace, adapters, publish? })`.
Use a single owner for a state root. The station authorizes the operation before
calling the service; the launch profile and environment come from trusted assembly,
not a request. No new network operation is mounted here.

- `await start(principal, { harness, cwd, requested?, profile? }, signal?)` returns
  the session including `id` after the adapter starts. A step uses
  `{kind:'step', env, access?, capsuleDir?, secrets?}`. Supply the dispatch
  environment and optional exclusions per launch. Keep these out of events and
  records. A task uses `kind:'task'`. Ordinary sessions default to interactive.
- `await deliver(principal, { id, text, mode?, images?, sendId? }, signal?)`
  starts a turn or queues a message (follow-up unless steering). Delivery is
  acceptance, not completion. Subscribe before sending. The event sink receives
  `(session/<id>, 'session.row', frame)` and `step.ended` for a step turn end,
  including aborted and interrupted turns. The caller decides whether it got a handoff.
- `stop(principal, {id})` closes a live session, never deletes its rows.
  `await resume(principal, {id, profile}, signal?)` reopens it; supply fresh
  dispatch inputs for restricted profiles. Send the continuation separately.
- `history(principal, {id, tail?, before?})` yields a `RecordPage` from
  `@polyforge/session/model`. Page cursors describe raw entries, not rendered
  row counts. `list(principal)` and `contextUsage(principal, {id})` also work
  when the harness is down.
