# Agent mailboxes

The mailbox service lives across six modules under `packages/messaging/src/mailbox/`:
`index.ts` assembles the service and exports its ports and types, `address.ts` resolves
addresses and actors, `delivery.ts` owns delivery, waits, retries, halts, dispatch
take/expire, migration and all shared in-flight state, `holder.ts` answers who owns or
still holds a letter, `formal.ts` handles formal owner answers and bound ticket mailboxes,
and `local.ts` handles local send/reply, turn standing and rounds (backed by `model.ts`,
`store.ts`, `rounds.ts` and `outbox.ts`).

`@polyforge/messaging` exports `createMailbox({state, bus, projectOf, inProject, turnWord, agent,
admitMail, echoed, validateReply, notifyFailure, available, dispatchOf,
resolveButler, butlerTicket, ticketOpen, ticketClaimed, ticketSlug, formalRoute, recordFormal,
formalState, formalUndelivered, members, heir, saved, inTurn, taskFailed})`. `agent(session)` names an ordinary
session and says whether it is archived; undefined is one this host does not have. `members` is the ticket
member-file port: `fixedStep(session)` maps a public Step session to its fixed
`agent:<UUID>@localhost` mailbox (`session:<UUID>` internally), and `resolve(address)`
maps a fixed Step or ticket-butler address to its current or woken session, or the
logical butler box when the ticket butler is down; an ended ticket's butler has no
target, and a letter to it is refused with `工单已结束`.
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

`heir(session)` names the session that took over from one, the last of a chain, else the session itself.
`now(address)` is a box by that rule, and every comparison of a letter's writer or reader with a session goes
through it: letters to the old address are stored in the new box, the new session answers, follows and closes
the matters of the old one, and a round shows it as the party. Nothing already delivered moves. What still
waits in an old box is put into the new one by `flush` of the old address and by `recover()`, with its done
mark, and the old box takes it again should the handover be undone. A letter over AIHub that nobody read is
given back under the address that last wrote in its matter, else the box it came for (`first`).
`passOn(letter, to, more)` is the one exception to that: when the next model of an agent takes over a task,
the letter itself, already delivered, goes into the box of the new session as a new one, under its id, and
`more` stands below its words. The old box keeps its copy retracted, and so it does for a task
still waiting in it, so only the new session owes the answer, whatever
becomes of the old one. The answer is keyed by that id, so the two
sessions give one between them.
`reached(address)` lists the letters of the new box and the old ones together, to tell whether an answer came.

Hand the sessions' `session.row` frames, which are not on the bus, to `service.sessionRow(sessionId, event)`: only a user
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
delivery and records do not leave a second unread butler copy.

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
lists undelivered mail, `awaits(address)` says whether one address has any, reading its letters alone,
`failPending(address, reason, only)` fails only the matching
pending letters when a wake fails (outsider owner mail stays queued), and
`expireTicket(scope, wi, reason)` runs when the ticket reaches a terminal status, or this
host turns out not to hold it any more: it
fails the pending mail of that ticket's fixed members, of its butler's session and of
the logical butler box where the letter names the ticket, and marks its unanswered
owner questions read. Other tickets stay untouched.

A letter to a session its writer started (`agent().startedBy`) is a task: it is stored with
`task`, `own` or `shared`. Each turn's standing (`turnWord`: `own`, `mate` or none) is decided and
stored on the session when the turn opens, and `wordOf(session, letter)` decides for a letter:
`own` for the owner's words, for an `own` task's answer, and for a letter from another session on
this host unless that session was working for a teammate; `mate` for a letter carrying `forMate`,
for a teammate's letter (straight, passed on by the liaison, or another host's `stopped` notice),
and for an answer to a `forMate` task (including combined hand-backs where any task carried
`forMate`); none (clearing the stored value) for a plain `shared` task's answer, for another host's
own-session letter, or for another host's own-session `stopped` notice. Turns opened by the harness
itself (in-session timers, background work) or by the host's own words (restart go-on, handover, backup model
switch, quota recovery, delivery notices) keep the previous turn's value (an agent's scheduled timer
opens as the owner's own word, `own`); handover and model
failover copy it to the new session. Every letter written in a `mate` turn carries `forMate`, not
only tasks. A word the user puts into a running turn leaves it what it is. When a session dispatches
a task, `turnWord(session)` decides `own` or `shared` (falling back to `shared` if public, `own` if
private, when none is stored). An `own` task has `task=yes` (`taskWords`) in its letterhead, which
only the host writes and by which the session knows it, and opens with the owner's authorization; a
`shared` one opens as any letter of the owner's sessions does. Both end by saying that the host
takes the last answer back. `src/hand-back.ts` does that: it replies to the last task delivered, under the fixed id
`result:<task id>`, for every task not answered yet, unless the session answered that letter
itself (read from `replyTo`). An agent that answers a letter to it carrying `task` itself gets
a fresh `result:<id>` for each reply, so a started session's own answer is shown as its result
too; its other letters and those of other sessions keep ordinary ids. Which turns work on a
letter is decided there in one place (`worksOn`). When the starter stops the session, the reply
is stored as read and wakes nobody.

What the dispatched step of a run writes to an agent it started is an `own` task too, saved in the same turn of the
guard as the handoff (`inTurn`), so neither slips past the other. `open(id)` names the tasks such a session still owes an
answer, letters on their way included, and holds the handoff back. `ends(id, act, words)` runs `act`, which stops, archives
or deletes one, with its letters held; once that went well it answers all that is open in one letter and gives up
the letters it never got, and when `act` fails the task stays open; `undelivered` does it for a letter that fails later.

A letter that asks something is followed instead (`src/progress.ts`, `createProgress`): one the side that
opened the matter wrote last, from a session or ticket butler, and no task. From the turn it opened on, by the
same `worksOn`, the reading host keeps in memory the tools used, the command that runs and since when, and reads
the last words said from the session's history; `letters-in-hand.json` in the state directory names the letters
in hand for the next start. `standing(letter, reader)` is what the writer may know of it.
`createHandBack` says when a session stopped, for both. A letter then left without an answer is
told to its writer once, never one a ticket's butler read: here as the system notice `stopped:<letter>`, over
AIHub as an answer whose id is `msg_stopped-<letter>`, which the writer's host stores as a
notice. Another turn ends the letter before it at once, but for a further letter of the same matter, which takes
its place. Background work that ran before the letter came is not the letter's: it holds the notice back no
longer than the turn, and while there was any, a turn the harness opens by itself ends the letter. Once the
user has put a word into the turn, the last words told stay those said before it. What goes over AIHub about a session that is not public concerns the letters of the
user's own other hosts alone.

Bind trusted identity and project at assembly: `service.for({kind:'butler'}, scope)`
returns a `Mailbox`. `butlerAddress(scope)` is `butler:<hub>/<project>`. Ordinary local
mail goes through `service.local(actor)` from `user:owner@localhost` or a concrete
`session:<id>`; ordinary mail never uses the formal `owner` address. A butler may send
to owner, other butlers and its project's sessions (`projectOf(session)` for a step or a
ticket butler, `inProject(session, project)` for an ordinary session, which belongs to every
project of its workspace) and read/ack only its own box; with
`wi` it reads/acknowledges only that ticket's mail in the logical box. `ownerInbox(query?)`
reads the formal `owner` box, which every project of this host shares.

A project has no butler of its own, so a letter to `butler:<hub>/<project>` goes by the
ticket it names:

| Letter | Goes to |
|---|---|
| names a running ticket, and its sender is not that ticket's butler | that ticket's butler; it waits in the logical box until the butler is up |
| any other from a session or a butler | `user:owner@localhost`; from a session with the project it names, or the only one of its workspace |
| any other from the owner | refused: `这张工单没在跑，请用「开聊」`, or `没写是哪张工单，请在会话里问` when it names none |

The owner's formal words (`owner`) never take this route. A step (`{kind:'step', session:id}`) sends from its fixed member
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
so a `since` that names it still works, but no listing returns it. `service.unsent(letter,
reason)` puts the owner's notice `unsent:<letter>` there: a letter a session wrote was not
delivered; `sent` keeps when that was written and to whom. It is written before the session's own
notice, whose presence in whichever box stops a recovery from writing
either again, and not for a local letter whose `send` already answered `failed`: that is an error
of the command that wrote it (`arrived`, `packages/messaging/src/local-mail.ts`). An automatic
hand-back conclusion the starter refuses is the exception: `src/hand-back.ts` writes this notice
after the send answered `failed`, which is after the session's own notice is stored, and a host
stopping in between leaves the owner without it; recovery does not write it.
`packages/messaging/src/notices.ts` turns the listing into the page's system notices: a title, the
reason, and the ticket (with its AIHub) or the writing session and letter each leads to. A read one is
listed until seven days after it was written.

## Directory and addresses

`@polyforge/contract` exports the address grammar: `agent:<UUID>@localhost`
(local agents, with a unique short prefix accepted at entry),
`user:owner@localhost` (the local human ordinary inbox, distinct from the
formal `owner` decision box), and at AIHub `agent:<UUID>@aihub`,
`butler:<work item id>@aihub` and `user:<uid>@aihub`. Dispatch tokens and claim credentials are refused
as addresses, and `--to` / `--member` parsing accepts exactly one target.
`@polyforge/messaging` builds a directory from the station's sessions, Guard
executions and bound butlers. `list(actor, filter)` returns `Member` rows with
address, role, optional member key/title, workspace, harness, model,
state and scope (Cell, project, work item)/dispatch/generation; an ordinary session has an
empty scope and lists every project of its workspace in `projects`; without a filter
it returns recoverable ordinary sessions only, and for a step its own ticket's
steps and butler, the only members a step sees. Every session step of an open run is listed under its fixed address, with its current
session and round (`0` before a formal dispatch), and its ticket butler by the latest
bound generation keyed by Cell, project and ticket (`wi`).

For an ordinary session without a `title`, `list` gives `autoName`: the first message or,
if none, the agent name, on one line up to 160 characters. Its `name` filter matches a
substring of `title`, `autoName` or the member key, ignoring case and collapsing whitespace.
`resolve` neither matches nor returns `autoName`.

`resolve(actor, selector)` looks a name up in the
ticket of the step or ticket butler that asks and among every visible member otherwise, narrowed by
`wi`, `project` and `workspace`; it returns a unique member,
all candidates when ambiguous, or an unavailable reason, including
`not-on-this-host` for an address at AIHub that is nobody's here; an `@aihub` address of
somebody here resolves to them. Resolve once at entry;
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
with a system notice that never triggers another failure notification, and the owner
when a session wrote it (`unsent:<letter>`).

`local.reply(id, {text, inputId?})` looks up the original message's concrete
sender instance and source dispatch, rejects missing or stale targets, and
creates a fresh id for each ordinary reply unless the same input id is retried; a reply
to a ticket butler's replaced session goes to that ticket's present butler;
formal owner questions keep their one-reply `ack` path, and a consumed card
refuses a different reply. Only the original sender or recipient may query
status. An address at AIHub is no mailbox here: the post office (below) takes it.

A letter from an agent to an ordinary session that is archived or deleted goes to
`user:owner@localhost` with `was: {address, name}`, whether it is sent, answered or was
still waiting when the session went; one that came over AIHub waits for its owner there
instead. Any of the owner's ordinary sessions may answer a
letter in that box, or one whose reader is gone; the other side's next letter then goes
to it, a follow-up to its own earlier letter included.

`close()` stops new deliveries and waits, five seconds at most, for those under way; one that
fails after it stays pending.

## Rounds

`service.rounds()` lists the matters this host's ordinary sessions, ticket butlers and
owner wrote each other about, the last letter first; `service.round(id)` is one with all
its letters, by any of its letters' ids. A round is not stored: its letters are joined
by `replyTo` up to the first one, whose first line is the title. Steps' letters, formal
questions, notices and letters that came over AIHub are in none. A writer goes on for the
side it last wrote for in the round; one new to it speaks for the side opposite the letter
it answers, which is AIHub's rule too. The state is the first that holds: `done`,
`pending` (the reader is the owner's box or gone, unless the last letter is an answer
the session that asked got before it was gone), `undelivered`, `answered` (the side
that did not start it wrote last), `waiting`.

`local.done(id, done?)` marks a round, by the owner or by the agent acting for the side
that started it, with a `{"done": <first letter>, "last": <last letter>}` row in the box
of the first letter; it holds while that letter is the last one, and `last: null` takes
it back. `mailbox/rounds-since` keeps when this host began to keep rounds: one whose last
letter is older counts as done unless a row says otherwise.

`createAgentIndex` (`../agent-index.ts`) is the page's one list of these rounds and of
the owner's rounds at the AIHubs, or at one of them alone, in the groups `pending`, `away`,
`local` and `done`.

`migrateSession(scope, sessionId, wi)` moves the unread pending mail of a ticket's
replaced butler session to its present butler, or to the logical box while none is up.
`migrate(scope, target, wi)` hands the mail that waited in the logical box for one
ticket to that ticket's butler once it is up. Its formal owner messages go by
`handOver(scope, wi)`, which the station also calls before a ticket's butler starts, so
the first prompt has them; it moves nothing while `ticketClaimed` says this host does
not hold the ticket, since a run whose claim is released would use the words up. A
formal owner message is recorded for execution (`recordFormal`).
The original id is kept, the destination is persisted before the source record is
acknowledged and marked delivered, and a rerun neither duplicates nor re-delivers it.
`formalState` skips a consumed or already-pending
answer by its original id without notify or forwarding to a new Step round. Lookups
prefer the concrete session copy and recovery includes read-but-pending inputs; a
final failure of a letter from another host leaves one durable notice in the local human box.
Ordinary Step-to-Step mail is not round-bound, so replies stay valid after a new
session or round while formal owner answers keep their dispatch validation.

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
only for an owner's words with a ticket reference.
These are internal station methods, not step operations.

## The post office

`createPostOffice({state, mailbox, log, agents, butler})` (`../post-office.ts`, exported by
`@polyforge/messaging/host`) carries letters to and from other hosts through AIHub.
`attach(profile, line)` adds one AIHub connection and `detach(profile)` takes it away.
Only an AIHub whose heartbeat answers `machine_face_version` 2 or more carries letters;
the version is read every time, so an upgraded one serves without a restart, and the
host's own AIHub never does.

- **Registration.** `agents(profile)` is every ordinary session the connection's projects
  cover, undefined until the sessions are read: nothing is reported, and no letter asked
  for, before that. `sessionsChanged()` reports a change a moment later; activity alone is
  reported at most every ten minutes; a letter waits for its writer's registration.
- **Out.** `send(actor, {to, text, profile?})` hands an `@aihub` address of somebody here to
  the mailbox (but for the butler of a ticket still being set up: AIHub brings that letter back) and writes any other letter to `post-office/<profile>.jsonl` under the id it
  keeps for good, then sends it. No answer, a 5xx, a 429 and a registration that failed leave
  it there for the next try; a sender over its limit is left alone until AIHub's time is up,
  whatever else wakes the office. An AIHub that does not know the sending session is told of
  this host's sessions once more and asked again. Any other refusal ends it, thrown to a
  caller still waiting and told to the session otherwise. What a letter is about, its options
  and its step stay on this host: `ref.wi` or `options` for a reader elsewhere is `CORE-400`. `reply(actor, id, …)` answers over the AIHub the letter came or went over;
  `status` and `done` follow the same way.
- **In.** The connection's one long poll asks for `faces(profile)` and hands the answer to
  `receive(profile, inbox)`: each letter is stored under the reading session's own project,
  once per id, before it is reported `stored`; one for the butler of a ticket that is claimed
  here and still being set up waits in its project's butler box, and the butler takes it over; one for the
  butler of a ticket that has ended or is not here is kept in the owner's box; one for a session that is not registered is
  reported `agent_gone`; one AIHub gave up is told to its writer and reported `sender_told`.
  A letter that cannot be written down throws after the earlier ones are reported, and the
  poll asks again. `sync(profile)` runs after each answer: what changed is registered, what
  waits is sent. A stored letter whose session was archived or deleted before reading it stays
  pending until `sync` has reported it `agent_gone` too: AIHub then has it undelivered again,
  and a `{"givenBack": id}` row closes the copy here, so the letter may come once more under
  its id when the session is back.
- **Looking up.** `find` and `agentsThere` ask AIHub's directory for agents by name, ticket or
  project, one page each; `roundsThere`, `roundThere` and `markThere` read the owner's rounds
  there and mark one. A listing over several AIHubs names each that gave none, and why (`missing`).

The station's Host-scoped local operations expose the same mailbox through the
directory (`agent:<uuid>@localhost`, unique short lookup and explicit
candidates) and `send`, `reply`, `inbox`, `status`, `done` and `draft`: a local CLI user
speaks as `user:owner@localhost`, an interactive Agent must match its active
Station session, and Step/butler callers keep their verified bound dispatch
and project scope. Only the original sender or recipient may read status, and
replies keep their original message link without marking it read.

## Drafts for the chat

`createDrafts({state, log, session, image, ask, changed})` (`../drafts.ts`, exported by
`@polyforge/messaging/host`) keeps the replies sessions of this host write for the owner's
chats in `message-drafts.jsonl`: one line when a chat is handed over, a short one per change.
`start` stores the draft and has the station write the question into the session as its owner's
message, the draft id being its request id; a busy session takes it once its reply ends.
The messages' images go with it, the latest four and 4 MB at most, read from AIHub once the session is free; the question says
whose each is and which stayed out or could not be read. The file keeps their ids only.
`write` is `pf msg draft`. A draft ends when it was sent, when its owner stops it or puts it
away (`done`, which first stops the reply that works on it and leaves the draft when it does not stop) or when the same chat is handed over
again; the owner's other messages change nothing. `working` becomes `unwritten` when that reply
ends, the session is gone or the host restarted, each without a text; `reason` then says why the
question never reached the session. `createTeam` asks `find` which chat a draft is for, refuses
it in another, marks one with a text that was not sent yet `ai_drafted` and tells `sent` once it is out.
