# Architecture — the system and the design docs' entry page

Polyforge is a work-item orchestration platform with two halves: an
**aihub** server (the work-item store, the memory store and the git
revision chain behind them — a Go program: the team's shared server is
its image, and a host's built-in AIHub is the same binary inside the
host Bundle, which `pf aihub …` forwards to) and the **host** (the `pf`
command line plus the **station**, the host's one resident Node process
that runs the execution engine beside the workstation service; the
launcher keeps it alive). The frozen names `daemon.sock`, `PF_DAEMON_*`,
the `DAEMON-*` codes and the `[daemon]` table — and the word "daemon" on
this page — now name the station's execution engine; there is no daemon
process to start. The split between the
halves is the [data plane vs execution plane
split](concepts.md#data-plane-vs-execution-plane-aihub-vs-daemon) —
the one concept this page assumes; every term a newcomer meets is
defined on the [concepts page](concepts.md).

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

One row per package — the live code is the authority; design-doc
references are for traceability. A host runs the TypeScript packages;
the AIHub stays Go:

| Package | Role |
| --- | --- |
| `packages/kernel` | Atomic file writes, typed errors, process and wait helpers, crash injection, secret patterns, YAML and TOML parsing, and write locks. |
| `packages/pf-core` | The workflow lane loader and the capsule. |
| `packages/memory` | Memory policy, step memory, recall snapshots and memory page services. |
| `packages/identity` | Station authentication, origin checks and the per-dispatch token registry. |
| `packages/hub` | AIHub connections and live configuration, machine signing, the client, proxy, heartbeat and pending writes, admin and fleet operations, and the users and projects services. |
| `packages/settings` | Host configuration and model selection; `@polyforge/settings/service` provides the station's settings and session defaults. |
| `packages/workspace` | Workspace layout, mapping, YAML and scope; `@polyforge/workspace/overrides` provides step overrides and the queued parameter view. |
| `apps/pf` | The `pf` command line: argument parsing and rendering in `src/verbs`, shared reads in `src/shared`, and the station socket client in `src/transport`. The CLI and in-process station use the same domain operations. Socket calls use the contract client with the station's path escaping and return the original response bytes. The build bundles `src/main.ts` into `bin/pf`. |
| `packages/pf-engine` | The execution engine: the driver, the runtime, the step ledger (stepcall) and capsule git (gitops, taskrepo). |
| `packages/pf-station` | The station's socket face, the step-token guard, the routes and the engine assembly: jobs, step, watch, analysis, resources. |
| `packages/session` | The session host and store, Claude account, interactive adapters, Pi extensions, step spawn and resources, observation, supervision, task agents and shared harness code: stream parsing, framing, delivery, the Pi extension self-check, and the authorization model (`access`: the points, the presets and their pure compilers into each harness's arguments). |
| `packages/contract` | `@polyforge/contract` (`src/index.ts`) shares wire types, route parsers, channel envelopes and version order between page and host without Node APIs. `@polyforge/contract/host` (`index.ts`) exposes the host protocol, Go-style JSON codec, error codes, crash point names, socket routes and `PF_*` environment. |
| `packages/host` | Host health and resources, installation tools, feedback, release checks and doctor. |
| `apps/station/bundle`, `apps/hostop` | The host Bundle's packer and host operations. |
| `apps/station` | The channel's signer and downloader (`channel/`) and the workstation service. |
| `internal/common/api` | The Go business contract the AIHub serves: work items, projects, users, sessions, memories, and the typed error-code registry (`CORE-*`, `MEM-*`, `AUTH-*`, `DAEMON-*`, `GIT-*`). |
| `internal/common/atomicfile` | The one crash-safe "replace this file" primitive the Go state writers use. |
| `internal/common/capsule` | The execution-capsule contract on the AIHub's side: it serves the matching bare repos (git-dir lives outside the capsule). |
| `internal/common/machinesign` | The one cross-machine signature scheme: Ed25519 over `METHOD\nPATH\nsha256hex(body)\nTIMESTAMP\nMACHINE_ID\nNONCE`, the `X-PF-*` headers (the nonce, `X-PF-Nonce`, is 32 lowercase hex characters drawn fresh per request, so two identical requests in one second sign different bytes), the ±300 s window and the anti-replay cache (512 live entries per bucket, 600 s TTL, no global eviction; aihub keys one bucket per machine id per signed-route lane — heartbeat, inbox, answer, query — and records a request's nonce, so a nonce seen again is a replay); aihub verifies, the station signs. A request without `X-PF-Nonce` is the five-line form older hosts sign (no `\nNONCE`): aihub still verifies it and records its signature, so its same-second repeat is refused; that form goes once no host older than its AIHub remains. |
| `internal/common/secretpat` | The one secret-shape scanner aihub runs before storing a message (`CORE-422`). |
| `internal/common/harness` | The closed step-harness set (`pi` \| `claude`) and the one model-candidate format `<harness>:<model>`. |
| `internal/common/workflow` | The Go workflow contract (docs/reference/workflow-contract.md): the strict lane loader (`Load`: the contract's key sets and rules, typed `WFC-*` defects with file:line and YAML path, all at once), its registry and pinned golden dump, the definition, placeholder and fragment rules, the step-definition lookup (a lane's own `steps/<id>.md` wins, else the shared `workflows/_shared/steps/<id>.md`; `_shared` is not a lane) and the capsule snapshot's content hash. |
| `internal/aihub` | The server assembly of the Go AIHub binary (`aihub.Main`): flags, the single-active data-dir lock, the fresh-install bootstrap admin, the one-time memory content migration, the deleted-repo replay and the SIGINT/SIGTERM drain. On a host, `pf aihub …` forwards to that binary inside the Bundle (`station/aihub/aihub`); the entry is the service host's (an operator, the container entrypoint or the host's launcher runs it) and gives a step agent no path to aihub. |
| `internal/aihub/core` | aihub persistent layer: SQLite store (single writer, WAL), the work-item state machine, claim/session arbitration (one live session per work item, its hashed push secret and public fingerprint), the ready queue and the admin face. |
| `internal/aihub/git` | aihub git surface: per-work-item bare-repo lifecycle, the git-http-backend smart-protocol proxy, session-secret auth (only the work item's live session secret pushes) and the pre-receive hook enforcing the capsule-chain invariants. |
| `internal/aihub/memory` | Core-side memory store: memories kept in the database (`memories.content`), FTS5-trigram full-text search, and the one-time content migration from the former `memory.md` files. |
| `internal/aihub/server` | The AIHub HTTP face: business endpoints, the admin face, the signed cross-machine machine face (inbox, query answer, progress/artifact relay) and the messaging API (`/messages/ack` moves the caller's read cursor, `/messages/delivered` the caller's delivery cursor), the read-only project member face (`GET /projects/{id}/members`: the caller's human co-members as id + display name only, gated by the project read — member or global admin, api-key scope applied; a step agent holds no aihub key and the daemon forwards no such route), the `/git/{wi}.git/...` proxy mount, and the web console on `/web/…` — the server's only HTML face, read-only except for its one write route `POST /web/api/projects/{name}/restore` (Basic auth, the `X-PF-Console-Write: 1` header, the project read gate, then a global admin or a project maintainer): an embedded React SPA behind HTTP Basic auth with its private JSON face on `/web/api/…` (a step or task agent holds no aihub key and the daemon proxies no `/web/` route, so neither can reach it); Bearer API key auth on everything else, typed `api.Error` envelope. |
| `cmd/aihub` | The AIHub binary's entry: it hands its whole argv to `aihub.Main`. The shared server's image runs it as `/aihub`; a host's Bundle carries it as `station/aihub/aihub`. |
| `internal/common/crashpoint` | The deterministic kill -9 of the crash tests (`PF_CRASH_AT`), at the AIHub store entries' named points. |

What ships: the host Bundle — `bin/pf`, the station and the Go AIHub
binary (`station/aihub/aihub`) the launcher runs as the built-in AIHub —
and the shared team AIHub, the Go AIHub image deployed through
`.polyforge/deploy.sh`. A deploy of the shared server and an update of
the hosts' Bundle stay separate decisions: a release that changes only
the station does not require the server to follow.

## The design docs — a recommended reading order

The design docs live under
[`docs/design/polyforge-vnext/`](design/polyforge-vnext/). Seven files
are live; the recommended reading order, each file's role in one line:

1. [reference.md](design/polyforge-vnext/reference.md) — the
   current-system reference: components, the work-item state machine,
   session fencing, aihub and daemon routes, error codes, bundle keys,
   candidates, the daemon lifecycle. Start here; it describes the code
   as it exists.
2. [v2-converge.md](design/polyforge-vnext/v2-converge.md) — the
   decision authority: the convergence design whose rulings shaped the
   current system (supervision, watch, the identity model).
3. [wi-kind-contract.md](design/polyforge-vnext/wi-kind-contract.md) —
   the work-item kind contract: `bundle_name` as the execution-ticket
   marker, its request/response fields and landing rules.
4. [01-workflow-skills.md](design/polyforge-vnext/01-workflow-skills.md) —
   bundle authoring: the frontmatter schema and the execution semantics
   (the authority behind the [bundle-authoring
   chapter](bundles.md)).
5. [06-memory-search.md](design/polyforge-vnext/06-memory-search.md) —
   memory: database storage, the FTS index, the one-time content
   migration.
6. [08-capsule-base-migration.md](design/polyforge-vnext/08-capsule-base-migration.md) —
   the manual capsule-base (workspace) migration runbook: the
   shutdown → mapping rewrite → restart sequence when a work machine
   moves.
7. [v0-lessons-ledger.md](design/polyforge-vnext/v0-lessons-ledger.md) —
   the v0/v1 failure ledger: every real-machine failure the early
   system hit, with fixed/open marks. Read it before starting ANY
   implementation or review lane and declare how your change covers the
   entries it touches; after a fix lands, write its status back.

[`archive/`](design/polyforge-vnext/archive/) — the v0/v1 design set —
is **history, not authority**: it describes superseded designs (WI
Agent, owner generations, Revision/CAS sync, the v1/v1.5 specs), and
nothing may be built from it. Where an archived doc and a live one
disagree, the live doc wins; where a live doc and the code disagree,
the code wins.