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
  guard crash matrix, the real kill -9 restarts and the boundary tests green.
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
- **Release and deploy.** The shared aihub server ships before the hosts'
  Bundles of the same release: published by `tools/release/dev-release.sh`,
  upgraded by `.polyforge/deploy.sh`; a host's built-in AIHub changes only with its Bundle.
  A `deploy/sql/<version>` directory is frozen from the first tag that carries
  it, dev and rc tags included, comments and whitespace too: a later change, or
  data an older AIHub cannot read, ships as a new version directory. The default
  branch takes only merge commits of pull requests whose titles name a work
  item; a maintainer's direct push names one in its subject. No test runs on
  GitHub, except in `.github/workflows/pf-windows.yml`: what only a real
  Windows can show. Reasons and procedures:
  [release](docs/reference/release.md),
  [CI](docs/contributing.md#repository-checks).
- **Apps change rarely.** A new feature lives on the host, whose pages every
  app shows. A ticket that changes the Mac, Linux, Windows or Android app's
  own code says why the host cannot do it, and whether the next release must
  carry the app. A dev release leaves a changed app out unless `--apps` names
  it; it names the app when the interface between the host's pages and the app gains
  a function or an argument, used yet or not. The upgrade note of what an app
  must bring says it takes effect with the next app release
  (`.polyforge/release-dev.md`).
- **Module boundaries.** Follow `.polyforge/arch.tsv`. Use another package's
  index, not its internals. Keep models independent of Node, stores and
  services; no service imports in stores, no apps or HTTP in packages.
  Do not duplicate source files or add exceptions for boundary violations.
- **Code shape.** Keep production TS/JS readable: at most 140 characters a line
  (the excess of a long string or URL beyond 60 characters is discounted;
  imports and comments are exempt), one action per line (no two statements,
  two initialized declarations or comma expressions on one line; `if (!x) return;`
  counts as one), at most 100 lines per function (150 in `.tsx`/`.jsx`,
  excluding nested named functions), at most 5 positional parameters and at
  most 500 lines per file. Never pack several actions onto one line to save
  lines. Only new or worsened violations against the baseline fail; clean up
  existing ones when you touch them.
- **Reuse before writing.** Look first for a function, component or pattern
  the repository already has, then the standard library or platform, then an
  installed dependency; write your own last. Extend the one source of a
  thing rather than writing a similar one beside it.
- **No defensive code.** Users run projects they trust. Check input only
  where it enters: a user or the CLI, the network, a file, another process.
  Inside, write no check, fallback or retry for a state no caller can
  produce. Error handling that prevents data loss, and security code, stay.
- **Test names.** Describe behavior, not work item or lane numbers.
- **Comments.** Write none by default: names, types and tests carry the
  meaning. Two kinds stay: what a tool reads (`carries:`, `// suite:`,
  `//go:`, a lint suppression with its reason, a script's usage), and what
  someone would break the code without and nothing else can say (an outside
  tool's quirk, a format two places must agree on, an order that must
  hold) — one line, three at most. No history, ticket numbers or restating
  the code. `tools/commentlint` checks every comment line against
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
  - an upgrade note is a whole `## v<version>, …` section in
    `docs/upgrade.d/<work item>.md` (`<work item>-<part>.md` for a second one);
    `docs/upgrade.md` is never edited. The version is the next patch of the
    latest tag, unless the ticket names another. A released section is never
    rewritten; one the latest tag does not include may be corrected in its
    fragment. How a release assembles them, and the tests that pin it:
    [Upgrade notes](docs/contributing.md#upgrade-notes-fragments).
  - what a change alters maps to the documents that describe it, checked
    one document at a time: a document the change affects is modified in
    the same commit, one it does not gets an explicit none with the reason.
    How a `pf` command is used, its flags and error codes →
    `skills/polyforge/verbs/<verb>.md`, the one place that says it, with
    `skills/agent-authoring/SKILL.md` for a command it puts into an agent's
    prompt, and for
    `pf run`, `pf step` and `pf aihub` `docs/reference/commands.md`, which only
    indexes the rest; conf and config keys →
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
on `ui/src/kit`, `ui/src/models`, the contract and its own domain's model.
Another package is imported by one of three names: `@polyforge/<package>/model`
in a screen, `@polyforge/<package>/host` for what only host code may load, and
`@polyforge/<package>` for the rest, which a page takes only from `contract`
and `events`; an `import type` may name any of them.

The thirteen domains under `packages/`, one line each:

- `settings` — schema, locked configuration updates, defaults, model selection.
- `identity` — principals, origin checks, dispatch tokens.
- `hub` — AIHub connections, routing, signing, machine heartbeat, connection rotation, pending writes and administration.
- `workspace` — registration, layout, project mapping, ticket overrides.
- `workitem` — ticket operations, preparation requirements, submission, claims.
- `memory` — policy, recall, injection, shared memories.
- `workflow` — format validation, the host's custom lanes and edit copies, versions, pins, snapshots, and the engine that runs one: its ledger, steps, letters, evidence, slots and the session that decides.
- `files` — workspace files, uploads, preview access.
- `session` — harness driver, profiles, transcripts, task agents, session lifecycle.
- `messaging` — agent mailbox, owner answers, team conversations, cross-machine delivery.
- `automation` — automation scripts, schedules, trials, event persistence and deduplication.
- `execution` — what tickets add to the engine: plan review checks, lane analysis, project program, landing, publishing, reports to AIHub, step services.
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
| A screen or control | `packages/ui/src/<domain>`; a component two domains share, `packages/ui/src/kit`; choosing and naming a model, `packages/ui/src/models` |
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
| Release and deploy | test, release kit, branch rules | `test/deploy_sql_test.go` and `test/deploy_sql_ahead_test.go`; the kit's preflight refuses an edited shipped `deploy/sql` directory (`tools/release/lib/aihub-build.sh`, sql_frozen), retired v2.x excepted; the local gate's `Q.sql-frozen` runs `sql_frozen` at merge time (`tools/gate/lib/sql-frozen.sh`), and `internal/contracttest` pins the one retired-version regex in deploy.sh, aihub-build.sh and internal/aihub/migrate.go; the default branch's rules require `.github/workflows/pf-ticket-ref.yml`'s check (`TestTicketRefCIJob` pins its name); tests on GitHub: `TestOnlyTheWindowsWorkflowRunsTests`; a maintainer's direct push: review |
| Apps change rarely | test, review | `dev-publish` ships an app only when `--apps` names it: `tools/release/test/run-tests.sh`; the ticket's reason, and an app whose interface grew: review |
| Module boundaries | lint, test | `tools/archlint/archlint.mjs` checks `.polyforge/arch.tsv` in `Q.arch-lint` — import edges and layers, an application's production code (`src`) importing no other application (test harnesses boot the apps they test), no relative import into another package (a package is reached by its name or its declared exports); `tools/archlint/arch.test.mjs` exercises the checks |
| Code shape | lint, test | `tools/archlint/shape.mjs` checks changed TS/JS production files against the baseline in `Q.code-shape`; `tools/archlint/shape.test.mjs` exercises the checks |
| Reuse before writing | lint, review | `tools/archlint/archlint.mjs` fails a file copied whole; a similar function or component: review |
| No defensive code | review | — |
| Test names | lint, review | `tools/archlint/archlint.mjs` checks IDs; behavior: review |
| Comments | lint, review | `tools/commentlint` with `.polyforge/comment-lint.conf`, the local gate's `Q.comment-lint-all` item (`tools/gate/groups.tsv`): a work item number, a ruling date, a design section number, a retired source's path, a banner line or a block over 3 lines without `long-ok: <reason>` fails, a version warns |
| Hand-kept lists | test | `packages/workflow/test/reference.test.ts` (lane header and step keys against the workflow reference); `apps/station/test/engine/step-env.test.ts` (the `PF_` and `POLYFORGE_` variables a started step carries against the workflow reference's Environment table); `packages/contract/test/reach.test.ts` (station operation rows against mounted socket and page bindings and the separate scenario assembly; `packages/contract/test/ops.test.ts` checks the generated socket reference); `tools/release/test/inputs-reach.mjs` (the per-check inputs); `tools/release/test/repo-checks.sh`, run by `Q.repo-checks` (the `release_check=` lines of `.polyforge/verify-scope.conf` against the release verify's checks and their inputs); `tools/archlint/arch.test.mjs` (the module of each `internal/common` package, `tools/archlint/map.mjs`: an unlisted one fails the lint); `tools/gate/test/quick.test.mjs` (each `Q` item of `tools/gate/groups.tsv` has the `paths` row its change check goes by); `tools/gate/test/schedule.test.mjs` (each group and item of `tools/gate/groups.tsv` is named exactly once by its queue and lane rows, and the lanes that late workers wait for in `tools/gate/lib/g8.sh` match the lanes above `G8.verify`); `tools/gate/test/selection.test.mjs` (the directories the `KIT` group leaves out of its fingerprint against the ones its command hides); `apps/desktop/test/phone-widths.test.ts` (Playwright shards and phone widths); `apps/desktop/test/preview-link.test.ts` (the files a 网页 tab shows against the host's type table, `contentTypes` in `packages/files/src/www.ts`); `packages/ui/test/health-rows.test.ts` (every row's block against `packages/contract/src/health.ts`; `packages/host/test/health-registry.test.ts` checks probe bindings and readiness order); `apps/desktop/test/host-page-bridge.test.ts` (the functions a supported host page calls against the Mac app's page bridge); `apps/desktop/test/ticket-input.test.ts` (the words for why a step ended against the causes the session, workflow, execution and station sources write); `packages/session/test/session-skills.test.ts` (the bundled skill names against `skills/*/SKILL.md` across the runtime, skills page, packaging and release lists); `apps/station/test/settings/subagent-types.test.ts` (the built-in subagent types the settings page lists against Pi's own and the reserved names; `apps/station/test/session/claude.native.test.ts` checks Claude Code's against a real one, by hand); `tools/wordlint/wordlint.test.mjs` (every path in `.polyforge/ui-words-exempt.tsv` exists in the repository) |
| Second occurrence | the close-out (`pf run wrap`), review | an item the follow-up ledger already holds, reported again by a lane's close-out (`pf run wrap`), files a work item to encode it as a check (the wrap tool in `packages/execution/src/tools/project.ts`, its test `packages/execution/test/tools/project.test.ts`); turning a review finding into a check: review |
| Coupled obligations | review; the upgrade notes by test | `TestDocSetUpgradeAppendOnly`, `TestUpgradeSectionsAfterTheLatestTagShareTheNextPatchVersion`, `TestUpgradeFragmentsWaitBesideTheReleasedFile`; the release kit's freeze (`tools/release/lib/steps/freeze.sh`) |
| Carries | planner, test | `packages/execution/src/tools/scope.ts`, `packages/execution/test/tools/plan.test.ts`: malformed declarations fail closed (docs/contributing.md, "Carries") |

## Commands

Package unit tests: a workspace's `test:unit` script (root:
`npm run test:unit`); the local gate: `tools/gate/gate.sh`; the lint
entry points: `node tools/archlint/archlint.mjs`,
`node tools/archlint/shape.mjs` and `go run ./tools/commentlint`. The command tiers and their declarations:
[Verification tiers](docs/contributing.md#verification-tiers).

The full gate is `pf ops exclusive -- bash tools/gate/run.sh`, run on a clean
checkout and about half an hour long. It runs once for a batch of merged work
items and before a release, never for each work item: one item's change runs
what `pf step plan --tier light` lists.

Contributor guide (filing work items, change coverage): docs/contributing.md.
