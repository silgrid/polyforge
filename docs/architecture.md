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

The CLI uses the socket for business operations, not a direct connection
to the team's server. The station authenticates each call and applies the
operation's reachability rule before invoking a service. The contract's
operation table is the source for the [socket reference](reference/uds-routes.md).
Reach tests compare the mounted faces with that table for each principal;
scenario-only operations belong to the scenario assembly. A step gets a
local dispatch token, never the hub's API key.

The aihub server's only HTML face is the **web console** on
`/web/…` — read-only except for its one write route (below) — a React single-page app embedded in the server (`aihub`):
work items, memories, machines and project-scoped
search, all behind HTTP Basic authentication (an api key as the
password). Everything else the server answers is the JSON API or the
git proxy. The console's data comes from its private, non-contractual
JSON face on `/web/api/…` — never from `/api/v1` — applying the same
read gates the CLI applies (a key sees exactly its readable projects
and objects; unknown and unreadable answer the same 404). Every `/web/`
response carries
`Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
`X-Content-Type-Options: nosniff`, `Cache-Control: no-store`,
`Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`: hashed
same-origin script/style assets only, no inline script or style. The
console answers GET and HEAD only, issues no cookie or session, and a
workflow step or task agent cannot reach it — neither holds an aihub
key, and the daemon proxies no web route. Its look is one token layer
in `webui/src/styles.css` serving both the light and the dark theme from
the operating system's `prefers-color-scheme` (no theme switch, nothing
stored), the system font stack only (no font asset — the policy grants
no font source) and hand-drawn inline SVG icons from one module, so the
console still loads no inline script or style and no external resource.

The console's **one write route** is
`POST /web/api/projects/{name}/restore` (polyforge#30: restore a
deactivated project in place); every other `/web/` request outside GET and
HEAD answers 405. Its gates, in order: the same Basic authentication as
every `/web/` route; the `X-PF-Console-Write: 1` request header (a
cross-site form cannot set a custom header and this face answers no CORS
preflight, so the browser's ambient Basic credential cannot carry the
write from another origin — without it, 403); the project read gate (a
caller who cannot read the project gets the same 404 as an unknown name);
then the restore right — a global admin or one of the project's
maintainers, everyone else 403. Only a human at a browser holding an api
key reaches it.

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
| `internal/aihub/server` | The AIHub HTTP face: business endpoints, the admin face, the signed cross-machine machine face (inbox, query answer, progress/artifact relay) and the messaging API (`/messages/ack` moves the caller's read cursor, `/messages/delivered` the caller's delivery cursor), the read-only project member face (`GET /projects/{id}/members`: the caller's human co-members as id + display name only, gated by the project read — member or global admin, api-key scope applied; a step agent holds no aihub key and the daemon forwards no such route), the `/git/{wi}.git/...` proxy mount, and the web console on `/web/…` — the server's only HTML face, read-only except for its one write route `POST /web/api/projects/{name}/restore` (Basic auth, the `X-PF-Console-Write: 1` header, the project read gate, then a global admin or a project maintainer): an embedded React SPA behind HTTP Basic auth with its private JSON face on `/web/api/…` (a step or task agent holds no aihub key and the daemon proxies no `/web/` route, so neither can reach it); Bearer API key auth on everything else, typed `api.Error` envelope. |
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
