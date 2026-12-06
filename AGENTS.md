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
  from any stage. Shutdown is designed as crash-equals-shutdown; the kill -9
  chaos tests must keep passing.
- **Runtime locking.** One serial queue per work item owns its state: every
  operation that changes it is one turn of that queue, and the turns run one
  at a time. Shared tables are read and written with no `await` in between,
  and no invariant spans an `await` outside a turn of the work item's own
  queue; a lock held across I/O guards one resource and is never taken
  inside another.
- **No aihub credentials in step agents.** A step agent holds only the local
  token the station mints for its one dispatch; memory reads and writes go
  through the station. A new station or aihub entry point states whether a step agent
  can reach it; an unstated one is a finding.
- **Supervision.** The workstation launcher keeps the station alive: it starts
  the station, restarts it when it exits and stops it — no `pf` verb and no
  session supervises it. A step or task process the station spawns inherits
  only allowlisted environment variables.
- **No backward-compatibility code.** No compat shims, dual paths or
  legacy fallbacks: when behavior changes, the old shape is deleted. The one
  exception is transition code a safe rollback needs, and it must state the
  condition under which it is deleted.
- **doctor and workspace layout.** `pf doctor`'s checks and the `pf init` /
  workspace conventions stay; a simplification changes only their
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
  shipped one). A data change an older AIHub cannot read ships
  as a `deploy/sql/<version>` directory even when no column or table
  changes — a new value in an existing column, a new memory type, a
  stored shape an older reader rejects: a rollback to an older Bundle
  keeps the built-in hub's data only when the older AIHub refuses a store
  it cannot read, and its one signal is `aihub-schema-newer`, a version
  in `schema.json` it does not embed; a change outside a version reaches
  that AIHub unannounced.
- **Coupled obligations.** A plan names, for every file it writes, the
  documents, tables and projection rules that must change with it (or an
  explicit none with a reason). A new file has no incoming references, so a
  grep for its name cannot find these; check this list before deciding:
  - a new `pf doctor` check needs its row in the doctor verb's enumeration,
    `skills/polyforge/verbs/doctor.md`.
  - `docs/upgrade.md` is append-only: a change adds whole sections at its
    end, each opening with a `## v<version>, …` heading, and rewrites no
    existing byte; the append is the whole obligation — no pin moves, no
    list grows. `TestW254UpgradeAppendOnly`
    (`test/w254_docs_set_acceptance_test.go`) pins the file's frozen
    prefix, its byte length and sha256, and requires everything past it to
    be such sections: a rewritten, inserted or deleted byte of the prefix
    is a red full bar. Two changes appending at once merge mechanically
    (the daemon's merge — develop's sync and merge steps — keeps the
    default branch's sections first, then the branch's).
  - a section appended to `docs/upgrade.md` takes as its heading version
    the next patch of the latest tag (after `v0.2.2` that is `v0.2.3`),
    unless the ticket names the version, and every section appended after
    one tag shares that one version; a section the latest tag does not
    include may still be corrected in place — its heading version included
    — and when it lies in that frozen prefix, the same commit re-pins the
    prefix's length and sha256 to the whole corrected file, while a
    released section's bytes are never rewritten.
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

An e2e suite in a repository the verification-scope engine reports on
declares the paths it covers in its opening comment block, for example
`// carries: components/Panel*, lib/panel*`; the syntax and its fail-closed
rules are in docs/contributing.md, "Carries". In a Go repository whose conf
declares `go_harness=`, the harness directory's `*_test.go` files declare
the same way, and the engine consumes them the same (polyforge#111); a
Go test file outside the harness directory is not a suite — its carries
comments stay comments.

Contributor guide (filing work items, change coverage): docs/contributing.md.
