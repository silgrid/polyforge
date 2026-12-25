# Agent mailboxes

`@polyforge/messaging` exports `createMailbox({state, bus, projectOf, network,
deliver, admitMail, echoed, validateReply, notifyFailure, available, dispatchOf,
resolveButler, butlerTicket, ticketOpen, ticketClaimed, ticketSlug, formal, formalRoute, recordFormal,
formalState, formalUndelivered, machines, members})`. `members` is the ticket
member-file port: `fixedStep(session)` maps a public Step session to its fixed
`agent:<UUID>@localhost` mailbox (`session:<UUID>` internally), and `resolve(address)`
maps a fixed Step or ticket-butler address to its current or woken session, or the
logical butler box when the ticket butler is down; an ended ticket's butler has no
target, and a letter to it is refused with `票已结束`.
Construct once per station, with the station events bus. `projectOf(sessionId)` looks up
its `{hub, project}` including stopped sessions. `admitMail` is the Station's admission
of one stored message: it resumes a stopped ordinary session through its interactive
profile, attaches a bound butler, validates an active Step dispatch, and otherwise calls
the session service's `admit` (never pre-reading busy); accepted, deferred and explicit
failure stay distinct. `available` subscribes to the session service's `onAvailable`; Step mail may wait
with `steer` and retries when the runtime reports the running turn can steer. `echoed` checks
the session history before an unconfirmed pending input is written again. A failed
message sends one deterministic `failure:<message.id>` system notice to the original
sender and never recurses; repeated recovery and restart complete only missing
failure notices for failed ordinary mail without republishing an existing notice,
while formal owner answers stay on `formalUndelivered`. Ordinary
delivery wraps the model prompt with the source, message id and reply-by-id line;
formal owner text is kept verbatim. `recover()` rechecks pending ordinary mail without
reviving archived objects, and an unresolved logical butler stays pending.

Forward `session.row` events to `service.sessionRow(sessionId, event)`: only a user
`message_end` whose `requestId` matches a stored input confirms delivery, setting
`delivered` without marking it read. A Step holds its ordinary mail while the brief is
not yet accepted; `resume(id, 'formal')` replays formal owner answers before the brief,
and `resume(id)` releases the held ordinary queue. For a continuable Step, execution
validates the live dispatch and calls `takeForDispatch(id, dispatch)`; a claimed input is
excluded from flush until its echo confirms it, and `expireDispatch` fails anything still
pending when the dispatch closes, except that station-restart cleanup retains a pending
formal owner answer for a directly resumed Step to replay once before the brief (already
echoed only becomes delivered; ordinary mail still expires). A decision, different
dispatch or claim loss closes the retained delivery. `formalState` also completes
an interrupted failure for a pending or consumed execution record without sending
the text again. A formal owner answer goes to `recordFormal` /
`formalUndelivered` (execution's consumed per-ticket record) before the message
turns failed, so a write failure stays pending for retry, instead of an ordinary
sender notice. `formalRoute` keeps a non-active Step answer out of direct session
delivery and records do not leave a second unread butler copy. `machines(cell?)` normalizes only the selected Cell's local Machine ID while
legacy session@machine addresses keep the cross-machine transport.

Ticket members have fixed addresses from the moment the run opens: a session Step's
mailbox is stored under its fixed `agent:<UUID>@localhost` address (as `session:<UUID>`),
and the sender `from`, reply target, echo lookup and `hold`/`resume`/`expireDispatch`
all use that fixed address. Ordinary mail between ticket members (Steps and the ticket
butler) carries no dispatch stamp or round, so it stays deliverable when the target
session is replaced or a round changes; formal owner answers keep their dispatch and
round validation. A letter to a sleeping fixed Step stays `pending` and is handed to
the station's admission port to wake the Step; delivery failures leave one failure
notice in the sender's fixed mailbox. `resume(id, kind, onBoundary?)` releases held
ordinary mail (`formal` replays owner answers before the brief); continuation mail is
prefaced by the station's delivery layer, not stored in the message. `pending(addresses?)`
lists undelivered mail, `failPending(address, reason, only)` fails only the matching
pending letters when a wake fails (outsider owner mail stays queued), and
`expireTicket(scope, wi, reason)` runs when the ticket reaches a terminal status, or this
host turns out not to hold it any more: it
fails the pending mail of that ticket's fixed members, of its butler's session and of
the logical butler box where the letter names the ticket, and marks its unanswered
owner questions read. Other tickets stay untouched.

Bind trusted identity and project at assembly: `service.for({kind:'butler'}, scope)`
returns a `Mailbox`. `butlerAddress(scope)` is `butler:<hub>/<project>`. Ordinary local
mail goes through `service.local(actor)` from `user:owner@localhost` or a concrete
`session:<id>`; ordinary mail never uses the formal `owner` address. A butler may send
to owner, other butlers and its project's sessions and read/ack only its own box; with
`wi` it reads/acknowledges only that ticket's mail in the logical box.

A project has no butler of its own, so a letter to `butler:<hub>/<project>` goes by the
ticket it names:

| Letter | Goes to |
|---|---|
| names a running ticket, and its sender is not that ticket's butler | that ticket's butler; it waits in the logical box until the butler is up |
| any other from a session, a step or a butler | `user:owner@localhost` |
| any other from the owner | refused: `这张票没在跑，请用「开聊」`, or `没写是哪张票，请在会话里问` when it names none |

A letter from another machine takes the same route where it arrives, except that the
owner's goes to that machine's `user:owner@localhost` instead of being refused; a replay finds it where it first
went. The owner's formal words (`owner`) never take this route. A step (`{kind:'step', session:id}`) sends from its fixed member
address to its own ticket's steps and butler (whatever ticket the letter is about), and reads only its own mailbox. A fixed ticket-butler
address routes to the current session (or logical box) and keeps the generation
migration path; a ticket butler sending from its fixed address still reads its
concrete session box.
Do not expose the service's resume or bus snapshot hooks as step operations.

- `send(from,to,{text,ref?,options?})` returns `{id}`. It does not change ticket state.
- `inbox(address,{since?,unread?})` returns messages in arrival order. `since` is an
  exclusive message id (unknown cursor returns the full selection). Owner cards are
  unread `owner` messages. `ack(address,id,reply?)` optionally sends a reply carrying
  the original work item and step, then marks the message read.
- Subscribe to `mailbox/<address>`; initial/reset snapshots are unread `Message[]`.
  Every arrival publishes `msg.received` with the message, delivery state changes
  publish `msg.status`, and `msg.ack` carries `{id}`. Acknowledge handled messages so
  a reset can pick up outstanding work. The durable source is
  `mailbox/<escaped-address>.jsonl`.

A letter to `user:owner@localhost` about a ticket gets that ticket's `slug` from
`ticketSlug(scope, wi)` as it is written, when the ticket has a run here; a stored
letter is not changed.

`service.notices(prefix)` lists the system notices in `user:owner@localhost` whose id
starts with `prefix`, and `service.retract(id)` takes one back. That appends
`{"retract": id}` to the box: the message stays in the file and in the arrival order,
so a `since` that names it still works, but no listing returns it.
`service.mailed()` is the set of local boxes the owner has exchanged ordinary mail
with, in either direction.

## Directory and addresses

`@polyforge/contract` exports the address grammar: `agent:<UUID>@localhost`
(local agents, with a unique short prefix accepted at entry),
`user:owner@localhost` (the local human ordinary inbox, distinct from the
formal `owner` decision box), `user:<uid>@aihub` and remote
`agent:<UUID>@<MachineID>`. Dispatch tokens and claim credentials are refused
as addresses, and `--to` / `--member` parsing accepts exactly one target.
`@polyforge/messaging` builds a directory from the station's sessions, Guard
executions and bound butlers. `list(actor, filter)` returns `Member` rows with
address, role, optional member key/title, workspace, harness, model,
state and scope (Cell, project, work item)/dispatch/generation; without a filter
it returns recoverable ordinary sessions only, and for a step its own ticket's
steps and butler, the only members a step sees. Every session step of an open run is listed under its fixed address, with its current
session and round (`0` before a formal dispatch), and its ticket butler by the latest
bound generation keyed by Cell, project and ticket (`wi`). `resolve(actor, selector)` looks a name up in the
ticket of the step or ticket butler that asks and among every visible member otherwise, narrowed by
`wi`, `project` and `workspace`; it returns a unique member,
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
`read` is a separate acknowledgement. Recovery checks the injected `echoed`
history predicate before writing an unconfirmed pending input again and actively
rechecks pending ordinary mail on station rebuild without reviving archived
sessions or closed dispatches. Explicit failure notifies the original sender once
with a system notice that never triggers another failure notification.

`local.reply(id, {text, inputId?})` looks up the original message's concrete
sender instance and source dispatch, rejects missing or stale targets, and
creates a fresh id for each ordinary reply unless the same input id is retried; a reply
to a ticket butler's replaced session goes to that ticket's present butler;
formal owner questions keep their one-reply `ack` path, and a consumed card
refuses a different reply. Only the original sender or recipient may query
status. Cross-machine business delivery and replay stay on the project group and
enter the same receive path; new remote agent addresses are refused before any
group write or replay.

`migrateSession(scope, sessionId, wi)` moves the unread pending mail of a ticket's
replaced butler session to its present butler, or to the logical box while none is up.
`migrate(scope, target, wi)` hands the mail that waited in the logical box for one
ticket to that ticket's butler once it is up. Its formal owner messages go by
`handOver(scope, wi)`, which the station also calls before a ticket's butler starts, so
the first prompt has them; it moves nothing while `ticketClaimed` says this host does
not hold the ticket, since a run whose claim is released would use the words up. A
formal owner message is routed through the Station's `formal` callback into the current active Step or recorded for execution.
The original id is kept, the destination is persisted before the source record is
acknowledged and marked delivered, and a rerun neither duplicates nor re-delivers it.
`formalState` skips a consumed or already-pending
answer by its original id without notify or forwarding to a new Step round. Lookups
prefer the concrete session copy and recovery includes read-but-pending inputs; a
final failure from an AIHub user sends one durable notice to the local human box.
Ordinary Step-to-Step mail is not round-bound, so replies stay valid after a new
session or round while formal owner answers keep their dispatch validation;
explicit cross-machine scopes are kept rather than replaced by another Cell.

## Station lookups

`service.questions(scope, wi)` selects unread owner cards for one ticket. The user
can reply to a specific card via `ack`. `service.answer(scope, run, text, by)` records
the writer supplied by the station and sends verbatim as a formal owner input to an
active Step with its dispatch; an answer with no active Step is persisted for
execution's recovery event instead of being delivered to a butler session. With
`released` (the run's claim is gone and the ticket starts anew) the answer stays in the
logical box, outside the capsule, until `handOver`. A
pending or failed formal answer reports that disposition instead of promising another
dispatch.
Only the caller can resume a parked run; a message does not change execution state.
`service.ownerMessage(scope, id)` returns a stored message only when it is a formal
owner input in scope.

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

The station's Host-scoped local operations expose the same mailbox through the
directory (`agent:<uuid>@localhost`, unique short lookup and explicit
candidates) and `send`, `reply`, `inbox` and `status`: a local CLI user
speaks as `user:owner@localhost`, an interactive Agent must match its active
Station session, and Step/butler callers keep their verified bound dispatch
and project scope. Only the original sender or recipient may read status, and
replies keep their original message link without marking it read.

`direct-replies.ts` stores the source Station's outbound summary index under
`<state>/direct-replies.json` and polls only indexed direct conversations with
the existing `listMessages` `after` paging. Each reply that matches the peer,
conversation and original message is written once to the original Agent's
concrete local mailbox; the cursor advances only after that local write and the
reply-ID dedupe record, while human read state stays untouched.
