# Architecture — the system and the design docs' entry page

One station runs on a host. It connects to one or more AIHubs. **AIHub
owns shared facts; the station owns execution.** A lane is data, not a
process. The project and ticket butlers are AI sessions, not a second daemon.

## Processes and trust boundaries

```text
Desktop / host page ── HTTP ─┐                         ┌─ built-in AIHub
                              ├─ station ─ hub client ─┤
pf CLI ─────── local socket ─┘     │                   └─ shared AIHub
                                   ├─ session driver → Pi / Claude / Antigravity / Codex
                                   └─ workspace → capsules and task repos
```

The supervisor process that comes in the Linux host's Bundle, or the Mac app,
starts and supervises the station (the resident Node process). The page of a
remote Linux host or a Mac host can start the host's upgrade: the station
downloads and checks the new version, then starts that version's `hostop`,
which outlives the station it stops. The Mac app follows its own host's
upgrade and resumes an interrupted one by itself. A remote Linux host's
install, management and resuming go from the desktop client over SSH.
A harness or CLI invocation can exit without stopping it. `daemon.sock`,
`PF_DAEMON_*` and `DAEMON-*` are protocol names, not instructions to start
another service. The Go AIHub runs as a separate process. The built-in one ships inside the host Bundle; the team
server ships first when a release updates both.

The station serves its page itself. A native Linux host binds its external
address and answers `https` with the one self-signed certificate the
install signs for it (800 days, no CA, no chain, never re-signed in
place); a Mac local host instead publishes its built-in Tailscale node's
`ts.net` name, whose certificate the tailnet signs. Trust in the
self-signed certificate follows its SHA-256, never the host's name: the
desktop pins the fingerprint per saved host, the Android app checks the
pin that rides in the pairing code before it trusts, and an iPhone
installs the certificate itself first. A rotated certificate is a new
fingerprint — every pinned client refuses it until it re-pins.

The CLI uses the socket for business operations, not a direct connection
to the team's server. The station authenticates each call and applies the
operation's reachability rule before invoking a service. The contract's
operation table is the source for the [socket reference](reference/uds-routes.md).
Reach tests compare the mounted faces with that table for each principal;
scenario-only operations belong to the scenario assembly. A step gets a
local dispatch token, never the hub's API key.

## Modules

Read the arrows as **may depend on**, not as a call sequence. The exact
edges are in [the architecture table](../.polyforge/arch.tsv); a higher
layer does not automatically get access to everything below it.

```text
apps → UI components → kit and domain models
     → domain services → allowed domain dependencies
                       → kernel / contract / events
```

Each of the thirteen domains has its own npm workspace under `packages/`.
Use exported entry points. Models describe values and rules without Node,
stores own persistence, and services coordinate work. Stores do not import
services. Domain packages do not mount HTTP routes or import applications.

| Domain | Responsibility |
| --- | --- |
| `settings` | Schema, locked configuration updates, defaults and model selection. |
| `identity` | Principals, origin checks and dispatch tokens. |
| `hub` | AIHub connections, routing, signing, machine heartbeat, connection rotation, pending writes and administration. |
| `workspace` | Registration, layout, project mapping and ticket overrides. |
| `workitem` | Ticket operations, preparation requirements, submission and claims. |
| `memory` | Policy, recall, injection and shared memories. |
| `workflow` | Format validation, built-in and custom lanes, edit copies, versions, pins and snapshots, and the engine that runs a workflow: its ledger, steps, letters, evidence, slots and the session that decides. |
| `files` | Workspace files, uploads and preview access. |
| `session` | Harness driver, profiles, transcripts, task agents and session lifecycle. |
| `messaging` | Agent mailbox, owner answers, team conversations and cross-machine delivery. |
| `automation` | Automation scripts, schedules, trials, event persistence and deduplication. |
| `execution` | What tickets add to the engine: plan review checks, lane analysis, project program, landing, publishing, reports to AIHub and step services. |
| `host` | Health and resource probes, doctor, installation and release checks. |

Cross-cutting packages: `kernel` supplies atomic writes and common utilities;
`contract` defines operation, lane and wire types; `events` supplies topic
streams with snapshots and incremental replay. `ui` shares presentation
components across clients. `apps/station` assembles services and mounts the
faces. `apps/pf` parses arguments and renders responses. `apps/desktop`
hosts the client, and `apps/hostop` owns host operations.

### Harnesses and model candidates

Static harness facts live once in `packages/contract/src/candidate.ts`:
`CandidateHarness` is the closed id set, and `harnessFacts` records each
harness's display name, command, effort levels, supported uses
(`interactive`, `step`, `butler`, `task`), install kind, account,
model shape and static features. `readCandidate` remains the single reader
of `<harness>:<model>[:<effort>]`; `readPicks`, `modelRef`, defaults and
catalogs take the harness id and consult those facts. Runtime resolution
lives in `packages/session/src/harness/registry.ts`: callers ask
`resolve(id, use, adapters, stepAdapters)` and receive the adapter and facts
or an explicit refusal for an unknown id, unsupported use or missing
adapter; there is no default-to-Pi or default-to-Claude branch. Native
protocol details remain in each adapter: Pi RPC with its extensions and
policy, Claude Code stream-json with its settings and permission rules.
The session and task pathways select protocol parsers, translators and
environment tables explicitly rather than treating every non-Claude harness
as Pi. The build registers `pi`, `claude`, `antigravity` (`agy`) and `codex`. Antigravity
uses the generic Agent Client Protocol adapter (`packages/session/src/adapters/acp.ts`,
frames in `packages/session/src/frame/acp.ts`, exercised by the controlled
subprocess fixture `adapters/fixtures/acp.mjs`): it negotiates
`initialize` capabilities, opens `session/new` or `session/resume`, keeps the
protocol session id in `<stateDir>/acp-session.json`, and never calls
`session/load` to replay history. Its updates map through `parse/acp.ts` into
the shared message segments, tool events, permission dialogs, commands, mode
and usage/context events, and its translator feeds the existing supervision
sink. The adapter is continuable for a supervised Step: a normal `stopReason`
reaches the session boundary and a continuation prompts the same runtime
without resetting the step's timing, while tasks refuse ACP-family protocols
instead of reusing the session decoder. Antigravity's vendor rules arrive
through its registration (`packages/session/src/harness/antigravity.ts`,
`packages/session/src/access/antigravity.ts`); it has no fork or rollback, and
its facts keep `task:false` until tool restriction is
verified. It accepts ACP
resume capability declarations as true or an object, applies a requested
model explicitly and refuses it when declined, and treats a missing mapping
for a session with history as an error instead of creating a new session.
Step launches use the existing step environment allow-list and refuse
unsupported access points unless the registering policy accepts them; a Step's
ordinary and formal mailbox inputs stay pending until the live dispatch
boundary takes them, with ordinary text wrapped by the delivery header and
formal owner text kept verbatim.

Session steps read the workspace `AGENTS.md` mapped to their project; their
working directory is the capsule, a directory of that workspace.
Pi steps omit `--no-context-files` (keeping their independent agent
directory, skill and tool restrictions) and append the mapped workspace
rules path to the system prompt when Pi's native ancestor loader does not
already read it; managed Pi subagents do the same once. Claude Code steps
keep their isolation flags and receive the workspace rules once in the
step brief; Antigravity and Codex steps receive the mapped rules once in the step
brief too. Repository-local rules are still read by the step inside each
repository. Global instructions edited in Settings remain for interactive
sessions and are not read by Pi/Claude/Codex steps or tasks; Antigravity's shared
HOME exposes `~/.gemini/AGENTS.md` to its steps too.

### Antigravity

The command `agy` (harness id `antigravity`) is a public candidate. Its host
installer (`packages/host/src/agy-install.ts`, exported through
`packages/host/index.ts` and injected into `createHarnesses`) reads the official
per-platform flat manifest (`linux_amd64.json`, `darwin_arm64.json`, explicitly
mapped from the internal `linux-x64`/`darwin-arm64` package keys; the controlled
package-keyed shape stays compatible) supplying `version`/`url`/`sha512`; the
tarball root binary is `antigravity`. The mapping, minimum 1.6.1, SHA512 and
the unpacked command's version are checked before atomically switching
`~/.local/share/pf-antigravity` and `~/.local/bin/agy`; failures keep the
previous version and clean scratch files. An external `agy` is reported and
never replaced. The path requires neither Node, npm nor the npm registry; the
Harness page and `GET`/`POST /api/harnesses` include it in the same progress,
cancel and maintenance holds as the other harnesses.

Every harness's account is read, signed in to and signed out of through one
service, `packages/session/src/harness/account/`, behind
`GET /api/settings/accounts/{harness}` and `GET`/`POST` of its `/sign-in`. It
holds the rules once: a sign-in belongs to the host login that started it, one
runs at a time for each harness, and cancel, the end of that login, the
deadline, the output limit and shutdown end it with its process. A provider for
each harness says how it reads its state, signs in and, where it can, signs out;
the service, the routes and the page ask what a harness can do (`account` in
`harnessFacts`), never which one it is. Only a validated official URL leaves a
command's output, a pasted code goes only to its stdin, credential files are not
read, and answers and logs carry neither.
Claude Code and Antigravity can keep several accounts (`several`), of which the
owner puts one in use by hand. Each further one has a directory for its login,
and what the conversations and settings are kept in is linked to the default
account's, so a session goes on under any of them, from its next message
(`packages/session/src/claude-account.ts`, `packages/session/src/agy-account.ts`).
Beside it `packages/session/src/harness/quota/` keeps what each account has
used, by the same rule: a provider says how its quota is read, the schedule
queries it with no page open and keeps the last result in the host's state.
Every managed agy launch appends `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and
`AGY_CLI_DISABLE_AUTO_UPDATE=1` as explicit additions (interactive sessions
including the butler, steps, tasks, login/status/logout, version probes and the
model catalog); the daemon allow-list and Pi/Claude environments stay unchanged,
and a step receives only its sanitized dispatch environment and Station
capability. Interactive sessions, the butler and steps all start on the account
in use, without copying its login; the shared HOME exposes
`~/.gemini/AGENTS.md` (edited through the instructions route) and
`~/.agents/skills` (linked at start) to agy sessions and steps. Reading the
model catalog creates a session; once read, the host clears it with
`agy conversations clean --yes <id>`, and a cleanup that fails is only logged.

The Antigravity policy and registration (`packages/session/src/access/antigravity.ts`,
`packages/session/src/harness/antigravity.ts`) register `agy acp`, the
appended system prompt `_meta.antigravity.systemPrompt.append` (one fixed line for a step; for a
session the session rules and its agent's prompt), default mode `default`, the
public `antigravity:<model>` candidate (no separate effort; strength IDs stay in
the model id), the `availableModels` catalog projection and the permission
evaluator. Each `session/request_permission` is judged from the actual tool
call: reads pass, writes follow the effective file scope and real path, commands
use the existing `matchCommand` table for deny/confirm, `full` does not bypass
them, auto approvals accept only `allow_once`/`reject_once`, and unattended
surfaces refuse requests they cannot decide. Because `search_web` sends no
permission request, `network: off` is refused at admission and start (including
resume and a default Step); explicit `network: open` Steps are allowed when
permissions can be met. ACP usage reads `cachedReadTokens`/`cachedWriteTokens`,
and model config updates preserve strength model IDs from `availableModels`. The
internal task parser (`packages/session/src/parse/agy-task.ts`) keeps real
`event`/`init`/`step_update`/`result` stream parsing, token increments, and
`denied_actions` visibility, but `task:false` keeps one-shot tasks unavailable
until tool restriction is verified; real account, model and tool-restriction
behavior remains for the isolated device check.

### Codex

Codex (`codex`) is driven through its own program interface, `codex app-server`: JSON-RPC, one
message a line, on the framing the ACP adapter uses. `packages/session/src/codex-rpc.ts` starts it, shakes
hands and makes the one-off calls; each part then lies where the other harnesses have theirs: the session
in `adapters/codex.ts`, the watchdog and the usage in `parse/codex.ts`, sign-in and quota in `harness/account/`
and `harness/quota/`, the one-shot task in `task/codex.ts`. A session is one process and one Codex
thread, whose id is `codex-session.json` in the session's runtime directory; editing an earlier message
reverts the thread and a fork forks it, both done by Codex.

The host judges the permissions. Codex's own sandbox is off, since it cannot start in a container; Codex
asks before each command, file change and MCP tool, and `access/codex.ts` answers through `access/permit.ts`,
the one judgement it shares with Antigravity. Every thread and turn says that the user reviews, so an
automatic review in the user's own configuration does not answer instead. Commands that `~/.codex/rules`
allows are not asked about.

Sessions and the butler run on the account in use: `~/.codex`, or `~/.codex/polyforge-<id>`, which has a sign-in of its
own and links to the history, settings and skills of `~/.codex`. Steps and tasks run on `<state>/codex-step`, which holds
one fixed configuration and links to the `auth.json` and `auth.lock` of the account in use: no skills, no MCP servers and
no instructions of the user's. A command that outlives its turn runs on in the
background; Codex starts no turn when it ends, so the adapter tells it the exit code and the last output.

## Session input

`packages/session/src/service/turns.ts` is the one place that opens a turn:
`admit` reserves a session's local opening slot synchronously, before any external
I/O, and answers accepted (a local turn handle, not a persistent address),
deferred with a structured reason, or refused. User input, Agent messages
and workflow-system input all pass through it; `prompt`, `deliver`,
`sessions.turn` and the page's prompt command share the same check. Busy is
deferred, not failed: drivers wait or keep their own pending input and ask
again when the session becomes available, while the page's own send queue
keeps what could not be accepted and permanent refusals stay visible.
Arbitration is non-preemptive and applies only to requests ready at the
same opening: workflow-system before user before Agent, arrival order within
one source. Cancellation, approvals and explicit user interjections remain
immediate control operations and are not queued. A round's waiter is
separate from a Step's supervision events; restoration of an ordinary
session shares one runtime start across concurrent callers. A ticket
butler's threshold check and generation switch run from the session lifecycle
end callback after any normal round, not from one driver turn: the round's
waiter is released while ordinary admission is paused, and the note and
new-generation handover preface run serially on the reserved lifecycle channel
without triggering another check. An ordinary session that got too long is
handed over on the same channel, with the same request for the note
(`packages/session/src/service/auto-handover.ts`). The generation comes from the bound session
record, and a pending workflow-system batch waits until the switch succeeds.
An input registers
its final text and sendId before writing; runtime echoes arriving while the
write is in flight wait until acceptance, and only a history user
`message_end` carrying the matching `requestId` confirms delivery. A failed
write discards the held events and leaves no history row. Settlement events
carry a local round marker, so a duplicate end or a late callback from an
earlier runtime never closes a newer round; Claude's synthetic user echo is
emitted only after the write succeeds and a queued steer is not treated as
started until the runtime reports it started. A continuable Step runtime (not
Pi or Claude) checks `beforeSettle` at a normal response boundary: the session
asks the Station-injected `takeNextForDispatch` for at most one next input of
the live dispatch, registers its sendId and writes it on the same runtime, or
settles once when none is available, the dispatch closed, the local watch
overtook or the turn was cancelled. Step sessions are not interactive: the
page event stream's watch and the lease read are read-only subscriptions over a
host the dispatch already started. They look up only an existing host, never
create one or change its profile, and when none is live they answer 409
`{error:'Session is not running.', code:'not-running'}` rather than 404, so the
page can resubscribe as the run state changes and fall back to history after
the Step ends. They take the host login (host or paired device) and are
unreachable with a step or task token, like history; no new path sends input,
changes a model or changes permissions. The tracker's model wait restores per
request while step start, budget and occupancy stay unchanged. A Pi round
releases its native turn before the session admits the next input and carries
its usage refresh to the butler threshold check without delaying ordinary
turns; a settled write failure rejects `submitted` and `done` together rather
than reporting acceptance, while a post-write unconfirmed 502 stays
non-refusal for request IDs. The first input after a
butler attach prepares its own preface (the role handbooks plus the project's
handbook once per process start, including for workflow-system input, while a
non-butler workflow-system input gets only its handover); when the project's
handbook cannot be read, the next input tries again. A failed switch's
handover is kept for the next attach, and a stopped or retired butler session starts
only through its bound butler attach profile. A handbook change keeps the
session: the first input after the next process start carries the new
handbooks and says that they replace the earlier ones. No model turn runs at attach.

Each turn that `packages/session/src/host.ts` opens or ends writes two
append-only JSONL lines (`0600`) to `turns/<YYYY-MM>.jsonl` (UTC) in the host
state directory (`packages/session/src/turn-record.ts`): a start line carrying
identifiers only (turn token, timestamp, session, harness, opener — `user`,
`letter`, `workflow`, `timer`, `event` or `own` — and any agent, project, parent
session, letter, timer, listener, step, butler or workflow id — no directories,
display names or text) and an end line carrying the turn's settle
timestamp, outcome (`done`, `failed`, `stopped`, `closed`), classified failure
reason (when failed, without raw error text), model and four-part token delta
(`input`, `output`, `cacheRead`, `cacheWrite`). Per-turn usage is the
difference from the previous cumulative totals; when any counter decreases the
whole group takes the new totals, and `usage` is omitted when no new totals
arrive, on an edited turn, or on the first turn of a session that already has
chat history without a known baseline (used to seed the next turn's baseline).
When Pi's `context_usage` arrives after the next turn has begun, the host
captures it by its turn marker before write-pending buffering without exposing
it to the page, waits for the turn's `usageReadyMark` promise before writing
its end line, keeps the original settle timestamp as `at`, and flushes a
session's end lines in turn-start order. The dashboard reads
`turns/<YYYY-MM>.jsonl` on demand (`packages/session/src/dashboard/`) for agent
runs, timelines, timers, event triggers (modeled with their own `event` node
kind in local links while AIHub reporting continues sending `starter: 'timer'`
for older servers) and token usage, caching parsed months by file size and
mtime.

Ticket-to-session attribution for manually claimed tickets and dispatched
agents is appended to `ticket-sessions.jsonl` (`0600`) in the host state
directory (`packages/execution/src/dashboard/ticket-sessions.ts`): each line
records `{at, hub, wi, session, how: 'claim' | 'submit' | 'start', by?}` when a
session claims or submits a ticket, or starts an agent via `--about-wi`, as its
sole held ticket (following handover chains), or from a workflow step. The
dashboard reads it on demand (`work.ts`, `trail.ts`) to map tickets to sessions
and build each ticket's chronological trail.

Stored sessions distinguish their kind. Ordinary sessions have none; a `butler`
session binds a project generation with an optional ticket id and handbook hash,
and a `workflow` session binds
`{id}` to one edit copy of the host (`_drafts/<wf_id>/`) and has no workspace. Workflow
sessions are opened and continued on the host only, keep the copy as cwd with
access locked to `files: 'workspace'` and `network: 'off'`, refuse fork and
permission changes, and stay out of the ordinary session list, the directory and
paired-device pages and event streams, so nobody writes to them first. They write
letters, read the answers, start agents and change their harness as ordinary
sessions do, but neither start a workflow nor claim a ticket;
their hidden list and rename/delete/archive lifecycle follow the copy.

## Local addressing and directory

`packages/contract/src/agent-address.ts` is the shared address grammar:
canonical local agents are `agent:<uuid>@localhost`, input may use a unique
short prefix, and the host's owner has the `user:owner@localhost` ordinary inbox.
Everybody else is reached through AIHub: `agent:<uuid>@aihub` is a session,
`butler:<work item id>@aihub` a running ticket's butler and
`user:<uid>@aihub` a person, whose liaison passes it to the session that answers; none of them
names a host. Dispatch tokens and claim credentials are
rejected as addresses, and `--to` / `--member` entry parsing is mutually
exclusive. Local mail keeps concrete `session:<id>` JSONL boxes, separates
`user:owner@localhost` from the formal `owner` decision box, and records
`pending -> delivered | failed` status lines apart from read acknowledgements;
stable input ids dedupe retries, ordinary replies get fresh ids while formal
questions keep one reply, and explicit failures notify the original sender
once without recursion. Delivered prompts for ordinary Agent or human mail
carry the source, message ID and an explicit reply-by-id line; formal owner
words stay verbatim. Admission occupies a message until its own user echo or
explicit failure, so flush and boundary draft pickup cannot double-deliver,
and a failed prompt becomes a visible failed state with one sender notice.
Recovery checks an existing history echo before re-writing an unconfirmed
pending input, actively retries pending ordinary mail on station rebuild, and
never revives an archived session, disabled workspace or closed dispatch. An
agent's letter to an ordinary session that is archived or deleted goes to
`user:owner@localhost` and names that session; any other of the owner's sessions may
answer it, and the next letter then comes to that one. A
missing logical butler stays pending instead of being marked delivered. Mail
to a logical butler address resolves to a ticket butler while its ticket run is
open (and stays waiting until that butler is up); any other mail a session
sends there, a ticket butler's own included, goes to the local human inbox,
while a person writing to a ticket that is not running is refused. When a ticket
ends, its undelivered mail fails back to the sender and its open questions are
marked read; mail to an ended ticket butler's fixed address answers that the
ticket has ended. Pending mail in a replaced ticket butler session is
re-resolved by ticket state and ticket ownership. An `@aihub` address of
somebody on this host is delivered here and does not go to AIHub, with one exception
(below); any other goes through the post office. `packages/messaging/src/directory.ts` lists and resolves local
members by Cell, project, work item, workspace and name. An unfiltered list holds
recoverable ordinary sessions (not archived, disabled or deleted workspaces, Step
history, butler history or non-session agents); a Step's holds the Steps and the
butler of its own ticket, which are all it can find. Step members carry
`step+round+session` while ticket butlers carry their bound generation keyed by
Cell, project and ticket (`wi`). Project membership is the intersection of the
workspace mapping and active project specializations, so a ticket butler's query
sees an ordinary session in its workspace and project even when that session has
no execution row, while Step history and unmapped workspaces stay hidden;
ambiguous names or multiple candidates return candidates instead of choosing one. Replies validate and preserve the original
dispatch, target instance and generation instead of rebinding the latest round. A default Machine ID is `m-` plus 12 lowercase
letters or digits, generated once and stored in `daemon-id` when neither a
persisted nor an explicit id exists; the display name remains separate, and
existing persisted ids keep priority.

The station serves the directory and local mailbox through its Host-face
operations (`/agent/self|list|show` and `/msg/local/send|reply|inbox|status|done|draft`)
and the host-user page routes under `/api/local-*`; the Engine router keeps
`bindSocket(..., 'host', ...)` so none of them needs a routed Cell. The host
identities are verified at that boundary: a local CLI user is the ordinary
human box, an interactive Agent is the active Station session named by
`PF_STATION_SESSION`, a Step must match its bound session, project and step (the
guard supplies the round), and a butler must match its bound project row and
generation; task tokens and unmatched markers are refused. For targeted sends a
Step sees only the Steps and the butler of its own ticket and a butler, on this host,
only agents of its project; each reads its own inbox, while groups and formal answers
remain closed.

`packages/messaging/src/agent-index.ts` puts the rounds of this host's mailboxes, which
`mailbox/rounds.ts` joins by `replyTo` as they are read, and the owner's rounds at every
connected AIHub into one list (`/api/agent-rounds`). An AIHub that does not answer is named
with its reason and the rest still shows.

`packages/messaging/src/liaison.ts` takes the letters nobody has: those AIHub calls pending (written
to the person, or to a session that is gone), those of this host whose session is gone, and those
written to the liaison itself. The liaison (「联络员」) is a built-in agent of which a host has one
session, in the host's own directory, public and only looking. Its user writes how it judges and
talks; the commands and limits it goes by are the host's (`fixed` in `packages/session/src/liaison-agent.ts`),
put behind that. A change is taken by a restart, which is the ordinary handover. After each exchange with an AIHub the
host reads its pending rounds, if this host is the user's primary one there (it asks before it takes
that AIHub's mail, so another host's letters wake nobody), and wakes the liaison by a letter for
each it has not told it of; the liaison passes it on with `pf msg pass`, or its owner does on the
page. The session gets the words and answers the writer itself, and AIHub then has it as the reader;
until it does, the writer's further letters go into its mailbox, before AIHub is told that they are
stored. What nobody has is worked out as it is read, so it is listed whether the liaison runs or
not, and a letter its session already has, or had before a restart, wakes it no second time. Who has a round is read from the mailboxes alone (`passes`): the session the last passed letter
came to, or the one that took over from it, while the letter got in, the session is open and its
workspace is bound to that AIHub; else the round waits again. That decides where it is counted and
who reads the next letter. A letter is passed for the side that wrote it: what the other side writes
goes to the writer, and waits when that one is gone. `liaison.json` in the state directory keeps, by
AIHub, only which of the waiting letters the liaison was told of. An AIHub's part is there while
this host is the primary one: taken away and given back, it begins with what waits then, which is
listed and wakes nobody. A letter that only tells something the liaison marks done itself with
`pf msg done`, on the way its owner's 「办完了」 goes: the id it gives is the last letter it has seen,
so one that came since refuses the mark, and one that came while AIHub wrote it opens the round
again. `liaison-settled.json` (`packages/messaging/src/liaison-settled.ts`) keeps each such round as
it was listed for seven days, because AIHub does not say who marked it. Taken back by the owner, the
round waits again with `undone`, and until another letter comes the liaison is neither woken by it
nor may mark or pass it, a new session of it either; passed on by the owner, it is kept until the
letter has got into that session. `packages/messaging/src/liaison-overviews.ts` has the liaison look at each
bound project once and keeps its answer in `liaison/<AIHub>__<project>.md` until the project is
unbound; its letters name these files. `packages/contract/src/liaison-letter.ts` writes and reads the
letters the host gives the liaison and passes on, and the receipt of `pf msg pass`: the page shows the
writer's words and to whom a letter went from these alone.

A paired device reads the rounds over AIHub, as it does the team's chats, and of those on this
host only the ones nobody has. It reads
the two session lists behind the composer's 「@」 (`/api/local-agents`,
`/api/aihub-agents`) as the host user does; `/api/local-agents/show` is the host user's alone.

A reply a session drafts for a chat (「@AI」) is a record of its host
(`packages/messaging/src/drafts.ts`, `message-drafts.jsonl` in the state
directory). The question enters the session as its owner's own message, the
draft's ID being the request ID; `pf msg draft` takes the text from that
session alone; each change is an event on the `drafts` topic. The images of the
chosen messages go along: the page names their ids, and the host reads them from
AIHub as it hands the question over. The page puts the
text into the chat's message box, and a send that names the draft goes to AIHub
with `ai_drafted`. Drafts are listed among the agents' rounds of this host and
are not reachable from a paired device.

## The post office: letters between hosts

`packages/messaging/src/post-office.ts` carries letters between agents on different
hosts, a teammate's included; AIHub is the only way between two hosts. A letter within one
host does not go there, with one exception: a letter to `butler:<work item id>@aihub` while this
host is still setting that ticket up goes to AIHub and from there back here, where it waits
for the butler. Each connection attaches to the office, and leaves it, with its Cell:

- **Who is where.** The host reports the ordinary, unarchived sessions that were spoken in or
  named and whose workspace has a project of that AIHub (id, projects, name, harness, model,
  last activity, whether it is public), once its sessions are read and again when they, or the
  host's own setting, change.
  A session handed over to another one stays reported, never as public and with 「（已交接）」 after
  its name, as long as the one that has its letters now is: letters to its address still arrive.
  Sessions and ticket butlers are public as that setting says (`session-sharing.json` in the
  host's state; public without it), except the ones set on their own and those another session started, which are
  private until their user opens them. A ticket's butler is not
  reported here: AIHub knows which host holds the ticket, and that host's heartbeat says, for
  each ticket it runs, whether the butler is public.
- **Out.** A letter gets its id for good and is written to `post-office/<profile>.jsonl`
  before AIHub hears of it. While AIHub does not answer, fails or asks to wait it stays there
  and is sent again under that id; any other refusal ends it, and the writer is told why.
- **In.** The Cell's one long poll (`packages/execution/src/station/watch.ts`) brings
  AIHub's queries and the letters together. A letter is stored in its reader's mailbox before
  it is reported `stored`, once per id; for a session that is no longer here `agent_gone` is
  reported, and AIHub keeps the letter for its owner. A letter AIHub gave up after seven days
  comes back the same way; the host tells the writer and its owner
  (`packages/messaging/src/notices.ts`) and reports `sender_told`.
- **How far.** The heartbeat's `live` carries `agents`, the state of each registered session and since when,
  and `letters`, what is done about each letter from another host that waits for an answer
  (`packages/messaging/src/progress.ts`); a changed state brings the next heartbeat forward. AIHub keeps both in memory and
  shows a letter's progress to its writer alone. A session that stopped without an answer has its
  host send one notice, `msg_stopped-<letter>`, which the writer's host takes as a system notice.
- **Which AIHub.** An answer goes back over the AIHub its letter came by. A new letter goes over
  the one AIHub that can have its reader; when several may, the command refuses and
  asks for `--profile`.

Only an AIHub whose heartbeat answers `machine_face_version` 2 or more carries letters. The version
is read again every time: under an older one the poll asks for queries alone and a letter to another host
is refused in plain words. The AIHub built into a host serves no other host, and gets
no sessions and no letters. Only ordinary sessions and ticket butlers write to other hosts; a Step
does not. A session never speaks in a chat between people.

At AIHub a round has two sides, each a person and, once there is one, the agent that acts for them
(`internal/aihub/core/agent_mail.go`). A letter that names only the person waits until a
session of theirs answers, and that session then acts for their side. When the session of a side
closes, a question of the other side that has no answer yet waits in the same way, and so
does a letter that never reached the session; an answer the session had already got does not,
and its round stays answered. The rounds within one host follow the same rule. The details are in
[the mailbox README](../packages/messaging/src/mailbox/README.md).

## A ticket's question in Slack

A host's heartbeat lists the questions its tickets wait on for their owner: `null` while the host
is still starting, `[]` for none. AIHub keeps those of an operator who bound Slack and is a member of the project
(`slack_questions`), sends each once, and closes its message when it is no longer listed. A heartbeat
only writes the store; the sending task talks to Slack. The pressed option, or the line written
under the message, is kept in the same row and passed on as the query `answer` over the host's long
poll, again at each heartbeat until the question is gone or the host refuses the answer. The host answers through
the function its own page uses (`answerOwnerLetter`), and only a question it can find. A step
agent reaches none of this: it holds no aihub key and no machine key.

How a ticket ended, and a passed plan review, are read from `wi_events` after `slack_users.event_id`, which starts
at the moment of binding. No message carries a button that starts a ticket.

## A ticket's issue in Jira

AIHub writes to Jira Cloud and takes no message from it. Every 3 seconds a task beside the server looks for tickets
whose reporter connected a Jira account and whose project names a Jira project, and brings each issue to
what the ticket says now: the title, the three-line brief with a link, and one of Jira's three status categories.
`jira_issues` keeps what was written last, so an unchanged ticket sends nothing, an issue moved by hand stays, and
after an outage only the newest state goes out. Every call uses the reporter's own login. After the tickets come
the comments people wrote on them (`thread_comments`), oldest first, each once and with its writer's own login;
`jira_comments` keeps what became of each. One whose answer got lost is sent again. A host takes no part in the sync:
it goes on while every host is off.

The issue's text links to `<AIHub>/t/<project>/<number>`, a page anyone can open: it shows the number and where to
search for it, the same for a ticket that does not exist.

`pf file jira <ticket>` reads the issue through `GET /api/v1/work-items/{id}/jira`, with the login of the
person who runs it, and only ever sends Jira a GET. Sessions and ticket butlers reach it; a step or a background
task does not: the station's `/aihub/*` answers only the host's login and the butler, and a step holds no aihub
key.

## Station mailbox switch

Station owns one `createMailbox` instance with banked admission: ordinary stopped
sessions resume through the interactive profile, a butler attaches through its
ticket row, and a ticket member is reached through its fixed address: a letter from
the same ticket wakes a sleeping Step, any other waits for its next session, and a formal
owner answer enters only the current, active, non-handed-off dispatch. Deferred pending mail waits on the session service's
`onAvailable`; no caller pre-reads busy. A Step holds ordinary mail until its brief is
accepted, while a formal owner answer may open the first round and the brief remains a
required input ahead of ordinary mail; a transient steer or lifecycle refusal keeps the
brief pending and the ordinary queue held until the instance can accept it. A
continuable Step's normal response boundary asks execution to validate the live
dispatch and messaging to claim one matching pending input; the claim excludes
concurrent flush. A closed dispatch expires its formal input without crossing into
another round; ordinary letters stay in the fixed mailbox. Formal owner answers are owned by execution: a parked, handoff or
no-Step answer is persisted under the ticket's `owner-answers.jsonl` with its message
id, original text and frozen lane instead of being delivered to the butler mailbox,
and owner acknowledgement processes only a fresh first consumption question. A Cell
binds its execution root and guard before startup recovery, so an old Step close can
write the record before the business connection is registered; an unbound target Cell
keeps the answer pending without falling back to the Station root, and the record
write must succeed before the mailbox message becomes failed. A failed write leaves it
pending for retry. The ticket's Driver reads pending answers on its recovery event,
includes answer text and frozen lane in one wake, and consumes each record only after
the butler turn succeeds; failed writes and failed turns stay pending for retry and
restart. A consumed answer ID stays idempotent: migration skips it without re-notify
or forwarding an old owner message to a new Step round. Old owner acknowledgement
checks first that the original message is an unread formal owner question of the
current scope with a valid non-blank body, then records the same execution fact instead of turning an ordinary
ticket message into a formal answer; a failed check writes and wakes nothing. A reply to
a Step goes to its fixed address and stays valid in a later round. CLI local verbs pass an
explicit `--profile` Cell through; it also names the AIHub a letter to another host goes over. Driver
processes workflow event batches, merge windows, handbooks and recovery events only;
it holds no mailbox subscription, snapshot or acknowledgement. Claude reports
deliverability when its prompt command actually starts, so a deferred Step brief or
formal answer retries once the running turn can steer; ordinary mail remains held
until the brief is accepted. A pending read-but-unconfirmed input is still rechecked
on recovery, and migrated copies resolve their concrete session instance before the
old logical box, preserving sender and target generations. A letter from another host that
cannot get into its session leaves one notice in the owner's local inbox, and so does one that a
session of this host wrote and that was not delivered, unless its `pf msg send` said so at once. The socket message route derives sender
identity from the verified active interactive session, step or butler dispatch, or the
local CLI user, so ordinary mail cannot carry the formal `owner` address. Unread
logical-butler mail moves by source with its original id, persisting the destination
before acknowledging the source.

## Execution model

1. **Assemble.** The station shares one event bus, session service, mailbox
   and pool of job, task and heavy-command slots, with the gate that lets
   one exclusive command run without the others. It builds a guard and run
   tools per hub, restores that hub's runs, then starts one program per project.
   A project name alone does not identify a connection.
2. **Submit.** `pf submit` makes the ticket's capsule directory and writes the
   submission to `capsules/.submitted/<wi>` in the Cell's data directory
   before it answers, so a host that stops before the claim starts the ticket
   when it comes back. The project's program (`station/projects.ts`,
   `station/starts.ts`) rereads the ready queue at once, then every minute and
   after changes to the project's tickets; it opens each submitted ticket this
   host may claim. A ticket held
   elsewhere or behind an unfinished one, a paused host or an unreachable AIHub keeps its
   place with the reason on its card; a refused claim or a failed start shows 「没跑起来」 and
   waits for a retry. The program also reminds
   the owner of a ticket asked for that waits 30 minutes; it holds no session and no model.
3. **Claim.** `/run/start` binds a work item to a capsule, its repos, frozen
   settings and a lane snapshot. The capsule is
   `<workspace>/capsules/<project>-<seq>` in the project's workspace; the Cell's
   data directory finds it by work item id through a link, `capsules/<wi>`, and
   keeps the journals and the capsule's git directory itself. When another
   run has to start over, the former scene stays beside it as
   `<project>-<seq>.quarantined.<time>`. Then the guard hook keeps exactly one ticket butler
   row for every open ticket, so the butler starts with the run. It wakes for
   its ticket's steps, messages, recovery and formal answers and rereads state;
   an event is not a command to repeat an action. Clients resume by topic and
   epoch/sequence or take a snapshot when history no longer suffices. The hub
   retains `lane_pin` for recovery. There is no workflow state machine hidden in
   the loader.
4. **Act.** The ticket butler reads `LANE.md` and calls a tool or opens a step
   session. Every session step and the ticket butler have fixed member addresses
   from the ticket's opening, listed in the address book in each step brief and
   the ticket butler's opening brief. Inside the session the agent obtains a
   plan, runs commands and hands off. A letter from a same-ticket member or the
   ticket butler to a sleeping step wakes it: a new wake receives the brief with
   a not-yet-formal-turn line and the letter, a continued wake receives only the
   letter, and its `PF_ROUND` is `0` until promotion. A woken step may read, run
   checks, reply to mail, create its own checkout and write its own artifacts,
   but does not change the code under review or commit and cannot hand off or
   record hub writes. Dispatching an awake step promotes that same session (one
   ordinary `step.started` in the ledger; a notice carries the formal round); an explicit
   model replaces it, `--resume` continues its previous session and a never-started
   step opens new. Only that dispatched step can hand off. The ticket butler
   checks evidence against current heads and records each decision; on completion
   it writes the close-out, runs `pf run wrap` and decides `--done`. The engine
   (`tools/done.ts`) checks the run first — nothing running, `wrap_report`,
   verified merged commits, the lane's `done` entries — and refuses without
   writing anything when an item is missing. An exclusive action step
   (`alone: true`, such as ticket `sync`, `publish` and `merge`) stops all awake
   members before running and queues mail until it finishes; non-exclusive
   background actions and script steps leave awake members running.
   `pf run stop` stops every awake member for that moment only, while later mail
   still wakes them (queued letters may wake them immediately), so pausing or
   parking is how a ticket stays stopped. A script step runs in a process of its own
   (`packages/workflow/src/engine/script.ts`), stops nobody, and is handed off by the host. See [the contract](reference/workflow-contract.md).
   A paused host (an upgrade pauses it) starts no next step and no action.
   What runs goes on, heavy slots included, but only an exclusive action
   (`alone: true`, such as `sync`, `publish` or `merge`), or a script with
   `interrupt: never`, keeps the host from being idle: a step, a non-exclusive
   background action, a butler round, a session or a background task may be interrupted. The butler
   is still woken for a step that stalls, runs over or fails; what would lead
   to a next step waits, and the resume wakes the butler of each ticket that
   waits for one.
5. **Persist and recover.** The guard serializes mutations per work item,
   records state and the decision ledger, checks the expected step and
   round, counts rework and manages leases and slots. A restart gives every
   running ticket its job slot back before a queued one gets any, ends
   orphan sessions and reports recovered work to the butler: the interrupted
   current step is recorded as `station_restart` and waits for the ticket
   butler's `--resume`; live woken steps are not restarted automatically, their
   wake mark is cleared and the ticket butler receives one `member.failed` per
   interrupted member. Undelivered member letters stay pending and are
   redelivered after the station connects, waking their recipient when needed
   (text already in the session history is not delivered again). The butler
   checks what completed before continuing. A station that stops while the host
   is paused, or during a host operation, first stores one system letter for
   each session it cuts short: one that was answering or had background work,
   unless it waited for the user, was stopped by the user, is a step, or is the
   butler of a running ticket. The next start delivers it before the
   other letters that wait for that session, which goes on. A crash or a
   restart without a pause stores none. When a butler's turn ends with the
   ticket still waiting on it and nothing under way, the minute check wakes it
   once with `run.stuck`; without progress after that it parks the ticket with
   one question to the owner. Queued hub writes retry on
   reconnection; a pending write is not permission to rerun a merge.

A run without a ticket (`pf workflow start`) goes through the same engine, assembled in
`apps/station/src/engine/runs.ts` beside the AIHub connections and under the reserved
connection name `@runs`, so it needs none of them. The socket's router hands it every call
that names a `run_N` or comes from one of its sessions before it looks for a connection.
What only tickets have (the tools, the plan's checks, reports to AIHub) is absent. A question
and its answer are entries of the run's ledger: the run waits for the user until
`pf workflow continue` brings the answer.

A stopping station first takes no new letter and waits up to five seconds for those being
delivered; one still unconfirmed then stays undelivered and goes out after the next start.

## AIHub and delivery

| Package | Role |
| --- | --- |
| `internal/common/capsule` | The execution-capsule contract on the AIHub's side: it serves the matching bare repos (git-dir lives outside the capsule). |
| `internal/common/machinesign` | The one cross-machine signature scheme: Ed25519 over `METHOD\nPATH\nsha256hex(body)\nTIMESTAMP\nMACHINE_ID\nNONCE`, the `X-PF-*` headers (the nonce, `X-PF-Nonce`, is 32 lowercase hex characters drawn fresh per request, so two identical requests in one second sign different bytes), the ±300 s window and the anti-replay cache (512 live entries per bucket, 600 s TTL, no global eviction; aihub keys one bucket per machine id per signed-route lane — heartbeat, inbox, answer, query — and records a request's nonce, so a nonce seen again is a replay); aihub verifies, the station signs. A request without `X-PF-Nonce` is refused. |
| `internal/common/secretpat` | The one secret-shape scanner aihub runs before storing a message (`CORE-422`). |
| `internal/common/atomicfile` | Atomic file writes for AIHub (temp file, sync, rename and directory fsync). |
| `internal/common/api` | AIHub business types and error codes. |
| `internal/aihub` | Go server assembly, data directory lock, bootstrap and shutdown. |
| `internal/aihub/core` | aihub persistent layer: SQLite store (single writer, WAL), the work-item state machine, claim/session arbitration (one live session per work item, its hashed push secret and public fingerprint), the ready queue, the `agent_starts` table and dashboard aggregations (`core/dashboard.go`, `core/agents.go`), and the admin face. |
| `internal/aihub/git` | aihub git surface: per-work-item bare-repo lifecycle, the git-http-backend smart-protocol proxy, session-secret auth (only the work item's live session secret pushes) and the pre-receive hook enforcing the capsule-chain invariants. |
| `internal/aihub/memory` | Core-side memory store: memories kept in the database (`memories.content`) and FTS5-trigram full-text search. |
| `internal/aihub/slack` | The Slack client: Web API calls, the Socket Mode connection AIHub dials out (acknowledge, then handle; ping, redial), and the text both ways (escape, cut, read what a person typed). `slacktest` is the fake Slack of the tests. |
| `internal/aihub/jira` | The Jira Cloud client: the OAuth 2.0 (3LO) login and its refresh, the calls that file, change, move, find and read an issue, and the text both ways (the brief as Atlassian's document format). `jiratest` is the fake Jira of the tests. |
| `internal/aihub/server` | The AIHub HTTP face: business endpoints, the admin face, the signed cross-machine machine face (inbox, query answer, progress/artifact relay), the messaging API (people's direct and group chats, and the images in them: files of the data directory's `chat-images/`, read by whoever reads the message and deleted by its sender alone; `/messages/ack` moves the caller's read cursor), the agent directory and agent mail (each host reports its sessions; a letter to an agent waits for the host that has it now and reaches it through the inbox, one for a side with no agent waits for its person; a round is read by its two people alone), the read-only project member face (`GET /projects/{id}/members`: the project's human members who share an active project with the caller, the people the caller's agents can write to, as id + display name only, gated by the project read — member or global admin, api-key scope applied; a step agent holds no aihub key and the daemon forwards no such route), the `/git/{wi}.git/...` proxy mount; Bearer API key auth on everything else, typed `api.Error` envelope. `slack*.go` connect one Slack workspace: the Tokens in the data directory's `slack.json` (0600, never answered, never in a snapshot or a deploy backup), each user bound to one Slack account by a code, and two tasks beside the server, one receiving and one sending every 3 seconds: a chat's unread messages, once the oldest is 30 seconds old, as one private message, whose replies take the path of any other message; a step agent holds no aihub key and the daemon forwards no such route. `jira*.go` connect Jira: the app and everybody's login in the data directory's `jira.json` (0600, never answered, never in a snapshot or a deploy backup), and one task beside the server that writes the issues every 3 seconds; two routes there need no key, Jira's callback (a one-time `state`) and `/t/`. `shares.go` serves shared agents, skills, workflows and automations (`GET`/`PUT`/`DELETE /api/v1/shares...`, `shared_items` table): any key reads, an unscoped key publishes under its own user, and the publisher or an admin with an unscoped key withdraws; a step agent holds no aihub key and cannot reach it. `dashboard.go` serves the read-only dashboard routes (`GET /api/v1/dashboard/work-items`, `GET /api/v1/dashboard/links`, reading `work_items`, `wi_events`, `messages` and `agent_starts`): each requires a member's key and narrows to projects the caller may read (team links expose only 15-minute counts, never message content or private session names); a step agent holds no aihub key and cannot reach either route. |
| `cmd/aihub` | The AIHub binary's entry: it hands its whole argv to `aihub.Main`. The shared server's image runs it as `/aihub`; a host's Bundle carries it as `station/aihub/aihub`. |
| `internal/common/crashpoint` | The deterministic kill -9 of the crash tests (`PF_CRASH_AT`), at the AIHub store entries' named points. |

What ships: the host Bundle — `bin/pf`, the station and the Go AIHub
binary (`station/aihub/aihub`) the launcher runs as the built-in AIHub —
and the shared team AIHub, the Go AIHub image deployed through
`.polyforge/deploy.sh`. Follow the [release order](reference/release.md#the-shared-aihub).

## The design docs — a recommended reading order

Read these for background. For current entry points, settings and workflow
semantics use the reference pages and the code, not earlier design examples.

1. [reference.md](design/polyforge-vnext/reference.md) — component and protocol background.
2. [v2-converge.md](design/polyforge-vnext/v2-converge.md) — supervision, observation and identity decisions.
3. [wi-kind-contract.md](design/polyforge-vnext/wi-kind-contract.md) — the execution-ticket marker and landing rules.
4. [01-workflow-skills.md](design/polyforge-vnext/01-workflow-skills.md) — earlier workflow design; use [lane format 1](reference/workflow-contract.md) for authoring.
5. [06-memory-search.md](design/polyforge-vnext/06-memory-search.md) — storage and full-text search.
6. [08-capsule-base-migration.md](design/polyforge-vnext/08-capsule-base-migration.md) — background on moving capsule roots, not a host configuration importer.
7. [v0-lessons-ledger.md](design/polyforge-vnext/v0-lessons-ledger.md) — failure ledger. Check the entries your change touches before implementation and review.

The [archive](design/polyforge-vnext/archive/) is history, not authority.
