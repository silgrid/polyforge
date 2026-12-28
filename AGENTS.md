# polyforge — project rules

Rules for any agent working in this repository. They add to the generic
principles every workflow step carries (`workflows/_shared/principles.md`);
`workflows/` itself stays project-neutral, so a rule that only holds for
polyforge belongs here, not there. A review treats a violation of any rule
below as a blocking finding.

- **Scope.** The core is task + memory + workflow. This public repository is the
  development mainline: team work — features, fixes, docs, config — and external
  contributions are all filed and developed here. The internal line carries only the
  internal layer (config defaults, guards) and the absorption of public changes.
  Keep the mental model simple.
- **Resumable capsules.** Every work item has a complete capsule and can resume
  from any stage. Shutdown is designed as crash-equals-shutdown; keep the
  guard crash matrix, eleven real kill -9 restarts and boundary tests green.
- **Runtime locking.** One serial queue per work item owns its state: every
  operation that changes it is one turn of that queue, and the turns run one
  at a time. Shared tables are read and written with no `await` in between,
  and no invariant spans an `await` outside a turn of the work item's own
  queue; a lock held across I/O guards one resource and is never taken
  inside another.
- **No aihub credentials in step agents.** A step agent holds only the local
  token the station mints for its one dispatch; memory reads and writes go
  through the station. A new station or aihub entry point states whether a step agent
  can reach it; an unstated one is a finding. Test the station reachability
  table by identity against the mounted entry points.
- **Supervision.** The host's supervisor keeps the station alive — on a
  remote Linux host the host bundle's own supervisor process, which the
  client starts over SSH, and the Mac app on macOS: it starts the station
  and the built-in AIHub, restarts them when they exit and stops them — no
  `pf` verb and no session supervises it. The own page of a remote Linux
  host or of a Mac host may start the host's upgrade: the station starts the
  new version's `hostop`, which runs detached from it and stops and restarts
  the services, on Linux the supervisor too. The Mac app follows that upgrade
  and resumes an interrupted one by itself. A remote Linux host's install,
  management and resuming an interrupted operation stay with the client over
  SSH; a Mac host's install and management with the Mac app. A step or task
  process the station spawns inherits only allowlisted environment variables.
- **No backward-compatibility code.** No compat shims, dual paths or
  legacy fallbacks: when behavior changes, the old shape is deleted. The one
  exception is transition code a safe rollback needs, and it must state the
  condition under which it is deleted.
- **doctor and workspace layout.** `pf doctor`'s checks and the workspace
  layout conventions applied at registration stay; simplification changes only their
  implementation. A check whose object is deleted goes with it: its row,
  and its line in the doctor verb's enumeration, are deleted in the same
  change.
- **Release and deploy.** The shared aihub server (the `aihub` binary,
  `cmd/aihub`, shipped as an image) ships before the hosts' Bundles of the
  same release; `.polyforge/release.sh` and `.polyforge/deploy.sh` are its
  only entry points. A host's built-in AIHub is never deployed: it ships
  as `station/aihub/aihub` inside the host Bundle (`pf aihub` hands its
  arguments to it) and changes only through the Bundle runtime's
  transaction (snapshot → `pf aihub migrate` → start → commit, or
  restore), which keeps server-before-client by migrating and starting
  the hub before the same release's station. A `deploy/sql/<version>`
  directory is written once and must pass both executors, deploy.sh's
  and `pf aihub migrate`; it is frozen from the first tag whose tree
  carries it — a dev or rc tag included, since deploy.sh applies every
  dir of the target's tree after the running version — and a later
  change ships as a new version directory (deploy.sh refuses an edited
  shipped one, comments and whitespace included; the retired internal
  v2.x dirs are outside the freeze). `sql_frozen` and `.polyforge/deploy.sh`
  carry that same rule and the same regex, and the local gate's
  `Q.sql-frozen` runs `sql_frozen` at merge time. A data change an older AIHub cannot read ships
  as a `deploy/sql/<version>` directory even when no column or table
  changes — a new value in an existing column, a new memory type, a
  stored shape an older reader rejects: a rollback to an older Bundle
  keeps the built-in hub's data only when the older AIHub refuses a store
  it cannot read, and its one signal is `aihub-schema-newer`, a version
  in `schema.json` it does not embed; a change outside a version reaches
  that AIHub unannounced. The default branch takes pull requests only,
  as merge commits, and their titles name a work item (pf CI's
  `ticket-ref`, a required check); every commit of it carries the local
  gate's signed result (`tools/gate/`), which pf CI's `gate-verify`
  checks. A maintainer's direct push, which the branch rules let
  through, names a work item in its subject in a form
  `.polyforge/landings.conf` reads.
- **Module boundaries.** Follow `.polyforge/arch.tsv`. Use another package's
  index, not its internals. Keep models independent of Node, stores and
  services; no service imports in stores, no apps or HTTP in packages.
  Do not duplicate source files or add exceptions for boundary violations.
- **Test names.** Describe behavior, not work item or lane numbers.
- **Comments.** A comment says why (a reason the code does not show) and
  the constraints (compatibility, what must agree across files, a security
  boundary, a format), briefly; a constraint that can be a test, a lint or
  a type becomes one and its comment shrinks to a line. It carries no
  history or provenance — work item numbers, who decided what on which
  day, handoff names — does not restate what the code does and holds no
  design narrative: those live in the tracker; a constraint a design
  implies keeps one line. A quirk of this repository's own code is fixed
  or filed, and only an external dependency's earns a comment (a public
  upstream issue link may stay); a lint suppression states its reason.
  On a declaration it says only what the name and the signature do not. A
  block has at most 8 lines; a longer one gives its reason after
  `long-ok:`, and a flow or a design goes to `docs/`.
  `tools/commentlint` judges every comment line of the tree against
  `.polyforge/comment-lint.conf`.
- **Hand-kept lists.** A list kept by hand beside what it enumerates — a
  suite's test names, a check's inputs, a skip list — has a test that
  fails when the two drift apart; a new list comes with its test and its
  row in the table below. The kill -9 and production-entry suites are
  not lists: a test joins one by the comment `// suite: kill9` or
  `// suite: entry` at the end of its `func` line.
- **Second occurrence.** A mistake of a kind already met once is encoded
  as a check — a test, a lint, a gate — when it recurs, not as more text
  here.
- **Coupled obligations.** A plan names, for every file it writes, the
  documents, tables and projection rules that must change with it (or an
  explicit none with a reason). A new file has no incoming references, so a
  grep for its name cannot find these; check this list before deciding:
  - a new `pf doctor` check needs its row in the doctor verb's enumeration,
    `skills/polyforge/verbs/doctor.md`.
  - `docs/upgrade.md` is append-only and assembled from fragments
    (`.polyforge/fragments.conf`): a change writes its whole sections, each
    opening with a `## v<version>, …` heading, into
    `docs/upgrade.d/<work item>.md` (`<work item>-<part>.md` for a second
    change of one item) and leaves `docs/upgrade.md` alone; the fragment
    is the whole obligation — no pin moves, no list grows. A release
    appends the fragments to the file, byte for byte in the work items'
    order, with `go run ./tools/fragments assemble` before its freeze (the
    release kit refuses a commit whose fragments still wait), and rewrites
    no existing byte. `TestDocSetUpgradeAppendOnly`
    (`test/w254_docs_set_acceptance_test.go`) pins the file's frozen
    prefix, its byte length and sha256, and requires everything past it,
    fragments included, to be such sections: a rewritten, inserted or
    deleted byte of the prefix is a red full bar.
    `TestUpgradeFragmentsWaitBesideTheReleasedFile` refuses a section
    appended to the file directly while fragments wait; `go run
    ./tools/fragments adopt` moves such sections into fragments. A test
    reads the notes as a release assembles them (`docfrag.Compose`), never
    a fragment's path.
  - a section appended to `docs/upgrade.md` takes as its heading version
    the next patch of the latest tag (after `v0.2.2` that is `v0.2.3`),
    unless the ticket names the version, and every section appended after
    one tag shares that one version (a fragment's sections are appended
    at assembly and take the same version); a section the latest tag does
    not include may still be corrected in place — its heading version
    included, in its fragment — and when it lies in that frozen prefix,
    the same commit re-pins the prefix's length and sha256 to the whole
    corrected file, while a released section's bytes are never rewritten.
    `test/pf123_upgrade_section_version_test.go` pins the version rule.
  - what a change alters maps to the documents that describe it, checked
    one document at a time: a document the change affects is modified in
    the same commit, one it does not gets an explicit none with the reason.
    `pf` subcommands, flags and error codes → `docs/reference/commands.md`
    and `skills/polyforge/verbs/<verb>.md`; conf and config keys →
    `docs/reference/config.md`; a step's or skill's behavior →
    `docs/reference/workflow-contract.md`, `docs/concepts.md` and
    `docs/bundles.md`.

  Review treats a coupled obligation named here that the plan omits, or that
  the delivered diff leaves unchanged, as a blocking finding.

An e2e suite in a repository the `pf step plan` planner reports on
declares the paths it covers in its opening comment block, for example
`// carries: components/Panel*, lib/panel*`; the syntax and its fail-closed
rules are in docs/contributing.md, "Carries". In a Go repository whose conf
declares `go_harness=`, the harness directory's `*_test.go` files declare
the same way, and the planner consumes them the same; a
Go test file outside the harness directory is not a suite — its carries
comments stay comments.

## Architecture

The system picture — processes, trust boundaries, the execution model —
lives in [docs/architecture.md](docs/architecture.md); this section is
the working map for placing code. The exact dependency edges are
[the module table](.polyforge/arch.tsv)'s, enforced by `Q.arch-lint`:
apps → UI components → kit and domain models → domain services → kernel /
contract / events. Only apps assemble packages, and a UI domain depends
on `ui/src/kit`, the contract and its own domain's model.

The twelve domains under `packages/`, one line each:

- `settings` — schema, locked configuration updates, defaults, model selection.
- `identity` — principals, origin checks, dispatch tokens.
- `hub` — AIHub connections, routing, signing, machine heartbeat, connection rotation, pending writes and administration.
- `workspace` — registration, layout, project mapping, ticket overrides.
- `workitem` — ticket operations, preparation requirements, submission, claims.
- `memory` — policy, recall, injection, shared memories.
- `workflow` — format validation, the host's custom lanes and edit copies, versions, pins, snapshots.
- `files` — workspace files, uploads, preview access.
- `session` — harness driver, profiles, transcripts, task agents, session lifecycle.
- `messaging` — agent mailbox, owner answers, team conversations, cross-machine delivery.
- `execution` — plan review checks, lane analysis, project program, ticket butler, guard, step services, run tools.
- `host` — health and resource probes, doctor, installation, release checks.

Cross-cutting: `kernel` supplies atomic writes, exec and process groups,
waits and redaction; `contract` defines the operation, lane and wire types
with their pure parsing; `events` supplies topic streams; `ui` shares
presentation components across clients. The assemblies — `apps/station`
assembles the services, mounts the faces and serves the pages; `apps/pf`
parses arguments and renders responses; `apps/desktop` hosts the client;
`apps/hostop` owns host operations — only start, wire, mount and integrate
the platform; they hold no business rules, and no app imports another.

Where code goes:

| The code | Its home |
| --- | --- |
| A business rule | the owning domain's service |
| A screen or control | `packages/ui/src/<domain>`; a component two domains share, `packages/ui/src/kit` |
| An interface type or pure parsing | `packages/contract` |
| A base utility no domain owns | `packages/kernel` |
| Startup, wiring, route mounting, platform integration | the assembly app |

Every utility below already has one source; use it, do not grow a second:

- Atomic file writes: `packages/kernel/src/atomicfile`.
- Process groups and /proc liveness: `packages/kernel/src/exec/group.ts`, `packages/kernel/src/proc/index.ts`.
- The bounded download with its stall timer: `packages/host/src/tool-install.ts`.
- A size, a moment or a length of time on a page: `packages/ui/src/kit/format.ts`.
- An AIHub call: `packages/hub/src/aihub/client.ts`, the one HTTP client for the hub.
- TOML, read or written: `packages/settings/src/store/config-toml.ts`.

The station serves the pages (`apps/station/src/static.ts`), so a page is
always the same version as the host behind it: a page-side client only
projects the contract types; it does not validate a host response field
by field or reread a write to confirm it, and what `pf` or a service hands
over in-process gets the same trust. The Go station and Go `pf` are gone —
only the AIHub is still Go (`cmd/aihub`, `internal/aihub`) — so take no
behavior, field order or error text from the retired Go code.

## Rule → enforcement

What keeps each rule above. A row says "review" where no check exists
yet; a rule broken twice gets a check (Second occurrence) and its row
changes with it. `internal/contracttest/agents_enforcement_contract_test.go`
keeps one row per rule and every path and test a row names real.

| Rule | Kept by | Where |
|---|---|---|
| Scope | review | — |
| Resumable capsules | test | `packages/execution/test/guard/matrix.ts`, `packages/execution/test/guard/restart.ts` and the kill -9 suite (the `test/` tests marked `// suite: kill9`) in G3; `tools/gate/test/e2e-durations.test.mjs`: a suite without a marked test fails the gate |
| Runtime locking | review | no check yet |
| No aihub credentials in step agents | test, review | the step environment's allowlist, `packages/session/test/env-policy.test.ts`; station reach by assembly and principal: `packages/contract/test/reach.test.ts`; aihub entry points: review |
| Supervision | test | the supervisor's restart policy, `apps/hostop/test/supervisor.test.mjs`; an upgrade started from the page outlives the station it stops, `apps/hostop/test/page-update.test.mjs`; the spawned environment's allowlist, `packages/session/test/env-policy.test.ts` |
| No backward-compatibility code | review | — |
| doctor and workspace layout | test, review | `packages/host/test/health-registry.test.ts` pins check order and the `skills/polyforge/verbs/doctor.md` enumeration; `packages/host/test/verbs-doctor/host.test.ts` checks the probes |
| Release and deploy | test, release kit, branch rules | `test/deploy_sql_test.go` and `test/deploy_sql_ahead_test.go`; the kit's preflight refuses an edited shipped `deploy/sql` directory (`tools/release/lib/aihub-build.sh`, sql_frozen), as `.polyforge/deploy.sh` does, retired v2.x excepted; the local gate's `Q.sql-frozen` runs `sql_frozen` at merge time (`tools/gate/lib/sql-frozen.sh`), and `internal/contracttest` pins the one retired-version regex in deploy.sh, aihub-build.sh and internal/aihub/migrate.go; the default branch's rules require `.github/workflows/pf-ticket-ref.yml`'s check (`TestTicketRefCIJob` pins its name); a maintainer's direct push: review |
| Module boundaries | lint, test | `tools/archlint/archlint.mjs` checks `.polyforge/arch.tsv` in `Q.arch-lint` — import edges and layers, an application's production code (`src`) importing no other application (test harnesses boot the apps they test), no relative import into another package's `src` (a package is reached by its name or its declared exports); `tools/archlint/arch.test.mjs` exercises the checks |
| Test names | lint, review | `tools/archlint/archlint.mjs` checks IDs; behavior: review |
| Comments | lint, review | `tools/commentlint` with `.polyforge/comment-lint.conf`, the local gate's `Q.comment-lint-all` item (`tools/gate/groups.tsv`): a work item number, a ruling date, a design section number, a retired source's path, a banner line or a block over 8 lines without `long-ok: <reason>` fails, a version warns |
| Hand-kept lists | test | `packages/workflow/test/reference.test.ts` (lane header and step keys against the workflow reference); `packages/contract/test/reach.test.ts` (station operation rows against mounted socket and page bindings and the separate scenario assembly; `packages/contract/test/ops.test.ts` checks the generated socket reference); `tools/release/test/inputs-reach.mjs` (the per-check inputs); `tools/release/test/run-tests.sh` (the `release_check=` lines of `.polyforge/verify-scope.conf` against the release verify's checks and their inputs); `tools/gate/test/selection.test.mjs` (package unit workspaces); `tools/archlint/arch.test.mjs` (the module of each `internal/common` package, `tools/archlint/map.mjs`: an unlisted one fails the lint); `internal/contracttest/light_tier_checks_contract_test.go` (the gate's `Q` items against the `scoped_command=` lines of `.polyforge/verify-scope.conf`); `tools/gate/test/schedule.test.mjs` (each group and item of `tools/gate/groups.tsv` is named exactly once by its queue and lane rows); `apps/desktop/test/phone-widths.test.ts` (Playwright shards and phone widths); `apps/desktop/test/preview-link.test.ts` (the files a 网页 tab shows against the host's type table, `contentTypes` in `packages/files/src/www.ts`); `packages/ui/test/health-rows.test.ts` (every row's block against `packages/contract/src/health.ts`; `packages/host/test/health-registry.test.ts` checks probe bindings and readiness order); `apps/desktop/test/host-page-bridge.test.ts` (the functions a supported host page calls against the Mac app's page bridge); `apps/desktop/test/ticket-input.test.ts` (the words for why a step ended against the causes the session, execution and station sources write); `packages/session/test/session-skills.test.ts` (the bundled skill names against `skills/*/SKILL.md` across the runtime, packaging and release lists) |
| Second occurrence | the close-out (`pf run wrap`), review | an item the follow-up ledger already holds, reported again by a lane's close-out (`pf run wrap`), files a work item to encode it as a check (the wrap tool in `packages/execution/src/tools/project.ts`, its test `packages/execution/test/tools/project.test.ts`); turning a review finding into a check: review |
| Coupled obligations | review; the upgrade notes by test | `TestDocSetUpgradeAppendOnly`, `TestUpgradeSectionsAfterTheLatestTagShareTheNextPatchVersion`, `TestUpgradeFragmentsWaitBesideTheReleasedFile`; the release kit's freeze (`tools/release/lib/steps/freeze.sh`) |
| Carries | planner, test | `packages/execution/src/tools/scope.ts`, `packages/execution/test/tools/plan.test.ts`: malformed declarations fail closed (docs/contributing.md, "Carries") |

## Commands

Package unit tests: a workspace's `test:unit` script (root:
`npm run test:unit`); the local gate: `tools/gate/gate.sh`; the lint
entry points: `node tools/archlint/archlint.mjs` and
`go run ./tools/commentlint`. The command tiers and their declarations:
[Verification tiers](docs/contributing.md#verification-tiers).

Contributor guide (filing work items, change coverage): docs/contributing.md.
