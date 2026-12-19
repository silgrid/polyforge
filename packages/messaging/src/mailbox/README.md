# Agent mailboxes

`@polyforge/messaging` exports `createMailbox({state, bus, projectOf, deliver})`.
Construct once per station, with the station events bus. `projectOf(sessionId)` looks up
its `{hub, project}` including stopped sessions. Bind `deliver` to the session service:
sample `sessions.hosts.get(input.id)?.status().running` before awaiting
`sessions.deliver(principal, input)` and return `'queued'` if busy, otherwise void.
Forward `session.row` events to `service.sessionRow(sessionId, event)`: only a user
`message_end` with the original `requestId` confirms delivery. After `sessions.resume`,
await `service.resume(id)` **before** the first new prompt to replay unconfirmed mail
using the same ids. Failed delivery sends a separate notice to the project butler.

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

## Directory and addresses

`@polyforge/contract` exports the address grammar: `agent:<UUID>@localhost`
(local agents, with a unique short prefix accepted at entry),
`user:owner@localhost` (the local human ordinary inbox, distinct from the
formal `owner` decision box), `user:<uid>@aihub` and remote
`agent:<UUID>@<MachineID>`. Dispatch tokens and claim credentials are refused
as addresses, and `--to` / `--member` parsing accepts exactly one target.
`@polyforge/messaging` builds a directory from the station's sessions, Guard
executions and bound butlers. `list(actor, filter)` returns `Member` rows with
address, role, channel, optional member key/title, workspace, harness, model,
state and internal scope/dispatch/generation; the default channel contains
recoverable ordinary sessions only, while ticket channels are keyed by Cell,
project, work item and the Guard ledger `run.opened` or settings-bearing
reclaim anchor. Step members are fixed by `step+round+session`; butlers by
their bound generation. `resolve(actor, selector)` returns a unique member,
all candidates when ambiguous, or an unavailable reason, including
`remote-unsupported` for remote machine addresses. Resolve once at entry;
sending later uses the concrete member address.

## Local mail state and replies

The local API (`service.local(actor)`) keeps the concrete `session:<id>` storage
key while accepting `agent:<UUID>@localhost` (or a resolved concrete member) and
`user:owner@localhost` at entry. Ordinary local mail may omit a project; formal
business mail keeps `hub`, `project` and `scope`. The ordinary human box is
separate from the formal `owner` decision box, and ordinary mail to `owner` is
refused. Each new message carries a stable input id (retries with the same id
reuse it), an optional `replyTo`, source, and dispatch/generation facts.

Delivery is written to JSONL before any attempt and adds status rows
`pending -> delivered | failed`: temporary unavailability stays pending,
explicit failure becomes failed and is never retried. A user `message_end` echo
with the matching request id sets `delivered` without marking the message read;
`read` is a separate acknowledgement. Recovery (`resume`) checks the injected
`echoed` history predicate before writing an unconfirmed pending input again.
Explicit failure notifies the original sender once with a system notice that
never triggers another failure notification.

`local.reply(id, {text, inputId?})` looks up the original message's concrete
sender instance and source dispatch, rejects missing or stale targets, and
creates a fresh id for each ordinary reply unless the same input id is retried;
formal owner questions keep their one-reply `ack` path. Only the original sender
or recipient may query status. Cross-machine legacy business delivery and replay
stay on the project group; new remote agent addresses are refused before any
group write or replay.

## Station lookups

`service.questions(scope, wi)` selects unread owner cards for one ticket. The user
can reply to a specific card via `ack`. `service.answer(scope, run, text, by)` records
the writer supplied by the station and sends verbatim to the current session,
or answers the latest open card for the ticket
when there is no session. With neither, it addresses the project butler.
Only the caller can resume a parked run; a message does not change execution state.

`service.message(scope, id)` also finds acknowledged messages after restart.
`service.ownerMessage(hub, id, project?)` returns the guard's `{from:'owner', wi}`
only for an owner's words with a ticket reference, including remote replies.
These are internal station methods, not step operations.

## Project conversations

For cross-machine delivery supply `network({hub, project})` returning the local
`machine`, that project's registered `machines` and the hub's `client` (or return
`undefined` for no network). Resolve remote sessions with `projectOf(id, machine)`.
Send to `<address>@<machine>`. A reply retains its return machine. The receiving
box is local, e.g. `owner`; its message carries `from: 'butler:red/demo@east'`.

Call `await service.poll(scope)` on the station's polling tick. It makes no AIHub
calls without another registered machine in the same hub/project. Sends reuse the
`agents:<project>` group or create it with project contacts. If the caller is the
project's only human, AIHub permits this group to start with just that caller, so
another station can reply without inviting an unrelated user. Ordinary groups still
require another human. The 4096-byte limit applies to the entire JSON
body. A poll reads forward without moving any human read cursor. After restart it
can reread history: local message ids suppress repeated arrivals. A failed poll can
be retried on the next tick. These are ordinary group messages, visible to members;
`to` selects delivery, not group visibility.
