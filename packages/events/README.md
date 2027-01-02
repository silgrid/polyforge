# Station events

Use one `createBus()` per station. Pass `bus.publish` to sessions and `bus` to the guard and shared slots. No event log is stored on disk. `topics` builds exact addresses:

- `wi/<hub>/<project>`: `wi.ready`, `wi.submitted`, `wi.closed`, `wi.held`, `ticket.start_failed`
- `run/<hub>/<wi>`: guard changes including `step.handed_off`, `step.ended`, `step.overtime`, `tool.done`, `run.recovered`, `landing.lost`, `landing.granted` when a ticket that queued for the landing lock has it, and `member.changed` when a step is woken by a letter or stops, which has no `seq`
- `session/<id>`: `step.ended`, `step.stalled`, `step.model_wait`, `step.overtime`, `step.quota_wait`: a step or ticket butler waits for its account's allowance, with `until` when it goes on (ISO), or, without one, waits no more; the ticket's `run` topic carries it too, a step's with its `step`, its butler's without
- `mailbox/<address>`: `msg.received`, `msg.status` and `msg.ack` for mailbox state
- `butler/<hub>/<project>`: `butler.state`, a ticket butler's process state with why it is down
- `drafts`: `draft.changed`, the `id` and `state` of a chat reply a session drafts
- `library/<kind>`: `copy.changed` (`kind` is `workflow`, `agent`, `skill` or `automation`), in-memory invalidation when a library copy is written or its editing session changes state (`tool_execution_end` is throttled per kind in station assembly)
- `host`: `slots.changed`; `hub/<name>`: `hub.heartbeat`

Station assembly calls `bindEventSources(bus, {guard, slots, sessions, principal})` in `apps/station/src/events.ts` for `run`, `host` and `session` snapshots. Call its `submitted(hub, project, wi)` after a submit is accepted, `closed(hub, project, wi)` after a ticket's close and `progress(hub, wi, data)` for step progress. Give `HubPorts.publish` the same `bus.publish` to report heartbeat outcomes. Mailbox registers its source; the project program registers its `wi` topic's claimable tickets.

Register `bus.snapshotOf('run', async topic => …)` once at assembly, reading the owning service, not a cache. A more specific slash-delimited prefix wins. A notification-only topic with no source has a null snapshot. Subscribe with `bus.subscribe(topics, since, receive, onError)`; call the returned function to unsubscribe. `since` is null on first use and otherwise the last received `{epoch, seq}` for the same selection. An initial, stale (>10,000 events behind), or foreign cursor yields a reset with `snapshot` keyed by topic and a cursor taken **before** reading. Changes during the read follow it; treat notifications as invalidations, not increments. A failed snapshot ends the subscription; reconnect with the previous cursor.

In React, mount `TopicContext.Provider` with the page's topic source. `useTopic(topic, read, deps?)` runs `read(signal)` on mount, changes, resets and visibility return. Use `undefined` to disable it. Views read from the domain client, not event payloads.
