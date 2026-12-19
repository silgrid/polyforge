# Architecture — the system and the design docs' entry page

One station runs on a host. It connects to one or more AIHubs. **AIHub
owns shared facts; the station owns execution.** A lane is data, not a
process. The project butler is an AI session, not a second daemon.

## Processes and trust boundaries

```text
Desktop / host page ── HTTP ─┐                         ┌─ built-in AIHub
                              ├─ station ─ hub client ─┤
pf CLI ─────── local socket ─┘     │                   └─ shared AIHub
                                   ├─ session driver → Pi / Claude
                                   └─ workspace → capsules and task repos
```

The Linux service manager or the Mac app starts and supervises the station
(the resident Node process). A harness or CLI invocation can exit without
stopping it. `daemon.sock`, `PF_DAEMON_*` and `DAEMON-*` are protocol
names, not instructions to start another service. The Go AIHub runs as a
separate process. The built-in one ships inside the host Bundle; the team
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

Each of the twelve domains has its own npm workspace under `packages/`.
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
| `workflow` | Format validation, workspace copies, registry versions, pins and snapshots. |
| `files` | Workspace files, uploads and preview access. |
| `session` | Harness driver, profiles, transcripts, task agents and session lifecycle. |
| `messaging` | Agent mailbox, owner answers, team conversations and cross-machine delivery. |
| `execution` | Preparation analysis, project butler, guard, step services and run tools. |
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
(`interactive`, `step`, `butler`, `task`, `draft`), install and login kind,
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
as Pi. The current build registers `pi` and `claude` only. A generic Agent
Client Protocol adapter (`packages/session/src/adapters/acp.ts`, frames in
`packages/session/src/frame/acp.ts`) exists only for explicit test injection
with a real subprocess fixture (`adapters/fixtures/acp.mjs`): it negotiates
`initialize` capabilities, opens `session/new` or `session/resume`, keeps the
protocol session id in `<stateDir>/acp-session.json`, and never calls
`session/load` to replay history. Its updates map through `parse/acp.ts` into
the shared message segments, tool events, permission dialogs, commands, mode
and usage/context events, and its translator feeds the existing supervision
sink. In test injection the adapter is continuable for a supervised Step: a
normal `stopReason` reaches the session boundary and a continuation prompts
the same runtime without resetting the step's timing, while tasks refuse
ACP-family protocols instead of reusing the session decoder. It is not a
product candidate, has no fork or rollback, and any vendor rules arrive
through the caller's registration rather than this layer. It accepts ACP
resume capability declarations as true or an object, applies a requested
model explicitly and refuses it when declined, and treats a missing mapping
for a session with history as an error instead of creating a new session.
Step launches use the existing step environment allow-list and refuse
unsupported access points unless an injected policy accepts them; a Step's
ordinary and formal mailbox inputs stay pending until the live dispatch
boundary takes them, with ordinary text wrapped by the delivery header and
formal owner text kept verbatim.

Session steps read the workspace `AGENTS.md` mapped to their project, even
when the capsule working directory lives under the station data directory.
Pi steps omit `--no-context-files` (keeping their independent agent
directory, skill and tool restrictions) and append the mapped workspace
rules path to the system prompt when Pi's native ancestor loader does not
already read it; managed Pi subagents do the same once. Claude Code steps
keep their isolation flags and receive the workspace rules once in the
step brief. Repository-local rules are still read by the step inside each
repository. Global instructions edited in Settings remain for interactive
sessions and are not read by steps or tasks.

### Internal Antigravity installer

The command `agy` has an internal host installer (`packages/host/src/agy-install.ts`),
exported through `packages/host/index.ts` and injected into `createHarnesses`; it serves the
harness id `antigravity` without adding it to the public candidate set. Its official per-platform
manifest (`linux_amd64.json`, `darwin_arm64.json`) is flat `{version, url, sha512}` and the
tarball root binary is `antigravity`; the controlled package-keyed shape stays compatible for
tests. The host's platform/architecture mapping, versions below 1.5.31, the tarball's SHA512
after the shared download, and the unpacked command's version probe are checked before the
managed directory (`~/.local/share/pf-antigravity`) and `~/.local/bin/agy` switch atomically. A failed attempt keeps the previous version and
cleans its scratch directory. An existing `agy` that is not the managed link is reported with
its actual version and source and is never replaced. This path requires neither Node, npm nor
the npm registry and has no public candidate, settings, doctor, page or reach entry while the
public option remains disabled.

The internal account path (`packages/session/src/agy-account.ts`) follows the
same owner-scoped lifecycle without exposing a route or page yet: status comes
from the exit status of `agy login --status` (never from reading credential
files), `agy login --no-browser` shows only the validated official sign-in URL
and sends the pasted authorization code solely to the child's stdin, `agy
logout` signs out, and cancel, timeout, owner revocation and shutdown reap the
login process. Snapshots and logs carry no code, token or credential material,
and no token is copied. Every managed agy launch appends
`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and `AGY_CLI_DISABLE_AUTO_UPDATE=1` as
explicit additions (interactive sessions including the butler, steps, tasks,
login/status/logout, version probes and the model catalog); the daemon allow-list
and Pi/Claude environments stay unchanged, and a step still receives only its
sanitized dispatch environment and Station capability, never AIHub credentials.
The shared HOME gives interactive sessions, the butler, steps and tasks the same
agy login, while also making agy global instructions, plugins, hooks and skills
visible to steps; the `~/.gemini/AGENTS.md` and `~/.agents/skills` locations are
internal path helpers pending device verification and this unit writes no host
HOME. Real CLI output and behavior remain to be verified on a device.

The internal Antigravity runtime policy (`packages/session/src/access/antigravity.ts`,
`packages/session/src/harness/antigravity.ts`) registers the command `agy acp`, the facts, the
`_meta.antigravity.systemPrompt.append` session metadata, the mode list/default mode and a
permission evaluator only through explicit test/factory injection; `CandidateHarness` stays
`pi`/`claude`. Each `session/request_permission` is judged from the actual tool call: read tools
pass, write tools follow the effective file scope and real path, commands use the existing
`matchCommand` action table for deny/confirm, and `full` does not bypass them. Interactive
requests that need approval go to the human; Step, task and butler surfaces never approve or
invent a human answer and refuse requests they cannot decide. Because `search_web` sends no
permission request, `network: off` is refused both at candidate admission and actual start,
including resume; an undeclared Step defaults to `network: off` and is refused, while explicit
`network: open` is the isolated test lane. ACP prompt usage accepts the observed
`cachedReadTokens`/`cachedWriteTokens` aliases alongside the earlier names, and model config
updates project strength variants from `availableModels` so a selected strength id (for example
`-low`/`-high`) is not downgraded to its base name. The task path uses
`--input-format stream-json --output-format stream-json --model <id> --no-server
--disable-slash-commands` (not `-p`) with one JSON-line stdin `{event:'user',message:{content}}`
followed by EOF, and its own parser (`packages/session/src/parse/agy-task.ts`) reads the `event`
frames with nested `init`/`step_update`/`result` payloads as well as the controlled `type` shape:
`step_update.usage` `input_tokens + output_tokens` increments are summed, the accumulated
`result.usage` is used only as a fallback and a repeated final frame is ignored. A non-empty
`result.denied_actions` is reported as a denial: it makes `error()` non-empty and the supervision
translator ends the turn as failed; a result with no usable body cannot succeed, while a partial
body keeps its report and token usage and still makes the denial visible; an empty or absent
`denied_actions` with `SUCCESS` stays successful. Token limits, stuck/cancel handling and context
folding stay separate, and tasks never use the ACP session decoder.
Antigravity facts keep task and draft disabled because tool restriction enforcement is not yet
verified, and draft chat filters the harness out by the `draft` capability and keeps a
manual-edit hint; 5d remains disabled and real permission/tool-restriction behavior remains a
device gap.

## Session input

`packages/session/index.ts` is the one place that opens a turn: `admit`
reserves a session's local opening slot synchronously, before any external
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
session shares one runtime start across concurrent callers. A project
butler's threshold check and generation switch run from the session lifecycle
end callback after any normal round, not from one driver turn: the round's
waiter is released while ordinary admission is paused, and the summary and
new-generation handover preface run serially on the reserved lifecycle channel
without triggering another check. The generation comes from the bound session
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
overtook or the turn was cancelled. The tracker's model wait restores per
request while step start, budget and occupancy stay unchanged. A Pi round
releases its native turn before the session admits the next input and carries
its usage refresh to the butler threshold check without delaying ordinary
turns; a settled write failure rejects `submitted` and `done` together rather
than reporting acceptance, while a post-write unconfirmed 502 stays
non-refusal for request IDs. The butler attach prepares each generation's
first input preface (general and project handbooks once, system input only
its handover), retains a failed switch's handover for the next attach, and a
stopped or retired butler session starts only through its bound project
attach profile.

## Local addressing and directory

`packages/contract/src/agent-address.ts` is the shared address grammar:
canonical local agents are `agent:<uuid>@localhost`, input may use a unique
short prefix, local people have the `user:owner@localhost` ordinary inbox,
AIHub users are `user:<uid>@aihub`, and remote machine agents are
`agent:<uuid>@<machine-id>`. Dispatch tokens and claim credentials are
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
never revives an archived session, disabled workspace or closed dispatch. A
missing logical butler stays pending instead of being marked delivered. New
remote agent addresses are refused rather than posted to the legacy project
group; an explicit connected local Machine ID delivers locally while a legacy
`session:<id>@<machine>` keeps the old cross-machine route. `packages/messaging/src/directory.ts` lists and resolves local
members: the default channel holds recoverable ordinary sessions (not
archived, disabled or deleted workspaces, Step history, butler history or
non-session agents), ticket channels are keyed by Cell, project, work item
and the Guard ledger's opened or reclaim anchor, and Step members carry
`step+round+session` while butlers carry their bound generation. Project
membership is the intersection of the workspace mapping and active project
specializations, so a Step query sees an ordinary session in its workspace and
project even when that session has no execution row, while Step history and
unmapped workspaces stay hidden; ambiguous names or multiple candidates return
candidates instead of choosing one. Replies validate and preserve the original
dispatch, target instance and generation instead of rebinding the latest round. A default Machine ID is `m-` plus 12 lowercase
letters or digits, generated once and stored in `daemon-id` when neither a
persisted nor an explicit id exists; the display name remains separate, and
existing persisted ids keep priority.

The station serves the directory and local mailbox through its Host-face
operations (`/agent/self|list|show` and `/msg/local/send|reply|inbox|status`)
and the host-user page routes under `/api/local-*`; the Engine router keeps
`bindSocket(..., 'host', ...)` so none of them needs a routed Cell. The host
identities are verified at that boundary: a local CLI user is the ordinary
human box, an interactive Agent is the active Station session named by
`PF_STATION_SESSION`, a Step must match its bound active session, project,
round and dispatch, and a butler must match its bound project row and
generation; task tokens and unmatched markers are refused. Steps and butlers
see only agents of their project for targeted sends and their own inbox, while
groups and formal answers remain closed. Signed-in host pages show the local
directory and replies in the message panel independently of AIHub login or a
selected project; paired devices retain human team messages but the local
control routes are host-user-only and the client makes no local requests for
them.

For human replies to Agent-sent summaries, `packages/messaging/src/direct-replies.ts`
keeps a per-connection identity domain index of `(owner, conversation,
original message) -> recipient, original agent address, original sequence`.
The Station connection lifecycle starts, reattaches and stops its poller; only
conversations with local index rows are read, with `after` pagination and one
in-flight task per conversation. Replies whose sender is the conversation
peer and whose `reply_to` matches an index row are delivered to the exact
original Agent mailbox, deduplicated by identity domain and reply ID and
persisted locally before the independent cursor advances; the index is re-read
during in-flight pages so concurrent registration cannot be skipped, restart
reuses stored delivery state at both persistence and cursor breakpoints, the
reply mailbox ID carries its identity domain, human read cursors and unindexed
chats are never touched, page failures are not skipped, and a missing or
archived target yields a local failure notice without moving the entry to
another domain or a same-named session.

## Station mailbox switch

Station owns one `createMailbox` instance with banked admission: ordinary stopped
sessions resume through the interactive profile, a butler attaches through its bound
project driver, and a Step accepts input only for the current bound, active,
non-handed-off dispatch. Deferred pending mail waits on the session service's
`onAvailable`; no caller pre-reads busy. A Step holds ordinary mail until its brief is
accepted, while a formal owner answer may open the first round and the brief remains a
required input ahead of ordinary mail; a transient steer or lifecycle refusal keeps the
brief pending and the ordinary queue held until the instance can accept it. A
continuable Step's normal response boundary asks execution to validate the live
dispatch and messaging to claim one matching pending input; the claim excludes
concurrent flush and a closed dispatch expires remaining input without crossing into
another round. Formal owner answers are owned by execution: a parked, handoff or
no-Step answer is persisted under the ticket's `owner-answers.jsonl` with its message
id, original text and frozen lane instead of being delivered to the butler mailbox,
and owner acknowledgement processes only a fresh first consumption question. A Cell
binds its execution root and guard before startup recovery, so an old Step close can
write the record before the business connection is registered; an unbound target Cell
keeps the answer pending without falling back to the Station root, and the record
write must succeed before the mailbox message becomes failed. A failed write leaves it
pending for retry. The project Driver reads pending answers on its recovery event,
includes answer text and frozen lane in one wake, and consumes each record only after
the butler turn succeeds; failed writes and failed turns stay pending for retry and
restart. A consumed answer ID stays idempotent: migration skips it without re-notify
or forwarding an old owner message to a new Step round. Old owner acknowledgement
checks first that the original message is an unread formal owner question of the
current scope with a valid non-blank body, then records the same execution fact instead of turning an ordinary
ticket message into a formal answer; a failed check writes and wakes nothing. Old
Step-to-butler mail freezes its source dispatch so a same-round reply succeeds while a
later round rejects. CLI local verbs pass an
explicit `--profile` Cell through, and an explicit cross-machine scope is not replaced
by another Cell's project lookup. Driver
processes workflow event batches, merge windows, handbooks and recovery events only;
it holds no mailbox subscription, snapshot or acknowledgement. Claude reports
deliverability when its prompt command actually starts, so a deferred Step brief or
formal answer retries once the running turn can steer; ordinary mail remains held
until the brief is accepted. A pending read-but-unconfirmed input is still rechecked
on recovery, and migrated copies resolve their concrete session instance before the
old logical box, preserving sender and target generations. Failed AIHub-user replies
leave one local human notice visible independently of the Agent thread. Legacy
cross-machine envelopes keep the full sender address before the machine suffix, so a
local human sender is decoded once at the target while new remote Agent addresses
remain refused; local Machine-ID normalization uses only the selected Cell. The socket message route derives sender
identity from the verified active interactive session, step or butler dispatch, or the
local CLI user, so ordinary mail cannot carry the formal `owner` address. Unread
logical-butler mail moves by source with its original id, persisting the destination
before acknowledging the source.

## Execution model

1. **Assemble.** The station shares one event bus, session service, mailbox
   and pool of job, task and heavy-command slots. It builds a guard and run
   tools per hub, restores that hub's runs, then activates project butlers.
   A project name alone does not identify a connection.
2. **Wake.** `pf submit` notifies the local station. A project butler wakes
   for work, step results, owner messages and recovery. It rereads state;
   an event is not a command to repeat an action. Clients resume by topic
   and epoch/sequence or take a snapshot when history no longer suffices.
3. **Claim.** `pf run start` binds a work item to a capsule, its repos,
   frozen settings and a lane snapshot. The hub retains `lane_pin` for
   recovery. There is no workflow state machine hidden in the loader.
4. **Act.** The butler reads `LANE.md` and calls a tool or opens a step
   session. Inside the session the agent obtains a plan, runs commands and
   hands off. The butler checks evidence against current heads and records
   each decision on the ticket. See [the contract](reference/workflow-contract.md).
5. **Persist and recover.** The guard serializes mutations per work item,
   records state and the decision ledger, checks the expected step and
   round, counts rework and manages leases and slots. On restart it ends
   orphan sessions and reports recovered work to the butler. The butler
   checks what completed before continuing. Queued hub writes retry on
   reconnection; a pending write is not permission to rerun a merge.

## AIHub and delivery

| Package | Role |
| --- | --- |
| `internal/common/capsule` | The execution-capsule contract on the AIHub's side: it serves the matching bare repos (git-dir lives outside the capsule). |
| `internal/common/machinesign` | The one cross-machine signature scheme: Ed25519 over `METHOD\nPATH\nsha256hex(body)\nTIMESTAMP\nMACHINE_ID\nNONCE`, the `X-PF-*` headers (the nonce, `X-PF-Nonce`, is 32 lowercase hex characters drawn fresh per request, so two identical requests in one second sign different bytes), the ±300 s window and the anti-replay cache (512 live entries per bucket, 600 s TTL, no global eviction; aihub keys one bucket per machine id per signed-route lane — heartbeat, inbox, answer, query — and records a request's nonce, so a nonce seen again is a replay); aihub verifies, the station signs. A request without `X-PF-Nonce` is the five-line form older hosts sign (no `\nNONCE`): aihub still verifies it and records its signature, so its same-second repeat is refused; that form goes once no host older than its AIHub remains. |
| `internal/common/secretpat` | The one secret-shape scanner aihub runs before storing a message (`CORE-422`). |
| `internal/common/harness` | The closed step-harness set (`pi` \| `claude`) and the one model-candidate format `<harness>:<model>`. |
| `internal/common/api` | AIHub business types and error codes. |
| `internal/aihub` | Go server assembly, data directory lock, bootstrap and shutdown. |
| `internal/aihub/core` | aihub persistent layer: SQLite store (single writer, WAL), the work-item state machine, claim/session arbitration (one live session per work item, its hashed push secret and public fingerprint), the ready queue and the admin face. |
| `internal/aihub/git` | aihub git surface: per-work-item bare-repo lifecycle, the git-http-backend smart-protocol proxy, session-secret auth (only the work item's live session secret pushes) and the pre-receive hook enforcing the capsule-chain invariants. |
| `internal/aihub/memory` | Core-side memory store: memories kept in the database (`memories.content`), FTS5-trigram full-text search, and the one-time content migration from the former `memory.md` files. |
| `internal/aihub/server` | The AIHub HTTP face: business endpoints, the admin face, the signed cross-machine machine face (inbox, query answer, progress/artifact relay) and the messaging API (`/messages/ack` moves the caller's read cursor, `/messages/delivered` the caller's delivery cursor), the read-only project member face (`GET /projects/{id}/members`: the caller's human co-members as id + display name only, gated by the project read — member or global admin, api-key scope applied; a step agent holds no aihub key and the daemon forwards no such route), the `/git/{wi}.git/...` proxy mount; Bearer API key auth on everything else, typed `api.Error` envelope. |
| `cmd/aihub` | The AIHub binary's entry: it hands its whole argv to `aihub.Main`. The shared server's image runs it as `/aihub`; a host's Bundle carries it as `station/aihub/aihub`. |
| `internal/common/crashpoint` | The deterministic kill -9 of the crash tests (`PF_CRASH_AT`), at the AIHub store entries' named points. |

What ships: the host Bundle — `bin/pf`, the station and the Go AIHub
binary (`station/aihub/aihub`) the launcher runs as the built-in AIHub —
and the shared team AIHub, the Go AIHub image deployed through
`.polyforge/deploy.sh`. Follow the [release order](reference/release.md).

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
