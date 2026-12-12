# Agent mailboxes

`@polyforge/messaging/mailbox` exports `createMailbox({state, bus, projectOf, deliver})`.
Construct once per station, with the station events bus. `projectOf(sessionId)` looks up
its `{hub, project}` including stopped sessions. Bind `deliver` to the session service:
`input => sessions.deliver(principal, input)`. After `sessions.resume`, await
`service.resume(id)` **before** the first new prompt. Accepted messages are marked read;
failed delivery leaves them queued and sends a separate notice to the project butler.

Bind trusted identity and project at assembly: `service.for({kind:'butler'}, scope)`
returns a `Mailbox`. `butlerAddress(scope)` is `butler:<hub>/<project>`. Only the user
(`{kind:'user'}`, sender `owner`) may address anyone. A butler may send to owner,
other butlers and its project's sessions and read/ack only its own box. A step
(`{kind:'step', session:id}`) may only send from `session:<id>` to its project butler.
Do not expose the service's resume or bus snapshot hooks as step operations.

- `send(from,to,{text,ref?,options?})` returns `{id}`. It does not change ticket state.
- `inbox(address,{since?,unread?})` returns messages in arrival order. `since` is an
  exclusive message id (unknown cursor returns the full selection). Owner cards are
  unread `owner` messages. `ack(address,id,reply?)` optionally sends a reply carrying
  the original work item and step, then marks the message read.
- Subscribe to `mailbox/<address>`; initial/reset snapshots are unread `Message[]`.
  Butler arrivals publish `msg.to.butler` with the message, other arrivals
  `msg.received`; `msg.ack` carries `{id}`. Acknowledge handled messages so a reset
  can pick up outstanding work. The durable source is `mailbox/<escaped-address>.jsonl`.
