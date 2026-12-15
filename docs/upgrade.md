# Upgrade guide

How a deployment moves from one Polyforge release to the next: the aihub
server, its database and the work machines. A release that needs more than
installing it adds one section at the end of this file, and a released
section is never rewritten: the file is append-only, its sha256 pinned by
`test/w254_docs_set_acceptance_test.go`.

The server goes first: deploy the new aihub (`pf aihub`), then upgrade every
work machine with the installer (`tools/install.sh`; see
[install](install.md)).

## v0.2.0, the first public release: workflow contract 1

v0.2.0 starts this file. It is the first release of the unified product:
one `pf` binary (the server is `pf aihub`), the workflow lanes, the skills
and Pi Web, published together as one GitHub Release. Its workflow contract
is **contract 1**: every built-in lane declares `contract: 1`, and the
daemon implements contract 1 alone and refuses any other value (`WFC-101`);
[the workflow contract reference](reference/workflow-contract.md) is its
rule. Changes made before this release are in the git history, not here.

Moving from the earlier public v0.1.x tags is a drain and a reinstall, in
this order:

- **Drain the work machines.** On every work machine still on v0.1.x, stop
  claiming (`pf ops auto off`) and let every work item in flight finish, or
  cancel it (`pf cancel <wi>`). A work item claimed under v0.1.x cannot
  continue under v0.2.0: its capsule holds a v0.1.x `workflow.md` lane,
  which v0.2.0 refuses (`WFC-101`). One left over parks blocked with kind
  `contract`, naming this section; cancel it and file it again.
- **The server.** `pf aihub` replaces the separate `aihub` binary of v0.1.x
  (the image `ghcr.io/silgrid/polyforge-aihub:<tag>` runs it). The server never
  migrates its database at start, and a database written by v0.1.x lacks
  one schema change v0.2.0 needs: the messaging read cursor is split into a
  delivery cursor and a read cursor. With the server stopped and `aihub.db`
  backed up, run these statements as one transaction (SQLite 3.35 or later,
  for `DROP COLUMN`), then start v0.2.0 on the database:

  ```sql
  ALTER TABLE conversation_members ADD COLUMN delivered_seq INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE conversation_members ADD COLUMN read_seq INTEGER NOT NULL DEFAULT 0;
  UPDATE conversation_members SET delivered_seq = last_read_seq, read_seq = last_read_seq;
  ALTER TABLE conversation_members DROP COLUMN last_read_seq;
  ```

  These are `deploy/sql/v2.20.7/upgrade.sql`; the same directory's
  `probe.sql` answers 0 when a database already carries the split, and its
  `rollback.sql` reverses it (the backup is the simpler way back). Apply
  them by hand on this move: the deploy's SQL step selects only the
  directories of the release tags between the running version and the
  target, and no public tag carries this one.
- **The work machines.** Re-run the installer on each machine, the same
  command as a first install; add `--with-pi-web` to install Pi Web from
  the same release (Pi Web ships only with the GitHub Release). v0.2.0
  keeps a machine's state per Cell, one per AIHub profile under
  `<data-dir>/cells/<profile>/`, and its daemon refuses the v0.1.x data dir
  until it is migrated once, with the daemon stopped: `pf migrate
  cell-layout` (the plan; it writes nothing), `pf migrate cell-layout
  --apply`, then `pf daemon ensure`.
- **The workspace yaml.** A `.polyforge.yaml` that still carries the root
  `summarize:` or `memory_policy:` section is refused: `pf config migrate`
  moves both into cli.toml and deletes them from the yaml, leaving a
  `<file>.bak-<UTC timestamp>` copy of every file it changes. A per-step
  key must name `default`, `task` or a step of an installed lane; one that
  names a step of a v0.1.x lane is stale and governs nothing. `pf doctor`'s
  `workspace yaml` row names each stale key: move its models to a step that
  exists, or delete it.
- **The lanes.** The built-in lanes are `develop` (the default development
  lane), `micro`, `integrate` and `release`; v0.1.x's `autopilot`,
  `bug-fix`, `chore` and `feature-full` are gone. A queued work item bound
  to one of them is refused at the claim and stays queued (`WFC-123`;
  `pf doctor`'s `workflow lanes` row lists it): re-bind it while it is
  queued and never claimed (`pf file edit <wi> --bundle develop`), or
  cancel it. A lane you wrote yourself becomes a directory under
  `<workspace>/.polyforge/workflows/<lane>/` holding `workflow.yaml` (the
  former `workflow.md` frontmatter, with `contract: 1`), `README.md` (its
  prose) and `steps/<id>.md`; a `workflow.md` is refused with that rewrite.
  Check each lane with `pf workflows validate <lane-dir>`;
  [bundles](bundles.md) teaches the format.
- **Finish.** `pf ops auto on` on each work machine, then `pf doctor`.

## v0.2.1, the project deactivation status

v0.2.1 adds the project's global **deactivation** state: a maintainer or
admin deactivates a project (`pf projects deactivate <id-or-name>`), the
server then refuses every write that does work on it — creating or
modifying work items, comments, submits and claims (the auto-claim
included), resume execution, memory writes — with the typed
`PROJECT_DEACTIVATED` error, while reads keep working under the existing
permissions. Nothing is deleted: only the hard delete
(`pf projects delete`, unchanged) removes data. `pf projects restore`
brings the project back. The CLI, Pi Web and the AIHub console hide
deactivated projects from their lists by default and offer a restore
entry in the same place. Deactivation is refused (CORE-409, the blocking
work items listed) while the project still has queued, running, paused
or blocked work items.

A database written by v0.2.0 or earlier lacks the `projects.status`
column; the new server refuses to serve projects until the migration
below has run. Both v0.2.0 and v0.2.1 are public tags, so an unattended
`deploy.sh` from v0.2.0 applies it inside the switch window
(`deploy/sql/v0.2.1/`); there is nothing to run by hand on that move:

```sql
ALTER TABLE projects ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
  CHECK (status IN ('active','deactivated'));
```

The migration is purely additive: every existing project answers
`active` (the only state a pre-v0.2.1 database can hold), and no row is
rewritten or lost. The same directory's `probe.sql` answers 0 once the
column exists (the run-once guard), and its `rollback.sql` drops the
column again — deactivation state is operational, not durable data; a
retry upgrade re-adds it with every project `active`.

## v0.2.1, the pre-submit analysis check

v0.2.1 also adds the pre-submit analysis check (the `pf submit` one, the
`verbs/submit.md` skill): an execution ticket on a lane that requires
acceptance — `develop` and `micro` — carries a `## 分析` (or `## Analysis`)
section with content before it can be submitted, the daemon's
auto-claim skips a ticket without one the same way it skips a ticket
without acceptance, and `pf queue` marks it 需要交互：未分析.

The upgrade impact: a develop or micro work item filed before v0.2.1 has
no `## 分析` section. After the upgrade `pf submit` refuses such a ticket
(exit 1, nothing claimed; `--allow-no-analysis` bypasses it only on the
owner's explicit word), and the auto-claim does not take it. Before turning the auto-claim back on
(`pf ops auto on`), run `pf queue` and settle every queued execution
ticket: write the analysis report into its `## 分析` section, or the
owner's dated 「免分析（<date>, <who>）」 line, or cancel the ticket. A
ticket already in flight is untouched — the check runs at submit and
claim, never mid-run.

This section also corrects the one above: the server runs no startup
check for the `projects.status` migration. Until the migration has run,
the requests that touch the missing column fail with SQLite's own errors
(no typed refusal); serve traffic only after the migration, which an
unattended `deploy.sh` applies inside its switch window.

## v0.2.1, the scope engine in Python

The release-shipped verification-scope engine,
`workflows/_shared/scripts/verify-scope`, is rewritten in Python: the same
path, the same command line and the same report, with one implementation of
the `carries:` header parse shared with the step scripts' `pfstep` library —
the shell implementation is gone, with no forwarding stub. The upgrade
impact: a host that runs a repository's bar on the host (a tree without
`.polyforge/Dockerfile.verify`) now needs `python3` for every engine run,
not only for `--json` — the documented `pf doctor` prerequisite already
names python3, and a bar in a container is unaffected (the verification
image provides it).

Two rules that lived in the workflow's own text become declarations of each
repository's `.polyforge/verify-scope.conf`: the light-tier prefix an
exceeded `e2e_start_threshold` puts before `e2e_runner=` is the declared
`e2e_start_prefix=` (pi-web declares its current
`E2E_SERVER_MODE=start`), and `facts.py build --replay` classifies by the
repository-declared `not_runnable_rule=<toolchain>|<rule>|<pattern>` lines
(pi-web declares its browser preflight's text). An engine older than
this section reading a conf that declares the keys diagnoses them as
unknown and ignores them, and an older facts.py simply skips keys it does
not read, so a conf may declare them before the release ships; after the
upgrade the older hardcodes are gone, so a repository that wants the
behavior declares the key.

## v0.2.1, the integrate full gate runs every command

The integrate lane's full-gate step gates a batch with `--keep-going`:
the gate runs every command of the full bar, never stopping at the first
failing one, so one red batch records every failing command — none is
left `not_run` — and the triage names each command's own failed units at
once. A red that used to wait a whole round behind the first one (the
commands after it never ran) now shows in the same batch; the cost is the
longer red run, the commands after the first red running too. The
script's default is unchanged — every other caller of `gate.py` (the
release's, an operator's run) still stops at the first failing command
unless it passes `--keep-going` itself — and the develop and micro
lanes' verification is untouched: develop's `verify.py` runs its whole
plan, as before, and micro's evidence (`run.py`) still stops at its
first failing line.

## v0.2.1, units already red before the change

`facts.py build --replay` understands a unit whose reproduction test
already exists and is red before the change (an integration fix ticket:
the test came with the batch, the fix is the change): the unit declares
`"pre_existing_red": true` in `artifacts/build/units.json` and reports no
`test_commit`; the engine replays its recorded run on the tree of the
change's base (the merge-base with the fetched default branch) — red
there is the unit's red evidence, which the result records, and a run
that exited 0 there fails the unit (the test was green before the
change, so it was not already red; review classes that `test_weakened`).
Everything else is unchanged: an ordinary unit keeps its test commit and
the four requirements of the test-first shape, and verification still
runs every recorded run green on the final tree.

## v0.2.1, `pf step ask` answers -h/--help itself

`pf step ask --help` used to post the literal "--help" to the owner as the
question — the step stalled waiting for an answer to a word its agent only
wanted explained. ask is a flag-less sub-action: the words after it are the
question, so nothing parsed them. It now answers `-h` and `--help` locally
(ask's usage on stdout, exit 0, no call to the daemon) and refuses, before
any call, a question whose first word starts with `-` (the lone `-` stdin
marker excepted), pointing at the quoting and stdin escapes. The audit of
every other `pf step` sub-action found no second case: each either registers
flags — the flag package answers their `-h`/`--help` with an error before
any call — or takes strict positionals. ask's own semantics (one open
question per dispatch, the size and UTF-8 bounds) and the daemon's checks
are unchanged.

## v0.2.1, the gate falls back to the lane's scope engine

The integrate lane's full gate used to judge only a repository whose
tree carries its own scope engine (workflows/_shared/scripts/verify-scope)
and tools/gate-id: every other repository was not judged, exit 2 — the
lane was unusable for anyone but polyforge itself. The gate now falls
back: the engine the tree carries plans the gate when there is one, else
the lane's own copy, mounted read-only beside the clone, and the green
tag's gate id comes from tools/gate-id, else the lane's own
implementation over the same bytes. A repository needs to provide only
.polyforge/verify-scope.conf and .polyforge/Dockerfile.verify; the image
must carry python3 (>= 3.9), git, bash and sh beside the repository's own
toolchain — a Go repository also govulncheck, one with an npm lockfile
also npm, the container reaching the vulnerability databases (the audit
gate never skips). A tree without the Dockerfile at HEAD is still not
judged: that one the lane cannot provide.

Which source served a run is recorded in the result and in the green
tag's message (engine_source and gate_id_source, "tree" or "lane"),
never in the plan digest — a fallback's plan names the lane snapshot's
directory <engine>, so the same commit digests the same in every batch
capsule, and a repository with its own engine keeps its digest and
runner version byte for byte. A green tag is reused only for a record of
the same sources; one written before the fields existed is the tree's by
construction. The batch record does not aggregate the sources: each
repository's result carries its own.

## v0.2.1, the develop merge done by a person (`steps.<project>.merge.by: human`)

A project whose GitHub requires an approving review the lane cannot give
may now declare its develop merges done by a person:
`pf config set steps.<project>.merge.by human` (the workspace yaml's
`steps.<project>.merge.by`, the one mode this release knows; the lane's
step declares `human_mergeable: true` — develop's `merge` does, micro's
does not, and a claim of a lane that cannot honor the declaration is
refused naming it; a step entry declares `by` or `skip`, never both). The
claim fixes the mode into the capsule's
`runtime-state/step-modes.json`, exactly as the skipped-step set. For
such a work item publish's PR body awaits the person's merge (and asks
for GitHub's *Require branches to be up to date before merging*) instead
of forbidding the hand merge, and the merge step asks the owner over the
PR links and the verified heads instead of merging; the owner's revision
request rewinds to build charged to nothing. `merge.py` takes the
person's landing by the patch-id fingerprint — GitHub's three merge
methods all count (a merge commit carrying the verified head as its
branch side, a rebase's replayed commits, a squash's whole diff); a
landing that does not match the verified change, a closed PR or one
still open is the script's exit 3: the step asks the owner again, never a
FAIL back to `sync` and never a lane's `uncounted_rewinds` class's to
match. The landing record's `merge_commits` now name each landed commit
with its merge flag (`{sha, merge}`; a pre-#36 record's bare string reads
as a merge commit), so the integration lane's `revert.py` reverts a
squash or a rebase landing too — the mainline flag `-m 1` is asked of the
commit itself (its second parent), never of the record's word.

## v0.2.2, the deploy configuration follows the work item's Cell

A machine that runs more than one Cell no longer deploys everything
through the one `~/.config/polyforge/deploy.env`: the daemon states to
every step process its work item's Cell facts — `PF_CELL` (the Cell's
name), `PF_CELL_SERVER` (that Cell's server) and `PF_DEPLOY_ENV` (the
deploy configuration file that Cell's deploys read, in the Host
configuration directory) — and `.polyforge/deploy.sh` reads that file,
refusing before any work when it does not exist (both components alike),
and checks the deploy target against the Cell's server before any network
work, `--dry-run` and `--preflight` included. After upgrading, an
operator of a named Cell creates its `deploy-<profile>.env` before that
Cell's next step-driven deploy, or the deploy refuses naming the missing
file — the default Cell keeps `deploy.env`. A run by hand, without the
Cell facts, keeps the old behavior and says the target check was skipped.

## v0.2.1, the task concurrency bound is a Host key

The one-off task lane's concurrency limit is no longer the code constant
2: it is the Host-only `[daemon] max_concurrent_tasks` (default 2, so an
untouched cli.toml keeps the old bound), live on reload — the default
Cell's file moves the one bound every Cell's spawns share, the next spawn
is judged by the new value, and a lowered bound refuses only new spawns
(never stopping running tasks). One-off tasks no longer take a
`max_concurrent_jobs` (or `cell_max_concurrent_jobs`) slot: those keys
bound work-item jobs only, so a full job ceiling no longer refuses a task
spawn and running tasks no longer hold back a job start. `pf ops status`'s
`tasks: x/N` and `background_model_calls.bound` report the configured
value. A spawn without budget flags now gets 40 minutes and 1000000 tokens
(the token default is the ceiling, so `--max-tokens` can only lower it);
the ceilings (60m / 1000000) are unchanged. Raising the bound needs no
restart: `pf config set max_concurrent_tasks 8 --host` and a reload.

## v0.2.1, a bundle-bound ticket can be a parent

aihub no longer refuses a bundle-bound ticket as a parent
(`PARENT_NOT_REGISTRY`) nor a bundle bound to a ticket with children
(`HAS_CHILDREN_NO_BUNDLE`); work items still nest one level. A bundle-bound
parent waits for its children to merge: until every child is wrapped its
claim is refused `DEPENDENCY_BLOCKED`, it stays out of the ready queue, and
its `waiting_for` lists each child with `"via": "child"`; a failed or
canceled child keeps it waiting. Cycle detection follows that wait. A child
is detached with `pf file edit <child> --parent ""` (aihub only clears
`parent_id`; a running child is refused `CHILD_RUNNING`; the write records
`wi_detached`), and once a child was claimed the parent's bundle is frozen
(`PARENT_BUNDLE_FROZEN`). `pf queue` shows a child as `<slug> (child,
<status>)` in WAITING-FOR and marks a parent waiting for a failed or
canceled child (the merged `--json` carries `"child_failed": true`). An
unbound parent behaves as before: `pf wrap` once its children are terminal
(`OPEN_CHILDREN` otherwise), never claimable.

Deploy the new aihub first, then upgrade the pf clients. An older pf
against the new aihub ignores `via`: it lists a child as a plain blocker and
its refused-submit guidance names `pf file dep rm`, which finds no edge for
a child; a new pf against an older aihub cannot detach (`parent_id` is not
updatable there). There is no schema change. Before deploying, query the
target aihub once, read-only, for work items that already have a bundle and
children: they start waiting for their unwrapped children as soon as the new
aihub runs.

Rollback is still swapping the aihub binary, with one new limit: once a
bundle-bound parent with children exists, the old aihub loses the wait —
the parent becomes claimable and enters the ready queue before its children
merge — and its rules refuse new writes on that data (another child under
the bound parent, `PARENT_NOT_REGISTRY`; a bundle bound to a ticket with
children, `HAS_CHILDREN_NO_BUNDLE`; a detach, `CORE-400`). Before rolling
back, list the bound parents with unwrapped children and either accept that,
or keep each one waiting with an explicit edge from each bundle-bound child
(`pf file dep add <child> <parent>`), which both aihubs honor.

## v0.2.3, corrections to the v0.2.2 upgrade notes

Five sections above say v0.2.1 in their headings but belong to v0.2.2:
each was appended after the v0.2.1 tag and first shipped in the v0.2.2
release. They are "`pf step ask` answers -h/--help itself", "the gate
falls back to the lane's scope engine", "the develop merge done by a
person (`steps.<project>.merge.by: human`)", "the task concurrency
bound is a Host key" and "a bundle-bound ticket can be a parent"; a
section that documents a v0.2.1 feature predates the tag, so only those
five headings misdate their content. The pin's comment list in
`test/w254_docs_set_acceptance_test.go` still describes the five with
their v0.2.1 labels, and the w77 contract test pins the bundle-parent
heading (`v0.2.1, a bundle-bound ticket can be a parent`) verbatim, so
the older labels stay visible there — this section is the correction
of record: read each of the five as a v0.2.2 section.

A v0.2.2 pf or daemon that writes a ticket's analysis back to an aihub
server still on v0.2.1 gets the whole write refused: the request carries
the new `expected_updated_at` field, and the older server rejects the
unknown PATCH key before its transaction starts —
`CORE-400 IMMUTABLE field "expected_updated_at" is not patchable`,
nothing written. Two writes carry the field: the daemon's automatic
analysis write-back (the same route as `pf task analysis-write`) and
`pf file analysis confirm`; `pf file edit` does not carry it and still
writes against the older server. Deploy the new aihub first, then
upgrade the pf clients — and an aihub rolled back to v0.2.1 leaves the
v0.2.2 automatic analysis write-back refused until it is upgraded
again.

## v0.2.3, the scratch layout categories

`scratch/` gets a fixed category layout (polyforge#121): `raw/` for raw
data (batch JSON, logs, downloaded archives, history exports — kept
3 days), `tasks/` for a background task's other disposable output
(kept 14 days) and `sessions/` for a session's other intermediate
output (kept 14 days), each entry one directory per run, and no loose
file at the top level. The old rule — `pf doctor --prune-scratch`
deleting any top-level entry older than 14 days — is replaced: entries
outside the categories are only ever reported, whatever their age, and
the prune removes only a category's stale batches (judged by the newest
mtime or ctime of the whole batch subtree, strictly past the retention).
After upgrading, run `pf init` again in every workspace: it creates the
three categories and refreshes the notes file's layout section, and
`pf doctor` warns a workspace whose section is still an old one. A
dispatched background task is handed its directories at spawn —
`PF_SCRATCH_DIR` and `PF_SCRATCH_RAW_DIR` in its environment and the
same absolute paths in its prompt — so nothing depends on the old flat
layout.

## v0.2.3, the memory writer columns

polyforge#107: memories gain their writer attribution — `writer_kind`
(the daemon-stamped writer class, `session` or `step`; `NULL` on rows
written before this release and on requests that send none) and
`writer_details` (the writer's JSON detail object) — and every memory
read face also serves the owner's display name (`owner_display_name`,
read live from the users table, so an admin rename shows on the next
read). **Upgrade the aihub server first and run the migration**: the new
server reads both columns on every memory path, so on a database that
has not been migrated every memory request fails with a SQLite error.
A `deploy.sh` run applies the SQL below inside its switch window by
itself (its probe skips a database that already carries the columns); a
manual deploy runs it by hand first, as one transaction:

```sql
ALTER TABLE memories ADD COLUMN writer_kind TEXT CHECK (writer_kind IN ('session','step'));
ALTER TABLE memories ADD COLUMN writer_details TEXT;
UPDATE memories AS m SET writer_kind = 'step',
    writer_details = json_object(
        'work_item', s.wi, 'step', s.step, 'attempt', s.attempt)
  FROM (SELECT id,
          substr(k, 1, instr(k, ':') - 1) AS wi,
          substr(substr(k, instr(k, ':') + 1), 1,
                 instr(substr(k, instr(k, ':') + 1), ':') - 1) AS step,
          CAST(substr(k,
                 instr(k, ':') + instr(substr(k, instr(k, ':') + 1), ':') + 1)
               AS INTEGER) AS attempt
          FROM (SELECT id, substr(idempotency_key, 16) AS k
                  FROM memories
                 WHERE idempotency_key LIKE 'pf-step-memory:%') AS keyrows
         WHERE instr(k, ':') > 0
           AND instr(substr(k, instr(k, ':') + 1), ':') > 0) AS s
 WHERE m.id = s.id;
```

These are `deploy/sql/v0.2.3/upgrade.sql`; the same directory's
`probe.sql` answers 0 when a database already carries the columns. The
one-time backfill in the same file marks exactly the rows a step
dispatch wrote — those carrying the daemon's idempotency key
`pf-step-memory:<wi>:<step>:<attempt>` — as `step`, with the work item,
step and attempt parsed out of the key; every other row keeps `NULL`.
The rollback is a no-op by decision: the writer attribution is durable
data, the columns are never dropped, and the v0.2.2 binary keeps reading
and writing the table unchanged beside them (its statements name their
columns) — so the probe keeps answering 0 after a rollback and a
re-deploy correctly skips the SQL. Work machines are unaffected until
they upgrade: an old `pf`/daemon sending no writer fields stores `NULL`,
and the new fields in the answers are ignored by old clients.

## v0.2.3, harness guidance: the concise-output block, doctor's claude target and the installer's auto-fix

Three changes reach the harness context files and every dispatched prompt
this upgrade:

- every step dispatch and every task input (a normal task, the ticket
  auto-analysis, the message analysis) now carries a short
  output-discipline rule — one English source in the binary
  (`harness.ConciseRule`), the same bytes everywhere, riding the prompt
  right after the prohibited actions;
- `pf doctor` gained the `harness concise guidance` row beside the
  diagram row: it warns while an installed harness's context file lacks
  the concise-output block, and `--fix-harness-prompts` appends it —
  append-only, idempotent, never creating a file. Claude Code's target is
  resolved: `~/.claude/CLAUDE.md` when it exists, else
  `~/.claude/AGENTS.md` — the file Claude Code actually loads, so a
  machine with only the AGENTS.md gets the fix there;
- `tools/install.sh` runs `pf doctor --fix-harness-prompts` once per
  install or upgrade (it is idempotent), so the blocks reach machines
  that already carry harness context files without a manual step.

Rollback for either block: delete the lines between its two markers
(`polyforge:diagram-guidance:svg:` / `polyforge:concise-guidance:`) —
nothing else changed in those files.

## v0.2.3, the dependency audit declares its level and the release reuses the gate's audit

The dependency-audit gate audits production dependencies from the declared
level up: this repository declares moderate (`.polyforge/verify-scope.conf`,
the new `audit_prod_level` key — the only conf key that reaches the gate, and
it only tightens; the value may be moderate or low, never above the default
high). Each npm surface then runs a second, production-only audit
(`--omit=dev`) whose moderate and above are findings; dev dependencies stay
at the high threshold, and a repository that declares nothing is unchanged.
The gate id hashes the key (`tools/gate-id`, the lane's `pfstep/gateid.py`),
so a green tag of one level is never reused for another; main's CI
full-audit job runs the same command, `--npm-prod-level moderate` included.

The release no longer audits one hardcoded tree at the high level: its
default audit is the scope engine's own `audit` command, taken verbatim from
`verify-scope --json --full`, run after the binaries build (govulncheck
loads every Go package, so a resume that built no binary builds the console
SPA's go:embed tree first) and never skipped by a reused green tag. A tree
the engine reports no audit command for refuses. `RELEASE_AUDIT_CMD` still
replaces the whole gate.

Every audited surface now prints when its advisory data was fetched (UTC)
and its source (`surface <name>: advisories fetched <time> from <source>`):
the npm registry the surface's npm is configured against, or
`https://vuln.go.dev` for the Go module.

Nothing to do on the work machines: the engine ships with the release and
reads the conf from the repository.

## v0.2.3, the forensics standing rule

The routing skill gains its ninth standing rule (polyforge#122):
forensics — raw material lands on disk, the conversation carries
conclusions and references. Six duties: a command's full output, a
large response or an export is saved complete into a dedicated
subdirectory of the workspace's temporary directory before it is
quoted (the conversation carries counts, differences and short
excerpts only); history is located first and then read by range;
one logical tool result carries at most 8 KiB of visible text, a
longer body going to disk with an excerpt read back and the
truncation stated; already-read material is referenced instead of
reloaded while a redirected command's exit code is captured and
kept; a report filed where it belongs is later referenced by
conclusions and pointers only; and a task prompt or a sub-agent
brief states the same constraints, naming the raw directory. The
`pf task` drafting list and the develop build's sub-agent brief
rule carry them bound to their own directories (a task's raw
batch, a step's `downloads/`). No action on upgrade: skills are
wired by reference from the release checkout, so sessions pick
the rule up at their next start.

## v0.2.3, the epic lane (polyforge#117)

The new `epic` lane runs one work item per epic: verify-children → sync
→ build (`rewind_only`: the fix build runs only after a rewind covers
it, inheriting the plan) → review (the epic mode: the total acceptance,
the children's landing records and PR bodies, the seams and the final
diff — never a child's internals) → verification (the full bar
explicitly) → publish → merge. The gates after build rewind to it;
merge's moved-base FAIL goes back to sync (the same uncounted class
develop declares, its own cap of 2), and the lane re-runs from there.

A lane declares it with the new `epic` key (which must name
`children_branch` too): its OWN work items are epics, each checking out
the children branch of its own seq — recorded as
`runtime-state/target-branch.json`'s `checkout` key with NO `target`, so
the epic's merge target is the origin's default branch and every step
script keeps its default-branch logic. The first claim also snapshots
the epic's children (ids, slugs, statuses, landing records verbatim)
into `runtime-state/children.json`, immutable while the epic runs; the
driver re-checks it against aihub before every dispatch, and a changed
child parks the workflow blocked — the daemon asks nothing. A re-claim
over changed children writes the next snapshot version beside
`runtime-state/epic-resume.json`, which the driver lands as one
owner-class rewind to the step the lane's `resume_reset` names (the
epic lane names its sync step; charged to no budget), so the affected
steps re-run over a tree that first takes the changed set's commits on
the epic branch in (the epic's sync merges its own checkout branch
before the default branch). The hub's work-item list gained a `parent` filter
(`GET /work-items?parent=<id>`); the daemon's runtime reads an epic's
children through it.

The epic's merge registers ONE landed record — `state: landed`, the
integrate pool's own — with a `children` key carrying the claim's
snapshot verbatim: each child keeps its own `landed_on_target` evidence
on its own work item and never enters the pool; a children snapshot a
step cannot read is not judged (exit 2). Sub-tickets are untouched: a
sub-ticket's claim still reads the PARENT's lane's `children_branch`
and merges into the children branch, never the default branch.

## v0.2.3, the light tier's selection closes its historical misses (harness carries and scoped_command)

Five changes of this release reached the develop lane's light verification
green and broke only at the integration full gate (polyforge#87's five, each
with its own fix ticket). The engine now consumes what the repository had
declared all along, and a new conf key maps what no analyzer's own rule can
express. Both are selection rules of the shipped engine
(`workflows/_shared/scripts/verify-scope`); neither changes any tier's
commands by itself, and both are guarded by a replay corpus
(`test/w111_light_historical_replay_test.go`) that reds when a rule quietly
regresses — or quietly balloons.

- In a repository whose conf declares `go_harness=`, the harness directory's
  `*_test.go` files' `carries:` declarations are consumed the way the npm,
  python and rust analyzers consume their suites': a changed path a
  declaration covers selects that file's tests through the harness command,
  beside the literal-reference names (one `E2E_RUN='^(…)$' sh <go_harness>`
  command); a malformed declaration fails closed, and a harness test without
  one is unchanged. Outside the declared harness directory a Go test file's
  `carries:` comments stay comments.
- `scoped_command=<glob>|<command>` (repeatable) adds a conditional command
  to the scoped tier's report: a changed path an `exclude=` match has not
  removed that matches the glob adds the command, once per declaration, after
  the analyzer's own scoped commands. The light tier included; `--full`,
  `--micro` and no-analyzer reports never carry it; a value with no `|` or
  an empty side is diagnosed and fails the conf closed. This repository
  declares one: `workflows/_shared/scripts/*` selects the step scripts'
  Python unit suite (CI parity, `python3 -B -m unittest discover`), which no
  tier selected before — polyforge#36's PoolTest miss.

An upgrading machine does nothing: the engine ships with the release and
reads the declarations from the repository. A repository's own conf may
declare `scoped_command=` lines the same way; the engine of an older release
diagnoses the key as unknown and ignores it, so a conf may declare them
before this release ships.

## v0.2.3, the epic split filing procedure and the split metrics (polyforge#118)

The routing skill's file verb gains the owner-confirmed split: a
queued, never-claimed ticket whose pre-submit analysis recommends an
upgrade is, on the owner's confirmation, held by its first sub-ticket
(a bound parent waits for its children — out of the ready queue,
`DEPENDENCY_BLOCKED`), moved to the epic lane with `pf file edit
--bundle epic`, and split per analysis unit into sub-tickets filed
`--parent` with the split attrs (`split.origin`, `split.unit`) —
check-first per unit, so a re-run files no duplicate — and the sibling
order as `--after` dependencies written at create; the checklist is
verified against the confirmed decomposition before the children are
released. The docs follow (concepts' Work item term, bundles'
children_branch bullet, the config reference's epic thresholds).

tools/review-firstpass gains `--cohort`: an owner-confirmed cohort
manifest groups exported capsule runs — unsplit control, split
children, the epic aggregation listed apart — prints the #1 background
baseline the manifest carries, and reports, beside the first-pass
table, the rework share of proxy execution time (a rewind section's
named steps' later rounds over all stamped attempt time; counted and
owner/uncounted rewinds and infra-retry rounds listed apart) and the
claim-to-merge duration (the merge step's end as the labeled proxy;
the real merge moment is N/A offline). No action on upgrade beyond
picking the texts up: the skill is wired by reference, sessions load
it at their next start, and the metrics tool reads exported capsule
trees and touches no protocol.

## v0.2.3, the integration batch's in-batch repair

The integrate lane grows two steps between `collect` and `revert`, both
`rewind_only` (skipped without a dispatch until a rewind covers them):
`repair` and its `review`. A red full gate whose every failing unit is
attributed and fixable by touching only tests or documentation no longer
files a fix ticket first — the gate writes the units to a repair brief
and hands the batch back with a charged FAIL, the repair fixes them on
one branch per repo off the pinned heads, the review judges the branch,
and the revert step lands it as a PR onto the default branch under the
merge lock it already holds; the gate re-runs on the fix's merge and a
green tag lands on the default branch, so one batch covers its own fix.
The rounds are bounded by the lane's one `max_rewinds: 3` (a FAIL not
citing the owner is refused once it is spent, and the gate takes the
spent budget to the owner: one more round, close red — the remaining
reds filed as fix tickets exactly as before — or cancel). A red out of
the repair's scope (a product change, pre-existing, unattributed, a
source past two fix rounds, an audit red) still files fix tickets or
goes to the owner; an owner's revert after a red rewinds to `revert` by
name (`rewind --to revert --per-owner`); a project that declares its
merge done by a person (`steps.<project>.merge.by: human`, frozen into
the capsule's step modes at the claim) gets no in-batch repair — its
PRs await the person, so the gate files the fix tickets as before. The
batch's record gains `fixes` (repo, branch, PR, merge, the fixed units
and their attributed items) beside `reverts`. No action on upgrade: the
lane and its skills ship with the release; a workspace's
`steps.<project>.merge.by` is read through the claim's frozen step
modes, which the first claim after the upgrade freezes.

## v0.2.4, the rebuildable build products a doctor switch reclaims at once (polyforge#127)

`pf doctor` gains the `rebuildable artifacts` row and the
`--prune-rebuildables` switch: the declared rebuildable build products —
the directories a repository lists at its root in
`.polyforge/capsule-gc.conf`, one `rebuild_dir=` line per
repository-root-relative directory literal — are reported per mapped
workspace (the logical bytes inside the terminal work items' capsules,
what a prune frees) and removed at once by
`pf doctor --prune-rebuildables`, without waiting for the 14-day
retention, which stays exactly as it is. A declaration is read from the
mapped workspace's `.repo/<name>` clone's committed default branch (no
fetch, the commit recorded in the report) — the owner's Q3=B ruling, so
capsules cloned before a repository declared anything are cleaned too;
a working tree is never read, and a repository that declares nothing
changes nothing. A declared directory is removed only when everything
under it is git-ignored and no tracked file, no untracked-not-ignored
file and no nested repository sits under it, no path component of it is
a symlink and none of it is the repository's own `.git`;
`artifacts/`, `capsule.json`, the git dirs, the local commits and the
git status are never touched (a repository with unpushed commits loses
its ignored build products and nothing else), a capsule of a work item
still in flight, one a daemon job holds and one whose state cannot be
read is kept and named, and nothing is removed while the daemon is down.
This repository's own declaration ships with the switch: `pi-web/.next`
and `pi-web/node_modules`, the two directories that dominate a terminal
capsule's bytes and rebuild by the fast gates. No upgrade action beyond
taking the new `pf`; the default `pf doctor` run still writes nothing.
Run the row report-only once before the first `--prune-rebuildables`,
the same discipline the first `--prune-capsules` asked for.

## v0.2.4, the local development channel (polyforge#136)

`tools/install.sh --dev` installs, on this machine only, the latest
green-tag commit of main — built locally through the new
`make dev-build` entry, versioned `v<next patch of the latest release
tag>-dev.<N>` (`N` the first-parent commit count from the release tag;
re-installing the same green tag derives the same `N`, and main only
fast-forwards; over the v0.2.3 line that is `v0.2.4-dev.2` two commits
past the tag), never published anywhere and refused in prepare when the
release-tag..green diff touches an AIHub-side path of
`tools/aihub-paths.conf` — those sets change the server, and the two
AIHubs do not follow dev builds; they need a formal release. The version
string carries no `+build` metadata, so the installer's downgrade guard
keeps comparing it: after a dev install the formal channel is refused
until the next formal release (an ordinary upgrade then), and the
source commit rides its own field — `pf --json version`'s `commit` and
`pf doctor`'s new `pf build` row name it. No action on upgrade beyond
taking the new `pf`: a machine that wants the channel re-runs its
installer with `--dev`, and `docs/install.md` documents the
prerequisites (go, make, npm, node of the checkout's `.nvmrc` major,
all checked and reported together) and the way back.

## v0.2.4, the per-clone-path cache volume (polyforge#153)

The verification containers' named cache volume is keyed by the clone's
path beside the image's generation:
`pf-verify-cache-<repo>-<image hash>-<clone path hash>`, and the clone is
mounted at its canonical path — two clones of one repo at different
paths never share one volume, so a path-sensitive cache tool
(golangci-lint's result cache) no longer reads another clone's cached
results, while the same path keeps reusing its own volume. Volumes of
the pre-#153 shared shape — `pf-verify-cache-<repo>-<32 hex>`, one field,
no path hash — are neither read nor removed by the new scripts: the
pruning rule recognizes only the two-field shape, so old and new
scripts may run beside each other, each pruning its own shape. To
reclaim the old shared volumes once no old script runs any more: list
them (`docker volume ls --quiet | grep -E '^pf-verify-cache-.+-[0-9a-f]{32}$'
| grep -Ev -- '-[0-9a-f]{32}-[0-9a-f]{32}$'` — a name ending in one
32-hex field, not the new shape's two; a repo name may itself carry a
dash),
confirm no container references one (`docker ps --all --filter
volume=<name>` answers empty — a stopped container still counts), then
remove them by hand with `docker volume rm`; nothing else is removed
automatically. The new shape accumulates one volume per clone path per
image generation — every capsule and every integrate batch has its own
path — and each start still prunes only its own repo's older
generations; the disk cost is the price of the isolation, and no time-
or count-based reclamation ships with it.

## v0.2.4, the release lane ships the green integrate batch (polyforge#154)

The release lane no longer releases a branch head: its object is the
project's most recent green integrate batch, resolved by the lane's own
command (`workflows/_shared/scripts/release.py`, reading the project's
batches through the step's hub) and refused — before any version is
claimed, with a named code — when there is no green batch
(`PF-RELEASE-NO_GREEN_BATCH`), when the owner repo's pinned commit
carries two or more release tags or a release tag appeared elsewhere
after the pre-release list was recorded (`PF-RELEASE-ALREADY_RELEASED`),
when a batch pin left the default branch (`PF-RELEASE-PIN_OFF_DEFAULT`),
when the batch names no commit for the owner repo
(`PF-RELEASE-UNPINNED_OWNER`) or when two repos both carry the release
procedure (`PF-RELEASE-AMBIGUOUS_OWNER`).

What a project must change — its own `.polyforge/release.sh`:

- Accept `[bump] --pins <file>`: the pins file is the batch's whole
  group, `{"batch": "<id>", "repos": {"<repo>": "<sha>", ...}}` (plus
  `"red_batches_after": [...]` when red batches closed after it). The
  script releases ITS repo's pinned commit: require the clone to sit at
  it (HEAD is one of the pins' shas) and require it on the origin
  default branch's history — a pinned commit the branch has moved past
  still releases, exactly the shape the old origin-head release could
  not. A run without `--pins` must refuse, never fall back to a head.
- Declare the convention: the script's `--help` output must contain
  `--pins`. The lane probes it and refuses a script that does not
  declare it with `PF-RELEASE-PROCEDURE_CONTRACT`, before the script
  runs — an old-convention script would read the pins file as a bump
  argument or ignore it and release a branch head, so it is never
  handed one.
- Stop running a test gate: the batch's own full-gate run is the test
  evidence, and the release notes name the batch (polyforge's own script
  dropped its green-tag check and its containerized gate; what it kept
  is the machine preflight, the design-doc cross-reference gate, the
  PR-only and workflow-contract checks and the dependency audit after
  the build).
- The resume contract keeps its shape: a pinned commit that already
  carries exactly one release tag resumes that version, whoever claimed
  it — the lane adopts a complete one and finishes a partial one, and the
  release record carries the batch's id and its whole pins for `verify`.

A project that does not change its script cannot release after the
daemon upgrade that ships this: the resolver still finds the green
batch, but the procedure-contract probe (`--help` lacking `--pins`)
refuses with `PF-RELEASE-PROCEDURE_CONTRACT`, nothing built or published.
Make the four changes above and file the release again.

The order cuts both ways, and the first release across it is always a
hand run. A daemon still on the pre-#154 release lane calls the
procedure without `--pins` (from the origin head, per its old step
text), so a script changed first refuses it (`--pins <file> is
required`) until the daemon's lane text carries the resolver — which
arrives with the polyforge release that ships this change, installed by
`pf daemon ensure`. In that window no release goes through the lane, by
design; cut the release by hand: take the latest green batch's pins
(`{"batch": "<id>", "repos": {"<repo>": "<sha>", ...}}`), sit the owner
repo at its pin and run `.polyforge/release.sh [patch] --pins <file>`
yourself (the same way polyforge's own first release across this change
is cut — the reference page's "Two halves" paragraph says so).

## v0.2.4, the build fast check's flaky re-run and the red-state limit (polyforge#157)

The workflow's own scripts changed, and a lane claimed before this keeps
running its claim-time snapshot: the new rules reach a work item through
the workflow version its lane snapshot carries, never a `pf` release.
What changed under `workflows/_shared/scripts`:

- `fast_checks.py --repo` re-runs a red command's located failing units
  once each, by their derived targeted re-run (the same rules
  verification's bar runs), and a pass is recorded flaky beside the
  first-red log; a red command every failing unit of which re-ran flaky
  is confirmed — by its first-run output's completion proof (the
  declared Go harness's trailer, an aggregate e2e runner's closing
  summary) or by one whole re-run exiting 0 — and only such a command
  turns green. A command its own timeout killed skips the re-run phase
  and stays red.
- `fast_checks.py --check-units` re-runs a red unit declared
  `pre_existing_red` once (a pass records it flaky with both logs); a
  unit the lane just wrote is never re-run there — red it stays. A
  unit's self-reported `timeout` in `artifacts/build/units.json` (a Go
  duration; an invalid or non-positive one makes the file unusable)
  bounds its recorded run, else a shared 10m default — the bar
  commands' own 20m bound no longer applies to a recorded unit run.
- `facts.py build --replay` bounds each replay the same way — the
  unit's self-reported `timeout`, else `--unit-timeout` — and a
  red-state run its own limit kills is an evidence problem: exit 1, the
  problem naming the unit and its limit (a red-state run must exit
  non-zero within its limit, never hang), no longer the old "not
  judged" retried. Only a kill by the whole run's deadline stays not
  judged. `verify.py --unit-runs` reads the same self-report with the
  same default.

What a project must change — nothing: the rules are the workflow's own,
project-neutral, and the slow red run of a project that needs longer
self-reports a higher `timeout` in its `units.json`.

## v0.2.4, the split attrs one shape and the data migration (polyforge#174)

`pf file create --attr <path>=json-value` writes a dotted path nested —
`--attr split.origin=X --attr split.unit=Y` stores `attrs` as
`{"split":{"origin":"X","unit":"Y"}}` — the same dot path `pf queue
--attr` filters on, and the aihub create boundary refuses a top-level
attrs key that carries a dot (`CORE-400`; the CLI nests dotted paths
itself, a `--stdin` body must carry the nested object — the `detail`
spells it). One shape, write and read: the epic split's duplicate
check, which the flat-key defect had never let match, works from this
release on. Deploy the aihub server first, as ever: an old CLI's
dotted `--attr` create fails loudly on the new server until the work
machine takes the new `pf` — an explicit failure instead of the old
success whose ticket no query could ever find (a new `pf` keeps
working against an old server: the nested shape is plain attrs to
it).

The v0.2.4 window also moves the OLD rows: `deploy/sql/v0.2.4`
(applied by `.polyforge/deploy.sh` inside the switch window, run-once
by its probe) migrates the flat `split.origin` / `split.unit` attrs
keys of every project and every status to the nested dot paths — other
attrs, other dotted keys and statuses stay, the ticket ids stay, and
after the deploy the split check's own query (`pf queue --project P
--attr split.origin=… --attr split.unit=…`) lists the old sub-tickets
again:

```sql
-- deploy/sql/v0.2.4/upgrade.sql — the split attrs migration
-- (polyforge#174): the one-time move of the flat `split.origin` /
-- `split.unit` attrs keys to the nested dot paths every reader walks
-- (the list filter's json_extract, the attrs write's `if`), so the
-- tickets the pre-fix `pf file create --attr` filed become listable by
-- the split check's own query again. Scope: the WHOLE database, every
-- project and every status, exactly these two keys — other attrs,
-- other dotted keys and statuses are not touched. Refusal: a row whose
-- nested `split` shape conflicts (a same-key different value, or a
-- `split` parent that is no object) refuses the WHOLE batch — one
-- transaction, nothing applied; resolve the row by hand and re-deploy.
-- Rollback reads the before-image table split_attrs_before_w174, which
-- holds exactly the rows this migration changes.

-- 1. the whole-batch refusal, first: one conflict aborts the
--    transaction (the CHECK fires on the inserted 'refuse' row).
CREATE TABLE w174_refuse(x TEXT CHECK (x <> 'refuse'));
INSERT INTO w174_refuse (x)
  SELECT CASE WHEN
         (json_type(w.attrs, '$.split') IS NOT NULL
          AND json_type(w.attrs, '$.split') <> 'object')
      OR (json_type(w.attrs, '$."split.origin"') IS NOT NULL
          AND json_type(w.attrs, '$.split.origin') IS NOT NULL
          AND json_extract(w.attrs, '$."split.origin"')
              IS NOT json_extract(w.attrs, '$.split.origin'))
      OR (json_type(w.attrs, '$."split.unit"') IS NOT NULL
          AND json_type(w.attrs, '$.split.unit') IS NOT NULL
          AND json_extract(w.attrs, '$."split.unit"')
              IS NOT json_extract(w.attrs, '$.split.unit'))
       THEN 'refuse' ELSE 'ok' END
    FROM work_items w
   WHERE json_type(w.attrs, '$."split.origin"') IS NOT NULL
      OR json_type(w.attrs, '$."split.unit"') IS NOT NULL;
DROP TABLE w174_refuse;

-- 2. the before-image: exactly the rows this migration changes, their
--    pre-migration attrs whole (the rollback's whole input).
CREATE TABLE IF NOT EXISTS split_attrs_before_w174 (
  id    TEXT PRIMARY KEY,
  attrs TEXT NOT NULL
);
INSERT OR REPLACE INTO split_attrs_before_w174 (id, attrs)
  SELECT id, attrs FROM work_items
   WHERE json_type(attrs, '$."split.origin"') IS NOT NULL
      OR json_type(attrs, '$."split.unit"') IS NOT NULL;

-- 3. the move: each flat key becomes the nested dot path it names
--    (json_set creates the missing `split` object, or writes into the
--    existing one — the guard already refused every conflicting
--    shape, so a same-key double shape keeps one nested copy), and the
--    flat key goes.
UPDATE work_items
   SET attrs = json_remove(json_set(attrs, '$.split.origin',
                        json_extract(attrs, '$."split.origin"')),
                           '$."split.origin"')
 WHERE json_type(attrs, '$."split.origin"') IS NOT NULL;
UPDATE work_items
   SET attrs = json_remove(json_set(attrs, '$.split.unit',
                        json_extract(attrs, '$."split.unit"')),
                           '$."split.unit"')
 WHERE json_type(attrs, '$."split.unit"') IS NOT NULL;

-- 4. the generic lease base (polyforge#245, 245-lease): one holder per
--    (kind, key) and its FIFO waiters. The landing lock is the first
--    kind; polyforge#246 reuses the same tables under another kind. The
--    key and the holder identity are opaque caller strings, the token is
--    stored only as its SHA-256 digest, and every time stamp is the
--    server's clock in Unix nanoseconds.
CREATE TABLE IF NOT EXISTS leases (
  kind        TEXT NOT NULL,
  key         TEXT NOT NULL,
  request_id  TEXT NOT NULL UNIQUE,
  machine_id  TEXT NOT NULL,
  work_item   TEXT NOT NULL,
  operator_id TEXT NOT NULL,
  token_hash  TEXT NOT NULL,
  acquired_at_ns INTEGER NOT NULL,
  expires_at_ns  INTEGER NOT NULL,
  PRIMARY KEY (kind, key)
);
CREATE TABLE IF NOT EXISTS lease_waiters (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id      TEXT NOT NULL UNIQUE,
  kind            TEXT NOT NULL,
  key             TEXT NOT NULL,
  machine_id      TEXT NOT NULL,
  work_item       TEXT NOT NULL,
  operator_id     TEXT NOT NULL,
  requested_at_ns INTEGER NOT NULL,
  last_poll_at_ns INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lease_waiters_fifo ON lease_waiters(kind, key, seq);
CREATE TABLE IF NOT EXISTS repo_aliases (
  alias    TEXT NOT NULL,
  repo_key TEXT NOT NULL,
  PRIMARY KEY (alias, repo_key)
);
```

A row whose nested `split` shape conflicts — a `split` parent that is
no object, or a nested `split.origin` / `split.unit` of another value
than the flat key — refuses the whole batch: the window's one
transaction applies nothing and the deploy aborts; resolve the row by
hand (keep one value, drop the other shape) and re-deploy. The
automatic rollback of the same window restores exactly the changed
rows from the `split_attrs_before_w174` before-image table the upgrade
writes, then drops it — a row the migration never moved is never
flattened. After a successful deploy the before-image table stays as
the durable record of what moved: the post-deploy comparison reads
it, and once that comparison is signed off a person may DROP it — no
code reads it, and it serves nothing else.

Before authorizing the deploy, review the blast radius read-only (the
probe sums the flat split rows AND the missing lock tables, so a
database that ran the old v0.2.4 without the lock schema answers apply
too) and keep the list for the post-deploy comparison — the accepted delivery's last half re-runs the
split check's query per original id and expects exactly the old ids:

```sql
-- the tickets the migration moves (whole database, every project and status)
SELECT id, project_id, status, attrs FROM work_items
 WHERE json_type(attrs, '$."split.origin"') IS NOT NULL
    OR json_type(attrs, '$."split.unit"') IS NOT NULL;
-- the inventory of OTHER dotted top-level keys (reported only — NOT migrated)
SELECT w.id, je.key, w.project_id FROM work_items w, json_each(w.attrs) je
 WHERE je.key LIKE '%.%'
   AND je.key NOT IN ('split.origin', 'split.unit');
```

## v0.2.4, the build close's scoped selection (polyforge#164)

What changed under `workflows/_shared/scripts`:

- `fast_checks.py --repo <name> --close-scoped` is the build close's own
  mode: it plans the same light-tier selection verification's light tier
  plans (one shared implementation, `pfstep/scoped_plan.py`, which
  verify.py's own light tier now plans through) over the repo's final
  tree and executes it on the host, reusing the green same-tree runs a
  `--reuse` result file records instead of re-running them; a selection
  the engine answers with the full tier, or a selected command that
  cannot run, records `incomplete` with the reason kept and exits
  non-zero, claiming nothing. The develop build step runs it once per
  touched repo after its fast checks — for a work item whose
  verification runs the light tier only (an integration batch's fix
  ticket runs the full bar and closes without one) — and a red or
  `incomplete` result never hands off `done` without the owner's
  ruling, so a repository whose light selection falls back to the full
  tier (a `stack=none` pin, a changed lockfile, no analyzer) stops at
  the owner where it never did before.
- The change analysis (`artifacts/build/change-analysis.json`) gains a
  `selected` section — the close's machine selection record, one entry
  per task repo (head, tree, base, default branch, the engine
  invocations, the conf's identity, the selection's paths and suites,
  every command with its evidence, and the status: green, red or
  incomplete with its reason). `facts.py analysis` and `verify.py
  --analysis` judge the records an analysis carries by the one shared
  validator: a stale head, a non-green selection or a command without
  green evidence is red — a sync's merge commits between the record's
  head and the verified HEAD leave it valid — and the records are never
  subject to the supplement cap; whether a touched repo carries one at
  all stays the build step's own rule and review's judgment.

What a project must change — nothing: the close runs the same
project-neutral selection verification runs, and a repository whose
light selection answers the full tier sees the same stop at the owner
that its verification's own full bar always was.

## v0.2.4, the development channel's graded AIHub-side preflight (polyforge#188)

What changed under `tools/` and the dev channel of `tools/install.sh --dev`:

- `tools/aihub-interface-paths.conf` is the new client-server interface
  list, read from the green commit's tree beside the total list
  `tools/aihub-paths.conf` (one list each, both readers: the tests
  generate their fixture paths from the same files). A
  release-tag..green diff touching an interface path
  (`internal/common/api/**`, `internal/common/protocol/**` — a
  conservative path rule, not a compatibility proof) still refuses the
  dev install in prepare; touching only the total list's other paths —
  the server's insides, the SQL migrations, the deploy tree — passes
  with one WARN naming the formal tag, the green tag and every hit
  path: the two AIHubs stay on their formal release and those changes
  wait for the next formal one.
- The preflight is fail closed on its input: a green tree whose interface
  list or total list is missing, declares no entry, or carries an
  unsupported entry refuses the install with nothing on the machine
  changed, and so does a changed path git cannot print unambiguously;
  renames are judged on both their ends (no rename folding).
- No action on upgrade beyond taking the new pf: the change is
  installer logic and repository declarations. A dev install over a
  green tag that predates the interface list now refuses by design —
  wait for the next green tag; the one-time bypass copy that installed
  v0.2.4-dev.19 over green/20261120-1 is retired with this change.

## v0.2.4, the build close runs review's replay and the plan maps the analysis (polyforge#181)

- The develop build's close no longer stops at the static facts: before the
  hand-off it runs the same lines review judges with — `facts.py
  plan-conformance` and `facts.py build --replay --isolation host` — beside
  the `carries` line it already ran, a red fixed before the hand-off; an
  exit 2 that stays 2 after its retries (one minute apart, at most two) is
  disclosed in the hand-off and left to review to re-run, never judged
  blocked. The shared build skill carries the same close, conditioned: a
  lane whose fix build inherited its plan (the epic lane's) skips the
  plan-conformance line and runs only the replay. The develop build step's
  line budget rises from 190 to 215 lines for the two additions, the pinning
  contract test moved with it.
- The plan `build` writes gains a `## 分析对照` section on a ticket that
  carries a `## 分析` section: each item the analysis lists — each old test
  and document obligation, each risk, each decided point (`已定`) — is
  mapped to the unit that carries it or a stated reason it is not taken; a
  decided point takes precedence over the analysis's recommendation, and an
  analysis written against an older base has its file:line references
  re-checked against the current one. A ticket without `## 分析` writes
  `none` there.

What a project must change — nothing: the close's lines and the plan's
section are the workflow's own texts; no script, conf key or command
surface changed.

## v0.2.4, the build fast check reuses green runs by key and the per-unit bar narrows to the touched roots (polyforge#182)

- `fast_checks.py --repo` reuses a green command instead of executing it
  when its key — the command text, its root's subtree tree hash of the
  working tree (a private index over tracked modifications plus
  untracked, unignored files; the repository root's key counts the whole
  tree, nested roots included), its sorted declared `requires_env`/
  `requires_cmd` prerequisites — is unchanged from the previous run in
  the same result file: the entry is recorded `reused`, not executed,
  its original log path and `exit_code: 0` kept, and a green entry of a
  root or command the run never plans is carried in the file for a later
  run or the close to reuse. A red, timed-out, never-started or
  flaky-confirmed result is never reused, and a previous file that is
  unreadable or not a usable result is no cache — everything runs, never
  a usage error.
- The per-unit bar narrows: `--repo <name> --phase fast --root <dir>`
  (repeatable; `.` the repository's own root, a nested root its
  directory) runs only the named roots' fast commands — the scoped
  selection still runs once per touched repo at the close — and the
  logs move one directory per run (`<log-dir>/<n>/<repo>/<seq>/`), so a
  later run's executions never overwrite a reused entry's original log.
- The close's `--close-scoped` reuse is keyed the same way (one key, two
  modes): the whole-repo head comparison is gone, a commit outside a
  nested root keeps that root's green runs reusable, and the per-unit
  file's own `reused` and `carried` entries are accepted evidence.

What a project must change — nothing: the command's flags and result
shape are the workflow's own; no conf key, pf subcommand or schema
changed.

## v0.2.4, review-firstpass delivery metrics and trial arms (polyforge#209)

- `tools/review-firstpass --events <events-dir>` adds the delivery block over a Cell's exported event files: the develop lane's completed run set (an absent event file is `events missing`, its event fields `unknown`; events without a completed terminal are `not completed (excluded)`), wall clock median and nearest-rank p90, owner-wait-adjusted effective time, per-file delivery time (approved size = the first build section's start to the last build before the first sync; git numstat across the repos), rework share (all gates' rewind windows — every rewind's named gate to that gate's next `step_done` — merged into one union, each dispatch counted once however many windows overlap; a dispatch ends at its step's `step_done`/`step_failed`/`gate_verdict`, the next same-step `step_started`, a rewind or the terminal, with the owner wait and any coordinator pause inside it subtracted once), first pass, infra failures per model+effort (a `step_failed` owned by the same step's most recent `step_started`) and model-class candidate switches with the 503 subcount. A ticket with no measured build dispatch is `unknown`; a missing transcript or an empty window is that dispatch's unknown, never an estimated number.
- The cohort manifest gains `"arms": {"<arm>": ["<capsule>", ...]}`: each arm prints the same tier / infra / switch / estimate summary, one detail row per run in the manifest's order, and the missing names (counted, excluded). An arm uses the delivery block's run set: develop only, a completed terminal or an absent event file enters, a run with events but no completed terminal is named `not completed (excluded)` and stays out of every number. Without `--events` the arm keeps size and first pass, the event fields are `unknown`, and the infra, switch and estimate lines say `n/a (no events dir)`.
- The estimate line is read only inside `## 分析` -> `### 1.`, one `估算：<repo> 新增 N 个文件、修改 M 个文件、单元 K 个` per repository; a line that starts with `估算` but is not a strict estimate line (`估算依据：…`) is a description and is ignored, content inside a fenced code block and the whole `## 历次分析` archive is ignored, and a malformed or duplicated line voids that repository only; the summary counts `estimate unknown` apart, with its names (the shared samples are polyforge#213's `internal/contracttest/testdata/analysis_estimate_lines.tsv`).

What a project must change — nothing: the tool is read-only, its new output is gated by `--events` / `arms`, and the pre-existing report and CSV stay byte-identical without them.

## v0.2.4, the hand-off gate: build and sync hand off done only with a passing fast check at HEAD (polyforge#211)

- The develop lane's `build` and `sync` declare the step key
  `fast_check_proof {result, command}`. Before `done`, the daemon reads the
  result file the declaration names — `artifacts/build/fast-checks/<repo>.json`
  for build, `artifacts/sync/fast-checks/<repo>.json` for sync — for every task
  repo the step's round moved: it must be a `pf-step-result/1` with `verdict`
  `pass` and `heads` carrying that repo at its current HEAD. A missing file, an
  unreadable result, a stale head or a non-pass verdict refuses `done` and names
  the repo, the failing check and the line that re-runs it. A repo left at the
  round's start commit and a fast-forward need none; a start the record does not
  carry needs one like a changed repo.
- A red the change did not cause — the default branch already red, an
  `error`/`partial` result, or a lane that planned no check — is released by the
  owner's word: the step asks, then hands off `done` with `--per-owner <the
  reply's at>` and the section's header records the cited message (the same
  release a spent rewind budget gives a gate's `fail`). polyforge#212 (C4) will
  later treat a triaged known red as passing inside the gate.
- Build's close re-runs the check with `--phase fast` after its last commit so
  the result's `heads` are the commits the gate compares; sync's skill runs the
  check after a merge that moved a repo (before `continue` on the working tree
  and again after it, so the merge commit's HEAD is recorded). The daemon still
  only reads files and git; it runs no check and knows no repository's command.

What a project must change — nothing: this is a new optional lane step key and
the develop lane's own declaration; no config key, `pf` subcommand or result
schema changed. A work item already in flight keeps its claim-time lane snapshot,
so it is not gated; a work item claimed after the upgrade runs the new build and
sync texts. A project whose default branch is already red will see its build and
sync ask the owner at hand-off instead of at verification.

## v0.2.4, the fast checks' baseline triage: a red the change's base carries is not this change's (polyforge#212)

- `fast_checks.py` (`--repo`, the per-unit bar and the hand-off gate's own
  command, and `--close-scoped`, the build close's scoped selection) triages a
  unit still red after its one flaky re-run on the change's baseline — the same
  judgment `verify.py`'s pre-existing phase runs, one shared entry
  (`workflows/_shared/scripts/pfstep/preexisting.py`, `judge_on_base`): a
  throwaway worktree of the merge-base, the report's declared `base_setup`, then
  the unit's own targeted re-run there. The classes land in the result file —
  `pre_existing` (the base fails the same way, its signature, the baseline
  commit, `details.baseline` and `details.reds[]` recording the judgment: not
  this change's red, the run exits 0 and the selection's `pre_existing` status
  is the shared validator's green-equivalent evidence in
  `facts.py analysis` and `verify.py --analysis`), `this_change` (the base lacks
  the test, or it passes there) and `undetermined` (anything the base runs
  could not settle — fail closed, the existing red rules hold and the owner's
  release path is unchanged).
- `--close-scoped` takes `--unit-runs <units.json>` (the build skill passes
  `artifacts/build/units.json`): the files its test commits touched are
  protected, never pre-existing — a test this change authored is this change's
  red. A pre-existing failure is excluded from its command's confirming re-run
  by the skip form verification uses (go `-skip`, `E2E_SKIP`, pytest
  `--deselect`); a command that cannot exclude it and has no completion proof
  keeps a residual whole-command failure.
- The hand-off gate (polyforge#211) needs no change: a triaged check exits 0,
  its `pass` verdict passes the gate — the gate's own red-release path
  (`--per-owner`) stays for what the base could not settle. What a project
  must change: nothing — the judgment, its records and the baseline worktree
  are the lane's own scripts; a work item claimed before this section keeps
  its claim-time lane snapshot and runs the previous behavior.

## v0.2.4, the subagent process lifecycle and the cleanup_failed park (polyforge#200)

Two owner-visible changes ship together. The daemon-owned pi subagent tool
gains a per-task `timeoutSeconds` parameter (a positive integer of seconds,
default 1800, measured from the child's actual start; 0, negatives and
fractions are refused before anything spawns): a timed-out worker is stopped
with its descendants — TERM, a bounded grace, KILL, a bounded wait — and the
result is a failure that says so (`timedOut` and the effective value beside
the existing details shape; the step's archive marks it failed). An aborted
or timed-out stop collects only that call's descendants, identified by a
per-call inherited `PF_SUBAGENT_ID` marker beside the work item's and the
daemon's markers.

A step-end process cleanup that cannot prove the step's processes gone now
parks the work item blocked, kind `cleanup_failed` — after its path's own
records are written: a received hand-off stays on the call ledger (the
resume re-runs the sweep and settles it without re-running the step), a
failed dispatch keeps its failure record and retry ladder (the resume
retries the step), an open ask keeps standing (the resume re-enters it);
`pf watch` shows the kind with its required action, Pi Web's item panel
labels it, and `pf answer` names the continuation. The `pi_subagents`
switch stays default-off; a work item in flight keeps its claim-time lane
snapshot, so nothing is gated retroactively.

## v0.2.4, the dev channel's comment-only exception on the interface paths (polyforge#219)

The development channel's client-server interface preflight (the graded
AIHub-side check of polyforge#188) gains exactly one pass: a modified
`.go` file on a `tools/aihub-interface-paths.conf` path whose two
versions differ only in Go comments — added, changed or deleted
comments, and the whitespace they cause — no longer counts as an
interface change, and a passing run prints one info line naming every
such path (the fixed fragment `comment-only`); the file never reaches
the total list's `tools/aihub-paths.conf` WARN. The judgment stays
fail closed on every other shape: any code change however small (an
identifier, a type, a field, a string literal, a struct tag, an
import), a new, deleted or renamed file, a mode or type change, a
non-`.go` path, a version that will not parse, and a green tree that
does not carry a working judge — each refuses exactly as before,
waiting for a formal release. The judge is `tools/gocommentonly`, part
of the repository and built by `tools/install.sh --dev` from the green
commit's own tree with the machine's `go` (directive comments and cgo
preludes are code: a changed `//go:build`, `//go:generate` or `import
"C"` preamble refuses); a green tag too old to carry the judge judges
nothing, so the exception takes effect with the next green tag after
this change — this is what unblocked the fifteenth batch:
`green/20261121-1` over `v0.2.3` touches exactly one interface file,
`internal/common/protocol/watch.go`, whose change is four comment
lines.

## v0.2.4, the plan maps the ticket's decided rulings (polyforge#221)

Build's plan-conformance close fact reads the ticket for the first time:
the work item's verbatim content (`runtime-state/work-item.json`, already
materialized by the daemon) is scanned for every section whose heading
opens `## 已定` — the section the owner's plan-review rulings are written
into, before the analysis (the 2026-11-21 ruling; polyforge#202's trial
showed both models skipping rulings appended after the analysis) — and
every item of every such section, numbered across the sections in order of
appearance (a prose paragraph that is no list counts as one, so a ruling
cannot slip past), must be mapped in the plan's new `## 已定对照` section
to a unit — an id of units.json, or a bold id of the plan's `## Units`
when there is no units file — or to a stated `none — <reason>`. An
unmapped ruling is red and named with its number and text, so the close
cannot hand off, and build's close and review run the same one line — one
engine, one result file. A ticket without such a section asks for no
mapping section, and a work item the daemon has not materialized reads as
no decided ruling (a corrupt one is not judged, exit 2). The rule reads
the ticket's own writing only — no project is named, any repository's
ticket written this way is read the same. Plans written before this
change are judged from the next plan-writing round or the next re-run
close: a lane in flight whose ticket carries `## 已定` sections fails the
close red until the mapping section is added (the result names every
unmapped item, so the fix is mechanical), and a lane whose fix build
inherited its plan keeps skipping the plan-conformance line. The develop
build step's line budget rises from 215 to 222. No upgrade action beyond
the next `pf` install: texts and the one engine entry, nothing to migrate.

## v0.2.4, `pf file analysis redo` re-schedules an old ticket's analysis (polyforge#233)

A queued or blocked execution ticket whose pre-submit analysis was written
before the current report format or against a stale base can be re-analyzed
in place: `pf file analysis redo <id>` archives the active `## 分析` section
verbatim in the ticket's new `## 历次分析` area, schedules the same analysis
task `pf file create` schedules, and leaves the new draft unconfirmed until
the owner runs `pf file analysis confirm <id>`. The ticket is refused while
it is claimed, running or terminal, or while a local execution job, a running
analysis task or a pending analysis request holds it. The daemon and the CLI
must both carry the new verb; the strong guarantee is that machine's daemon —
another machine's auto-pull relies on the ticket's unconfirmed marker. No
database or configuration migration is needed.

## v0.2.4, the step tier catalog (polyforge#143)

`cli.toml` gains the Host-only `[step_tiers]` table: the step tiers'
model-candidate catalog, one row per tier (the conventional `default`
tier carries the mainline models), each row a non-empty list of
`<harness>:<model>[:<effort>]` candidates. It is live on reload (a
changed catalog reports one `applied` outcome, no restart needed),
refused in a named Cell's file as a Host-only key, and it is the
recommendation list `pf doctor`'s new `step tiers catalog` row checks a
workspace's user-written candidates against — a candidate outside it
warns, never fails (the workspace yaml and the `[summarize]` models still
run exactly as before), and an empty catalog skips the row. The catalog
recommends, it never gates: a pi candidate's admission stays the Cell's
`step-agent/models.json` check (`pf override --models` answers
`DAEMON-400` for a model it does not declare, catalog or no catalog).
No upgrade action is required — but a `pf` older than this release
refuses the whole `cli.toml` on the unknown section, so downgrading, or
running a mixed-version CLI/daemon pair against a filled catalog, fails
every command with that parse error: empty the table first
(`pf config unset step_tiers.<tier> --host`) on the way back. After
upgrading, fill the catalog once by hand — `pf config set
step_tiers.default '["pi:…", "claude:…"]' --host`, and one row per tier
the lanes name — `pf doctor`'s row is the check it took effect.

## v0.2.4, the pi sub-agent compatibility gate (polyforge#227)

The `pi_subagents` switch (develop `build` only, default off) opens the
daemon-owned worker only after that dispatch's startup checks pass: the
dedicated step agent directory must carry every built-in resource — the
worker definition, the subagent tool and the guard, SOURCE.md included —
and the installed `pi` must pass a real capability probe. The probe uses
the target's own `--version` and `--help` (the required flags include
`--no-approve`), then launches the real `pi` against those resources and a
loopback fake provider with a literal fake key: the subagent tool must be
registered and callable, its controlled refusal must return to the model,
and the session must settle un-aborted. No operator credential or model
configuration is read and no request leaves the loopback service.

A refusal keeps one stable class and a readable message: `pi_version`
(the target cannot report a version), `pi_flag` (a required flag is
missing), `pi_api` (the installed target looks supported but its
extension API cannot load or complete the minimal call),
`pi_tool_registration` (the extension loads but the subagent tool is not
offered) and `pi_timeout` (the whole check exceeded its budget). The check
has ONE 10-second budget including process recovery — no per-stage
timeouts — and no version floor: the version is a cache key and a message,
not a numeric comparison.

Successful verdicts are cached in memory per executable target (resolved
path plus entry fingerprint), version and built-in resource digest; a
same-key concurrent batch probes once and a failure is never cached. Any
change to the target, the version or any embedded resource probes again.
An `on` dispatch whose resources or probe fail is refused at that
dispatch, before the step process or the prompt exists, classed
`pi_resources` for the resources and otherwise by the five classes above;
an invalid switch value is refused as `pi_subagents_invalid`. Off and
empty probe nothing. No upgrade action beyond taking the new `pf`; the
switch stays default off.

## v0.2.4, the container supervisor and the upgrade drain (polyforge#160)

The workstation container's supervision ships: `pf supervise` is the
image entry point (84-image runs it as catatonit's direct child) — it
starts and watches the daemon, Pi Web and, with `--with-aihub`, the
aihub server as its own children, restarts a dead child with a growing
delay, ends with the daemon's own 0/78 exit, and forwards a stop signal
once with a `--grace` (floor 45s) for the daemon's shutdown before a
SIGKILL. Under it `pf daemon ensure` is a successful no-op (the machine
mapping check still runs; only the starting is skipped) and `pf doctor`'s
supervision row passes on the `POLYFORGE_SUPERVISOR=container:pf-supervise`
marker, with tmux no longer a required prerequisite there. A host is
untouched: the tmux loop keeps its behavior.

The upgrade drain ships with it: `pf ops drain --upgrade [--force]`
(Host-level, `POST /ops/drain`, human-only) sets a Host-wide refusal of
new work — every Cell refuses new submits, automatic claims and task
spawns `DAEMON-409` while running work goes on — then judges idleness;
an idle Host answers (safe to upgrade), a busy one refuses with 409
naming the busy Cells until `--force` accepts the in-flight sessions
(interrupted by the shutdown that follows, resumed after the restart).
No upgrade action beyond taking the new pf: `tools/install.sh` does not
use the gate yet (that integration is its own ticket), but a manual
upgrade now has the gate available — run it, wait for the idle answer,
then `pf ops shutdown` and install. The refusal of new work ends only
with the daemon restart; an upgrade called off is unwound by restarting
the daemon (`pf ops shutdown` then `pf daemon ensure`, or the container
supervisor restarting it).

## v0.2.4, the workstation image and compose (polyforge#161)

The workstation container ships: a whole polyforge machine in one
container, its base image and outer parameter set in the new top-level
`dist/workstation/` — podman (rootful, crun) runs the verification
containers inside, catatonit is PID 1, the entrypoint initializes a
private writable cgroup namespace as root and hands the machine to
`pf supervise`, and two named volumes persist the data dir and podman's
storage. The outer container carries exactly the measured minimal set:
`SYS_ADMIN` and `NET_ADMIN`, the pinned seccomp file (moby's default
template plus `pivot_root`, its SHA recorded beside it), a private
cgroup namespace, AppArmor and system paths unconfined — no
`privileged`, no devices, no docker socket. Boot modes are compose
profiles, one per smoke flag (`--profile no-aihub`, `--profile aihub`
adds `pf supervise --with-aihub`), and the optional HTTPS front is a
third profile (`--profile https`: a pinned caddy terminates TLS with its
own local CA at `WORKSTATION_HTTPS_HOST` — the same name belongs in
`PI_WEB_ALLOWED_HOSTS` — and reverse-proxies the `workstation` network
alias both boot modes answer); `PI_WEB_PASSWORD` is required by the
compose interpolation, the container's environment is its explicit list
plus the `PI_*` families the entrypoint whitelists (`PI_TEST_*` never
crosses). `dist/workstation/smoke.sh` (`boot`, `env`, `podman-verify`)
is the acceptance driver: it prints every measured value and fails on
the first miss; `boot --with-aihub` and `env` need the data volume to
carry the release layout's Pi Web component (84-components). Inside the
workstation, podman needs two measured accommodations the minimal cap
set forces, both shipped in the image and the entrypoint: no container
keyrings (`keyring = false`; the pinned profile blocks `add_key`) and
`BUILDAH_ISOLATION=chroot` for build steps (buildah's build-network
setup would need `CAP_SYS_PTRACE`; the daemon's environment allow-list
now carries that one name to every step). A host is untouched — the
workstation is opt-in, nothing existing changes shape; the only
repository-wide registrations are the new `dist` component in
`.polyforge/verify-scope.conf` and a root `.dockerignore` trimming the
image build's repo-root context (the release and verification image
builds use their own contexts and are unaffected).

## v0.2.4, the component seed and install transaction (polyforge#162)

The workstation image now carries the component seed beside the
runtime. The final layer adds the Node runtime (the same node:24.22.2
pin the webui build uses — Pi Web and the two harness CLIs run on it,
so the workstation boots without installing anything) and one
complete, read-only seed at `/opt/polyforge/seed/releases/<ver>`: the
release checkout (package.json, skills, workflows), `bin/pf`, Pi Web
built with its production dependencies (no dev packages, no build
cache) and the two harness packages
(`@earendil-works/pi-coding-agent`, `@anthropic-ai/claude-code` —
official packages as published, version-pinned, carrying no
credentials; each user logs in themselves). A manifest pins the whole
seed: per-component sha256 digests, the product version, the source
commit, the platform, the channel repository, the minimum base
requirement and the harnesses' own package versions —
`dist/workstation/build-seed.sh` assembles it inside the image build
and `seedtool` (from `internal/polyforge/components/seedtool`) writes
and verifies the manifest. The version and TARGETARCH build arguments
are the injection points a release pipeline fills; the repository
carries defaults for a repository-root dev build.

The same `internal/polyforge/components` package ships the local
install transaction every component switch goes through — the one the
workstation's first boot and #92's in-container upgrade verb share. A
components root holds one complete version directory per
`releases/<ver>` (a version directory IS the release checkout root)
with `current` and `previous` symlinks at the root; `current` is the
single commit point: a staged copy is verified against the manifest's
digests, published by one rename, and the link is swapped. A newer
seed upgrades and keeps `previous`; an older seed never downgrades;
the same version and digest writes nothing; the same version with a
different digest, a bad digest, a wrong platform, a base below the
manifest's minimum, an illegal version and a cross-channel seed are
all refused with `current` untouched. A kill at any commit stage
recovers on the next run — the journal completes a committed switch
or an uncommitted one is discarded, and staging never survives — and
the pre-#162 layout the #161 image and the host installer leave in the
data directory (`<data-dir>/release/<ver>` with a `current` symlink
inside) is refused, through the install's data-directory input, with
a migration note, never imported. The first boot's wiring, the components volume itself and
the supervision that runs the components' pf are the later
84-components units; nothing on a host changes — the host installer's
own layout is untouched.

## v0.2.4, the runtime paths and the upgrade-restart exit (polyforge#175)

The workstation's runtime paths follow one component-root convention.
Inside the image — judged by the one fact the seed manifest at
`/opt/polyforge/seed/releases/<ver>` exists — the supervised daemon, the
aihub server and Pi Web's `PF_BIN` all launch the components volume's
`/components/current/bin/pf` (a literal path: exec resolves the current
symlink afresh at every start, so an upgrade that switches current is
live at the next relaunch), and the `pf supervise` flag defaults
(`--workflows-dir`, `--pi-web-dir`) sit under `/components/current`.
`pf doctor`'s pi package and Claude skill layout rows judge the
components current there, never name `tools/install.sh` in a fix, and
the pre-#162 `<data-dir>/release` layout is refused with a migration
note, never bridged. The base pf moved to
`/usr/local/libexec/polyforge/pf` — the path the image's entry point
execs by absolute value, never a PATH lookup. The container supervisor
grew the restart-for-an-upgrade exit: a daemon exit 75 is relaunched AT
ONCE — no failure count, no backoff, the run never ends on it — while
0/78, the stop window and the failed-start backoff stay as they were;
the constant `UpgradeRestartExit` ships in
`internal/polyforge/supervisor` beside 78, the daemon aliasing it, and
the trigger that exits 75 is #92's upgrade orchestration. Nothing on a
host changes: `tools/install.sh`'s `/usr/local/bin/pf` and
`<data-dir>/release/current` are untouched. No action on upgrade beyond
taking the new image.

## v0.2.4, the first boot: identity, config and the persistent volumes (polyforge#176)

The workstation container now persists everything in six independent
named volumes — `pf-home` (the whole `/root`: cli.toml, the pi agent
dir `PI_CODING_AGENT_DIR=/root/.pi/agent`, every login), the existing
`polyforge-data` (nested inside pf-home at its canonical path), the
components volume the seed installs into, the local AIHub's store at
`/var/lib/polyforge/aihub`, the `/workspace` working tree and the
existing `podman-storage`. The DEFAULT boot is the aihub one: the
service `workstation` carries profile `aihub` and starts the local
AIHub as a watched child, and running without an AIHub is the explicit
opt-out — the service `workstation-noaihub`, profile `no-aihub`
(#161's no-aihub default is flipped; a deployment that ran
`--profile no-aihub` keeps working, and a bare `docker compose up`
still starts nothing until a profile is named). Both profiles point
supervise's component paths at `/components/current`.

The entrypoint runs `pf first-boot` before supervise, and the boot is
idempotent per stage: the seed install (a same-version noop), the AIHub
identity — a daily user, its key and the local `workstation` project,
established in one in-process transaction through the new local
initialization entry `pf aihub init` (no network listener, refused
inside a step or task environment and beside a running server) —
cli.toml's default Cell (the local `http://127.0.0.1:8420` or the
external server, `container_engine = "podman"`, the `/workspace`
mapping), and the harness references toward `/components/current` (the
pi packages entry and the claude skill symlinks; the host installer's
own merge is untouched and the two are documented as independent). A
fresh store initialized this way never gets the server's own bootstrap
admin (usr_root / bootstrap-admin.key); the default Cell's key is a
daily key by construction. The result record
`<data-dir>/workstation/first-boot.json` publishes the phase (done, or
`<stage>/failed` with the reason — never a credential) and is a
published contract for the later management units. A completed boot
skips itself (the first choice — local or the external mode whose
`WORKSTATION_AIHUB_SERVER`/`KEY`/`PROJECT` inputs ride the container
environment — is made exactly once); an interrupted boot resumes
without duplicating the user (the same-named key is revoked and
reissued), with the in-progress record — not the environment — as
the authority for the choice (owner ruling of 2026-11-20 on review
r1#1: environment inputs that disagree with the record refuse the
start, and an external record's key input must be set again); done
without the default Cell, or a Cell with no record, is an
inconsistency the container refuses to start on. The smoke gains
`first-boot`；`first-boot --external` 的计数桩在首启和重启全过程中只允许
`POST /api/v1/machines/heartbeat`，创建用户、key、项目以及任何其他请求均令
验收失败并点名方法与路径。No action on upgrade beyond taking the new image
and compose. The image has not shipped in a release, so no real
deployment exists to migrate; a dev host's leftover volumes are the
only pre-#176 state, and one honest leftover comes with them: such a
volume carries the daemon's recorded Cell identity against
`http://localhost:8420` (the bare config default of that era), and the
first boot's default Cell names `http://127.0.0.1:8420` — another
identity domain, so the daemon refuses to start beside it (exit 78,
its own message naming both). Recovery is the daemon's own rule:
reset the old dev volume (the machine is disposable) or keep the old
Cell under its recorded identity and let the first boot be skipped.
## v0.2.4, 容器内组件更新（polyforge#190）

工作站镜像内可通过 Pi Web 的「容器组件更新」卡片或 `pf components`
升级 pf（含 daemon 与 AIHub）、车道与 skill、Pi Web。harness 仍使用原有
钉住版本，待 #86 提供版本清单；node、python、git、Podman、pf supervise
和底座二进制只能换镜像升级。宿主机的 tools/install.sh 与自更新卡片不变。

升级从当前 manifest 的 channelRepo 下载 GitHub Release（公开渠道匿名访问），
核对 SHA256SUMS 后组装完整 releases/<ver>，current 切换是提交点，previous
保存旧版本。取资产或 staging 失败不会切换 current。upgrade-status.json
保存在组件卷上，记录阶段、成功或失败、目标版本及原因，页面断线后自动重连读取。
编排 CLI 独立于 Pi Web 会话运行。`--seed-dir` 可指定已校验的本地完整种子。

排空期间新作业收到 DAEMON-409；现有作业完成后自动继续。取消会重启 daemon
清除排空；`--force` 允许直接切换。daemon 通过 Host 级 POST /ops/restart
触发退出码 75，supervise 立即重新解析 current 启动，不停止容器；0 和 78
仍结束 supervise。重启标志只在内存存在，不会在新 daemon 上重复触发。

回到上一版交换 current 与 previous 并重启组件；目标 manifest schema 不可读、
平台或渠道不同、最低底座版本不满足时拒绝，保留软链与运行组件并显示原因。
回退在数据层同样受机械判定（owner 2026-11-21 裁定）：manifest 新增
dataLayout 字段，由构建时的 seedtool 与组装器从本构建读取的 cellcfg 布局
版本钉入；回退时与数据目录的 layout-version 比对，previous 声明的布局与
卷上实际不一致即拒绝并提示两边的布局名、什么都不改。早于该字段的版本
不声明、也不被机械判定：回退到它们前先备份并遵循对应版本的迁移说明。
manifest schema 不是数据库兼容性的证明。组件卷首启与 compose 接线由
84-components-C 提供。

## v0.2.4, 工作站发版镜像（polyforge#86）

发版现在在 AIHub 镜像之外同时构建并推送本地运行（工作站）镜像
`ghcr.io/silgrid/polyforge-workstation:<tag>`：buildx 一次构建 linux/amd64 与
linux/arm64 双架构，构建在占版本之前（进 buildx 缓存——占版本之前不发布任
何东西），推送在占版本之后；index digest 作为新资产 `workstation-image.digest`
发布，进 SHA256SUMS 与 release-manifest.json。`release.sh --verify` 核对 index
digest 与两个平台，并对公开渠道用空 `DOCKER_CONFIG` 做一次匿名读取。全新发
版遇到任一镜像标签已存在即在占版本之前拒绝；续发按镜像各自保留已在
registry 的、只补缺的；预检在占版本之前检查 buildx 与 arm64 binfmt。内部
`-gmi` 线必须显式设置 `RELEASE_WORKSTATION_IMAGE`（未设即拒绝），把
`vX.Y.Z-gmi.N` 推到指定仓库。镜像自带宿主侧文件（compose.yaml、seccomp 及
其 SHA、Caddyfile、smoke.sh，位于镜像内 /opt/polyforge/host-files），一行
`docker run --rm --entrypoint tar <镜像>:<版本> -C /opt/polyforge/host-files -cf - . | tar -xf -`
导出——安装与升级只需镜像地址加版本号，不需要 gh；GHCR 首次推送会建私有
包，org owner 需一次性把公开包改成公开。
## v0.2.4, review-firstpass 阻断项明细与疑似误报率（polyforge#242）

`tools/review-firstpass` 在 `--events` 下新增阻断项段落：遍历 capsule 的
`artifacts/review.md` git 版本链（没有可读历史时回退到 handoff 的盖章
review 节，两者不叠加），逐条提取阻断项，按 `r<n>#<k>` 关联后续轮次和
owner 的 asks.jsonl 裁定，给出结局（修复后通过、反驳成立、owner 改判、
撤回原因不明、无法判定）、按类别与按模型的疑似误报率，以及无法判定按
原因计数和无法解析的 FAIL 版本数。stdout 只打印汇总与无法判定的计数；
同时给 `--csv` 时另写 `<csv>.blocking.csv`，既有 CSV 不加列。这是离线
只读工具，不需要迁移动作。

## v0.2.4, build 交 done 前的机械事实闸（polyforge#241）

develop 的 build 新增 `facts_proof` 车道键：交 done 前跑 `facts.py handoff`
（每改动仓库一次，写 `artifacts/build/handoff-facts/<repo>.json`），把
`build --replay`、`plan-conformance`、`carries`、`analysis` 与
`test_weakened` 的确定标记（新增 skip、改 `carries:` 头）汇总成一份
`pf-step-result/1`；任一确定项命中即拒收 done 并逐项返还（含计划 write set
未声明的已有测试文件），判不定的子项记 `not_judged`（`carries` 的 exit 2
仍拒收）。review 重算同一份事实：交接闸已覆盖的机械项单独不构成阻断，命中
只记 non-blocking 并注明「交接闸本应拦下」；闸被绕过或伪造则升级为
blocking `guarantee`。

## v0.2.4, 低星级问题卡的自动按推荐继续（polyforge#239）

owner 2026-11-23 授权：步骤问题卡（`pf step ask` 的四列表）里每一行的
`重点关注程度` 都是 ★ 或 ★★ 时，若 T0（该 dispatch 首次进入
`awaiting_owner` 的持久时刻）+ 超时（默认 30 分钟）到期仍无 owner 回复，
daemon 以保留身份 `daemon:auto-recommendation` 追加一条 reply，逐行采纳
「推荐选项」，并写明实际等待时长与授权日期。自动回复不是 owner 授权：
`--per-owner`、waive/rewind/强制 fail、attrs 与免计数都不认它；决策流出现
固定条目「已自动按推荐继续」。任一行 ≥ ★★★、星级缺失或不可解析、不是
唯一一张非 fenced 严格四列表、没有可信 T0、该步骤是 gate（review、
owner-review、人工 merge、gate FAIL 等）、该步骤声明 `protected_stop`、
车道无法验证（daemon 从 `workflows/` 枚举已发布车道），或工单带
`confirm_plan: true`（宽松识别）时，一律继续等人。重启保留原 T0，并从
reply 补齐缺失的 `auto_answered` 事件；关闭开关或改超时后下一次判断即时生效。

两个 Cell 级 live 配置键（`[daemon]`，经 `pf config set` 写入；unset 即默认）：

- `ask_auto_reply_enabled`：unquoted `true` / `false`，默认 `true`。
- `ask_auto_reply_timeout`：quoted Go duration，> 0，默认 `30m`。

升级动作：无。取新的 pf 即生效；已有等待若没有本版本写入的 `awaiting`
记录，不会自动回复（保守边界）。`workflows/_shared/batch_questions.md` 与
`skills/output-format/SKILL.md` 已改写为「星级会被机械读取、如实打星；
取消 / 放弃类问题必须 ≥ ★★★」。
## v0.2.4, the landing lock's lease base: AIHub tables, signed lease routes and the daemon client (polyforge#247)

The v0.2.4 window also carries the generic lease base of polyforge#245's
first unit (245-lease): AIHub's `leases` / `lease_waiters` /
`repo_aliases` tables (the second half of
`deploy/sql/v0.2.4/upgrade.sql`), three signed machine routes —
`POST /api/v1/leases/{kind}/acquire|renew|release` and
`GET /api/v1/leases/requests/{rid}` — authorized by the machine's
operator, the ticket's project write and the ticket's current session,
the server clock's 300 s lease / 60 s waiter liveness / FIFO order, a
token stored only as its SHA-256 digest, and the daemon's private
request journal (request id / key / cycle, never the token). The landing
lock is the first kind; polyforge#246 reuses the same tables and routes
under another kind.

Upgrade the AIHub server first, as every window does: an old daemon
never calls the new routes and keeps working against the new server.
The probe answers apply for a database that already ran the old v0.2.4
(the split migration done, no lock schema), the upgrade is idempotent,
and the rollback drops the lease tables beside the split restore. No
lane changes in this unit: the driver, `pf step lock-check` and the
landing-lock projection arrive in the next units.

## v0.2.4, the landing lock's lane interval and before-merge check (polyforge#248)

The second landing-lock unit adds the lane's declared
`landing_lock: {enter, exit}` interval (develop and epic declare
`sync..merge`): the driver takes AIHub's server landing lease of the
ticket's repositories at its target branch before the enter step first
dispatches, holds it across the interval (the daemon renews it), and
releases it when the interval ends, the workflow leaves it, or the owner
is asked; a lost lease and an ask of a non-gate step re-enter at the
declared enter step and charge no rewind, while a gate's ask
(verification's waiver, the human merge's person) resumes that gate in
place (owner ruling 2026-11-24, 1A). A repository origin the server cannot
normalize (a local path) pauses the lock for the owner's mapping; the
e2e fixtures declare a normalizable forge URL and rewrite it to their
local clone with git's `url.<base>.insteadOf`. The in-memory per-repository merge lock is gone:
micro's merge and integrate's revert take the same server lease for one
dispatch. `pf step lock-check --repo <claim repo name>` renews the lease
under the calling ticket and refuses on any failure, and `merge.py` /
`revert.py` run it before every real `gh pr merge`. Upgrade the AIHub
server first (the v0.2.4 lease tables and routes), then the daemon:
a daemon without the lease client refuses to open a declared interval,
and the old capsules drained before the daemon upgrade never take one.

## v0.3.0, group conversations: named groups beside direct messages (polyforge#288)

Team messages gain groups. A group is a named conversation its creator
creates with its first members (`pf msg group create --name <name>
--member <user> …`, `POST /api/v1/conversations`); only the creator
adds more (`pf msg group add <id> --member <user> …`, `POST
/api/v1/conversations/{id}/members`), any member may leave (`pf msg
group leave <id>`, `POST /api/v1/conversations/{id}/leave`, which
deletes the leaver's member row), a member sends to it by id (`pf msg
send --conversation <id>`, `conversation_id` in the `POST
/api/v1/messages` body), and only its creator deletes it — its
messages, member rows and row, for good (`pf msg group delete <id>`,
`DELETE /api/v1/conversations/{id}`). A member added later starts with
both cursors at the group's newest message (no unread backlog, no
delivery replay) and still reads the whole history. Only members read
and write a group: a non-member, an admin included, is `AUTH-403` on
every face (add and leave too) and an admin's conversation list leaves
the group out; an unknown conversation is `CORE-404`. A group name is
one line of at most 128 bytes and a group holds at most 64 members.
Direct conversations are unchanged: the same rows, the same `pf msg
send --to`, the same wire fields, still readable by an admin — a
conversation row only adds `name` and `created_by`, on a group.

The v0.3.0 window rebuilds AIHub's `conversations` table into the
shape that admits the group kind (`deploy/sql/v0.3.0`, applied by
`.polyforge/deploy.sh` inside the switch window as one transaction,
run-once by its probe — `0` once the table carries `name` and
`created_by`). Every direct row is copied unchanged; member rows,
cursors and messages are not touched:

```sql
-- deploy/sql/v0.3.0/upgrade.sql — group conversations (polyforge#288).
CREATE TABLE conversations_v030 (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL DEFAULT 'direct' CHECK (kind IN ('direct','group')),
  direct_key TEXT UNIQUE,
  name       TEXT,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  CHECK ((kind = 'direct' AND direct_key IS NOT NULL AND name IS NULL AND created_by IS NULL)
      OR (kind = 'group' AND direct_key IS NULL AND name IS NOT NULL AND created_by IS NOT NULL))
);
INSERT INTO conversations_v030 (id, kind, direct_key, created_at)
  SELECT id, kind, direct_key, created_at FROM conversations;
DROP TABLE conversations;
ALTER TABLE conversations_v030 RENAME TO conversations;
```

The script needs a connection with `foreign_keys` OFF — the deploy
runner's (python's `sqlite3` default) and the `sqlite3` shell's
default; under `foreign_keys` ON the `DROP` refuses on the first member
row and the one transaction applies nothing. The automatic rollback of
the same window deletes the groups created in it — their messages,
member rows and rows — and rebuilds the direct-only table with every
direct row unchanged.

Upgrade order: to use groups, the AIHub server first, then `pf` — a
deploy that brings groups upgrades the AIHub before anyone runs a group
verb. An old `pf` keeps working against the new server (its direct
verbs and fields are unchanged, a group row only adds keys). A new
`pf` may ship before its AIHub (v0.3.0's `pf` does, while the AIHub
stays on v0.2.4): every direct verb works against the old server (`msg
send --to`, `list` with or without `--conversation`, `ack`, `show`),
and the group verbs fail explicitly with that server's refusal, exit 1,
nothing written — `group create` `HTTP-405`, `members` and `group
add|leave|delete` `HTTP-404`, `send --conversation` `CORE-400`
(`unknown field "conversation_id"`); `pf` has no fallback, and nothing
else in it (the daemon, its heartbeat, `pf watch`) depends on the new
routes. The AIHub's own upgrade must be deployed at the release tag
whose name is this directory's (`deploy/sql/v0.3.0`): `deploy.sh` runs
the dirs in (running, target], so a pre-release target such as
`v0.3.0-dev.N`, which sorts below `v0.3.0`, would skip it and start the
new server on the old table.

## v0.3.0, one workspace directory mapped by several Cells (polyforge#291)

One directory may now be a `[workspace."<path>"]` of several Cells, as
long as the projects each Cell maps there are disjoint: the invariant is
(physical directory, project) → one Cell, not directory → one Cell.
Capsules (`capsules/<project>-<seq>`), delivery branches and the yaml's
`steps.<project>` keys are named by project, so the Cells sharing a
directory never touch each other's capsules; the layout, the
`capsules/` paths and the locks are unchanged. The Cells of one
directory share its `.repo/<name>` clones, `scratch/`, notes file,
`.polyforge.yaml` and user lanes — a repository name used there must
be the same remote for every Cell.

What is still a conflict (the default Cell is the baseline, two named
Cells are both invalid, whatever the file order): one directory
(symlinks resolved) with a project both Cells map there — the reason
reads `workspace <dir> maps project(s) <p> in both Cells` — a
workspace strictly inside another Cell's, and one AIHub server. A
write of a Cell's mapping (`pf config set|unset` of a `[workspace]`
section in any Cell's file, `pf cell add --workspace`) that would add
such a workspace conflict with another Cell's file on disk is refused
DAEMON-409 before anything is written, and a reload of any Cell's file
whose mapping would conflict with what another Cell serves now (a hand
edit) is refused DAEMON-409 and applies nothing — a named Cell's add or
repair over such a mapping leaves it invalid, and a named Cell is judged
against the other Cells' files as well, the stricter refusing.

Resolution changes with it: the cwd step of `--profile` → `PF_PROFILE`
→ cwd → default takes every Cell whose workspace holds the cwd, and in
a directory several Cells map the project the command names picks the
Cell — `--project` (file create, recall, remember, queue, task spawn,
`pf profile --project`), a `<project>#<seq>` / `<project>-<seq>`
work item (submit, answer, pause, resume, wrap, cancel, file, watch
--once, override, params), a project-keyed `pf config` key. A command
naming no project there (a bare `wi_` id included) is refused
DAEMON-400, exit 1, naming every candidate Cell and its projects —
nothing is sent; the old "several matches fall to default" is gone.
`pf queue`, `pf msg contacts` and `pf task list` without a project list
every candidate Cell with a CELL column instead, `pf workflows --cwd`
and `pf config workspace --cwd` answer the union with each project's
Cell, and `pf init` writes the default memory_policy block into every
Cell file mapping the directory. The session-start request `pf ops
role interactive --if-unset` there asks every candidate Cell (the
Claude Code hook and the pi extension report a failed request instead
of swallowing it), and `pf ops end-session <project>#<seq>` picks the
work item's Cell like the other work-item verbs. A caller that runs pf by argv (a
workstation, a panel) passes `--profile` or a project, never the cwd
alone. GET /profiles index rows gain `projects`.

`.polyforge.yaml`: a `steps.<project>` / `tiers.<project>` key this
Cell does not map in the directory no longer refuses its claims
(DAEMON-414's "not mapped to this workspace" is gone) — it governs
nothing for it; `pf doctor` warns about a key no Cell maps there and
`pf config set` notes it. pf doctor judges a shared directory's
directory-level rows once, in the first Cell mapping it, and counts
only a Cell's own capsules there.

Upgrade: the CLI and the daemon are one binary — install it once and
restart the daemon, so no old `pf` resolves a shared directory to the
default Cell. No configuration or database migration; an existing
configuration keeps its meaning. Before downgrading to v0.2.4, split
every shared directory (an older pf marks such a named Cell invalid).

## v0.3.0, Claude steps use the operator's default Claude config (polyforge#292)

Claude Code steps — and the claude task and summarize dispatches — now
run on the operator's default Claude config dir, `~/.claude` of the
daemon's user: the same login and `settings.json` the operator's own
sessions use. The daemon no longer sets `CLAUDE_CONFIG_DIR` (an
inherited one is stripped), and `<harness-root>/cells/<profile>/claude-config`
is neither read nor written any more; a step's native session lands in
`~/.claude/projects/<capsule path>/`. The step's context stays clean —
the argv is unchanged (`--safe-mode`, `--setting-sources user`, the
AGENTS.md plugin off, the tool allowlist), so the operator's
`CLAUDE.md`, skills, plugins, hooks, MCP servers, custom commands and
agents, output styles and auto-memory stay out of a step. What of
`~/.claude/settings.json` does reach a step: its `env` block (over the
step's environment), `permissions` (a deny or ask rule refuses the
step's matching tool call), `sandbox`, `apiKeyHelper` and the like.

`pf doctor`'s claude row judges `~/.claude`: a credential in its `env`
block or an OAuth login there passes. It warns about an `env` block key
that gives one of the adapter's own switches another value or sets
`CLAUDE_CONFIG_DIR`, and about `sandbox.enabled`; it shows
`BASH_DEFAULT_TIMEOUT_MS` / `BASH_MAX_TIMEOUT_MS` as set/unset (the
operator's value still wins over the adapter's) and the `permissions`
deny/ask rule counts. The `cells` object's claude facts name `~/.claude`
(kind `operator`) for every Cell and gain `settings_permissions`.

A named Cell no longer has a Claude credential of its own:
`[model] source = "shared-default"` shares pi's credentials only, and
Pi Web's account page writes only the `env` block of `~/.claude/settings.json`
— its Cell targets and "reuse the interactive session's value" are gone
(a request naming `targets` or `useInteractive` is refused).

Upgrade:

1. Before restarting the daemon, give `~/.claude` of the daemon's user
   the steps' credential: `claude login`, or the `env` block of
   `~/.claude/settings.json` (Pi Web's account page, or by hand — e.g.
   the `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_BASE_URL` pair of
   `<harness-root>/cells/default/claude-config/settings.json`). Then
   run `pf doctor`.
2. Optional, while no claude step runs: copy
   `<harness-root>/cells/*/claude-config/projects/*` into
   `~/.claude/projects/`, so a step resumed after the upgrade finds its
   session. Without the copy a claude step that spans the upgrade starts
   a new conversation once, its previous transcript as a read-only
   reference.
3. Once claude steps run, delete the old `claude-config` dirs — keep
   them while a rollback to v0.2.4 is possible: v0.2.4 reads its claude
   credentials there.

## v0.3.0, project self-service: any human user creates a project, its maintainers manage the members (polyforge#286)

Project management moves from the admin alone to the project's own
maintainers. `POST /api/v1/projects` (`pf projects create --name N
[--description D]`) admits an admin and any human user's unscoped key,
and the creator becomes the project's maintainer in the same
transaction — an admin's new project too; a machine user's key and a
project-scoped key (neither an admin's) stay `AUTH-403`. A maintainer
of a project — or an admin — adds an existing user (`pf projects members
add`), changes a member's role (`pf projects members set-role`, a member
only) and removes one (`pf projects members remove`), all through the
existing `PATCH /api/v1/projects/{id}`; a patch that would leave a
project that has a maintainer with none (removing or demoting its last
one) is now `CORE-409` reason `LAST_MAINTAINER`, nothing written, for an
admin too. Every project answer's `members` rows gain `display_name`
and `user_type` and come ordered by display name (`pf projects members
list` prints them; any member reads them). Two routes are new, neither
reachable by a step agent: `GET /api/v1/me` (`pf whoami`, any key: `{id,
display_name, user_type, role, project_scope?}`) and `GET
/api/v1/users/search?q=` (`pf users search <text>`, an admin or a
human maintainer of an active project: human users by display-name
substring, `{items:[{id, display_name, user_type}], total}`, 20 per
page, no email). Creating
users stays with the admin (`pf users create`); hard delete stays admin
and CLI only; projects are not renamed.

No database migration and no configuration change: the creator is an
ordinary `project_members` row (role `maintainer`), and nothing records
who created a project. A project created before this change keeps its
members as they are — one with no maintainer is managed by an admin as
before, and the last-maintainer guard holds only once it has one.

Upgrade order: the AIHub server first, then `pf`. An old `pf` (v0.2.4,
v0.3.0-dev.N) keeps working against the new server: its requests and the
fields it reads are unchanged — the member rows only add keys, which an
old `--json` passes through and its human output ignores; a non-admin's
`projects create` now succeeds where it was refused, and removing or
demoting a project's last maintainer (`members add` with a lower role,
`members remove`, Pi Web's membership toggle) is now refused
`LAST_MAINTAINER`. A new `pf` before its AIHub: `whoami` fails `HTTP-404`,
`users search` `AUTH-403` (an admin's reads as the unknown user
`CORE-404`), a non-admin's `projects create` stays `AUTH-403`, `members
list` prints empty name and type columns, and the other verbs work as
before; `pf` has no fallback. A rollback to the previous AIHub needs no
SQL: the projects users created and their member rows are ordinary rows
the old server reads and writes, and only the new routes and the
last-maintainer guard go away with it.

## v0.3.0, a work-item list over a slow link: AIHub gzip, `pf queue --summary` and pages (polyforge#286)

A project's whole work-item list carried every ticket's body: polyforge's
292 work items were 5.3 MB of JSON, the AIHub answered in about 0.35 s,
and a host on a link under about 90 KB/s did not finish reading it within
the daemon's 60-second client timeout (`DAEMON-503 … context deadline
exceeded (Client.Timeout … while reading body)`). Three changes:

- **gzip.** Every `/api/v1/` answer of at least 1 KiB is gzip-compressed
  when the request's `Accept-Encoding` takes gzip, with `Vary:
  Accept-Encoding`. pf's AIHub client and the daemon's data-plane proxy
  ask for it through Go's default transport and decompress it, so the
  daemon hands the CLI plain JSON; an older pf (v0.2.4, v0.3.0-dev.N)
  gets the same compressed transfer with no change on its side. The
  machine inbox long-poll, an answer whose handler flushes, one that is
  neither JSON nor text, the git mount (`/git/`) and the web console
  (`/web/`) are never compressed. A client that sends no
  `Accept-Encoding` (curl without `--compressed`) gets the plain body as
  before.
- **`pf queue --summary`.** A new route, `GET /api/v1/work-items/summary`,
  answers the list `GET /api/v1/work-items` answers — the same filters,
  read gate, order and limit — each row without its body: `id`, `slug`,
  `seq`, `project`, `goal`, `status`, `priority`, `parent_id`,
  `bundle_name`, `created_at`, `updated_at`, `closed_at`, and when present
  `session_fingerprint`, `landing_lock` and `waiting_for`, plus
  `content_facts` `{acceptance, analysis, analysis_unconfirmed}` read off
  the omitted content, which keeps `pf queue`'s needs-interaction marks.
  `pf queue --summary` reads it (list mode only; refused with `--ready`);
  no step agent reaches it.
- **Pages.** Both list routes answer `{items, total, next_cursor}`,
  ordered `created_at DESC, id DESC` (the list's order, now with a
  tie-break); `next_cursor` is always present, `""` on the last page, and
  `?after=<next_cursor>` continues the walk — without a status, bundle or
  attr filter every work item that existed when it began listed once,
  whatever changes status meanwhile; with one, a work item that leaves or
  enters the filter mid-walk can be missed, never listed twice. `pf queue
  --project P --after <cursor>` reads the next page (with `--limit`,
  `--summary` and the filters; refused without `--project` or with
  `--ready`). `total` stays the page's row count, and a request without
  `after` answers the rows it answered before.

No database migration and no configuration change. Upgrade order: the
AIHub server first, then `pf`. A new `pf` before its AIHub: `pf queue
--summary` fails `CORE-404 queue --summary: this AIHub has no work-item
summary list …` — the old server reads `summary` as a work-item reference
— and never reads the full list instead, and `pf queue --after` fails
`queue --after: this AIHub does not page …` (the old answer carries no
`next_cursor`) instead of showing the first page again; every other verb,
`pf queue` without these flags included, works as before. An old `pf`
against the new AIHub sends no `after` and reads the list it always did,
plus the `next_cursor` key it ignores. A rollback to the previous AIHub
needs no SQL: only the compression, the summary route and the paging go
away.

## v0.3.0, an AIHub may have no workspace: unbound Cells (polyforge#286)

A Cell (one AIHub connection) may now have no `[workspace."<path>"]`
section — it is **unbound** — the owner's ruling of 2026-12-01, which
supersedes the review finding 9 ruling ("a write touching the mapping
must leave one"). An unbound Cell's data plane serves; its execution
plane is closed: nothing is claimed, submitted, resumed or spawned, and
`execution_disabled` reads `no workspace configured …` on `GET /status`,
`GET /profiles` and `pf cell list`. A Cell already started that way when
its file had no section; now it can also get there, and back, while the
daemon runs:

- **Unbinding.** `pf config unset '[workspace."<path>"]'` may remove a
  Cell's last section (it was refused `no [workspace] mapping is
  configured`), and the reload that follows closes the Cell's execution
  plane at once (it was refused "restart the Host"). The write and the
  reload are refused `DAEMON-409` naming the work, nothing applied, while
  the Cell holds work: a job record of any state (running, paused, waiting
  on a human, a blocked close the hub has not taken), a queued or claiming
  submit, a running one-off task. A blocked work item does not stop it —
  `pf resume` claims it afresh and clones its capsule into the workspace
  its project maps to then. The first section added opens the plane again
  at its reload, as before; a Cell closed for another reason (no `[model]
  source`) keeps that reason. The reload's `[workspace]` outcome carries a
  `detail` saying the plane closed or opened. `pf config validate --config
  <file>` accepts a file with no section.
- **A project taken in the same Cell.** A `pf config set` of a section that
  adds a project another section of the Cell maps is refused `project
  "<p>" is already mapped to workspace <dir> in this Cell` (it read
  `mapped under two workspaces (<a> and <b>)`), nothing written. Moving a
  project between two workspaces of one Cell is two writes — unmap it from
  the first, map it to the second.
- **Every Cell unbound.** A machine whose every Cell is unbound is legal
  too. The `workspace mapping` row of an unbound Cell reads `warn`
  `unbound: … its reads are served, it executes no work item` whatever the
  other Cells map (a machine with no mapping at all failed it), and
  `pf daemon ensure` starts the daemon (it was refused `no [workspace]
  mapping in any Cell`); it is refused only when no Cell has an AIHub
  connection — no `api_key` in cli.toml and no valid `cli-<profile>.toml`
  — or the config does not load. `tools/install.sh` runs it the same way:
  a fresh install, or one keeping a config with no mapping, now starts the
  daemon (it printed `SKIP: no [workspace] section in any Cell yet`), which
  serves reads until a mapping is added — the running daemon takes it
  without a restart.
- **`--project` on an unbound Cell.** `pf recall`, `pf remember` and `pf
  file create` send any `--project` on an unbound Cell (they refused it
  locally, `project "<p>" cannot be placed: no [workspace] mapping is
  configured`); AIHub decides membership and its refusal is shown as-is.
  Without `--project` they and `pf queue` refuse `<verb>: --project is
  required — this Cell is unbound (no [workspace] mapping is configured in
  <file>) …`, nothing sent. A bound Cell is unchanged: a project its
  mapping does not list is refused locally, naming the mapped ones.
- **The Host's turns.** A Cell whose execution plane is closed keeps its
  queue but takes no round-robin turn, so it never holds back another
  Cell's starts.

No AIHub change, no SQL, no configuration change. Upgrade `pf` (CLI and
daemon together). A rollback needs nothing: an older daemon loads an
unbound Cell with its execution plane closed, and an older `pf config set`
adding a section to an unbound file is accepted; only removing a Cell's
last section is refused again, an older `pf daemon ensure` again refuses
a machine with no mapping in any Cell (a daemon already running keeps
running), and an older `pf` again refuses `--project` on an unbound Cell.

## v0.3.0, the AIHub store's own tools: init identity flags, embedded migrations, snapshot and restore (polyforge#286)

The pieces a Polyforge host needs to run its own AIHub (P0 of the
built-in AIHub; nothing starts one yet). Every existing setup behaves as
before:

- **`pf aihub init` takes the identity.** `--email`, `--display-name`,
  `--role admin|writer`, `--project` (empty: no project) and `--key-name`;
  their defaults are the old fixed identity (`workstation@polyforge.local`,
  `workstation`, `writer`, project `workstation`, key
  `workstation-first-boot`). The user is found by its email on a re-run,
  never duplicated. The subcommand now also writes `<data-dir>/schema.json`
  (0600) when the store has none — the embedded schema versions from
  `v0.3.0` on whose probe answers 0 — and refuses a store whose
  `schema.json` does not match the binary. Its success line now reads
  `aihub init: created the user <id> (<role>) and the project <p>; …`.
  `pf first-boot` calls it in process with the same identity and writes no
  `schema.json`: the dist workstation's first boot and store are unchanged.
- **`pf aihub migrate --data-dir D [--check]`** applies the `deploy/sql`
  versions the binary embeds (from `v0.3.0` on) to a store with a
  `schema.json`, with `deploy.sh`'s semantics (probe first, one
  transaction with `foreign_keys` off, the probe 0 afterwards, a declared
  `expected_deltas` checked) and records each in `schema.json` ahead of
  its `upgrade.sql`, marked `"applying"` until it committed (a store a
  kill left marked lists that version pending until the next run's probe
  settles it, and a pf that does not embed the version refuses the store
  as newer; a failed run takes the version out again only when it cannot
  be in the store, else it stays marked); `--check` exits 3 when versions
  are pending. A store without `schema.json` is refused: a deployed AIHub
  keeps migrating in `deploy.sh`'s window. An earlier v0.3.0 dev build
  predates the mark: it reads a `v0.3.0` left marked as applied and starts
  on the store — only a v0.2 store that `pf aihub init` recorded can be
  left so — and this pf's next `pf aihub migrate` settles it.
- **`pf aihub snapshot --data-dir D --out S`** and **`pf aihub restore
  --data-dir D --from S --aside Q`**: a `VACUUM INTO` copy checked by
  `integrity_check` with its row counts in `S/manifest.json`, git objects
  hard-linked, published by renaming `S.partial`; a restore that keeps the
  current data dir aside at `Q` and re-enters cleanly after a crash.
- **The server's start gate** applies only to a store with a
  `schema.json`: `aihub-schema-newer` (a version the binary does not embed)
  or `aihub-schema-pending` (`pf aihub migrate` first). A deployed AIHub
  has no `schema.json` and starts exactly as before.

No SQL, no configuration change. Upgrade `pf` as usual (the aihub server
first, `.polyforge/release.sh` and `.polyforge/deploy.sh` unchanged). A
rollback needs nothing: an older pf ignores `schema.json` and has neither
the new flags nor the new subcommands.

## v0.3.0, the summary list's rows carry their child count (polyforge#286)

Each row of `GET /api/v1/work-items/summary` (`pf queue --summary`) now
carries `child_count`: how many work items name it their parent, of any
status (a detached child no longer counts; one query per page). AIHub
stores no work-item kind — a work item with children is an epic
(`docs/design/polyforge-vnext/v2-converge.md` §12, ruling 1) — so a list
such as the workstation's work-item page can show the type of each row
without reading every row's children. `pf queue --summary` without
`--project` keeps the key in its merged document; the full list and
`pf file show` are unchanged.

No SQL and no configuration change. Upgrade order: the AIHub server first,
then `pf` and the workstation. Against an AIHub that predates it a summary
row has no `child_count`; a reader then sees no children (the workstation
types a bundle-less parent as 登记 instead of epic) and nothing fails. An
older `pf` ignores the key. A rollback to the previous AIHub needs
nothing: the key goes away.

## v0.3.0, workflow steps resolve their tier through the Host catalog (polyforge#286)

The Host `cli.toml`'s `[step_tiers]` catalog (`pf config set
step_tiers.<tier> … --host`, or the Settings page that edits it) is now a
level of every step's model chain, not only the expansion of a per-ticket
`pf override --tier`: configured once on the machine, it serves every
workspace that configures no list of its own. Earlier entries win:

- a step naming `model_tier: T` — the work item's `pf override --models`,
  then its `pf override --tier`, then `pf submit --models`, then the
  workspace yaml's `steps.<project>.<step-id>.models`, then its
  `tiers.<project>.T.models`, then **the catalog's `T` row**, then the
  lane's `defaults.tiers.T` (a placeholder-only list is undeclared), then
  the chain below from the project default on;
- a step naming no tier — the same per-ticket layers, then
  `steps.<project>.<step-id>.models`, then the lane step's own
  `model_candidates`, then the workspace yaml's
  `steps.<project>.default.models`, then **the catalog's `default` row**,
  then the lane's `defaults.model_candidates`.

The daemon composes every dispatch from its live catalog snapshot: a
`pf config set step_tiers.…` (or a hand edit and `pf config reload`)
governs the next dispatch of every running work item, no restart.
Admission is unchanged — a pi candidate still needs the Cell's
`step-agent/models.json` (`DAEMON-400`); the catalog admits nothing.
`pf workflows --cwd <dir>` shows each step's chain through the catalog
(`from`: `step_tiers.<tier>`; a Host file that does not load is its
`reason`), `pf doctor`'s `workspace yaml` row resolves through it before
it warns about a placeholder (its rewrite now names
`step_tiers.default`), and its `step tiers catalog` row no longer lists
`default` as a tier no lane declares. The task lane (`pf task`, `pf msg
analyze` / `prompt`, the pre-submit analysis) takes the same default
tail: `steps.<project>.task.models`, else
`steps.<project>.default.models`, else the catalog's `default` row; its
refusal (`DAEMON-400`) names all three.

What changes on an existing machine: a step the workspace yaml leaves
without a list of its own now runs on the catalog's row where it ran on
the lane's list before. With the shipped lanes that list was a
placeholder no gateway serves, so such a step starts to run on a real
model; a task spawn that was refused for want of a task list and a
project default now runs on the catalog's `default` row (each of its
candidates must still report token usage); a user lane whose own `defaults.tiers` or
`defaults.model_candidates` name real models is outranked by a catalog
row of the same tier (or `default`). Check with `pf workflows --cwd
<workspace>`; to keep the lane's list, name it in the workspace yaml
(`tiers.<project>.<tier>.models` or `steps.<project>.default.models`) or
unset the catalog row.

No SQL, no configuration key, no AIHub change. Upgrade `pf` as usual. A
rollback needs nothing: an older `pf` expands the catalog only for
`pf override --tier`, so steps return to the yaml and lane lists and a
task spawn without a yaml list is refused again.

## v0.3.0, `pf first-boot` records the AIHub store's schema set (polyforge#286)

`pf first-boot`'s identity stage reaches `pf aihub init` in process, and
now records `<data-dir>/schema.json` (0600) like the subcommand does: on
the new store the first boot creates, every schema version the binary
embeds from `v0.3.0` on. The opt-out that kept the dist workstation's
first boot from recording is deleted together with the retired dist
workstation; `pf aihub init` itself behaves as before.

What changes on an existing machine: nothing. A store a first boot
already initialized is never initialized again (the first boot's done
phase), so it keeps having no `schema.json` and its server starts as
before. Only a first boot of a binary from this release on records one;
the server then applies its start gate to that store
(`aihub-schema-pending` until `pf aihub migrate` applied a newer
binary's versions).

No SQL, no configuration change. Upgrade `pf` as usual. A rollback needs
nothing: an older pf ignores `schema.json`.

## v0.3.0, the single-container workstation image is retired (polyforge#286)

The v0.2 workstation image (`ghcr.io/silgrid/polyforge-workstation`,
polyforge#84/#86) is retired by owner ruling. Its source tree,
`dist/workstation/` (Containerfile, compose file, seccomp profile,
entrypoint, seed assembly and the `smoke.sh` acceptance driver), is
removed from the repository, and `.polyforge/release.sh` no longer builds
or publishes it:

- a release carries five payload assets — the three `pf` binaries,
  `aihub-image.digest` and the Pi Web tarball — plus `SHA256SUMS` and
  `release-manifest.json`; `workstation-image.digest` is gone, and
  `release.sh --verify` checks exactly that set;
- the release no longer needs docker buildx or an arm64 builder (its
  preflight drops that check), the notes carry no "Workstation image"
  section, and `RELEASE_WORKSTATION_IMAGE` is no longer read (a suffixed
  line no longer has to set it).

What changes on an existing machine: nothing. A machine running a
published v0.2.x image keeps running from it, its host-side files still
export from that image, and [the workstation page](workstation.md) keeps
describing it. Do not move such a machine to the package's tags from
v0.3.0 on: they are a different product. `pf first-boot`, `pf supervise`
and `pf components` stay in `pf`.

No SQL, no configuration change, no AIHub change. Upgrade `pf` as usual;
a rollback needs nothing on a machine.

## v0.3.0, `pf aihub restore` never leaves the data dir open to a new empty store (polyforge#286)

`pf aihub restore` renames the data dir `D` aside and then `D.restore`
into its place; between the two renames `D` did not exist, and a server
or `pf aihub init` started on `D` in that moment (a `pf supervise
--with-aihub` relaunching a crash-looping hub, a hand-started `pf aihub`,
or any start after a restore was killed between the renames) created a
new empty store there — the restore's last rename then failed and the
host served an empty AIHub. Now:

- the two renames run under a swap lock (an exclusive `flock` on `D`'s
  parent directory, held for those few syscalls only), which every
  opener of the store also takes while it finds or creates `D`: an
  opener that comes during a restore waits, then finds the restored
  store locked;
- an opener that finds `D` gone with `D.restore` present (a restore
  killed between the renames) is refused `aihub-restore-interrupted` and
  creates nothing; the same `pf aihub restore` command finishes the
  restore.

What changes on an existing machine: nothing, unless a restore was
interrupted between its renames — the store is then refused instead of
being replaced by an empty one. No SQL, no configuration change. Upgrade
`pf` as usual; a rollback needs nothing (an older pf takes no swap lock).

## v0.3.0, `pf first-boot` removed (polyforge#286)

`pf first-boot` — the one-time initialization the retired single-container
workstation image's entrypoint ran before `pf supervise` — is no longer a
`pf` verb (owner ruling, 2026-12-02). Nothing in v0.3.0 calls it: the image
it served left the repository with `dist/workstation`, and a published
v0.2.x image runs its first boot with its own base pf
(`/usr/local/libexec/polyforge/pf`), never the components volume's. This
supersedes the closing line of the image-retirement section above:
`pf supervise` and `pf components` stay in `pf`, `pf first-boot` does not.

- `pf first-boot` and `pf help first-boot` answer as an unknown verb; its
  section in [the command reference](reference/commands.md) and the
  `first-boot` skill verb page are gone;
- `pf aihub init` is unchanged (its flags, defaults, the identity
  transaction, the `schema.json` record and the restore swap lock); it is
  now the only entry to the local initialization.

What changes on an existing machine: nothing. A machine running a published
v0.2.x image keeps booting with that image's own pf; a host never ran the
verb. No SQL, no configuration change, no AIHub change. Upgrade `pf` as
usual; a rollback needs nothing.

## v0.3.0, the upgrade drain lets a settled pause through (polyforge#286)

`pf ops drain --upgrade` (`POST /ops/drain`) no longer counts a work item
whose `pf pause` finished as work. An online upgrade can now go: pause the
running work items, upgrade, `pf resume` them — instead of waiting for
every one of them to end.

- A paused job is **settled** once its pause close finished: its
  `SessionEnd(paused)` reached aihub (or, after a daemon restart, the hub's
  verify confirmed the pause with `clean_pause` set), no close of the
  record (a wrap or fail after the pause) is pending or parked, and no
  resume has begun its attach. `GET /status` (`pf ops status --json`) marks
  such a job `pause_settled: true`; a paused job without it is still
  ending its pause, and the drain counts it as work.
- A Host whose only jobs are settled pauses answers idle; any other job,
  a queued or in-flight submit or a held task still answers `DAEMON-409`
  naming the busy Cells, exactly as before.
- The connection rotation's idle wait (`pending-drain`) is unchanged: it
  still waits for no job record of any state.

What changes on an existing machine: nothing to do. The marker is held in
memory only — no `state.json` field, no SQL, no configuration or AIHub
change; a restarted daemon re-derives it from the hub when it reconciles
each paused record. An older pf ignores the additive `pause_settled`
field; a rollback needs nothing.

A pause that reports its `session-end(paused)` failed is not settled
until the daemon restarts (its reconcile replays the pause; a repeated
`pf pause` changes nothing), so the drain keeps answering `DAEMON-409`
for it: restart the daemon (`pf ops shutdown`, then `pf daemon ensure`)
and drain again, or drain with `--force`.

## v0.3.0, the TS pf: the engine runs in the station, steps carry tokens, the cut verbs are gone (polyforge#286, dev.29)

dev.29 rewrites pf in TypeScript as an equivalent port and changes where it
runs. On-disk state, the socket's routes and JSON, the `DAEMON-*` error
codes, workflow contract 1 and the AIHub SQL are frozen at dev.28: a work
item paused on dev.28 continues on dev.29, and a rollback to dev.28 reads
what dev.29 wrote.

- **One resident process.** The execution engine — dev.28's `pf daemon` —
  runs inside the host's station, the workstation service process the
  launcher keeps alive beside the built-in AIHub and tailscaled. `pf daemon
  [ensure]`, `pf supervise`, `pf components`, the tmux restart loop, the
  exit-75 restart and `daemon.lock` are gone; nothing else starts or
  supervises the engine. The station listens on the same `daemon.sock`
  (`PF_DAEMON_SOCKET`), now mode 0600.
- **`pf` is the CLI only**: a single-file program the image's Node runs.
  `pf aihub …` is handed whole to the Go AIHub binary beside it in the
  Bundle (`station/aihub/aihub`), the same AIHub as dev.28.
- **Step and task identity is a token, not a process tree.** Every step
  dispatch gets `PF_STEP_TOKEN` (`pfst_…`), every task agent
  `PF_TASK_TOKEN` (`pftk_…`); `pf` sends it as `Authorization: Bearer`. A
  token lives in the station's memory only, ends with its dispatch, and a
  station restart ends them all (an orphaned agent's call is refused and
  the restart reconciliation re-dispatches, the crash semantics of
  dev.28). A request without a token is the user face; one whose token
  names no live dispatch is refused `DAEMON-403` and never falls back. The
  CLI's own refusals inside a step or task are unchanged.
- **Removed** (cut-list O1–O6, TS-SPLIT §9.1), each now an unknown command,
  subcommand or flag: `pf cell` and `pf profile` (Cells and their keys
  are managed in the workstation's settings); `pf config reload` (every
  write through `pf config set|unset` or the settings is applied by the
  station right after it lands), `pf config migrate`, `pf config
  workspace` (read a workspace's chains with `pf workflows --cwd`) and
  `--expect-state` (`--expect-hash` stays); `pf migrate cell-layout`;
  `pf ops role`, `pf ops shutdown`, `pf ops models`, `pf ops
  unclassified`; `pf task spawn` (a session runs an errand on its own
  sub-agents; `task list|show|cancel` stay for the analysis tasks); `pf msg
  analyze|prompt`; the decision feed — `pf watch decisions|dismiss` and
  its routes (`pf ops status` plus `pf watch <wi> --once` show what needs
  the owner); `pf watch --demand` and the summarize lane (the
  `[summarize]` table still loads, unused); the doctor rows prerequisites,
  daemon supervision, model health, retired env, daemon env, harness
  claude, harness diagram/concise guidance, claude statusline, pi package,
  install layout, v1 leftovers and retired chat state, with `--harness`,
  `--prune-chat-state`, `--fix-harness-prompts` and
  `--fix-install-layout`. `pf submit --adopt-capsule` stays.
- **The pi sub-agent startup check** (polyforge#227) is now the Pi
  extension self-check the workstation's sessions use: the installed pi,
  started with only the step agent's extensions under a private HOME, a
  clean environment, no session and offline, must load them and report
  their handshakes, under the same one 10-second budget. No fake provider
  is called and the `pi_flag` class is gone; the verdict is kept per pi
  installation and extension tree, a failed one until the station
  restarts, a timeout never.
- **Config writers** (`pf config` and the station) serialize on a lock
  directory beside the file — `<file>.wlock`, a workspace yaml's
  `.polyforge.wlock` — removed when the write ends, so no `cli.toml.lock`
  or `.polyforge.lock` file is left; the files' format is unchanged.
- **A host-installed pf is gone**: `tools/install.sh` (and its `--dev`
  channel) and the darwin builds have no dev.29 release, and a formal
  release publishes no `pf` binary any more (its assets are the AIHub
  image's digest and the Pi Web tarball). A machine running the
  host-installed Go pf keeps its dev.28 pf against the same AIHub, or
  moves to a host ([getting started](getting-started.md)): the export kit
  of the host's data-migration page reads the machine's pf data dir and
  its Cells' workspace bindings through the read-only `pf cell list` and
  `pf config list`, and carries one workspace's sessions, files and
  repositories; the Cells' API keys and the other `cli.toml` settings are
  entered again on the host.
- **The shared AIHub image runs `/aihub`**, the one binary `cmd/aihub`
  builds, instead of `/pf aihub`. `.polyforge/deploy.sh` reads both
  layouts, so a deploy and a rollback to a v0.2.x image are unchanged.

Before upgrading, on dev.28: the data dir must already be on the cell
layout (`layout-version` `cells-v1`; dev.28's `pf migrate cell-layout
--apply`) and no workspace `.polyforge.yaml` may still carry a root
`summarize:` or `memory_policy:` section (dev.28's `pf config migrate`) —
dev.29 carries neither migration and refuses both.

Upgrading a host from dev.28:

1. Pause each running work item (`pf pause <wi>`) — or run `pf ops drain
   --upgrade` and wait until it answers idle; a settled pause counts as
   idle (the section above).
2. Upgrade the host's Bundle through the launcher.
3. `pf resume <wi>` each paused work item: the dev.29 engine continues it
   from its capsule.

A forced drain (`--force`) interrupts the running dispatches; the dev.29
engine's restart reconciliation then treats them like a crash. Rolling
back to dev.28 needs no step of its own: no SQL changed, so the built-in
AIHub keeps its data, and dev.28 reads the state dev.29 wrote; a token
means nothing to dev.28 and none is on disk.

## v0.3.0, Pi Web leaves the repository (polyforge#286, dev.30)

dev.30 deletes `pi-web/`, the Pi Web package's tree. Nothing on a host or in
the AIHub changes: no SQL, no on-disk state, no route.

- **The formal release carries no Pi Web package.** `.polyforge/release.sh`
  publishes `aihub-image.digest`, `SHA256SUMS` and `release-manifest.json`
  (the manifest's ordering statement drops its Pi Web clause), no
  `silgrid-pi-web-<tag>.tgz`; `release.sh --verify` checks that set, so a
  release that still carries the tarball (every release before dev.30)
  fails its asset-set check — audit such a release with the release.sh of
  its own tag.
- **`deploy.sh --component pi-web` is gone**: it is an unknown component
  (exit 2); `aihub`, the default, is unchanged.
- **A machine that runs Pi Web keeps it.** The installed package and its
  service are not touched. A reinstall must name a release that still
  carries the tarball (`PIWEB_INSTALL_VERSION=v0.2.4` for
  `deploy-piweb.sh`): a release after dev.30 has none, so the script's
  latest-release path fails.
- **Gates.** CI, `make check` and the verification bar no longer run the
  Pi Web package's install, lint, type check, unit tests or browser suites
  (pf CI's `full-e2e` job is gone); the full gate's `go` group stays. The
  verification image drops the second Chromium build, so its gate id and
  caches start fresh.
- **An older checkout** keeps its ignored `pi-web/node_modules` and
  `.next` after it moves past dev.30; the root `.gitignore` ignores
  `/pi-web/`, and `rm -rf pi-web` removes them.

Rolling back to dev.29 needs no step of its own.

## v0.3.0, the failure-classification lists match plain text, not RE2 (polyforge#286, dev.30)

The `cli.toml` keys `[daemon] transient_error_patterns` and
`model_error_patterns` keep their names and shape, but each item is now
plain text: a failure text matches when it contains the item, compared
case-insensitively. A regular-expression character is an ordinary
character, so a value dev.29 read as an RE2 regex now matches only its
literal text — `\b402\b` finds the seven characters `\b402\b`, and
`(?i)over quota` needs the `(?i)` in the message. Rewrite such a value as
the text it should find (`402`, `over quota`). A value dev.29 refused (a
lone `(`, `[z-a]`) is accepted, and `(a*)*b` — which dev.29 let through
but could not load — is no longer an error. `pf config set` of a list
holding a regular-expression character writes it and prints one note.
No other on-disk format, no route and no SQL changed.

Rolling back to dev.29: dev.29 reads these lists as RE2 regexes again. A
value that is not valid RE2 (a lone `(` or `[`, a leading `*`) makes it
refuse the whole `[daemon]` table: `pf config get`, `pf config list` and
`pf config set` of any other key fail naming the key and the line, and the
station starts without its engine — its pages stay up and say why, but
Settings cannot repair it (it does not edit these keys, and its other
writes fail on the same table). Before going back, remove or rewrite such
values (`pf config unset transient_error_patterns`). Already back,
`pf config unset <key>` still works on dev.29, and the station starts its
engine at its next retry (30 s, doubling to 5 min). A value that is valid
RE2 loads on dev.29 and is matched as a regex again.

## v0.3.0, AIHub upkeep: a weekly full gc of every work-item repo and the snapshot retention (polyforge#286, dev.30)

An AIHub server now looks after its own disk ([the command
reference](reference/commands.md), "`pf aihub` upkeep"):

- **The bare repos.** The hourly janitor used to run `git gc --auto`,
  which never packs a single work item's small repo (its loose-object
  threshold is far above what one holds), so `git/` grew unpacked. Now
  every repo gets a full `git gc` at least once a week: each pass takes
  the repos whose last full gc is about a week old, or that never had
  one, oldest first and one at a time, at most the share that brings
  every repo round within the week (757 repos: five an hour). A gc past
  10 minutes is killed, logged and retried by a later pass; each gc logs
  the repo's size before and after. A repo's last full gc time is a new
  `pf-last-full-gc` file inside it.
- **The database snapshots.** After each `pf backup` has written its new
  `backups/aihub-<time>.db`, the server removes the older snapshots of
  that name shape beyond the newest three, the new one always kept. The
  count is the new server flag `--backup-keep` (default 3). Nothing is
  removed at start-up or after a failed snapshot, and no other file in
  `backups/` is touched.

What changes on an existing server:

- **The first `pf backup` after the upgrade removes the surplus older
  snapshots**: every `aihub-<time>.db` in `backups/` beyond the newest
  three, counting the one it has just written. Before that first backup,
  copy elsewhere any older snapshot that must be kept, or start the
  server with a larger `--backup-keep`.
- In the first week after the upgrade the janitor gives every repo its
  first full gc, a few per hour; the log carries one size line per repo
  and `git/` shrinks (a sample of 13 repos from a production server went
  from 766 MB to 451 MB).
- No SQL, no configuration change, no change to the HTTP face.

A rollback to dev.29 needs nothing: the older server ignores the
`pf-last-full-gc` files, its janitor goes back to `git gc --auto` and it
keeps every new snapshot again; snapshots already removed do not come
back.

## v0.3.0, a model that keeps failing temporarily is switched; a `stack=none` close runs its commands (polyforge#286, dev.30)

Two behaviour changes a running work item may meet after the upgrade
(owner rulings of 2026-12-05). No SQL, no config key and no on-disk shape
changes.

- **Three temporary failures in a row switch the model.** A step whose
  dispatch dies of a rate limit or an unavailable upstream still retries
  the same model after 1 s, then 2 s; the third such death in a row on one
  model now switches to the step's next candidate at once, in a new
  conversation whose prompt names the switch (`switch_model`,
  `candidate_switched` in the event log). The backoff starts over on the
  new model, and the last candidate keeps retrying, its backoff doubling to
  at most 3 min, as every transient did before. A one-shot task — the
  pre-submit analysis — follows the same rule: it no longer moves on at the
  first temporary failure, and on its last candidate it backs off until its
  wall budget ends; an analysis capped that way is re-queued once.
  Model-class failures and stuck verdicts still move on at once.
- **A repository pinning `stack=none` closes its build without asking.**
  Its conf declares no analyzer, so the conf's own commands are its whole
  selection: the develop build close runs and judges them like a light
  selection instead of recording `incomplete` and stopping at the owner.
  An unpinned repository with no analyzer still stops.

Rolling back to dev.29 needs no step of its own: dev.29 reads every state
dev.30 wrote, and a step dev.30 switched continues on its new model under
dev.29's rule (a transient failure retried on that model, never switched).

## v0.3.0, a `[summarize]` table is read as nothing (polyforge#286, dev.30)

The summarize lane went in dev.29; dev.30 also stops reading its
`cli.toml` table. A file that still carries `[summarize]` loads as before
— now whatever its rows say — and nothing uses it; `pf config set|unset
summarize.*` refuses the key as unknown and `pf config list` no longer
shows the three keys. Nothing rewrites your file.

Rolling back to dev.29: dev.29 validates the table and refuses a file
whose `[summarize]` rows it rejects (no `models`, an unprefixed candidate,
an `interval_sec` outside 10–3600, an unknown key). A table written by
dev.28 or dev.29 passes; if you edited one by hand since, fix or delete it
before the rollback.

## v0.3.0, `pf ops status` drops its model-health line (polyforge#286, dev.30)

No station has sent a model-health summary since dev.29, so `pf ops
status` printed `model health: no model-health summary from this daemon`
every time; the line is gone, and with it the `model_health` member of
the status contract and `model-health.json` from the Cell state items the
pre-Cell layout check looks for. A script that matched the line must stop
expecting it. Rolling back to dev.29 needs nothing.

## v0.3.0, `deploy.sh` drops `--component`; the release preflight no longer needs `tar` (polyforge#286, dev.30)

`.polyforge/deploy.sh` deploys the aihub service host and nothing else, so
its `--component` flag — whose one value left after Pi Web's removal was
the default, `aihub` — is gone. `--component aihub` (or
`--component=aihub`), with a version or with `--preflight`, is now an
unknown flag (exit 2), refused before any work: drop it from any script or
runbook that passes it (the release lane never did). The preflight's
verdict lines name no component any more: `deploy: preflight OK (target
<host>)` and `deploy: preflight FAILED (read-only check; …)`.

`.polyforge/release.sh`'s preflight no longer requires `tar`: nothing in a
release run has used it since the Pi Web tarball left the release. No
on-disk state, route or SQL changed.

Rolling back to dev.29 needs no step of its own: dev.29's `deploy.sh`
takes the same invocation without `--component`.

## v0.3.0, a dropped terminal is kept 30 minutes; the terminal on a phone (polyforge#286, dev.30)

Three changes to the host page's terminal. No route, no stream message, no
on-disk shape and no SQL changed.

- **「Shell」 is called 「终端」**: the top bar's tool, the panel and its
  close button (「关闭终端栏」), and the 设置 › 界面 › 终端 section
  (「终端面板」), as the phone design and the settings page call it. A
  script or test that finds them by name must use the new names.

- **A terminal no page holds is kept 30 minutes instead of 5** (owner
  ruling of 2026-12-04, the same on a desktop and a phone). When its page's
  stream drops (a network blip, a laptop or a phone asleep) or the page
  reloads, the host keeps the shell and its jobs running, with its newest
  1 MiB of output, for 30 minutes for a page to attach it again, and the
  page keeps trying for as long. A terminal past that is ended as before
  and its tab says 「终端已结束：主机已重启，或断开超过 30 分钟。」. A
  detached terminal still counts toward the host's 8, so a closed laptop's
  terminals hold their places longer: close the tab (×) to end one at once.
- **The terminal on a phone** (a phone app, or a touch screen up to 700 px
  wide): a key bar under it — Esc, Tab, sticky Ctrl and Alt, the arrows,
  `|` `~` `/` `-`, paste and the soft keyboard's toggle — and a status line;
  a long press opens its menu, which adds 「复制全部可见内容」; paste reads
  the clipboard through the phone app where the app offers it; A−/A+ in a
  44 px tab bar size this panel's text without saving it; a dropped stream
  shows 「已断开 · 30 分钟内重新连上可接着用」 with 「重新连接」. A word
  selected by a double tap no longer swallows the next word typed with an
  input method, and a selection survives the soft keyboard opening or
  closing. The phone apps show the terminal in the top bar, as a phone
  browser does. The desktop terminal is unchanged.

Rolling back to dev.29: its host keeps a detached terminal 5 minutes again
and its page stops trying after about 5; a terminal detached longer than
that when the rollback lands is gone. Nothing else needs a step.

## v0.3.0, YAML and JSON syntax errors read in new words; a few rare YAML forms read differently (polyforge#286, dev.30)

pf parses YAML (a lane's `workflow.yaml` and test scenarios, a skill's or
`workflow.md`'s frontmatter, `.polyforge.yaml`) with the npm `yaml` parser
and JSON with Node's own. What a file means is unchanged: keys, values and
their types are read as before (`0777`, `1_000`, a timestamp, `True`), and
so are anchors and the lines reports name. No on-disk shape, route, stream
message or SQL changed; what pf writes is byte for byte what dev.29 wrote.

- **Syntax errors read in new words.** A YAML file that does not parse is
  reported as `yaml: line N: <npm yaml's message>`, for example
  `yaml: line 2: Flow sequence in block collection must be sufficiently
  indented and end with a ]` where dev.29 said `yaml: line 1: did not find
  expected node content`; the line can differ too. A JSON body that does
  not parse is refused with `json: <Node's message>` (`json: Unexpected
  token …`) instead of `json: invalid character at offset N`. The codes
  (WFC-110, DAEMON-400, …) and the type errors (`yaml: unmarshal errors:
  …`) are unchanged; a script that matches a syntax error's text must
  follow the new words.
- **Read by dev.29, refused now**: an alias to an anchor of an earlier
  document; `\'` inside double quotes; a flow collection whose next line is
  not indented under its key; a `%` directive right after content, with no
  `...` before it; the verbatim tag `!<!>`; inside `{…}` or `[…]`, a tag
  directly followed by `,` `[` `]` `{` or `}` (dev.29 read those characters
  as part of the tag, so the structure was not the one it looks like);
  lines separated by a NEL (U+0085) alone. `pf config set` on a
  `.polyforge.yaml` whose flow-style entry holds one of these leaves that
  entry as written instead of expanding it. Rewrite such a file in plain
  form.
- **Refused by dev.29, read now**: `?` followed by a tab inside `[…]`;
  `{&a :- 1}`; a byte-order mark right after a block scalar's `|` in a
  later document. pf never writes these forms.
- A NEL (U+0085) inside a value is kept as a character; dev.29 folded it
  into a space.

Rolling back to dev.29 needs no step for anything pf wrote. A hand-written
YAML file in one of the three forms dev.30 reads and dev.29 refuses must be
rewritten before the rollback, or dev.29 refuses it (a lane with WFC-110,
`.polyforge.yaml` with its refusal).

## v0.3.0, the host page's AIHub dashboard replaces the AIHub page (polyforge#286, dev.30)

The host page's left rail gains 「AIHub」, a read-only dashboard of the
AIHub this host is bound to: 运行态势, 执行, 执行池 and 项目. An
administrator opens it on the operations view and anyone else on 只看我的;
the choice is remembered. Nothing on it writes.

- **Removed**: the 「aihub」 link at the bottom left and the separate page
  `/app/aihub`. The old address is not redirected: the host answers every
  `/app/*` path with the main page, so a bookmark of it opens the host page.
- **`/app/?work-item=<id>`** no longer opens the 工单 panel at that work
  item; the old page was the only thing that made such links.
- **The host's `client-state.json`** gains four keys (`dashboardAihub`,
  `dashboardTab`, `dashboardLens`, `dashboardPanel`) and no longer writes
  `aihubTheme`; a value already there is left in the file.

No route of the host service, no stream message and no SQL changed.

Rolling back to dev.29 needs no step of its own: dev.29 takes only the
client-state keys it knows, so it ignores the four new ones and still
finds `aihubTheme` where an earlier version left it.

## v0.3.0, a repeat `pf pause` finishes a pause aihub did not take; a project delete takes its comments (polyforge#286, dev.30)

A `pf pause` whose `session-end(paused)` failed stops the local run and
keeps the record paused, but aihub still shows the work item running; until
now only the next station restart sent the pause again. Running `pf pause
<id>` again now finishes it at once: the station checks the session at
aihub, sends the pause again while aihub says running, takes it as landed
when aihub already says paused with `clean_pause` (the first answer was
lost), and answers `DAEMON-503` with nothing changed while aihub cannot be
reached. Once settled, `pf ops drain --upgrade` counts that pause as idle,
so it no longer needs a restart or `--force`. A settled pause still answers
`already_paused`. A repeat pause of a pause still parked on its old run, or
of a paused work item whose wrap or cancel is still being retried, now gets
that close's `DAEMON-409` instead of `already_paused`.

`pf projects delete` of a project whose work items carry comments failed
with `CORE-500 … FOREIGN KEY constraint failed`; the delete now removes the
comments with their work items. Its refusals are unchanged.

Rolling back to dev.29 needs nothing: no file or table changed. A dev.29
station answers a repeat pause `already_paused` again and sends a pending
pause only at its next start; a dev.29 AIHub refuses the delete of a
project with comments again.

## v0.3.0, the rollback window to dev.28 closes (polyforge#286, dev.30)

dev.29 kept dev.28 readable: its sections above froze the AIHub SQL, the on-disk
shapes and workflow contract 1 at dev.28, so a host could go back to dev.28.
From dev.30 that promise moves up one release: every dev.30 section above says
what a rollback to dev.29 needs, and a rollback to dev.29 is the only one
supported. Nothing dev.30 writes is checked against dev.28.

A host that upgrades straight from dev.28 to dev.30 keeps dev.28 as its
previous release, so the launcher's fallback after a failed start and
`bundle.mjs revert` lead back to dev.28; that path is not tested. Such a host
that must keep a supported rollback upgrades to dev.29 first.

The page split of dev.30 (the main script loaded in parts) changes no route,
stored shape or SQL; rolling back needs nothing for it.

## v0.3.0, the shared AIHub deploys from the dev channel; a deploy deletes a backup only by name (polyforge#286, dev.30)

`.polyforge/release.sh --channel dev --version vX.Y.Z-dev.N --commit <sha>`
releases a development version of the shared AIHub: the same image, tag and
three assets as a formal release, the GitHub release marked a pre-release.
It runs from a clean release worktree detached at that commit, and the commit
must already be pushed. `--dry-run` runs every check and the build and
publishes nothing; a real run needs `--confirm <version>`. A formal release is
unchanged and never reads a dev tag.

`.polyforge/deploy.sh` deploys such a version like any release. A server still
running the hand-deployed v0.3.0-dev.25, which has no tag, is refused unless
`--running-image <image ID>` names the image it runs. A dev target also probes
the deploy/sql directory of its core release (`deploy/sql/v0.3.0` for
v0.3.0-dev.N): it is skipped when already applied.

A deploy keeps `BACKUP_KEEP` verified `aihub-backup-*` directories on each side
(default 3; `all` keeps every one). Pruning now needs your say: when a deploy
would delete any, the dry-run lists them with the exact `--confirm-prune`
flag, and a real deploy refuses before changing anything until that flag
names each one. An unattended deploy (the release workflow's deploy step)
needs `BACKUP_KEEP=all` in its deploy configuration, or it stops whenever a
prune is due. For a target from v0.3.0-dev.30 on, the plan also lists the
AIHub snapshots under `<data>/backups` that the next `pf backup` would
remove (the AIHub keeps its `--backup-keep`, default 3); the deploy itself
removes none.

Rolling back to dev.29 needs nothing: no stored shape or SQL changed. dev.29's
deploy.sh prunes without asking and knows neither new flag.

## v0.3.0, a just-removed AIHub can be added again; the v0.2 export reads the team AIHub; a submit and an unbind no longer cross (polyforge#286, dev.31)

设置 › AIHub › 连接 refused to add an AIHub under the name of one removed
a moment ago (still listed as removed) with 409 `此 AIHub 名称或地址已在注册表中。`;
it is added again now, and pf restores the Cell over its kept state
directory (which pf still refuses when that directory belongs to another
AIHub). A listed name, or an address a listed Cell serves, is refused as
before.

The v0.2 export (`export-v02.mjs` 1.1.1) asked pf for `queue --limit
1000`, which pf v0.2.4 and v0.3 both refuse, so every external-mode
package said `hubQueried: false` and listed only the work items the old
daemon still held. It asks for 200 now and lists the team AIHub's running,
paused and blocked work items this machine worked on. A project's list
that comes back at 200 rows may hold more: the package then says
`hubQueried: false` and stderr names the list, and the import asks the
team AIHub itself, as it always did for such a package. A package from
1.1.0 imports as before.

The host service lets at most 128 pf calls wait for a slot: one more is
refused at once with 429 `主机正忙：已有 128 个 pf 调用在排队，请稍后重试。`.
A memory or team-message read, a team-message read mark or group change,
and a settings write whose page has gone leave pf's queue and never run,
as the work-item reads already did. Work-item lists asked while a Cell's
`pf ops status` read runs share that read; a read that ended is not reused.

Removing a Cell's last workspace is refused (`DAEMON-409`, naming `N
submit(s) being queued`) while a submit or automatic claim is writing its
queue entry, and a submit that passed its first check before the
execution plane closed is refused `DAEMON-409 execution is disabled on
this Cell: no workspace configured …` instead of waiting on a plane that
never takes it.

Rolling back to dev.30 needs nothing: no file, socket message or table
changed. A dev.30 service queues every pf call again and reads the jobs
anew for each list; a dev.30 station queues such a submit on the closed
plane again, where it waits until a workspace is mapped.

## v0.3.0, the AIHub keeps the fleet's live summary in memory and filters work-item lists by mine (polyforge#286, dev.31)

The AIHub accepts an optional `live` summary on the machine heartbeat (each
job the host runs: its step, round, harness, model, throttling and open
question, plus the host's slots) and answers every heartbeat with
`telemetry_version: 1`. It keeps the last summary of each machine in memory
only, marks it stale after 120 s and forgets it after the machines' stale
threshold (5 minutes by default); a restarted AIHub starts empty and the next
heartbeats refill it within a minute. `GET /api/v1/fleet/live` reads it,
filtered by the projects the caller may read: a global admin's unscoped key
also sees each machine's operator, slots and drain, every other key only the
machines running a work item it may read. The work-item lists take
`mine=reported|assigned|ran|any` and echo the value they applied as `mine`;
summary rows now carry `reporter`, `assignee`, `session_machine` and
`session_started_at`.

Nothing is stored and there is no `deploy/sql` change. A new AIHub with an
older host: the host sends no `live`, so its machine is missing from the live
view while its heartbeat works as before. An older AIHub with a new host: the
heartbeat answer carries no `telemetry_version`, so the host sends no `live`;
the older AIHub ignores `mine=` and answers no `mine`, and a client that
asked for `mine` refuses such an answer rather than show the unfiltered list.
Rolling back needs nothing: no data to migrate or undo.

## v0.3.0, the AIHub workflow registry: published workflows, project installs, a work item's lane pin (polyforge#286, dev.31)

AIHub now stores the workflows users publish. A published workflow has a
name unique across the AIHub (the lane name rule,
`^[a-z][a-z0-9-]{0,39}$`), the user who first published it, a scope —
global, or one project — and immutable versions v1, v2, …; each version keeps
the lane directory's files (the authoring layout only: `workflow.yaml`,
`README.md`, `steps|skills|fragments/<file>.md`, `tests/<file>.yaml`,
`scripts/<file>.py`; at most 200 files, 256 KiB a file, 1 MiB in all) and
their content hash. A project installs one version of a workflow, which
lets its new work items choose it; a work item records the lane it will
run as `lane_pin` (`{source, name, version, hash}`), written when it binds
its lane and frozen at its first claim, like `bundle_name` — but a blocked
work item's public pin may move to another version of its workflow (`pf
resume --lane-version`, in the hosts' section below). The built-in lanes
never enter AIHub: they ship with the host Bundle.

The scope is chosen at the first publish and belongs to the workflow, not
to a version. A global workflow is readable by every key. A project
workflow is readable only by that project's readers (its members, viewers
included, and a global admin; not a key scoped to another project) —
to anyone else it answers exactly as a name that does not exist — and it
installs in its own project only; publishing it installs it there. A
scope only widens: the original publisher can make a project workflow
global, never the reverse. A project hard delete takes the project's
project workflows with every version (they are installed and pinned in
that project only); a widened one stays, and the freed name can be
published again.

Who may do what: publishing a new name needs a human user whose key is
not scoped to a project — and, for a project workflow, the write right on
that project; only that first publisher adds versions or widens the
scope; deleting (a tombstone — the name is never reused, every version
stays readable, a work item pinned to it keeps running, a new work item
can no longer choose it) is the publisher's or a global admin's, and for
a project workflow also that project's maintainer's; installing,
upgrading and uninstalling are a project writer's. A step agent reaches none of it: a step process holds no AIHub
key and the station's `/aihub` proxy refuses a step or task agent. The
routes and their errors (existing codes only) are listed in
`docs/design/polyforge-vnext/reference.md` §4.1, from `/workflows` on.

The tables and the column ship as `deploy/sql/v0.3.1` (purely additive,
one transaction, run-once by its probe — `0` once the three tables,
`workflows.project_id` and `work_items.lane_pin` exist):

```sql
-- deploy/sql/v0.3.1/upgrade.sql — the AIHub workflow registry (polyforge#286 dev.31).
CREATE TABLE IF NOT EXISTS workflows (
  name              TEXT PRIMARY KEY,
  publisher_user_id TEXT NOT NULL REFERENCES users(id),
  derived_from      TEXT,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deleted')),
  project_id        TEXT REFERENCES projects(id),
  created_at        TEXT NOT NULL,
  deleted_at        TEXT,
  deleted_by        TEXT REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS workflow_versions (
  name           TEXT NOT NULL REFERENCES workflows(name),
  version        INTEGER NOT NULL CHECK (version >= 1),
  content_hash   TEXT NOT NULL,
  contract       INTEGER NOT NULL,
  built_against  TEXT NOT NULL DEFAULT '',
  manifest       TEXT NOT NULL,
  archive        BLOB NOT NULL,
  size           INTEGER NOT NULL,
  policy_summary TEXT,
  published_at   TEXT NOT NULL,
  PRIMARY KEY (name, version),
  UNIQUE (name, content_hash)
);
CREATE INDEX IF NOT EXISTS idx_workflow_versions_hash ON workflow_versions(content_hash);
CREATE TABLE IF NOT EXISTS workflow_installs (
  project_id   TEXT NOT NULL REFERENCES projects(id),
  name         TEXT NOT NULL,
  version      INTEGER NOT NULL,
  installed_by TEXT NOT NULL REFERENCES users(id),
  installed_at TEXT NOT NULL,
  PRIMARY KEY (project_id, name),
  FOREIGN KEY (name, version) REFERENCES workflow_versions(name, version)
);
ALTER TABLE work_items ADD COLUMN lane_pin TEXT;
```

The directory is named for the release that applies it to a shared
AIHub, v0.3.1, while this section belongs to the v0.3.0 batch.
`.polyforge/deploy.sh` runs it only at the v0.3.1 tag's deploy: a dev
target such as `v0.3.0-dev.31` probes only its core directory,
`deploy/sql/v0.3.0`. Until then a shared AIHub runs the new binary
without the registry: its start creates the three tables, empty (the
server's schema is `CREATE TABLE IF NOT EXISTS`), but never the column,
and on such a store every registry route answers the router's plain-text
404, as an older AIHub does — `pf` and the pages read that as "this
AIHub does not support public workflows (too old)". A work-item create
carrying `lane_pin` is accepted without it, a PATCH of `lane_pin` is
refused as an unpatchable field, and work items read without it. The
v0.3.1 window then adds the column; the tables it creates `IF NOT
EXISTS` are already there. A host's built-in AIHub takes the directory
at once, through `pf aihub migrate` in the Bundle runtime's transaction
(snapshot → migrate → start).

Rolling back:

- A shared AIHub whose v0.3.1 deploy fails after the switch runs the
  version's `rollback.sql` in the same window before the old image
  starts: the three tables and `work_items.lane_pin` are dropped, and
  with them whatever was published, installed or pinned in the failed
  window. A later downgrade across v0.3.1 is refused by `deploy.sh`.
- A shared AIHub that ran the dev.31 binary before v0.3.1 and goes back
  to a dev.30 binary keeps the three empty tables; dev.30 never names
  them, so nothing changes for it.
- A host's built-in AIHub going back to dev.30: the dev.30 `pf` does not
  embed v0.3.1, refuses the store as `aihub-schema-newer`, and the
  launcher restores the snapshot taken before the upgrade, moving the
  replaced store to `quarantine/<UTC>-before-<snapshot>`. The public
  workflows published, the installs made and the pins written after the
  upgrade leave the live store with it: they can only be recovered by
  hand from that quarantine directory.
- A dev.30 host reading a dev.31 AIHub ignores `lane_pin` on a work item
  (an unknown field); what it does with a work item pinned to a public
  workflow is in the section "hosts run a public workflow by the version a
  work item pins".

## v0.3.0, hosts report what they run to the AIHub; `pf fleet live` reads the whole fleet (polyforge#286, dev.31)

Once its AIHub answers the machine heartbeat with `telemetry_version: 1`,
each Cell's station adds a `live` summary to every heartbeat: its jobs as
`GET /status` shows them (state, step and round, harness, model and
effort, when the step's dispatch started, a rate-limit backoff as
`throttled`, the context percent, and a waiting question with a summary of
at most 200 characters), its slots and its drain. A heartbeat still goes
every 60 s; a change of a job's state, step or question now sends the next
one early, 5 s after the change and at least 5 s after the previous one,
so a Cell beats at most 130 times in 600 s. A summary the station cannot
read never holds the heartbeat back: the beat goes without it.

`pf fleet live [--project P] [--mine any|reported|assigned|ran] [--machine
M] [--json]` is a new read-only data-plane verb: the fleet's running jobs,
steps, models, waiting questions and (for an AIHub admin) every reporting
machine's slots, from `GET /api/v1/fleet/live`. `pf ops` still manages
this host. Against an AIHub without the view the verb fails naming it;
with `--mine`, an answer that does not echo it is refused. The routing
skill routes "what is running across the team" to it (`verbs/fleet.md`;
18 routing verbs).

The host page's AIHub dashboard reads the same view (at most once every
10 s, shared by its pages): 执行's running list is every running work item
at once with its step, harness and model, a waiting question and a
rate-limit backoff, filtered by step, harness, model and machine and
grouped over all of them; 运行态势 adds the slots in use (an admin's),
other machines' questions and the rate-limited jobs; 执行池 shows each
machine's slots and whether it takes work; a new 模型与 harness page
counts what each model runs now. A step is no longer read one work item
at a time for the list: a machine that sends no summary says so (「该机器
版本不上报」), and against an AIHub without the view those columns and
numbers read 「—」 with the reason. The detail's 「读取一次进度」 stays.

Every dispatch end — a hand-off, a failure, a cancellation, an ask the
owner holds — now writes one `dispatch_ended` event to the station's local
events log, with its step, outcome, cause, candidate, start, end and the
tokens of its transcripts. It stays on the host; nothing reports it. The
work-item page's step record lists it as 「本次派发结束」.

Rolling back to dev.30 needs nothing: no file format, socket message or
table changed. A dev.30 AIHub ignores the heartbeat's `live` field and
answers no `telemetry_version`, so a dev.31 host stops sending it at the
next beat; a dev.30 host never sends it, and the dev.31 AIHub leaves its
machine out of the live view. A dev.30 station reads an events log holding
`dispatch_ended` lines like any other event (an unknown kind is listed by
its name). A dev.30 pf has no `pf fleet`, and a dev.30 host page's
dashboard reads as it did in dev.30 (the step of this host's jobs only,
「读取一次进度」 for the rest, no live numbers).

## v0.3.0, an upgrade downloads only the changed components; the host's channel requests go through a proxy (polyforge#286, dev.31)

An upgrade no longer fetches all four component ZIPs: a component whose
signed tree a release already installed on the host has (the running one,
the previous one) is copied from that release directory once its tree is
recomputed and matches; only the changed components are downloaded. The
staged release is still checked against all four signed trees, so the
switch, its checks and its rollback are unchanged.

The host's channel requests read `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`
(and their lower-case forms, which win) from the container's environment,
by the rules of Node's own `proxyEnv`: an https origin through a CONNECT
tunnel, an http origin as a request to the proxy, a `NO_PROXY` match
directly. This covers `check` and the manifest and ZIPs of an upgrade, and,
once the host image carries dev.31's stage 0, the first boot of an empty
volume. A proxy URL Node cannot parse fails as `download-proxy-invalid`
(`channel-unavailable` for `check`); the URL and any user:pass in it never
reach a log or an error. The installers do not pass these variables
themselves.

Rolling back to dev.30 needs nothing: release directories and
`.release.json` keep their shape, so a dev.30 launcher reads a release
installed this way like any other; it downloads all four ZIPs again on its
next upgrade and ignores the proxy variables. A host image built before
dev.31 keeps its stage 0, which installs a first Bundle without the proxy.

## v0.3.0, a dev server inside the host opens at `/preview/<port>/` (polyforge#286, dev.31)

The host page previews what an agent builds. Nothing to do on upgrade: no
setting, no on-disk shape and no SQL changed, and the HTTPS front (Caddy),
对外访问 (`tailscale serve`) and the Mac app need no change, since the
preview rides the host's own address.

- **`/preview/<port>/…` on the host** forwards to a server listening on
  that TCP port inside the host, WebSocket (hot reload) included, after the
  host login. Refused: ports below 1024, the host's own services (30141,
  8420, the container engine's 47391, the station's own port and anything
  the station process listens on) and a listener of another user than the
  host service's. The path is
  forwarded with its prefix, so the dev server must serve under the base
  `/preview/<port>/` (Vite `--base /preview/<port>/`); one that cannot
  take a base does not load there. An upload through it is held to the
  host's 30 s request timeout; an answer or a WebSocket is not.
- **The page**: 「预览」 under the left rail's AIHub (in the drawer on a
  phone) lists the ports with their command and folder and opens one in a
  new tab; a reply's `/preview/<port>/` and a dev server's
  `http://localhost:<port>/preview/<port>/` are links to it. The Mac app
  opens a preview in a window of its own with the host's login. The
  Android app hands it to a Chrome custom tab, which asks for the host
  login once.
- **Interactive sessions** get a second session rule: serve a preview
  under `/preview/<port>/` and give that path as the link. Work-item steps
  do not get it.
- A test or script that lists the rail's links finds 「预览」 after AIHub.

Rolling back to dev.30: its host answers `/preview/` with 404 and its page
has no 「预览」; nothing else needs a step.

## v0.3.0, pf publishes, clones and installs workflows, each global or one project's (polyforge#286, dev.31)

`pf workflows` gains the AIHub workflow registry's subcommands. `publish
<lane-dir>` judges a lane the way a claiming host will and uploads it as a
workflow's next version. A new workflow names its scope: `--project <p>`
(only that project's members and AIHub admins see it, and it is installed
there with its first version) or `--global` (everyone on the AIHub sees it); its name is
unique across the AIHub either way. A new version takes `--base vN`, the
newest version it was reviewed against, and keeps the scope. `widen
<name>` makes a project workflow global (its publisher only; a scope never
narrows again). `clone <name>[@vN] --as <new-name> --out <dir>` writes a
built-in lane or a published version you can see as a new workflow of
yours and prints the publish that creates it (you add its scope); `install
<name>[@vN] --project <p>` makes a version choosable by the project's new
work items, upgrades it, and re-pins the project's unclaimed work items
unless `--no-repin` — a project workflow installs in its own project only;
`uninstall` and `delete` take an install or a workflow away. Clone and
install refuse access looser than the default unless `--yes`. The listing
reads AIHub only when asked: `--public` adds the workflows you can see,
each with its scope, `--project <p>` the project's installs with their
scope and newer versions; `show <name>@vN` reads a published version.
Without these the listing's output is unchanged. The routing skill's new
`workflow` verb routes these intents. The commands reference has the flags
and refusals.

On an AIHub that predates the registry — or one whose store lacks the
v0.3.1 schema — every registry subcommand is refused `HTTP-404: this AIHub
does not support public workflows (its version is too old)`, and the
listing's `--public`/`--project` put that sentence in `registry_reason`;
nothing else changes. Upgrade the AIHub first (server before client).

Rolling back to dev.30 needs nothing for pf: these subcommands write no
host file of their own. A clone is an ordinary lane directory, which dev.30
reads like any user lane under `.polyforge/workflows/`; a staging directory
an interrupted clone leaves (`_pf-clone-*`) is skipped by every lane set,
dev.30's included. A dev.30 pf has no registry subcommand and its routing
skill no `workflow` verb.

## v0.3.0, the Mac app downloads its host image from the channel; 「升级镜像」 works on the Mac (polyforge#286, dev.31)

The Mac app no longer carries the host image. Its package holds the local
host's start script, the Kiri runtime and `Resources/kiri/release.json` (the
release, and the lowest base level the app runs: 1). The arm64 image is a
channel artifact like the Linux one: `base/arm64/manifest-<v>.json` (signed,
kind `base`, platform `linux/arm64`) and its
`polyforge-base-<v>-arm64.tar.zst`, kept like `base/amd64` (the newest five,
the live one and the previous live one) and without a `latest` address.

The first start of the app downloads the channel's live arm64 base into
`~/Library/Application Support/polyforge-client/host-base/` by ranged
segments, checks its size and sha256 against the signed pointer and only then
runs it; a broken download resumes on 「重试」. That first start needs the
network (it always did: the image downloads the newest Bundle on an empty
volume); offline it stops at the launcher's second step, 「准备主机镜像」, and
says so. Later starts run the stored image without reading the channel. A
stored image below the app's lowest base level asks 「本机镜像需要升级」 before
the app downloads another one. Settings › 主机 › 此主机 on this Mac checks the
channel's arm64 base (`GET /api/host/image/check` reads `base/arm64` on a Mac
now, no longer the `mac-app` envelope's `baseLevel`) and, when it offers a new
image, 「升级镜像」 downloads it, stops the host and starts it on the new image;
an image that fails the health check gives way to the previous one, as an
image that came with a new app did.

Upgrading from dev.30: the first start of the dev.31 app downloads the
channel's arm64 base and starts the existing volumes on it on trial; sessions,
credentials, workspaces and the built-in AIHub stay. The `mac-app` envelope
still names `baseLevel`, `stage0` and `image` (now those of the arm64 base the
app pairs with), so a dev.30 host page on a Mac reads it as before.

Releasing: pf-channel on the distribution VM learns the `base/arm64` series.
Reinstall it with `tools/release/vm/provision.sh` before the first dev.31
release; preflight and publish-vm stop until the VM's copy matches the kit.

Rolling back to dev.30: install the dev.30 app; it carries its own image and
starts the volumes on it on trial as before (`host-image.json` keeps its
format), and ignores `host-base/`, which may be deleted. A dev.30 host page
reads the `mac-app` envelope's `baseLevel` again. A dev.30 pf-channel lists
the `base/arm64` files as unknown names and never prunes them.

## v0.3.0, a lane step declares what its tools may touch (`access`); dev.30 refuses a lane that does (polyforge#286, dev.31)

A step and a lane's `defaults` take a new optional key, `access`, with three
keys: `files` (`any`, the default; `workspace`; `read-only` — the task
repositories under `repos/` stay untouched, `artifacts/` stays writable),
`network` (`off`, the default; `open` offers the step its harness's web tools)
and `deny` (actions refused with a reason: `push`, `destructive`, `install` or
`cmd:<glob>`). Each key comes from the step's own map, else `defaults.access`;
a `deny` list replaces the lane's whole. `autonomy`, `confirm` and `enforce`
— a session's keys — are refused in a lane (`WFC-112`, the message saying how
to rewrite them), and so is any other key under `access`. The workflow
contract's "access keys" section says what each value does at a dispatch.

Nothing changes for a lane that does not declare it: the shipped lanes declare
none, the contract version stays 1 and nothing drains. What reads differently
around it: `pf workflows check` lists `access.network: open` among the
high-risk keys a person reviews before publishing; `pf workflows show` prints
a step's `access` (and `defaults.access`) where one is declared and nothing
otherwise; and the `WFC-111` of an unknown step or `defaults` key lists
`access` among the keys this pf takes. The host page's workflow editor shows a
step's access in the step table and the inspector; it is edited in
workflow.yaml like any other key.

Rolling back to dev.30 fails closed for a user lane that declares `access`:
dev.30 does not know the key, refuses the lane (`WFC-111`), and its work items
stay queued — a claim of a work item on a refused lane is refused. Delete the
key from the lane before going back. A work item a dev.31 host already claimed
on such a lane keeps the key in its capsule's lane snapshot; dev.30 parks it
blocked, kind `contract`, naming the key, and a resume parks it again —
upgrade again, or cancel it and file it anew.

## v0.3.0, a remote Linux host is HTTPS only, and an HTTP one moves to HTTPS on its next image upgrade; IPv6 host addresses (polyforge#286, dev.31)

`install-workstation.sh` refuses `--scheme http` unless the bind address is
loopback (127.0.0.0/8 or `::1`, where only that server reaches the host): a
host published on any other address is served over HTTPS only, by the Caddy
front in its own container with its internal CA. `--upgrade` of an earlier
HTTP install published on a non-loopback address moves it to HTTPS on the
same host and port (`http://h:8080` becomes `https://h:8080`, `http://h`
becomes `https://h:80`): it prints `Moving the host from <old origin> to <new
origin>: …`, Caddy takes the port, and the data and workspace directories,
sessions, the built-in AIHub, the host key and the login cookies stay; a new
image that goes back to the previous one (exit 10) stays on HTTPS too. An HTTP
install on a loopback bind stays HTTP. `--host` and `--bind` also take IPv6
literals (brackets optional); the origin writes them in brackets.

The Mac app follows on its own when it upgrades the image over SSH: it logs in
again, reads the front's CA, saves the new address with it and reopens the
host there. A host added by hand (no SSH target) and upgraded on the server:
its saved `http://` address now says the host moved to HTTPS; in the add
dialog, log in to the server under 新建 Docker 主机 and choose 直接连接 on the
listed host (no reinstall), and the saved entry moves to the new address with
its CA. The image row's manual command says this beforehand. A Mac app before
dev.31 does not follow: update it first, or remove the old entry and connect
over SSH under a new name. A browser has to trust the host's CA (see the host
README) or use Tailscale. The add dialog's new Docker host takes an IPv6
address and offers HTTP only for a loopback host.

Nothing is stored in an AIHub and there is no `deploy/sql` change. Rolling the
installer back to dev.30 keeps the host on HTTPS (its `--upgrade` reads the
saved https origin), and a dev.30 Mac app reads the moved entry as it is (an
https address with its CA): there is nothing to migrate or undo.

## v0.3.0, session permissions become authorization points with a new preset 防误操作; rolling back keeps them as strict or stricter (polyforge#286, dev.31)

A session's permission, and each harness's 新会话默认权限, is now an
authorization point — autonomy × files × network × confirm/deny actions ×
strength — chosen from five presets the host words for the session's
harness: 全部放行 (the default, unchanged: Claude still starts with
`--permission-mode bypassPermissions` and no rule), 按需确认, **防误操作**
(new: edits inside the project only, `git push` and destructive commands
asked first; on Claude through an inline `--settings` whose ask rules prompt
even under bypassPermissions), 项目内隔离 and 只读隔离 (the former 项目内授权
and 只读, still the isolated file tools). The chip shows the preset with its
strength tag (软约束 / 隔离); a point that is no preset shows 自定义. A preset
this host cannot start stays listed with the host's reason. The soft presets
bind the file and web tools and commands as written, not a script that runs
one: they prevent accidents, they are no security boundary.

- **Existing sessions and defaults read as the point they ran**: no profile
  as 全部放行, `confirm` on Claude as 按需确认, `confirm` on Pi as the isolated
  workspace asking before each write (shown as 自定义), `workspace` and
  `read-only` as 项目内隔离 and 只读隔离. Nothing needs re-choosing.
- **The routes changed shape**: `POST /api/sessions/:id/permissions` takes
  `{access: <point> | null}` instead of `{profile}`, and the answer is
  `{requested, active, presets, reason?}`; `POST /api/settings/session-defaults`
  takes `{harness, access}` for the new-session point. A script that posted
  `{profile}` gets 400. Both take the host login only, as before.
- **A Claude session confirms its point**: the mode echoed at launch, and an
  `init` frame that still lists a tool the point removed ends the session
  with 「Claude 未按下发的权限启动（…）。」.
- **On Pi, 按需确认 keeps bash and asks before each change and command**
  (dev.30's Pi 按需确认 had no shell), through a policy extension the soft
  presets load; 防误操作 asks before push and destructive commands the same
  way. When the policy extension fails to load the session refuses to
  start instead of running without it, and inside a sub-agent a call that
  needs a confirmation is blocked (nobody can answer it there).
- The v0.2 import's conversation starts on 按需确认 when the new-session
  default is a hard point (项目内隔离, 只读隔离, or Pi's old 按需确认), which
  has no shell for the import script; before, Pi's old 按需确认 stayed and the
  script could not run.

Rolling back to dev.30: `meta.json` and `session-defaults.json` keep the
point as `access` and, beside it, the `permissionProfile` dev.30 reads,
the same or stricter: any soft point but 全部放行 rolls back as 按需确认, so
防误操作 asks before every change there, and on Pi it becomes the isolated
profile, which refuses to start on a model it does not support and says
why (failing closed, never silently 全部放行); 项目内隔离 and 只读隔离 roll back
as themselves. dev.30 keeps the `access` key of a session it rewrites, but
rewrites `session-defaults.json` without it when a default changes there;
upgrading again then reads that default as its stricter profile. Upgrading
again takes a profile changed during the rollback over the point it sat
beside. The projection is written until
v0.3.0 ships.

## v0.3.0, a step's access takes effect at its dispatch: Claude rules, the pi guard, a prompt line and the header stamp (polyforge#286, dev.31)

A step whose lane declares `access` now runs under it. A Claude step gets
its rules in its own `--settings` — `files: read-only` refuses an edit
under the capsule's `repos/` (`artifacts/` stays writable), `files:
workspace` an edit outside the capsule, each denied command its
`Bash(<glob>)` rule — and, with `network: open`, `WebFetch` and
`WebSearch`; under the step's `dontAsk` Claude Code refuses such a call at
once. A pi step's guard refuses the same writes and commands, every
refusal starting `step access: blocked`; `network: open` changes nothing
on pi (it has no web tool and its shell reaches the network either way)
and is recorded as not enforced. The first part of the step's prompt
states the access, so a refused call is not retried, and a resumed
conversation whose access changed gets it restated. The dispatch's
spawn-journal line records it as `access`, and the hand-off section
header gains an Access row (授权 in Chinese) with the access in effect
and what the harness did not enforce. A step that declares no access —
every built-in lane's — runs exactly as before: the same arguments,
environment, prompt, journal line and header.

Rolling back to dev.30: a lane that declares `access` is refused, as the
section "a lane step declares what its tools may touch" says. dev.30 reads a spawn-journal line carrying `access`
with the key ignored, and the step agent directory keeps the guard's two
new files (`access.ts`, `match.ts`), which dev.30's guard does not load,
until a dev.31 station refreshes it again. Nothing to migrate or undo.

## v0.3.0, a container engine on the host: Kiri on demand, run as root through the image's engine gate (polyforge#286, dev.31)

Settings › 主机 › 开发环境 gains 容器引擎. Switched on, the host downloads
Kiri's Debian package (`kiri_0.3.0_<amd64|arm64>.deb` from Kiri's GitHub
release, pinned by size and sha256 in
`apps/workstation/service/container-engine-install.ts`; a download that
differs is refused), keeps four of its files — the engine, `kiri-init`,
the docker CLI and buildx — in `station/containers/bin/0.3.0/`, links
`~/.local/bin/docker` and `~/.docker/cli-plugins/docker-buildx` there
(only where nothing else is), and the Bundle launcher runs the engine as
its fifth component: crash restarts with backoff, a stop with every
Bundle switch and a start by the release that runs next, the switch kept
in `station/containers/engine.json`. Terminals and agents, work-item
steps included, then use `docker` and `docker buildx` against
`/var/run/docker.sock`. Switched off, the engine and its containers stop;
images, volumes and layers stay in `station/containers/` (root's, `0700`).

The engine runs as root, everything else in the host container as the
host user, so the host image now carries a root gate,
`/opt/polyforge/bootstrap/engine-gate.mjs`. `enter-station.sh` starts it,
before it drops root, only in a privileged container started as root with
`PF_STATION_USER` (`0:0` included). Its socket
`/run/polyforge/engine.sock` is the host user's (`0600`); it runs nothing
but `station/containers/bin/<version>/kiri daemon` with fixed arguments
and environment, one engine at a time. The engine therefore needs the
dev.31 host image and a privileged host container, and from this release
both host starts give it: `compose.linux.yaml` runs the station
`privileged: true` (entered as root with `PF_STATION_USER`, as before),
and the Mac app's `start.mjs` runs the local host with `--privileged
--user 0:0 --env PF_STATION_USER=1000:1000` — `node` itself, so
`enter-station.sh` rewrites nothing and the volume keeps node's files.
An installed Linux host becomes privileged when the installer recreates
its container: a reinstall, or `--upgrade` (Settings' 「升级镜像」
included); a Bundle update alone keeps the container as it was. A Mac
starts its local host privileged once the app is updated. When the
installer hands `station/` to another host user, `station/containers/home`
and `station/containers/lib` keep their owners (image layers carry their
own). On an older image the
setting says 「主机镜像太旧，没有运行容器引擎所需的组件…」; in a container
that is not privileged it says 「主机容器没有以特权方式启动…」; either way
the switch cannot be turned on and nothing else changes.

Privileged means the host container holds every kernel capability and
device: root in it, and the host user and its agents through the engine
socket, can control the machine that runs it (on a Mac, Kiri's VM). The
default bridge network (and `-p`) needs the kernel to load nftables'
masquerade module; on a server that disabled module loading
(`/proc/sys/kernel/modprobe` empty) only `--network host` and
`--network none` work, and buildx's `docker-container` builder takes
`--driver-opt network=host`.

The Mac app's 导出数据 leaves `station/containers/` out of the backup (the
engine, its switch, images, layers, containers and volumes): an import
starts with 容器引擎 off, and what a container kept in a volume is not in
the backup.

Rolling back to dev.30: a dev.30 Bundle on the new image leaves the gate
idle — its launcher has no `containers` command and never reads
`station/containers/` — so the engine does not run and its data stays on
the volume; back on dev.31 with the switch still on, the engine starts
again with it. A dev.31 Bundle on an image before dev.31 has no gate and
shows the image message above. Reinstalling with the dev.30 installer, or
starting the local host from a dev.30 Mac app, recreates the container
unprivileged: no gate, the engine unavailable, its data kept; the dev.30
installer, run by another host user, would hand `station/containers/` to
that user too, image layers included.

## v0.3.0, the built-in AIHub restores, deletes and purges from 设置, checks itself after an unclean stop and reissues a refused key (polyforge#286, dev.31)

设置 › AIHub › 连接 › 内置 AIHub ends in 危险操作: 从快照恢复… (a snapshot
to choose; the current data moves to `quarantine/<UTC>-before-<snapshot>`),
删除数据… (data, snapshots and the switch journals move to
`quarantine/<UTC>-deleted`; an empty store is initialized for the same
administrator; a hub that ran starts again, a stopped one stays stopped)
and 清空隔离区… (the entries listed when the dialog opened, deleted for
good). Delete and purge work only once the host's name is typed. The
launcher CLI gains `aihub delete` and `aihub purge <name>…`; `POST
/api/host/aihub` takes `{action:'restore', snapshot}`, `{action:'delete'}`
and `{action:'purge', names}` behind the host login (a step agent never
reaches them; the control socket stays same-UID, as for `upgrade`). The
quarantine line shows only for an entry newer than the one marked seen
(「知道了」, or the owner's own restore or delete), stored in the host's
`client-state.json` as `aihubQuarantineSeen`.

A restore pf refuses before it moves anything — a snapshot whose manifest
records a schema version this pf does not embed (`pf aihub restore` now
refuses it `aihub-schema-newer` before the data dir is touched; the
launcher says `aihub-snapshot-newer`), a broken snapshot, no room — leaves
the hub as it was and drops its journal; only a restore stopped half way
holds the hub (`aihub-restore-required`), as before. Two restores in the
same second no longer collide: the second aside is `<UTC>-2-before-…`.

The launcher writes `aihub/running.json` before it starts the hub and
removes it when the hub exits 0. A start that finds it (a kill -9, a
crash, a power loss) first runs the new `pf aihub check` (SQLite's
quick_check under the store's lock, at most 10 minutes): a damaged store
stays stopped with `aihub-integrity-failed` and the page offers the
restore; past 10 minutes the hub starts with the notice
`aihub-check-timeout`. Five seconds after each binding and every 10
minutes the launcher asks the station for `GET /api/v1/me` of the default
Cell; a typed 401 has `pf aihub init --user-id` reissue the same-named key
for the same administrator (at most 3 times a day, 10 minutes apart, never
while the Cell drains), after which the hub shows `aihub-key-rejected`.
`pf aihub init --user-id` creates the user with that id, or refuses
`aihub-identity-mismatch` with nothing written.

No `deploy/sql` version and no configuration key. A delete whose renames
cannot finish holds the hub at `aihub-delete-unfinished` (the next start
finishes it first, never starting on what is left); a restore or delete
that answered 202 leaves its aside in the next reads, so the page marks
the owner's own entry seen; a rollback killed after its restore no longer
restores twice; before READY the check is bounded by what stage 0's
1800 s READY cap leaves after one pf step (`aihub-check-timeout` when
nothing is left).

Rolling back to dev.30: dev.30 ignores `running.json`, `trash/` (its space
stays taken until dev.31 runs again) and `aihubQuarantineSeen`, and lists
the new quarantine entries as any other. After a dev.31 delete the store
is dev.31's schema (`deploy/sql/v0.3.1`), both before the delete (now in
quarantine) and after, and the upgrade snapshot went to
`quarantine/<UTC>-deleted/snapshots/` with the data: an online revert with
the hub running is refused `revert-no-snapshot` (nothing changes); one with
the hub stopped succeeds, and dev.30 then refuses to start the hub
(`aihub-schema-newer`). To go back with the data of the moment before the
upgrade, stop the hub on dev.31, revert, and on dev.30 move that snapshot
back into `aihub/snapshots/`, drop the key the delete issued from the
default Cell (`pf config unset api_key`: the snapshot does not know it),
restore it with `bundle.mjs aihub restore` and start the hub, which
reissues a key for the same administrator (`apps/workstation/README.md`,
内置 AIHub). A delete killed after its data moved and before the empty
store was initialized must be finished by dev.31 before a revert: dev.30
starts an enabled hub by itself, creates the administrator under a new id
(rewriting `state.json`), which the default Cell refuses
(`aihub-identity-failed`), and back on dev.31 the delete cannot finish
over the store dev.30 created (`aihub-delete-unfinished`) until it is
moved aside and `state.json`'s user id put back by hand. A key dev.31
reissued (after a 401, or a delete) is not in the snapshot a revert to
dev.30 restores: dev.30 then serves the built-in AIHub, but the hub
refuses the default Cell's key (`AUTH-401`) and dev.30 has no reissue;
going forward to dev.31 again reissues it at its first start, or on dev.30
`pf config unset api_key` and a stop and start of the hub do.

## v0.3.0, `pf queue --mine`; the dashboard's 只看我的 is filtered by the AIHub and counts the queue; a step past 60 minutes is marked (polyforge#286, dev.31)

`pf queue --mine any|reported|assigned|ran` lists only the work items of
the AIHub key's user: filed by them (`reported`), assigned to them
(`assigned`; a claim assigns the claiming machine's operator), in a session
on a machine they operate (`ran`), or any of these (`any`). It works with
`--project`, `--readable`, the merged mapping, `--status`, `--bundle`,
`--attr`, `--limit`, `--summary` and `--after`, and is refused with
`--ready`; the value is required. The AIHub filters and echoes the value;
against an AIHub before dev.31, which ignores the parameter and answers
every work item, `pf queue --mine` fails with exit 1 (`queue --mine: this
AIHub does not filter the list by owner …`) instead of showing that list.
The shared AIHub is upgraded first, as in every release.

The host page's AIHub dashboard reads 只看我的 through that filter
(`--mine any`) instead of reading up to 200 whole work items per status
and filtering them on the host. 我的排队 is a real count now, 执行 lists
my queued work items too, and a work item running on a machine I operate
counts as mine even when someone else filed it. On an AIHub before dev.31,
只看我的 says 「此 AIHub 版本过旧，不支持「只看我的」……」 and lists
nothing; 运维视角 is unchanged.

In 执行, the 已运行 cell turns amber with 「本步已超过 60 分钟」 when the
current step's start is known — from the live summary its host reports
(this host's jobs too; see "hosts report what they run to the AIHub") —
and the step has run more than 60 minutes. The threshold is fixed, not a
setting.

No file, socket message or table changed. The host's dashboard routes keep
their parameters; `GET /api/dashboard/active` for paused, blocked or queued
work items no longer answers `capped`, and its `lens=mine` cursor is the
AIHub's now (the running list reads all at once with no cursor and answers
`capped` past 200: "hosts report what they run to the AIHub").

Rolling back to dev.30 needs nothing: dev.30's host filters 只看我的 on the
host again from up to 200 whole work items per status, and shows 「—」 with
「dev.31 起提供 · 摘要行不带提单人」 for my queue. A 只看我的 page past the
first that stays open across the rollback answers 「翻页位置无效，请刷新列表。」
once; 刷新 starts again at the first page. dev.30's pf knows no `--mine`
(`flag provided but not defined: -mine`).

## v0.3.0, hosts run a public workflow by the version a work item pins (polyforge#286, dev.31)

A project's lane set now has a third source: besides the built-in lanes
and the mapped workspace's user lanes, the public workflows the project
installed (`pf workflows install`). A name resolves built-in first, then
installed, then user: a public workflow named like a built-in lane of the
host's release is not selectable on that host, and a user lane named like
an installed one is shadowed by it (`pf doctor`'s `workflow lanes` row
warns, naming the user lane and the install).

The station writes a work item's `lane_pin` when it binds a lane — a
create or re-bind through its `/aihub` proxy (`pf file create --bundle`,
the page, `pf file edit --bundle`) and a step's `pf step hub file --lane`
— with the pin it resolves: the built-in lane, the project's installed
version and its content hash, or the user lane and its content hash. A
lane the station cannot resolve, or an AIHub without the registry, gets
no pin and is created as before; its first claim then sends the pin its
lane set resolves and AIHub keeps it on that first claim only.

Whichever host claims a work item runs the lane its pin names. A public
pin's version is taken from the host's lane cache, else fetched from AIHub
by its content hash with the Cell's credential (a step never reaches the
registry) and re-hashed before it is used — another hash refuses the
claim; an archive AIHub does not show that credential ends the claim
blocked with the reason. A host that cannot carry the pin refuses the
claim and the work item stays queued (`WFC-123`). A claim whose lane differs from the
capsule's snapshot (a host Bundle of another release, an edited user lane,
an explicit re-pin) — or, on a first claim of a user lane, from the content
the work item was bound to — records a `lane_changed` event in the
station's events log naming both content hashes, and on a re-claim also an
event section in `handoff.md`. A public version whose steps loosen an access key past
the built-in default ends the claim blocked, naming the keys, until the
host's operator confirms them; confirm, then `pf resume`.
`pf resume <id> --lane-version vN` moves a blocked work item's public pin
to version N (recorded as `lane_repinned`) before it resumes.

Two Host files are new under the data dir: `lanes/<hex>/<name>/`, the
read-only cache of the versions this host ran (bounded at 256 MiB, least
recently used first, never a version a local unfinished capsule pins; a
`lanes/.tmp-*` directory is a download a kill -9 cut short and goes at the
next start), and `lane-confirmations.json`, the host's confirmations. No
conf key changes.

Rolling back a host to dev.30 against a dev.31 AIHub: dev.30 never reads
`lanes/` or `lane-confirmations.json`, and ignores a work item's `lane_pin`
(an unknown field). It resolves a work item's lane by name in its own lane
set (built-in plus user lanes), so a work item on a public workflow is
`WFC-123` there and stays queued — it never runs a wrong lane, unless the
dev.30 host's workspace keeps a user lane of the same name, which then
runs as dev.30 always ran it. A capsule a dev.31 host already snapshotted
from a public workflow (its marker says `source: public`, which dev.30
does not read) continues across a dev.30 restart from that snapshot; a
re-claim on dev.30 stays queued. Work items on built-in lanes run as
before. No transition code.

## v0.3.0, the host page's 调试 panel (polyforge#286, dev.31)

The host page gains a read-only 调试 panel: on a desktop the top bar's 调试
icon (a bug) opens it under the bar; on a phone it is 设置 › 主机 › 调试. It
shows this page's connections to its host (its requests, its event stream,
and how many of HTTP/1.1's six connections per origin this browser's pages
hold on the host) and the host's session runtimes, as states, counts and
times, with one sentence per issue and 复制 JSON for a report. While it shows
and the page is visible it reads the new `GET /api/workstation/debug` every
2 s; the route reads the service's memory only, changes nothing and answers
the host login only (a step or task agent cannot reach it).

Nothing is stored: no file, table, client-state key or `deploy/sql` change.
Rolling back to dev.30 needs nothing: the panel goes with the page, and a
dev.31 page still open on a host rolled back reads 「主机返回 HTTP 404（主机版本不提供调试快照）」
until it is reloaded.

## v0.3.0, the host page's workflow editor publishes to AIHub; the page installs, clones and deletes public workflows (polyforge#286, dev.31)

The 工作流 page's editor now publishes a draft to an AIHub the workspace
maps, as the next version of a public workflow: the review says whether it
becomes a new workflow (v1) or "a new version vM, based on vN" — the
newest version on that AIHub, the optimistic lock — and shows the whole
diff against vN, the review list (every script in full, every high-risk
key) and any step access looser than the default; a version published
meanwhile sends the person back to a fresh review. When the workspace maps
several AIHubs the review asks which one. A new workflow is published to one
of the workspace's projects on that AIHub by default — only that project's
members and AIHub admins see it, and it is installed there in the same step — and globally
only when the person chooses so; its publisher may later widen a project
workflow to global (never back). An AIHub that predates the
registry is named on the page ("这个 AIHub 不支持公共工作流（版本过旧）")
and publishing and installing there are greyed out.

The editor no longer writes a workspace, and the host keeps no publish
history of its own: AIHub's versions are the history. A workspace's own
lanes (`.polyforge/workflows/<lane>/`, now listed as 本地) stay as they
are — kept by hand, run only by a host that maps the workspace — and the
page shows them read-only: it no longer edits or deletes them. 「复制为草稿」
copies one into a draft, under its own name too; publishing that draft is
how a local lane moves to AIHub. The page's other groups: 内置 (the host
Bundle's lanes; 「克隆」 starts a draft that records where it came from),
本项目已安装 (each mapped project's installs, with a newer version or its
author's delete marked), 公共目录 per AIHub, by scope (global, and each
project's; a public workflow's detail clones it, lets its publisher edit
its next version or widen it, installs it into a mapped project — a project
workflow into its own project only — and, for its publisher, an admin or a
project workflow's maintainer, the name typed, deletes it), and the deleted public workflows folded at the foot, every
version still readable and clonable. Cloning or installing a version
whose step access is looser than the default asks for a confirmation
first. Installing or upgrading shows the diff from the installed version
and, for an upgrade, 「同时改钉本项目尚未认领的工单」 (on by default; at
most the project's queued work items on that workflow, never one already
claimed); the toast says how many AIHub re-pinned. 设置 › AIHub › 项目
gains a 工作流 section on each project: its installs, 升级 and 卸载 (a
phone only reads, as on the 工作流 page). 建工单 offers the chosen
project's installs between the built-in and the local lanes; the hint that
a lane runs on this host only now shows for a local lane alone.

A local lane the dev.30 editor published — its last version in the host's
old history directory (`<state>/workflows/history/`) is a publish, not a
delete — is offered once at the top of the list: 「发布到 AIHub 并安装…」
reviews it like a publish and installs the new public workflow into the
chosen mapped projects; nothing moves by itself, the local lane stays, and
the offer goes once its name is on that AIHub. dev.31 only reads that
directory, for this offer; it writes nothing there.

A blocked work item pinned to a public version whose steps loosen access
keys this host has not confirmed (a claim of it here ends blocked before
anything runs) says so on its page, naming the version and the keys;
「确认并继续」 records them on this host (`<data-dir>/lane-confirmations.json`,
never in AIHub) and resumes the work item. Installing or cloning such a
version with its looser access confirmed — on the page, or `pf workflows
install|clone --yes` — records the same confirmation on the host it runs on.

Deleting a workflow-author session with 删除会话 now removes its system
prompt file under `<state>/workflows/author/` too (deleting its draft did
already).

Rolling back to dev.30 puts back dev.30's editor: it publishes into the
workspace's `.polyforge/workflows/<lane>/` and its history directory again,
and edits and deletes local lanes again. The history directory is as dev.30
left it — versions published to AIHub after the upgrade are not in it.
Drafts made under dev.31 stay readable: `draft.json` keeps every field
dev.30 reads (a draft that continues a public workflow is marked editing,
so dev.30 would publish it over a workspace lane of the same name, with its
diff shown first); the public versions and installs stay on the AIHub.

## v0.3.0, a step that asks inside the landing-lock interval gives the lock back at once (polyforge#286, dev.31)

A step inside its lane's `landing_lock` interval (develop's and epic's
sync … merge) that asks the owner (`pf step ask`) no longer keeps its
process resident for `ask_warm_window`: the process is ended once the
question stands, and the landing lock of the work item's repositories is
released while the owner decides, as for a step that holds declared
resources. Before, the lock stayed held for the whole warm window (default
15 minutes) and every other work item of the same repositories waited at
its sync step (`merge_lock_queued`) until the window ended; the common case
is the human-merge mode (`steps.<project>.merge.by: human`), whose merge
step asks the person. The owner's reply resumes the step's session in a new
dispatch, which takes the lock again first: a gate resumes in place, a
non-gate step re-enters at the interval's `enter` step, as before.

No file, socket message or table changed. Rolling back to dev.30 needs
nothing: dev.30's daemon keeps an asking step's process for the warm window
again, and the lock with it. No transition code.

## v0.3.0, a page over HTTP/1.1 says when this browser has too many host pages open (polyforge#286, dev.31)

Without the 调试 panel open, a host page loaded over plain HTTP/1.1 shows
one closable sentence on the connection bar's place, 「本浏览器已开 N 个主机页面，HTTP/1.1 下可能卡住，请关闭多余的标签页或窗口」,
when its event stream, as it opened, found five or more streams of the same
login on the host (one connection of the browser's six per origin left at
most). The host's first frame on `GET /api/stream` now carries that count:
`{type:'stream', id, mine}`. No request and no timer is added. Only the fifth
page opened (or reconnected) and later ones show it; over HTTP/2 (HTTPS
behind Caddy or tailscale serve) it never shows. Closed with ✕, it stays
closed until the page is reloaded.

Nothing is stored. Rolling back to dev.30 needs nothing: a dev.30 page reads
only the frame's `type` and `id`, and a dev.31 page on a dev.30 host gets no
count and shows no hint.

## v0.3.0, a key rotation the AIHub forces no longer waits on parked jobs (polyforge#286, dev.31)

A Cell's same-identity `api_key` rotation drained until the Cell held no
job record of any state. When the AIHub already refused the old key — the
built-in AIHub after 删除数据 or after the launcher reissued a refused key
— a job parked on the owner, paused or ending kept the Cell on the refused
key for good, and every AIHub call of that Cell answered `AUTH-401`.

Now a pending rotation also switches at once, whatever the Cell holds,
when `GET /api/v1/me` answers the effective key with the typed `AUTH-401`
and the pending key with 200. The station asks at the Cell's start, before
its records are reconciled, and while a rotation waits on held work at
most every 10 s; any other answer (no answer, a 5xx, another refusal, an
untyped 401) keeps the old wait, and a rotation whose old key still works
drains as before. No job held the key: the Cell's one AIHub client stamps
it on every request, so a parked job that resumes uses the new key.

The forced switch writes `reverify_held: true` into the Cell's
`effective-connection.json`. The runtime then verifies every held record
once against the AIHub: a work item it answers `CORE-404` for (its store
was replaced, as by a delete) is released — its process tree killed, its
capsule moved aside to `<capsule>.quarantined.<time>` with its bytes, the
record dropped, a `work_item_gone` event and a station log line naming the
work item; nothing is sent to the AIHub and nothing is retried. A match,
an outage or another refusal changes nothing. The mark is removed once the
check ran; a station killed before that finds it at its start and
reconciles a `CORE-404` record the same way. Without the mark a start that
meets `CORE-404` parks the record as before (`session_verify_outage`).

Nothing to do on an existing machine; no `deploy/sql` version, no
configuration key, no new route. Rolling back to dev.30: dev.30 reads
`effective-connection.json` with `reverify_held` and ignores the field (an
unmarked record keeps its exact bytes), drops it at its next write of the
record, and its rotation waits for safe-idle again. A record released here
is gone from `runtime-state.json`; its quarantined capsule is the same
`.quarantined.` move dev.30 makes itself.

## v0.3.0, with `command_path` unset, steps find the toolchains mise installed (polyforge#286, dev.31)

Since the engine moved into the host's station (dev.29), a host without
`[daemon] command_path` ran its steps, and the git and gh the station runs
for them, under the station process's own `PATH`, which leaves out mise's
shims. A toolchain installed with mise (设置 › 开发环境, or `mise use -g
go`) was not found: `pf doctor`'s `daemon command path` row reported `go`
missing from the step `PATH`, and the verification's scope engine fell back
to the full tier because its `go list` failed. With `command_path` unset,
every step, the station's in-process commands and `GET /status`'s
`step_path` now use the `PATH` the station hands its engine — mise's shims
directory first — and a step also inherits mise's directories
(`MISE_DATA_DIR`, `MISE_CONFIG_DIR`, `MISE_CACHE_DIR`, `MISE_STATE_DIR`)
and trusted workspace root (`MISE_TRUSTED_CONFIG_PATHS`), which a shim
needs to find its version; none of them is a credential. A set
`command_path` is unchanged.

Because the shims come first, a step whose command names a tool mise also
provides runs mise's version — `node` too, when mise has one. Set
`command_path` to keep a step off the shims.

`pf doctor`'s `daemon command path` row names a missing tool mise has
installed (`$MISE_DATA_DIR/installs/<tool>`, or its shim) as mise's, and
its fix is mise's shims directory first in `command_path` (`pf config set
command_path '<shims>:…'`), or, with the key set, removing it — no longer
a bare "set `command_path` to a PATH that holds them", which led to a
tool's own version directory being written into it. Such a directory
stops working at mise's next version; replace it with the shims directory,
or unset the key.

Rolling back to dev.30 needs nothing: nothing is stored. A dev.30 station
runs its steps under its own `PATH` again.

## v0.3.0, the Android app trusts a host on an IP address through the CA its pairing code names (polyforge#286, dev.31)

A Linux host published on an IP address serves HTTPS under Caddy's internal
CA, which no phone trusts; until now the Android app refused it ("主机的 HTTPS
证书无法验证"). Its 「添加手机」 code now carries the CA certificate's SHA-256
(`…/app/pair#v1.<ticket>.<pin>`) and the settings page shows the same
fingerprint under it. The app reads the CA from the new `GET
/api/devices/ca` (no login) before the ticket leaves the phone, keeps it only
when the hash matches, and from then on trusts, for that host alone and on top
of the system's roots, a certificate issued under it for the host's address.
App 设置 → 主机证书 lists such hosts and removes the trust. A ts.net address
(public certificates) and plain HTTP get the same code as before.

- **The host gets its CA from Caddy** on a listener inside the compose network
  (`Caddyfile.linux`, `:8079`, root certificate only) through
  `PF_STATION_HTTPS_CA_URL` (`compose.linux.yaml`). Both files are the
  installer's: a host installed before dev.31 needs one `--upgrade` with a
  dev.31 installer, until then its 「添加手机」 says the fingerprint is missing.
  A Bundle update alone does not rewrite them.
- **Phones paired before** keep working as they did; a direct-IP HTTPS host
  that was refused before needs one new scan.
- **Not covered**: a host with its own CA reached through the Android app's
  built-in Tailscale (a 100.x address; use the ts.net address or the phone's
  Tailscale app), a typed address (「手动填写」 has no fingerprint), the
  iPhone app (not shipped in this release), and phone browsers on an IP
  address (import the CA by hand, or use the ts.net address).

Rolling back to dev.30: its host answers `/api/devices/ca` with 401 and its
codes carry no fingerprint; its installer's `--upgrade` writes the Caddyfile
and compose file without the listener and the variable, which nothing then
reads. A dev.30 app ignores the `ca` field in `hosts.json` (it reads its
fields by name) and refuses such a host's certificate as before; a code with
a fingerprint is no pairing code to it. A downgraded app needs a reinstall
anyway (a lower version code).

## v0.3.0, a session's tab shows the sidebar's running, waiting and unread marks (polyforge#286, dev.31)

The host page's session tabs, in the desktop and the phone tab bar, now
show before their title the mark the session's sidebar row shows: a
spinner while it runs, amber while it waits for an answer, a green dot for
messages not seen yet. The tab on show never has the green dot, as its row
never does. Row and tab read one rule, by session id from the host's
session list (read every 5 seconds while the page is visible), so they
never disagree. A tab without a mark starts with its title, as before; a
marked tab's screen-reader description and tooltip add 运行中, 等待答复 or
有新消息.

On a phone only the selected pane counts as on show: a session open in
another pane now gets its green dot, where before it was marked seen while
hidden.

Rolling back to dev.30 needs nothing: nothing is stored or sent
differently. A dev.30 page shows the marks in the sidebar only.
## v0.3.0, the host image carries gcc, g++ and make: base image level 4 (polyforge#286, dev.31)

Base image B now installs `build-essential` (gcc and g++ 13, make, the C
library headers, dpkg-dev; without its recommends), so a project whose
checks or native modules compile C or C++ — a `doctor` that asks for gcc
and make, a pip package with a C extension, cgo, Rust's linker `cc` —
works in a host's terminal, its agents and its work-item steps. A change
of what B carries is a new level: B is level 4 (`PF_BASE_LEVEL`,
`tools/release/lib/common.sh` `BASE_LEVEL`), built once for both
architectures by this release and archived under `base/L4/`. B grows by
about 240 MiB on disk and 64 MiB compressed (amd64, measured: the apt
layer 131 → 378 MB, zstd -19 29 → 96 MB; arm64 about the same).

Hosts on an older image see 「有新镜像可用」 under Settings › 主机 › 此主机,
since the channel's level is higher than theirs; the image upgrade
(Linux: 「升级镜像」 or the installer's `--upgrade`; Mac: 「升级镜像」)
brings the compilers. Nothing requires it: Bundles keep `requires.base`
1 and the Mac app's minimum base level stays 1, so the dev.31 Bundle runs
on every image since dev.26. Settings › 开发环境's notes about a missing C
compiler (Python's pip builds, Go's cgo, Rust's linker) show only where
`/usr/bin/cc` is absent.

Rollback: an older image has no compilers again; nothing on the state
volume changes. A dev.30 Bundle runs on a level-4 image as on any other
(its `requires.base` is 1); its 开发环境 page still says the compiler is
missing.

## v0.3.0, the Android app's host list no longer says a reachable host is offline; 「⋯」 gains 刷新状态 (polyforge#286, dev.31)

The Android app's host list could show 「离线 · 连不上主机（网络错误）」 (or
「（超时）」) beside 「内置 Tailscale · 已连接」 for a ts.net host that opened
fine. The list probed each host once per trigger and kept the result; it
probed the moment the built-in Tailscale turned 已连接 — also when it starts
again after the app comes back from the background — when the path to the
host still needs a few seconds, and an older probe that failed late could
overwrite a newer success.

- A probe that gets no answer is tried again for up to 20 seconds while the
  row says 检查中…; only then does it say 离线 with the reason. An answer
  (online, a refusal, a host reconnecting, a certificate refused) shows at
  once, worded as before.
- The list looks again when it is shown, when the app comes back to it, when
  the built-in Tailscale's state changes, and 2 seconds after the phone's
  network changes while it is shown. 「⋯ › 刷新状态」 on a host looks at it
  now.
- 设置 → 关于 →「复制诊断」 records each attempt without an answer with its
  cause.

The host is unchanged: nothing to do on it. The app ships in the same APK as
this release's other Android changes. Rolling back to the dev.30 app brings
the old list back; nothing stored changes.

## v0.3.0, a phone terminal's 选择文字 copies any part of its text (polyforge#286, dev.31)

On a phone a finger cannot drag a terminal's selection: until now only a
double-tapped word (复制) or the rows on the screen (复制全部可见内容) could be
copied. The terminal's long-press menu now has 「选择文字」:

- It covers the terminal with its whole buffer as plain text — the
  scrollback and the screen, a long line the terminal wrapped joined again —
  in the terminal's font, size and colours, opened at its end.
- The text is selected the phone's own way: a long press brings the system's
  selection handles and its 复制 menu. 「复制所选」 copies the part selected,
  「复制全部」 all of it; the status line says 「已复制 N 行」.
- It is a snapshot (its bar says 「快照 · 不随终端更新」): what the terminal
  prints after it opened is not in it. 「关闭」 or the back gesture closes it.
  The soft keyboard goes down while it is open and comes back on closing
  only if it was up before.

The desktop is unchanged (a mouse drags a selection). Nothing to do on the
host; rolling back to dev.30 removes the menu item, nothing stored changes.

## v0.3.0, a terminal opened outside a session starts in the workspace root (polyforge#286, dev.31)

The terminal panel's first terminal, 「+」 and 「在工作空间根目录新建终端」 (the
item that said 「在主目录新建终端」) start a terminal in the host's workspace root
(`PF_STATION_WORKSPACE`, `/workspace` in the image), where every workspace
is, instead of HOME. `HOME` itself does not change: dotfiles, git and ssh
settings and the harnesses' configuration stay in
`/var/lib/polyforge/station/home`, and `cd` without an argument still goes
there. 「在会话目录新建终端」 is unchanged; the tab's tooltip names
「工作空间根目录」 for a terminal outside a session.

If the workspace root is missing or replaced, the terminal does not start:
the tab shows 「工作空间根目录不可用，终端未启动。」 with 「重新启动」, which tries
again once the root is back. Nothing to do on the host; rolling back to
dev.30 starts new terminals in HOME again.

## v0.3.0, the terminal takes a colour theme chosen in Settings (polyforge#286, dev.31)

Settings › 界面 › 终端 › 终端面板 has a new last row, 主题: ten choices,
each a small preview drawn in its own colours (a prompt, a listing and the
16 ANSI colours). 默认 is the terminal as it was and stays the default, so
a terminal nobody configures looks the same; 跟随界面 takes GitHub Light
while the page is 浅色 or 雾青 and 默认 while it is 深色, and changes with
the page's theme; One Dark, Dracula, Nord, Solarized Dark, Solarized
Light, Gruvbox Dark, Tokyo Night and GitHub Light carry their upstream
terminal colours (sources and licences beside the table in
`apps/client/src/renderer/terminal-themes.ts`, and in `NOTICE`), except
that upstream Solarized has one text colour equal to its background in
each palette, changed here for readability: Solarized Dark's bright black
is base01 and Solarized Light's bright white base1. A choice repaints every
open terminal at once, and the panel around it — its background, the
line an ended or reconnecting terminal shows and its buttons — takes the
palette's colours instead of the fixed dark ones.

The choice is kept with the rest of the page's state on the host, as the
client-state key `terminalTheme`; no other stored or sent shape changes.

Rollback: a dev.30 page ignores the key (it reads only the keys it knows)
and draws its terminals in the old colours; the key stays in the host's
`client-state.json` untouched, and the next dev.31 page picks it up again.
## v0.3.0, a host health check in Settings, and system packages installed into the host container on demand (polyforge#286, dev.31)

设置 → 主机 → 健康检查 (after 此主机) checks the host on a click. The host
runs the Bundle's own `pf --json doctor` — the same checks `pf doctor` gives
in a terminal, which stays as it was — and asks the origins its installs
download from once (the Ubuntu archive or USTC's mirror, Harness's npm
registry, GitHub, the update channel). The page lists doctor's rows together
with what the other settings pages already know (system packages, the host
image, the built-in AIHub, the container engine, remote access): 需要处理
first, each with a Chinese title, one sentence and its fix — a page to open,
全部重装, or a `pf doctor --prune-…` command to copy — and doctor's own words
under 详情. New routes `GET/POST /api/host/health` and
`GET/POST /api/host/system-packages`, a host login only; a step agent cannot
reach them.

设置 → 主机 → 开发环境 → 系统软件包 installs Ubuntu packages (Debian package
names) with apt-get into the host container itself, not onto the data
volume: after the container is rebuilt (an image upgrade, a reinstall — a
Bundle update does not rebuild it) they are gone. The names asked for, and the
switch 「主机启动后自动重装」, stay in `station/system-packages.json` on the
state volume. With the switch on (the default) the host, once it has started,
reinstalls in the background what the list names and the container lacks —
never on the start's path, no part of its health gate, one attempt; a failure
(offline: `apt-get update --error-on=any` fails) shows on that page and in
健康检查, and 全部重装 retries. The sources follow 开发环境's 下载源 (国内镜像:
mirrors.ustc.edu.cn; 官方源: archive/security.ubuntu.com, ports.ubuntu.com on
arm64), signed by the image's Ubuntu keyring. Only a host that runs as root
installs (a Linux host whose installer ran as root; the Mac's own host once it
runs as root). On another the page says how to switch: rerun the installer as
root — logged in as root, not through sudo — with the same `--data-dir` and
`--upgrade`; `station/` is handed to root once, sessions and data stay. There
is no privilege helper. The image is unchanged (base level 4 keeps
build-essential; it may leave the base image only once system packages are
proven on both architectures, the hosts that compile run as root, and a
release rebuilds B anyway — then as a new level, saying so here).

Rolling back to a dev.30 Bundle: `station/system-packages.json` is left on the
volume and not read; packages already installed stay until the container is
rebuilt; the two pages and routes go with the Bundle.

## v0.3.0, the Mac's local host runs as root, its volumes from before are handed to root once, and its container is kept when it stops (polyforge#286, dev.31)

The Mac app's `start.mjs` now starts the local host with
`--privileged --user 0:0 --env PF_STATION_USER=0:0 --env IS_SANDBOX=1`:
the Mac's host user is root, as on a Linux host installed over SSH. Its
two volumes are Kiri's named volumes inside Kiri's VM, so nothing on
macOS becomes root's. In the host, a terminal's `id` says
`uid=0(root)` (the home directory is still `HOME` on the state volume),
`apt` installs system packages, and Claude Code sessions skip their
permission prompts as before (`IS_SANDBOX=1`, inherited by the service,
Pi Web and terminals). New files are root's. Stage 0's one-shot runs
(the offline `status` and `revert`) and the v0.2 migration's writes
(`docker exec -i --user 0:0`) are root too.

Before dev.31 the Mac's host user was the image's `node` (1000:1000), so
an existing volume holds node's files; root reads and writes them, but
root's git refuses a repository another user owns (`detected dubious
ownership`) and root's ssh refuses another user's `~/.ssh/config`. So
before it runs a new container, `start.mjs` checks the volumes in a
one-shot root container of the same image and, until the state volume's
own directory belongs to `0:0`, hands every file of uid 1000 in both
volumes to root: the workspace volume first, then the state volume's
content, that directory last — its owner is the mark, so a handover cut
short (the app quit, the Mac lost power) is redone whole on the next
start. The container engine's data (`station/containers/home` and
`lib`) and other users' files keep their owners; a host running on the
volumes holds stage 0's supervisor lock, and the handover then changes
nothing. While it runs, the start page's step 3 says
「正在把本机数据交给新的主机用户 root（只做一次，数据多时要几分钟）…」.
It takes time with the number of files: measured on an amd64 server,
about 0.7 s for 100,000 files and 5.8 s for 1,000,000; Kiri's VM disk on
a Mac is slower. It has its own 30-minute limit; a handover that does not
finish starts no container and the page says
「本机数据没能全部交给新的主机用户 root，本机没有启动。点「重试」会接着做完（已交接的不再重做）；仍失败时请退出 Polyforge 后重新打开再试。」.
Every new container costs one more short one-shot container (the check);
starting the kept container (below) checks nothing.
Turning the Mac's host user back into `node` some day would need the
same handover the other way; nothing does that now.

The host container is kept, as Compose keeps a Linux host's: no `--rm`
any more, and `--restart unless-stopped`. Quitting the app stops it
(`docker stop --time 90`, as before) and it stays there, stopped; the
next start of the same configuration only starts it again. Its label
`ai.silgrid.polyforge.config` is the SHA-256 of its `docker run`
arguments and the station environment's values (the password and the
owner included; the label holds only the digest). A start whose
configuration differs — another image (an image upgrade, a trial, a
return to the previous image), another argument, user, password or
owner — stops and removes the old container, hands the volumes over if
needed and runs a new one; 重启本机 (Kiri's limits) and an app update that
changes no argument start the kept one. A kept container that cannot
start, or one that fails the health gate, is stopped and removed, and the
next start makes a new one. Image collection still never forces: the
image of a kept container stays until the container is replaced. System
packages installed into the Mac's host container (设置 → 主机 → 开发环境 →
系统软件包) therefore stay across quits and restarts; only a rebuild loses
them, and the host reinstalls them then (the section above).

A behaviour change comes with the restart policy: a container the app
left running — after an app crash or a power loss — is started again by
Kiri when its engine starts (the app's next start), and the app then
takes it over through the same health gate instead of failing on its
name as before. A container stopped by the app's quit stays stopped.

Rolling back to dev.30 within the dev.31 app — the Bundle's 「版本回退」
or an image that fails its health gate and goes back to the previous
one — keeps root: the dev.31 `start.mjs` starts whatever image runs, and
a dev.30 Bundle runs as root as it does on an SSH-installed Linux host.
Starting the local host from the dev.30 Mac app instead fails, and
nothing on the volumes changes: its `docker run --rm --name
polyforge-kiri-workstation` meets the stopped container of that name
(a name conflict), and without it the dev.30 host runs as `node` with no
root at all and cannot enter the state volume's root-owned directory
(`0700`); the page says 「无法启动本机…」. To recover:

1. The simplest: install the dev.31 (or a later) Polyforge again. Nothing
   else is needed; the data is as it was.
2. To use the dev.30 app anyway: open it once (it starts Kiri, then says
   it cannot start the host) and quit it; paste these three commands into
   the Mac's Terminal — the app's own docker, the stopped container
   removed, root's files in both volumes handed back to `node`
   (1000:1000) except the container engine's data, which may take a few
   minutes — then open the dev.30 app again:

   ```sh
   D="$HOME/Library/Application Support/polyforge-client/kiri-runtime/Kiri.app/Contents/Resources/bin/docker"
   "$D" --context kiri rm -f polyforge-kiri-workstation
   "$D" --context kiri run --rm --network none --user 0:0 --entrypoint /bin/sh \
     --mount type=volume,src=polyforge-kiri-state,dst=/s --mount type=volume,src=polyforge-kiri-workspace,dst=/w \
     "$("$D" --context kiri image ls --no-trunc --filter label=ai.silgrid.polyforge.base=1 --format '{{.ID}}' | head -n 1)" \
     -c 'find /w /s -xdev \( -path /s/containers/home -o -path /s/containers/lib \) -prune -o -uid 0 -exec chown -h 1000:1000 {} +'
   ```

   Back on dev.31 later, its first start hands the volumes to root again.

## v0.3.0, one server holds several hosts, told apart by the name they are added under (polyforge#286, dev.31)

A Linux server can carry several hosts, each its own Compose project with its
own data directory, workspace directory and published port. The Mac app's
「添加远程主机 › 新建 Docker 主机」 now makes the name the thing that tells them
apart:

- The data directory follows the name until it is edited:
  `~/polyforge/<name>/data`, and the workspace directory beside it
  (`~/polyforge/<name>/workspace`). Another name is another host; the same
  name is the same host. The name is used as it is (`/` and `:` become `-`).
  The dialog used to default every host to `~/polyforge/data`, so a second
  host added under another name landed on the first one's project and
  silently took it over: its port moved and its key changed.
- The precheck counts the port of every host found on the server, stopped
  ones too, and when the port is taken offers 「改用 N」, the first free port
  above it, which checks again with it. A data or workspace directory inside
  another host's (or holding one) fails.
- When the data directory is already a host's own, ③ shows 「这个数据目录里已有
  主机」 and connects to it by default (直接连接 or 启动并连接, no reinstall).
  重装 says 「重装会换密钥，其他设备要重新登录或配对」 and 开始安装 waits for
  「我确认重装这台主机」. The Mac app checks this again before the installer runs
  and refuses an install over an existing host that is neither confirmed nor
  an upgrade keeping its key — a page of an older host included.
- The Linux installer itself, before it changes anything, refuses a `--port`
  another container publishes (any project, running or stopped) or, where
  `ss` exists, something else listens on: exit 1 with
  `install-workstation: 端口 N 已被 … 占用（不论它是否在运行），请换一个 --port。这次没有改动任何东西。`
  Before, a second host on the first one's port started its station, failed
  its front (`front-start-failed`) and left the station running.
- Two hosts at one address on two ports no longer sign each other out in a
  browser: a browser keeps cookies by host name, not port, so the host now
  also sets its login as `pi_web_session_<port>` for a browser at an origin
  with an explicit port, read before `pi_web_session`. Logins made before
  this release stay valid — a phone browser's 30-day pairing included —
  and are set again under the new name the next time their page opens. The
  phone apps and the Mac app get `pi_web_session` alone, as before.
- Turning on remote access on several hosts of one server: Tailscale adds a
  number to the tailnet name of each later device with the same name (per
  Tailscale's documentation; not tested here); rename it in the host's
  settings before its first login.

Hosts installed before keep their data directory, project and port; nothing
to do. To add a second host to a server whose first host uses
`~/polyforge/data`, give it a new name (and a free port) in the dialog, or by
hand its own `--data-dir`, `--workspace-dir` and `--port`.

Rolling back to dev.30: nothing on disk changes. A dev.30 host reads only
`pi_web_session` (still set for every login), so logins survive, but two hosts
at one address sign each other out in a browser again; the dev.30 dialog
defaults to `~/polyforge/data` again and its installer has no port check.

## v0.3.0, Settings goes back to dev.29's layout, with the owner's eight settings improvements (polyforge#286, dev.31)

The desktop's Settings dialog looks as it did in dev.29 again; what dev.30
changed in what it does stays (AIHub instead of Polyforge, every value saved
where it is edited, no 「完成」, the pages it split).

- The first column is seven rows, one line each, no group titles: 界面,
  主机, Harness, 子代理, 能力档, AIHub, 工作空间. 界面 and 主机 list their
  pages in a 240px column beside the page shown, as dev.29's 常规 did.
  Every column scrolls on its own.
- Rows as in dev.29: the label with its help on the left, the control at
  the row's right end, a line between two rows; a read-only fact is a
  compact line with a grey label. Section titles are the body's size.
- The dialog is 10% larger (at most 1161.6 × 851.84 px) with the same type;
  every dialog's title bar is 10% lower (Settings 42 → 38 px, the others
  41 → 37 px). A phone keeps its sizes.
- AIHub is one page: each AIHub's projects fold under its row, and 详情,
  项目 and 用户 (用户 only where the host's key is that AIHub's admin) are
  the tabs of the AIHub picked. `pf`'s Cell messages, the docs and the
  READMEs say 设置 › AIHub (Settings › AIHub) where they said
  设置 › AIHub › 连接 (Settings › AIHub › Connections).
- Long pages are in tabs: a Harness (安装与登录 · 模型 · 默认值), a
  workspace (基本信息 · 项目绑定 · 维护), and on the Mac app 此主机 (连接 ·
  资源与安装 · 数据) and a saved remote host (连接 · 资源与安装).
- A user of an AIHub is one line.
- 窗格最小宽度 is 600–1980 px (it was 280–640). A value saved before under
  600 reads as the default, 640.

A phone's Settings is unchanged: dev.30's two levels with dev.31's details
level, grouped as 界面 / 主机 / AIHub, AIHub's 连接, 项目 and 用户 three
pages.

Nothing to do on a host. Rolling back to dev.30 brings its layout back. The
host's stored client state keeps the same page names; a 窗格最小宽度 over
640 saved by dev.31 reads in dev.30 as its default, 640.

## v0.3.0, the rollback window to dev.29 closes (polyforge#286, dev.31)

From dev.31 the supported rollback moves up one release: every dev.31
section above says what a rollback to dev.30 needs, and a rollback to
dev.30 is the only one supported. Nothing dev.31 writes is checked
against dev.29.

A host that upgrades straight from dev.29 to dev.31 keeps dev.29 as its
previous release, so the launcher's fallback after a failed start and
`bundle.mjs revert` lead back to dev.29; that path is not tested.

`pf config` no longer adds the note that pf v0.3.0-dev.29 reads the
failure-classification patterns as RE2 regexes.

## v0.3.0, a host polls a slim ready queue (polyforge#295, rc.1)

A host with auto-pull on reads every project's ready queue every few
seconds. The answer carried the running and paused tickets' full rows,
which the host never reads; at a fleet of 10 hosts × 3 projects with 100
tickets running per project that was about 7 MB/s out of the AIHub and
0.4 of a core.

- The ready queue (`GET /api/v1/projects/{project}/ready-queue`) takes
  `?view=items`: it answers `{project, view: "items", items}`, the same
  executable tickets, each row without `content` and `attrs` and with the
  `content_facts` a summary row carries. Any other `view` value is
  `CORE-400`. Without the parameter the answer is unchanged.
- The host asks for this view. At the scale above (measured with
  `tools/measure-ready-queue`) the poll costs about 13 KB/s and 0.05 of a
  core.

Upgrade the AIHub first, as always; a host of this release works with an
older AIHub too: that AIHub ignores the parameter, answers the full queue
without the `view` echo, and the host reads the tickets' content as
before. A host older than this release never sends the parameter.

Nothing is stored differently. Rolling back the AIHub or a host to dev.31
needs nothing.

## v0.3.0, the terminal has colours and keeps its history; the top bar's theme button lists the four themes (polyforge#309, rc.1)

The browser terminal no longer starts Bash with `--norc`. The host service
hands Bash an rcfile of its own (never written to disk): a coloured prompt
with the git branch, `ls` and `grep` in colour, `COLORTERM=truecolor`, then
your `~/.bashrc` in the host's `HOME`, then `PATH` and the mise variables
set back to the service's values. A hook your `~/.bashrc` installs, such as
`mise activate`, may change `PATH` again later. History is now appended to
`~/.bash_history` in the host's `HOME` (0600, shared by all terminals; a
command typed with a leading space is not kept). Before, `HISTFILE` was
`/dev/null` and nothing was kept.

The top bar's theme button is a menu of the four choices Settings ›
界面 › 外观 lists (跟随系统, 浅色, 雾青, 深色); picking one saves it at once.
The button no longer flips between light and dark, and the client state's
`lightTheme` value it kept is no longer read or written.

On a phone, 选择文字 shows the last 5000 rows of a longer buffer; 复制全部
still copies the whole buffer.

Nothing to do on a host. Rolling back to dev.31 brings `--norc` back: the
terminal ignores `~/.bash_history` and `~/.bashrc` again, and both files
stay as they are. A `lightTheme` value already saved stays in the client
state, so dev.31's switch still finds it.

## v0.3.0, the Android app keeps each host's login at one address, opens previews in the app and looks at a reconnecting host again (polyforge#307, rc.1)

The Android app is version 0.3.0-rc.1 (versionCode 8); it still pairs with
hosts from 0.3.0-dev.26 on.

- Two hosts at one address on two ports no longer take each other's login.
  The app stores a login's cookie also as `pi_web_session_<port>` at an
  origin with an explicit port, the name the host reads first since dev.31.
  Opening or switching to a host whose own login of this run is still in the
  app, with more than 5 minutes left, needs no device login; a login the
  host ended meanwhile is answered by the page's usual re-login. Before,
  every switch between such hosts logged the device in again. A host before
  dev.31 ignores the second cookie and the page logs in again as before.
- A preview of the open host (`/preview/<port>/`) opens in the app's own
  preview screen with the host page's login, also through the embedded
  Tailscale. The screen has no bridge to the app, stays on that host's
  preview pages and sends other links to the browser; back closes it.
  Before, a preview went to a Chrome Custom Tab, which asked for the host's
  login again and could not reach a host carried by the embedded Tailscale.
- On the host list, a host answering 「主机正在重新连接」 (503) is looked at
  again after the time it asks for (1–10 s) until it answers otherwise, for
  up to 60 s; the row then says it is still reconnecting and to use
  「⋯ › 刷新状态」. Before, the row promised 「稍后自动恢复」 but stayed as it was.
- A device login or probe through the embedded Tailscale retries a failed
  connection within its timeout (only the connection; the request is sent
  once), so opening a host right after the node restarted no longer fails
  while the path to the host is still coming up. A host that refuses the
  connection (its station stopped) is therefore reported when the timeout
  ends (5 s on the host list, 10 s at a login) as 「连不上主机（超时）」,
  where it used to say 「网络错误」 at once; 「复制诊断」 keeps the last
  connection error.

Going back to the dev.31 app means uninstalling first (a lower versionCode),
which removes the paired hosts; hosts, AIHub data and the station protocol
are unchanged.

## v0.3.0, the host page says each thing once: no label beside a select, no breadcrumb, no repeated words (polyforge#317, rc.1)

The pages of a host say a thing in one place (owner 12-06). Nothing changes
in what they read, write or allow; only what is written on them.

- AIHub: the AIHub picker follows the title and shows only the AIHub's name
  (「内置 AIHub」 for the built-in one); the page has no description line.
  The selects carry no label beside them: unfiltered they say 「全部项目」,
  「全部工作流」, 「全部步骤」, 「全部 harness」, 「全部模型」, 「全部机器」;
  the grouping says 「不分组」 or 「按机器分组」 and the like. A screen reader
  still reads each by its field's name. The project select is not shown on
  项目, whose list picks the project. 「只看我的」's explanation is the
  button's description instead of a banner. The numbers of a later
  release are one small line under their block (「v0.4 M1 起提供：…」)
  instead of a dashed card each. A work item's detail lists no field
  without a value.
- The top bar has no breadcrumb (「Polyforge / 工单」); every page is
  top-level and its own title names it.
- 工单: 「工单｜任务」 is the page's title row, 建工单 at its end; the
  「工单队列」 title is gone and its description line moved into an empty
  list's note (「暂无工单」, then 「这里显示工单的进度、交付与待答问题。」).
  「刷新执行步骤」 shows 「刷新」, and the hint when a reply's target is
  unknown points at it (「请点「执行步骤」旁的「刷新」」). The right panel's tabs are 「工单」 and 「任务」 (they said
  「进行中的工单」, 「进行中的任务」). A step's heading says 「进度」, and its
  record shows a status only where it differs from the one in the title.
- 工作流: the page line is 「工单按工作流执行。」; a local workflow's row has
  no 「仅本主机」 badge (its section says it); a definition source shared
  by every step is said once beside 「步骤」; the step inspector and a
  phone's step card list no empty key.
- 记忆: with one project chosen, a row says only its type and date.
- 团队消息: the refresh button says 「刷新」.

Nothing to do on a host. Some accessible names changed: the right
panel's tabs are 「工单」 and 「任务」 (were 「进行中的工单」, 「进行中的任务」),
the 「工单队列」 heading is now a hidden 「工单」 (「任务」 on 任务), and the
AIHub page's unfiltered and grouping options read 「全部…」 and 「按…分组」.
The other controls keep their accessible names (a button that now shows
「刷新」 is still named 「刷新执行步骤」 or 「刷新团队消息」, a select still its
field's name), so scripts that find those by name keep working; scripts
that look for the removed words on screen (the breadcrumb, the
「只看我的：…」 banner) need the new ones. Rolling back to dev.31 brings
the old words back; no stored data changes.

## v0.3.0, the host's `docker save` writes an OCI image layout (polyforge#323, rc.1)

Kiri's `docker save` writes only `manifest.json` and `blobs/sha256/*`: no
`index.json`, no `oci-layout`, no OCI manifest, so tools that read only OCI
image layouts (buildx `--build-context …=oci-layout://`, the release's
archive checks) could not read what a host saved. With the container engine
on, `~/.local/bin/docker` now points at a wrapper (`docker-pf`, written by
the station beside Kiri's docker CLI in `station/containers/bin/<version>/`
together with `oci-fixup.mjs`). `docker save` and `docker image save`, after
any global options, run Kiri's CLI and then add the three: `-o FILE` is
completed in place, standard output goes through temporary files under
`$TMPDIR` (or `/tmp`) and gets the whole archive or nothing. The saved
members stay byte for byte and `manifest.json` stays, so the image ID is
unchanged and `docker load` works as before; an archive that already has
`index.json` passes through. An archive of another layout (another engine
reached with `-H`, say) is handed back as the CLI wrote it, with one line
`未补齐 OCI 布局：<reason>` on stderr and the CLI's exit code; a damaged one
exits non-zero and leaves no `-o` file. Ctrl-C or a kill stops the save at
once and leaves no temporary file. Every other command, and any save
command line the wrapper cannot read for sure, is Kiri's CLI unchanged
(exec).

A host whose engine is already installed gets the wrapper at the next
station start (only where `~/.local/bin/docker` is the station's link; a
file of your own there stays). Going back to dev.31 leaves the link on the
wrapper until the engine is switched on again there, which points it back at
Kiri's CLI; the wrapper keeps working meanwhile.
## v0.3.0, a migration package carries only what must move (polyforge#319, rc.1)

The export kit (`export-v02.mjs` 2.0.0) writes packages of format
`pf-v02-export/2`:

- A repository travels as its remotes, branches and commits plus a
  bundle of the commits no remote has (and the tags on them), with their
  prerequisites; only a repository without a remote still travels whole.
  Whether a commit is on a remote is read from the old host's
  remote-tracking refs (the export never fetches: fetch first). A tag on
  a commit no branch holds cannot be told pushed offline, so it travels
  and the probe and the build answer name such tags with their size.
  Stashes do not travel; the probe counts them per repository. Repositories
  under `capsules/` and `scratch/` carry their unpushed commits only,
  one bundle per repository however many worktrees it has (a worktree
  records the branch it had checked out and, as `of`, the repository
  carrying it).
- Each scratch entry is chosen whole (`<id>:full`) or as its documents
  (`<id>:docs`); a bare id takes the suggestion, documents only for a
  `raw/` batch. Dependencies, build output, caches, archives and images,
  test temp directories, logs (under `logs/` only reports — md, html,
  images, pdf — stay), repositories inside scratch and a repository's
  declared `rebuild_dir` never travel; the package records how much was
  left out, by reason (`rebuildable`, the same key in the probe, the
  dry run and the build answer).
- The package holds an environment snapshot of the old host (read-only
  `mise`, `dpkg-query`, `docker image`, version lines) in the shape the
  host's rebuild page reads (`pf-environment-snapshot/1`: `tools`,
  `systemPackages`, `images`, `harnesses`, plus `unavailable`, the
  commands that did not answer), and the credentials to log in again by
  name and purpose, named by the same rule as a repository's
  `.polyforge/environment.json`.
- `build --dry-run` answers the expected size before anything is
  written; `--scratch` refuses an unknown mode with `scratch-mode`.

The importer reads `pf-v02-export/1` and `/2`. For v2 it clones a
missing `.repo/<name>` from the recorded remote, adds and fetches the
other recorded remotes, and applies the bundle; a branch that diverged
because the remote moved on after the export keeps the remote's commit
and the old host's goes to `refs/heads/v02/<old path>/<branch>`; a
branch the remote moved past stays on the remote's newer commit, and the
report names both commits. Capsule and scratch repositories' commits
land in their `.repo/<name>` under `refs/heads/v02/<old path>/*`. In
`<old path>` a segment starting with `.` starts with `_` instead:
`.repo/app`'s `main` is `refs/heads/v02/_repo/app/main`. A repository that fails is listed
with its reason, whether a retry helps, and its bundle copied out
beside the import; running `apply` again after the import retries those
a retry can fix (a remote out of reach). The snapshot lands as
`v02-import/<pkg8>/environment-snapshot.json`; `RESUME.md` lists the
failed repositories (to retry, or to recover by hand from the bundle),
then the last step — the workspace's 「⋯ → 重建环境」, which rebuilds
the environment from the repositories' declarations and shows the
snapshot's versions beside each item — and the credentials. The dev.31
export kit's digest is
registered, so its packages keep importing. The host's package list
accepts both formats.

Rolling back to dev.31: dev.31's importer refuses a v2 package with
`pkg-format` and its migration page lists it as not a package — export
again with dev.31's kit. An import rc.1 made can still be undone by
dev.31: undo reads only the journal, whose records keep their shape.

## v0.3.0, Settings' second round: 子代理 joins Harness, saved hosts move to the host menu, two pages merged (polyforge#314, rc.1)

Settings has fewer pages; nothing it can set is gone.

- 子代理 is no first-level page any more: each Harness has a fourth tab,
  子代理, after 安装与登录 · 模型 · 默认值. It shows that Harness's own
  switch, count and model, then 可用类型: the types that Harness can use
  (the built-in ones on Pi only; a custom type where its file gives that
  Harness tools; a broken file on both). Custom types are still one set of
  files shared by both Harnesses. A phone lists the types read-only and
  says to edit them on a computer.
- 主机 › Git 身份 and 主机 › GitHub are one page, 主机 › Git 与 GitHub:
  提交身份 first, then GitHub 账号 and gh 命令行. `pf doctor`'s
  `git identity` line, the header comment of the per-remote identity
  files the host writes and the health check's 去设置 point there. A phone shows the default identity only; the
  per-remote rules and the hand-written entries are viewed and changed on
  a computer.
- 主机 › 手机 is a section of 主机 › 对外访问, after Tailscale. A phone
  lists and removes the paired phones there; adding one is done on a
  computer. The pairing page, the phone sign-in page and the host's
  device messages say 设置 › 主机 › 对外访问 › 手机.
- The Mac app's 这台 Mac 保存的主机 page is gone. Each row of the top
  bar's host menu ends in a ⋯ button (管理…) that opens that host's page
  where 此主机 is, with 返回此主机 at its top; the menu marks a host whose
  address no longer matches as 地址不符. A refused key opens the same
  page with the caret in the key box, and a failed HTTPS check names the
  row's 管理… instead of the old page.
- An opening of an old page — a link, a remembered last page — lands on
  the first page of Settings; the old page names are not kept as aliases.

Nothing to do on a host. Rolling back to dev.31 brings its pages back; the
last Settings page remembered by rc.1 is one dev.31 knows, or dev.31
opens its first page. A per-remote identity file written by rc.1 names
the new page in its header comment, which nothing reads; dev.31 writes its
own header the next time it saves that rule.

## v0.3.0, a readable health check (polyforge#310, rc.1)

设置 › 主机 › 健康检查 groups its rows in five classes (版本与组件, 开发工具,
AIHub 与工作空间, 磁盘与清理, 网络); a class with something to do opens,
its passing and unchecked rows fold to one line each. Each row says one
sentence with its fix; doctor's own words are under 「原文」.

- `pf doctor --json` gives the `host prerequisites` and
  `daemon command path` rows an optional `items` list, one entry per
  tool (`subject`, `name`, `status`, `detail`, `hint`). The text report
  is unchanged. The page lists those tools one by one, each with its own
  fix: a mise toolchain opens its row on 开发环境 (to install it, or to
  set a default when mise has it without one), a command in the
  repository's hint is offered to copy, a command Ubuntu's packages bring
  points to 系统软件包, and any other shows the repository's hint.
- The check runs `pf` with the host's mise directories, so a Go or Rust
  toolchain set as the default on 开发环境 is found; dev.31 reported it
  as missing ("No version is set for shim").
- 清理 on the 临时目录, 胶囊保留 and 可重建产物 rows runs doctor's own
  `--prune-scratch`, `--prune-capsules` or `--prune-rebuildables` after a
  confirmation, as a new check; the pruned paths are in that row's 原文.
  doctor prunes every connection's at once, so the confirmation says so
  and lists each connection's row of that check.
- New rows: 状态卷磁盘 (the state volume's disk: above 70% used a
  reminder, from 95% needs care), 容器网络 (while the container engine
  runs, one try of a bridge network with a published port on 127.0.0.1,
  removed afterwards; a kernel without NAT support gets the command to
  load it), and 清单外的包 (packages installed with apt in a terminal
  that the 系统软件包 list lacks, read from the container's apt history;
  「加入清单」 adds them to the list without running apt, root hosts only).
- 开发环境's install logs (toolchains and system packages) fold to one
  line once a job succeeds; × hides a finished job's log until the next
  job, in every window opened or reloaded afterwards. The dismissal is kept
  in the host's client state under `installLogDismissed`.
- A phone lists only the rows that need care or are reminders, each with
  the page to go to.

Nothing to do on a host. Rolling back to dev.31: its page ignores the
`items` and the new run fields, the packages 「加入清单」 added stay on
the list as if typed, and the `installLogDismissed` key is kept unread.
## v0.3.0, 数据迁移 puts the export tool in from where the data comes from, with no export step of its own (polyforge#319, rc.1)

The 数据迁移 page lost its step ① 在旧环境导出 (download the export tool,
follow the old environment's steps, 「我已导出，下一步」). Under 迁到 come
three steps: ① 数据从哪里来, ② 传输, ③ 导入. The export tool goes in from
①, after the login, worded for what is chosen there:

- An old container: 「把导出工具装进这个容器」, as before; the next thing
  to do is a new session in the workspace to export.
- 机器本身的目录 (a bare-metal pf): 「把导出工具装进这台机器」 puts it into
  the SSH login user's `~/.pi/agent/skills/export-v02` and
  `~/.claude/skills/export-v02`; `POST /api/migrations/<id>/kit` now takes
  `{}` (no container) for that. On the Mac, 「这台 Mac 本身的目录」 has
  「把导出工具装进这台 Mac」, by the Mac app into the user's own. The next
  thing to do: a session in the workspace's directory, the daemon running.
- Another v0.3 host's container (compose service `station`, now listed
  with `host: true` and not as a candidate): nothing to install, its own
  「⋯ → 导出」.

Each says the package is kept 3 days. A failed install says why (the
container is stopped; its default user, or the login user, cannot write
its own home; the host or the Mac app is of a version without that
route) and offers 「下载导出工具，手动装」: the kit with its sha256, whose
`使用说明.txt` (`migrate-v02/export-guide.json`) now is the manual way only
and has no 「已装，可跳过」 marks.

The package search goes ten levels down from the container's
`/workspace`, `/root` and `/home` (the machine itself: the login's home
and the same three; the Mac app's search of a local container: the same
three) and skips `node_modules`, `.git` and `.cache`; before it went six
levels in a container (`/workspace` and `/root` only) and eight in the
machine's home only, so a bare-metal pf's package seven levels down in a
container, or outside the login's home on the machine, was not found.

A workspace whose directory is gone is marked `missing: true` in
`GET /api/migrations`, without `free`; the page says so at 迁到 with the
fix (`mkdir -p` the path again, or remove the workspace and add it back)
and connects nothing. `POST /api/migrations` and `…/start` into it answer
409 `workspace-dir-missing` with that sentence instead of a 500.

Nothing to do on a host. Rolling back to dev.31 brings the old page and
search back; a dev.31 host answers the page's install into the machine
itself with 400 (the page says its version cannot, and offers the manual
download).

## v0.3.0, a Claude session's background sub-agents and commands are listed and opened like Pi's, and a finished task leaves the list (polyforge#320, rc.1)

A Claude background sub-agent (the `Agent` tool in the background) was
missing from the list above the composer, its card read 结果未知 once its
turn ended, and a background command opened nothing but its card. A task
Claude had finished could also stay listed as running.

- A Claude background sub-agent is listed while it runs, also after its
  turn, sub-agents first; its card says 运行中 and, when it ends, how it
  ended. Its 「查看详情」 (on the card, or a click in the list) opens its
  own session, read from the record Claude keeps beside the session's
  transcript. When the main agent wakes a finished one with
  `SendMessage`, the same card and the same list entry, with its first
  description, run again; there is no 「SendMessage」 card. This holds
  also after the session's runtime was replaced (a permission change, a
  rewind or fork, an exit, a service restart): the card is found again by
  the agent's id. A card saved before this release has no such id; an
  agent of such a card, woken now, shows in the list and its detail only.
  A `SendMessage` to an agent still running, or to none, is no
  「SendMessage 运行中」 card or item above the composer either.
- A Claude background `Bash` or `Monitor` opens its output (the last
  8 KiB Claude keeps) and 「停止」, as a Pi background task does.
- A task that leaves Claude's list of live background tasks ends there as
  stopped, also when Claude sends no end of its own for it.
- The detail of background work, Pi's and Claude's, opens as a panel over
  the foot of the transcript, right above the composer and as wide as
  the message column, instead of a drawer at the session's right side.
  Dragging its top edge sets its height, which the browser keeps.

`GET /api/sessions/<id>/background/<id>/transcript`, `…/output` and
`POST …/stop`, Pi-only until now, also serve a Claude session; they take
the host login cookie, which a step agent does not hold. Nothing else in
the API changes. A sub-agent's saved card gains the `agentId` field.

Nothing to do on a host. Nothing is stored in a new place: the panel's
height is a browser setting. Rolling back to dev.31 needs nothing: dev.31
answers 404 for a Claude session on those routes, lists no Claude
sub-agent and ignores a card's `agentId`; the card of a background
sub-agent still running reads 结果未知 again after its turn there, and one
saved with its end keeps it.
## v0.3.0, the same-machine direct write finds the target host's container when the machine is itself a container or runs Kiri (polyforge#299, rc.1)

数据迁移 (data migration) copies a v0.2 package straight into the target
host's workspace when the source and the target host run on one machine
and the host's workspace is a plain bind mount there (the same-machine
direct write). To decide, the host reads its own container id. It used to
take the first `/containers/<id>/` anywhere in its mount table, which could
name the wrong container:

- a machine that is itself a container, with the host nested in it: the
  machine's own container (its overlay's upperdir) came first;
- a machine that runs containers of its own (for example a polyforge host
  container whose Kiri runs builds): one of those containers.

The host then fell back to the network transfer with 「机器上的 Docker 里找不到
目标主机的容器」 or similar, or listed itself among the source containers. Now
the id comes only from where the engine mounts the host's /etc/hostname,
/etc/hosts and /etc/resolv.conf: Docker's `containers/<id>/` or Kiri's
`kiri/<id>/`. A host run by Kiri counts as in a container like one run by
Docker, and the machine's `docker` (Kiri) is asked about it the same way.
In all three cases the direct write is used when its other conditions
hold; otherwise the fallback reason is the real one.

Nothing to do on a host. Rolling back to dev.31 brings the old reading
back; a migration job keeps no state of this decision.

## v0.3.0, the rail marks a newer version, 端口 moves beside 设置, roomier session rows (polyforge#313, rc.1)

The rail on the left changes in four ways:

- In the Mac app at full screen, the brand is centred in its whole 74 px
  block. In a window it stays centred on the traffic lights' row, and the
  lights do not move.
- The page checks the host's Bundle in the background: once on
  connecting, then every 6 hours while the page shows. The check is the
  same `GET /api/settings/components` the version popover makes. When a
  newer Bundle is out, the brand's version line shows it in amber,
  「A · B ↑」 (only 「A ↑」 on a narrow rail). A failed check shows
  nothing and tries again after 30 minutes. The host's tabs share the
  answer through the browser's localStorage
  (`pf.updateWatch.bundle`); nothing is written on the host.
- The Mac app checks for its own newer version every 6 hours, once for
  the whole app. It marks the brand 「↑」 and adds 「Polyforge 应用 X
  可以安装了」 with 「安装…」 to the version popover. 「安装…」 is the
  menu's 「检查更新…」 (install-mac.sh in Terminal); the app still never
  replaces itself.
- 「预览」 is now 「端口」 and sits at the rail's foot beside 「设置」.
- Session rows are 44 px on a desktop and 48 px on a phone. Workspace
  rows are 36 px and 44 px, and the drawer's one-line rows are 44 px.
  Workspace names are bold, and session titles use the regular weight.
  This undoes 12-05's tighter phone drawer.

A Bundle that needs a newer host image now points to
设置 › 主机 › 此主机 ›「镜像版本」. Before, it pointed to the gone
「常规」 page.

Nothing to do on a host. Rolling back to dev.31 brings back its rail. The
localStorage entry is the browser's alone, and dev.31 does not read it. A
dev.31 Mac app has no `polyforgeClient.appUpdate`, so a rc.1 page there
shows no app mark. A dev.31 page in a rc.1 app ignores the app's
messages.
## v0.3.0, the Linux installer passes the shell's proxy into the host, loads the container engine's kernel modules, and removes a new host that does not start (polyforge#306, rc.1)

Three installer leftovers from dev.31, for a Linux host installed or
upgraded with `install-workstation.sh` (the Mac app's SSH install runs the
same):

- **Proxy.** The non-empty proxy variables of the installer's shell
  (`http_proxy`, `HTTP_PROXY`, `https_proxy`, `HTTPS_PROXY`, `no_proxy`,
  `NO_PROXY`, each as it is set) go into the station's environment in
  `.pf-station/install.override.yaml`, so stage 0's first download, stage 1's
  checks and upgrades and the container engine go through the same proxy.
  The output names them (`The host gets the proxy settings of this shell:
  …`), never their values; a value with a control character is refused
  before anything changes. Each run writes what its shell has: a change,
  dropping them included, recreates the station container, and the ones
  dropped are named (`Dropping the proxy settings this shell does not set:
  …`).
- **A proxy's 407.** segfetch (stage 0 and stage 1) and stage 0's manifest
  fetch report a proxy that answers 407, or refuses a CONNECT tunnel with a
  4xx other than 408 or 429, as `download-proxy-refused` at once; it used to
  retry for about 61 s as `download-network`. Stage 0's `install.reason`
  carries the new code; stage 1's outward codes (`archive-download-failed`,
  `channel-unavailable`) are unchanged. The stage 0 half ships with the
  next host image. The installer's health gate fails at once
  (`first-start-needs-network`) when stage 0 reports
  `download-proxy-refused` or `download-proxy-invalid`; for that reason the
  Mac app says the first start could not download and to check the server's
  network or proxy settings, instead of pointing at the container logs.
- **Kernel modules.** When the server's kernel ships `nft_masq` or `nft_nat`
  but has not loaded them, the installer loads them with `modprobe` and
  writes `/etc/modules-load.d/polyforge-kiri.conf` so systemd loads them at
  boot; run as root, it adds modules loaded by hand but missing from that
  file (without root it neither tries nor says so).
  The host's container engine needs them for its bridge networks and `-p`.
  Without root, or on a kernel without them, a line says the engine's
  networking is unavailable and the install goes on.
- **A new host whose front does not start.** One with no container, no
  `host-image.json` and no installer configuration before the run (or with
  the `.pf-station/new-host` marker such a run leaves until it succeeds, and
  still no `host-image.json`) is removed again when its Caddy front does not
  start after the port check
  (`front-start-failed`): `docker compose down` (its Caddy CA volumes and
  images stay), then the configuration that run wrote and the marker; both
  directories stay and the same command reruns as a fresh install. The last
  line says `the new host was removed` (or `removing the new host failed
  too`, with the command to run by hand), and the Mac app shows each in its
  own words. Other failures of a new host leave its station retrying, as
  before; an existing host is never removed.

Nothing to do on a host. Going back to dev.31's installer: it reads the
override as before (the proxy lines are ordinary environment entries it
drops on its next run, recreating the station without them); the
modules-load.d file and a leftover `new-host` marker stay (dev.31 reads
neither); once an install has succeeded, `host-image.json` makes such a
marker stale and this installer treats the host as an existing one;
dev.31's stage 0 never writes `download-proxy-refused`, and dev.31's installer and Mac app pass
`install.reason` through as text.
## v0.3.0, an AIHub without public workflows says why: an old program, or a database awaiting its upgrade (polyforge#301, rc.1)

The workflows page, a project's 工作流 tab and the publish review used to
call every AIHub without the workflow registry too old
("这个 AIHub 不支持公共工作流（版本过旧）"), even one already running the
current program whose database simply has not taken the `deploy/sql/v0.3.1`
upgrade yet. That read as "upgrade the AIHub" when only its database was
behind. pf now tells the two apart: after a registry route's plain-text 404
it asks the same AIHub once for `GET /api/v1/fleet/live`, which shipped in
the same release as the registry and answers whatever the database.

- It answers: the program is current, the database lacks the registry. The page says
  "这个 AIHub 还没开通公共工作流（要等 v0.3.1 的数据库升级）；草稿仍可在本工作空间使用。"
  and the CLI refuses with `extra.reason` `REGISTRY_NOT_MIGRATED`.
- A 404 too: the program predates the registry. The page says
  "这个 AIHub 的程序版本过旧，不支持公共工作流，请 AIHub 管理员升级；草稿仍可在本工作空间使用。"
  and the CLI keeps `REGISTRY_ABSENT` (its wording changed, the reason did not).
- Anything else: neither is claimed (`REGISTRY_UNCONFIRMED`, a sentence
  naming both).

`pf workflows --public|--project` carries the same sentence in
`registry_reason`, and `pf resume --lane-version` names it too. Publishing
and installing stay greyed out in every case; drafts and local lanes work
as before. Nothing to do on a host or an AIHub. A script that matched the
old English sentence should match `extra.reason` instead. Rolling back to
dev.31 brings the single "too old" sentence back; nothing on disk or on the
wire changed.
## v0.3.0, two refusals name Settings' new places (polyforge#307, rc.1)

Two sentences still named Settings' old places and now name the ones
Settings' second round (polyforge#314) moved them to.

- A device refused on the host's tailnet address (对外访问 lets in the
  host's own Tailscale login only) is told to widen it in 设置 → 主机 →
  对外访问; it said 设置 → 常规 → 对外访问. The Android app's hint after
  that refusal says the same.
- The Android app, refused by a host on a direct address that signs its
  HTTPS itself, says to add the phone in 设置 › 主机 › 对外访问 › 手机;
  it said 设置 › 主机 › 手机.

Nothing to do. Rolling back to dev.31 brings its sentences back with its
pages.

## v0.3.0, 设置 says where a page writes once, beside its title (polyforge#317, rc.1)

设置 follows the same rule as the rest of the host page (owner 12-06).
Nothing changes in what it reads, writes or allows.

- Where a page's changes are written (此主机, 本设备, an AIHub's
  「· 团队共享」, 外部账号) is a small word beside the page's title, once.
  A section says its own only where it writes somewhere else: 「本设备」
  on the Mac app's record of a host, 「外部账号」 on GitHub's account,
  an AIHub's 「· 团队共享」 on its projects, users and workflows. 此主机's
  page says nothing more, its title being the place. 能力档's line no
  longer starts with 「只对此主机：」.
- AIHub: the list beside an AIHub has no 「AIHub 列表」 title (工作空间's
  no 「工作空间列表」); an AIHub's 「AIHub 配置」 section is 「运行参数」 and
  its 「AIHub 并发上限」 field 「并发上限」.
- A desktop tab holding one section (such as a workspace's 基本信息 and
  项目绑定, a Harness's 模型 and 默认值) shows no section title under it;
  the tab names it.
- 此主机's rows say 「名称」 and 「地址」; the add-host dialog and the
  launcher still say 「主机名称」 and 「主机地址」.
- The site's iPhone steps say 「设置 → 主机 → 对外访问」: the 常规 group
  went with polyforge#314.

Nothing to do on a host. Accessible names that changed: the region
「AIHub 配置」 is 「运行参数」 and its field 「并发上限」; on 此主机 the fields
「主机名称」 and 「主机地址」 are 「名称」 and 「地址」. The lists keep their
names 「AIHub 列表」 and 「工作空间列表」, and a section whose title a tab
hides keeps it for a screen reader. Rolling back to dev.31 brings the old
words back; no stored data changes.

## v0.3.0, the Android app's manual pairing names where the host key shows (polyforge#317, rc.1)

The 常规 group of 设置 went with polyforge#314. The Android app's manual
pairing screen said the host key was under 「设置 → 常规」; it now says
「设置 › 主机 › 此主机」. The host's READMEs name 对外访问 and 开发环境 under
设置 › 主机 too. Nothing else changes; rolling back to the dev.31 app brings
the old sentence back.

## v0.3.0, a sent message shows at once with its state under it (polyforge#324, rc.1)

In a session, 发送 now empties the composer at once and puts the message at
the end of the conversation with 「正在发送…」 under it; the state goes once
the host takes the message, and the Harness's echo takes the message's place
(it never shows twice). Before, the text stayed in the composer, the
session's state read 「正在发送…」 until the host answered (on a phone, several
round trips), and the message appeared only when the Harness echoed it.

- The next message can be written, and files added, while one is on its
  way; it goes once the first one shows.
- A refused message stays where it is with 「未送达：<reason>」, 「重试」 and
  「改后重发」 (back into the composer with its attachments, memory reference
  and 「从此处编辑」). A message the host took whose turn ended without the
  Harness taking it in (its runtime failed to start) is shown the same way;
  before, its text was lost.
- An answer the page could not read shows 「发送结果未知」 under the message
  with 「刷新核对」: found in the history it goes, otherwise it can be sent
  again. This replaces the composer's 「再次发送」.
- A message waiting for the network (the page's send queue) stands at the
  end of the conversation too, also after a reload; 「取消发送」 puts it back
  into the composer, which stays writable meanwhile.
- A sub-agent's 「插话」 does the same: it leaves the box at once and is
  listed as 「正在发送…」, then 「已排队」 and 「已送达」; a refused one stays
  listed with its reason, 「重试」 and 「改后重发」. Before, the box was locked
  with the text in it until the host answered.

Only the page changed; the host, its routes and the send queue's stored
shape are as before, so a page of dev.31 reads a queued message as it did.
## v0.3.0, 调试 moves into the right side panel and shows the host's resources (polyforge#315, rc.1)

On a desktop, 调试 is the right side panel's fifth panel: its icon sits
after 工单, 团队消息, 文件 and 终端 in the top bar, opens and closes it
like theirs, and which panel is open is kept per center page as theirs
is (client state `conversationPanel` and its siblings, value `debug`).
The layer that opened over the page under the top bar is gone. The panel
is one column: 主机资源 on top, then 本页面, 事件流, 主机. Its 连接状态
row shows only when the connection is down or messages wait to be sent;
a connection that is fine is the header's 正常.

主机资源 reads the new `GET /api/workstation/resources` (host login only;
a step agent, which has none, gets 401) every 5 s while the panel shows
and the page is visible: what the host's container may use and uses — CPU
against its limit (`cpu.max`), memory used and cached against
`memory.max`, the network, each disk the container sees with its size,
and the container's reads and writes as one total (its overlay root has
no block device of its own, so not per disk). A disk whose size has not
come back in 2 s (a hung network mount) shows 读不到 and is not asked
again until that call ends. A container without a limit
(a Mac's local host in Kiri) shows its kernel's: 虚拟机上限 on the Mac,
未设上限，按整台服务器 on a remote host. The last 60 points (5 minutes)
are drawn; closing the panel drops them. Under it: 不代表宿主机的资源，
如要调整可去设置里调整, with 去设置 to 设置 › 此主机 › 资源与安装 in the Mac
app, and in a browser a `docker update` command to run on the server.

A phone keeps 设置 › 主机 › 调试 as it was, without 主机资源; a desktop's
saved 调试 panel shows no panel at a phone's width.

Going back to dev.31: its page drops the saved `debug` value and opens
the side panel it defaults to; nothing else this writes is new. A rc.1
page on a dev.31 host gets 404 for the resources read and says
此主机版本不提供资源数据; the rest of the panel works as before.
## v0.3.0, each Harness sets its own environment variables in Settings (polyforge#326, rc.1)

设置 › Harness › Pi / Claude Code has a fifth tab, 环境变量: the variables every process of that harness the host starts carries, for the whole host.

- **Claude Code**: the page edits the `env` block of Claude Code's own `~/.claude/settings.json`, one entry at a time. Every other key of the file and every other entry of `env` stays as it was, entries you wrote by hand included (they are listed and editable too). Claude Code applies the block itself, so a `claude` you run in a terminal gets the variables as well. A file that is not valid JSON, or whose `env` is not a map of strings, is reported and never rewritten.
- **Pi**: Pi has no variables of its own in its configuration, so the host keeps them (`<state>/harness-env.json`) and adds them whenever it starts a Pi: a session, a step or a task. A `pi` you run in a terminal does not get them.
- **When they apply**: to sessions and steps started after the change; a running session gets them when it is reopened.
- **Who sees them**: every session and every step of that harness, a secret value included. The page shows values masked; 「显示」 reads one value at a time, and leaving the tab masks it again. A step agent cannot list or change them (the route needs the host login), and a paired phone (its app or its browser) never gets a value.
- **Names you cannot set here**: `PATH`, `HOME`, `PWD`, `NODE_COMPILE_CACHE`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`, `PF_*`, `POLYFORGE_*`; for Claude Code also the switches every Claude step carries and the sign-in variables (set those in 授权状态); for Pi also `PI_CODING_AGENT_SESSION_DIR`. A sign-in variable you wrote into `settings.json` yourself (an `ANTHROPIC_API_KEY`, say) is listed as 「认证变量：在「授权状态」或直接在 settings.json 里管理」 with no button: edit it in the file.
- **项目内隔离 and 只读隔离 (Claude Code)**: they no longer refuse to start because `settings.json` holds entries other than the gateway's pair, as long as none of them signs in or points at other settings. Those sessions still carry only the gateway's pair, never your variables; the same holds for a restricted Pi.
- The phone app and a phone browser only say to edit them on a computer.

Rolling back to dev.31: the Claude Code entries stay in `settings.json` and keep working, since Claude Code reads them itself; dev.31's 项目内隔离 and 只读隔离 refuse to start again while there are entries besides the gateway's pair, with their usual message. dev.31 does not read `<state>/harness-env.json`, so Pi sessions, steps and tasks start without your Pi variables until you upgrade again; the file stays and is used again after the upgrade.

## v0.3.0, a workspace rebuilds its development environment from what its repositories declare (polyforge#319, rc.1)

A workspace's 「⋯ → 重建环境」 opens a page listing what the workspace's
repositories declare, judged against this host. A repository declares its
toolchains in its root `.mise.toml` (read by `mise ls --current --json`), and
everything else in `.polyforge/environment.json`, format `pf-environment/1`
(docs/reference/config.md). That covers system packages, images (pulled by
digest, built from a Dockerfile in the repository, or `carry`: pinned by ID,
only checked), harnesses, skills, Pi packages, setup commands, and the
credentials it needs (name and purpose only). Claude plugins are listed for a
manual install. A project bound to the workspace whose repository is not
cloned yet comes first, cloned with the host's own git credentials. Listing
runs no declared command: `.mise.toml` is read untrusted, so one that needs
trust (a template, `[env]`, a hook) is refused with why, even if it was
`mise trust`ed before. A setup entry's check and run commands are shown
verbatim and run only when ticked. Every runnable entry starts ticked, and an
unticked one is skipped. 执行 runs the ticked entries one at a time:

1. clones
2. system packages (one apt run, as 系统软件包)
3. toolchains (`mise install` only, never made global)
4. setup commands
5. images
6. harnesses
7. skills
8. Pi packages

Then it runs the health check. The end lists the entries that failed and the
health check's rows that need handling. What is already there is skipped, so a
second run does nothing. 取消 stops the step that is running, also a
system-package, toolchain or harness install the rebuild started; an install
started from its own settings page goes on. An SSH clone of a server the host
does not know yet fails with the command to confirm its host key once in a
terminal (`ssh -T git@<host>`); the rebuild never accepts a host key itself.
A clone URL's user and password show as `***`. When 添加工作空间 binds projects, the page opens on
the new workspace behind the dialog's result. When a workspace has a v0.2
import package with an `environment-snapshot.json`, the old host's versions
show beside each entry, for comparison only.

New route `GET/POST /api/host/rebuild`, a host login only; a step agent
cannot reach it. A run keeps its command's pid in `station/rebuild/` on the
state volume while it goes, so a host that restarts mid-run stops what it
left behind. Nothing else is stored; the last run's outcome lives until the
host restarts.

This repository now declares its own environment: `.mise.toml` (node, go, also
1.27 for the Android AAR, python, rust, java) and `.polyforge/environment.json`;
every download there is checked against a pinned sha256, and the ones pinned
for x86_64 stop with an explanation on another architecture.
The release kit's sshd fixture is built from
`tools/release/lib/smoke/ssh/sshd/Dockerfile`.

Rolling back to a dev.31 Bundle: the page and the route go with the Bundle.
dev.31 does not read `.polyforge/environment.json`. `.mise.toml` is mise's
own file, not the Bundle's, so under any Bundle a terminal or step in this
repository's directory runs the versions it names, as it does for any
repository with a `.mise.toml`. What a rebuild installed stays.
`station/rebuild/` is left on the volume and not read.
## v0.3.0, v0.2-only code removed: unsigned heartbeats refused, the version-line cutover gone (polyforge#300, rc.1)

rc.1 deletes the code that only a v0.2.x machine, server or release
still needed.

- **Every unsigned heartbeat is refused.** The AIHub no longer reads the
  version an unsigned heartbeat claims: from its operator it answers
  `AUTH-401`, from anyone else `AUTH-403`, and nothing is written. Every
  pf from v0.3.0-dev.29 on signs its heartbeats, so a current host sees no
  change; a daemon too old to sign (before v2.20.8) can no longer report
  in. Work item repositories stop advertising git push options: no pf
  sends any, and a push that does is refused by git.
- **`release.sh` bumps plainly.** The next release is the highest plain
  release tag on origin plus one patch, by plain SemVer; the one-time
  v2.20.x / v0.1.x → v0.2.0 cutover is gone, and `--verify` judges a tag
  against the release tags below it.
- **`deploy.sh` deploys onto v0.3 only.** It orders versions by plain
  SemVer and reads every version with `/aihub -version`. A running v0.2.x
  AIHub (its image answers `/pf aihub -version`) is refused at step 0 with
  nothing changed: upgrade it with a v0.3.0-dev.31 checkout's `deploy.sh`
  first. The legacy rollback-image build from the saved old binary is
  gone: when the running version has no GHCR image and the running
  container's image does not verify as that version, step 0 refuses. The
  `--running-image` flag is gone (an unknown flag, exit 2): a dev build
  deployed by hand without a release record is handled by hand.
- **`tools/clean-summarize-sessions` is gone.** It cleaned the summarize
  sessions a v0.2.x daemon left behind; run it from a v0.3.0-dev.31
  checkout if a v0.2.x machine still needs it.
- **Two v0.2-era pages are gone.** The retired workstation image's page
  and the macOS Quickstart (which only recorded the removed native macOS
  `pf`) left the documentation; a v0.2.x machine's data moves to v0.3
  through the app's 「数据迁移」 page.

A rollback to dev.31 needs nothing: rc.1 changes no stored format, the
dev.31 AIHub accepts every heartbeat rc.1 accepts, a work item
repository rc.1 created works the same under dev.31, and dev.31's
`deploy.sh` deploys its own image back over a rc.1 AIHub.

## v0.3.0, the beta ships as version 0.3.0-rc.N: the release kit, the host installer and the apps take rc versions (polyforge#322, rc.1)

rc.1 is released as version `0.3.0-rc.1` (rc.2 will be `0.3.0-rc.2`, and so
on) on the `dev` channel. By SemVer precedence `0.3.0-dev.N` <
`0.3.0-rc.N` < `0.3.0`; a `0.3.0-beta.N` would sort below every dev build
(`beta` < `dev`), so a dev.31 host, app or channel would never take it as
an update. The comparisons already in place (the hosts' boot and update
path, the apps' update check, the channel's pf-channel and stage) are
SemVer and unchanged; what only knew `-dev.N` now also takes `-rc.N`:

- the release kit (`tools/release`): `--version 0.3.0-rc.N`, its run
  directory, image tag and Docker name prefix `rc<N>` (`pf286-rc1-`),
  `android-pin.sh`, the UI literal check;
- the host installer's packager (`package-installer.sh`);
- the Mac app: a host of an rc version (from its installer or its image
  tag) is compared with the app's own version — an rc host is newer than
  every dev build of its X.Y.Z, older than the release — instead of
  showing as unknown.

The Android app is version 0.3.0-rc.1 (versionCode 8 unchanged).

Nothing to do on a host. Every dev.31 host, app and the channel take
0.3.0-rc.1 as newer than 0.3.0-dev.31 and update as before. Rolling back
to dev.31 goes through the usual revert (the selection's previous
release; a revert does not compare versions). A dev.31 Mac app shows an
rc host's version as unknown in the remote install list (its pattern only
knows dev and gmi) and changes nothing on it.

Update the Mac app before a remote host's image. A dev.31 Mac app whose
channel's newest installer is 0.3.0-rc.1 cannot run 升级镜像: it does not
take that installer's version and says 「读不到更新频道的安装包信息（网络不通或签名校验失败），请稍后重试。」,
which names the wrong cause; nothing on the host changes. Update the Mac
app to 0.3.0-rc.1 first (its own update check offers it), then upgrade the
host's image from the app. A Mac app rolled back to dev.31 while the
channel serves rc.1 shows the same message on 升级镜像.

## v0.3.0, the shared AIHub of the beta is released and deployed as vX.Y.Z-rc.N (polyforge#322, rc.1)

`.polyforge/release.sh --channel dev --version v0.3.0-rc.1 --commit <sha>`
releases the beta's shared AIHub the way it releases a dev version (tag,
image, GitHub pre-release). The version must be above every dev and rc tag
and every plain tag on origin by SemVer: dev.N < rc.N < vX.Y.Z. A dev
version below an existing rc tag is now refused (before, rc tags were not
looked at). `vX.Y.Z-beta.N` is refused: it would sort below every dev tag.

`.polyforge/deploy.sh v0.3.0-rc.1` over a running v0.3.0-dev.N is an
upgrade, and the target tree's `deploy/sql/v0.3.0` is a candidate its
probe judges, as for a dev target.

Nothing to do on a shared AIHub. Rolling back to dev.31 with dev.31's
deploy.sh is a downgrade (rc.1 is above dev.31 by SemVer there too) and
needs `--force`. Its schema check looks only at the `deploy/sql` dirs of
the tags between the two versions, and there are none: the
`deploy/sql/v0.3.0` an rc (or dev) target applies from its own tree lies
outside that range, so the check does not see it. That dir is written once
and dev.31 applies the same one, so dev.31 reads the store; a shared AIHub
has no `schema.json`, so no check in the binary stands in for the script's.
This is how a dev target behaves already (polyforge#301 reworks the SQL
plan). A running rc build without a tag in the deployer's clone is refused
as a foreign version line (fetch the tags).

## v0.3.0, a job whose work item the AIHub no longer has is released, not parked for good (polyforge#305, rc.1)

dev.31 released a held job whose work item the AIHub answers `CORE-404`
only right after a key rotation the AIHub forced. Anywhere else — the
AIHub restored to an earlier snapshot, the project membership removed,
the key's scope changed — the start parked the job `end_pending` for good:
it held one of the Cell's concurrency slots, `pf cancel` answered
`DAEMON-409`, and every later start parked it again. The 30 s session
revalidation of a paused job ignored the `CORE-404`.

- A `CORE-404` to a held job's session verify now always releases the
  job the way dev.31 does after a forced rotation: its process tree is
  stopped, its capsule is renamed `<capsule>.quarantined.<time>` (nothing
  deleted), the record is dropped, a `work_item_gone` event and a log line
  `has no work item <id>` name the cause, and nothing is sent to the
  AIHub or retried. This happens at a start and at the resume door.
- The periodic session revalidation also checks idle `end_pending` and
  `sealing` jobs (where a close the AIHub refused parks), besides paused
  ones; a `CORE-404` releases them within one tick. Any other answer
  changes nothing; a job parked on another refusal (for example
  `CORE-403` for a deactivated project) still waits for a human.
- `pf watch <wi_…id> --once` of a released work item answers its events
  (the last one `work_item_gone`) instead of `CORE-404 … unknown or
  unreadable at aihub`; a `<project>#<seq>` no longer resolves once the
  AIHub has no such work item.
- The auto-pull re-reads the execution plane right before it queues a
  ticket: a reload that removed the Cell's last workspace while the wave
  waited for the AIHub no longer leaves an auto entry that is never taken.
- The v0.2 import, when it asks the team AIHub for this user's paused and
  blocked work items itself (an external-mode package whose export could
  not), reads the whole list page by page (`pf queue … --limit 200
  --after <next_cursor>`); before, it read the first page only (the
  AIHub's default 500 rows), so a project with more missed the rest.

Nothing is stored differently: the quarantined capsule, the dropped record
and the `work_item_gone` event are dev.31's. Rolling a host back to dev.31
needs nothing; a job dev.31 then meets in this state is parked as before.
To recover a job released while its access was only removed for a while:
once access is back, `pf ops end-session <id> --reason …`, then `pf submit
<id>` (published progress is on the AIHub's chain; unpushed commits stay in
the quarantined capsule).

## v0.3.0, a session's reply streams evenly and names what it writes while it shows no text (polyforge#327, rc.1)

While a turn runs, its at-work line under the reply now says what the model
is at when the reply shows no text: 「思考中 · 12 秒」 while it thinks, and
「正在写 Write 参数 · 8.4 KB」 while it writes a call's arguments (a long
Write or Bash takes half a minute). Before, the line read only 「正在处理」
(the host passed on neither of them for a Claude session), so a reply seemed
to stall and then arrive at once.

- The streaming reply renders once a frame however many chunks came in it,
  and the end of a turn no longer renders every message above it again; a
  long session stays smooth while a reply streams beside a busy call.
- The host sends a running call's output and a sub-agent's progress at most
  once each 150 ms per call (the latest), and a call's arguments only as
  their size, at most once each 250 ms, for Pi and Claude alike; before,
  each update went out on its own, and so did each piece of a Pi call's
  arguments.
- The host's ingress sends each event as soon as it is written (no Nagle
  delay on its two connections).

Rolling back to dev.31 keeps every session as it was: the new frames are of
a kind dev.31's page ignores, and nothing stored changed.

## v0.3.0, 端口 opens a dev server's page in a 网页 tab and names who started each port (polyforge#308, rc.1)

The rail's 「端口」 (beside 「设置」 since polyforge#313) is no longer only a
list of links. On a desktop it reads 「端口 N」 and opens a small popover
above the button: each listening port with its command, its folder and who
started it — the session's title, 「终端」, or 「工单 <id>」 for a step.
In a desktop browser, clicking a row opens the port in a 网页 tab of the
selected pane: a toolbar (back, forward, reload, address, open in a new
window) over the dev server's page in an iframe of the host page. A reply's
`/preview/<port>/` link does the same; Cmd, Ctrl or Shift keeps the new
tab. An address that resolves out of its port (`..`, `%2e%2e`) is refused.
The tab stays loaded behind other tabs and comes back after a reload. The
Mac app opens no 网页 tab — its host page carries the app's bridges, which
a same-origin dev page could reach — and keeps its own preview window, as
in dev.31. A phone keeps the dialog and a new page per port.

- A port nobody listens on, or a server the host cannot reach, shows the
  tab's own state in the chosen theme, with the usual causes and 「重试」;
  it checks again every 5 s and, once the server is up, loads the page the
  user was on. A refused port or an expired login gives the host's reason,
  without the causes and without retrying. The host's
  own preview pages (seen in a plain new tab) now follow light or dark,
  list the same causes, offer 「重试」 and 「返回主机」, and a 502 reloads
  itself every 5 s.
- Only for that iframe (a same-origin request whose Fetch Metadata says
  `iframe`) the host drops the dev server's `X-Frame-Options` and the
  `frame-ancestors` part of its `Content-Security-Policy`. A dev server's
  clickjacking protection therefore does not hold inside the host's own
  logged-in origin; a new tab, a typed address and every other site keep
  it.
- Sessions and the terminal now start their processes with
  `PF_STATION_SESSION` (the session id, or `terminal`); the port list reads
  it, or a step's `PF_WI_ID`, from the listener's environment and nothing
  else. A script that relied on that name being unset should not.
- The Mac app's preview window: a `target=_blank` link to another site
  opens in the system browser (at most one a second); a page that moves
  itself to another site stays where it is; the 401 page's 「打开主机页面」
  brings that host's window to the front.

Nothing to do on a host or an AIHub. Rolling back to dev.31: the saved pane
layout's 网页 tabs (`web:<port><path>`) are skipped as sessions that no
longer exist, and the next save drops them; the port list's new `owner`
field is ignored; nothing else on disk or on the wire changed.

## v0.3.0, the host runs as root only and HOME is /root, the same directory as before (polyforge#321, rc.1)

The host, on Linux and on a Mac, runs as root only, and its home is `/root`:

- **Installer.** `install-workstation.sh` runs as root only: a root shell,
  or sudo (whoever ran sudo, the host is root). Any other user is refused
  before anything changes (`主机只用 root 运行：请用 root 或 sudo
  运行安装器。这次没有改动任何东西。`). The host is `0:0` with
  `IS_SANDBOX=1` on every install; a sudo install no longer makes the user
  before sudo the host user or hands a new workspace directory to them, and
  the built-in AIHub administrator's login (and default name) is `root`. The
  output line reads `The host runs as root, its HOME /root
  (<data-dir>/station/home); the workspace directory belongs to …`, and an
  image without the entry point is refused with `the workstation image has
  no enter-station.sh entrypoint`.
- **HOME.** The override adds `HOME: /root` and binds
  `<data-dir>/station/home` to `/root` (the installer makes it `0700`
  first and refuses a symbolic link there). The Mac's `kiri/start.mjs` binds
  the state volume's `home/` to `/root` the same way, through the volume's
  directory in Kiri (Kiri ignores `volume-subpath` and would mount the whole
  volume). `/root` and `/var/lib/polyforge/station/home` are one directory:
  the Pi and Claude Code logins, pf's configuration and git and ssh state
  stay where they were, survive an image swap, and paths already written
  either way keep working. The image is unchanged: its `HOME`, `PATH` and
  `MISE_*_DIR` still name the old path, which is the same directory.
- **Entry point and stage 0.** `enter-station.sh` refuses a
  `PF_STATION_USER` other than `0:0`, and stage 0 no longer switches users
  (`apps/workstation/boot/CONTRACT.md`, appendix F).
- **Where `~` is.** In the browser terminal, sessions and steps `~` is
  `/root`; a terminal still starts in the workspace root. 设置 › 主机 ›
  开发环境 › 系统软件包, on a host that is not root, now says to rerun the
  installer as root or with sudo.

An existing host gains the mount by itself: on Linux the next install,
`--upgrade` or 「升级镜像」 rewrites the override and Compose recreates the
station; on a Mac the first start after the app update replaces the
container, its start arguments having changed. Nothing else to do on a host.
The station recognises `/root` as the state's home by device and inode, so
its settings stay unlocked. `/root/…` and
`/var/lib/polyforge/station/home/…` are one directory on two mounts: a
rename between the two prefixes fails with `EXDEV`, so use one prefix per
operation. Run under sudo, the installer loses the shell's proxy variables
(sudo resets the environment) and drops them from the override; use
`sudo -E` or `sudo --preserve-env=https_proxy,no_proxy` to keep them.

Going back to dev.31: dev.31's installer rewrites the override with its two
binds and no `HOME`, and dev.31's Mac app replaces the container with its
own arguments. A failed upgrade that goes back to the previous image by
itself (the installer's exit 10, the Mac's reverted or held start) runs that
image without `HOME=/root` and the `/root` bind, still as root: a dev.31
image's station would otherwise take its HOME for an outdated image's and
lock its settings. Either way `HOME` is the old path again, the same
directory, so every file is still there. Only absolute `/root/…` paths a tool wrote during
rc.1 point at the image's empty `/root` under dev.31 and fail as not
found (the station's own paths go through the unchanged `PATH` and mise
directories); write such paths as `~/…` or the old path to keep them
working both ways.

## v0.3.0, deploy.sh applies the schema its target carries: the beta brings the workflow registry to a shared AIHub (polyforge#301, rc.1)

A shared AIHub running v0.3.0-dev.31 has the registry's program but not
its database: dev.31's deploy only took `deploy/sql/v0.3.0`, and a plain
range of tags never reaches `deploy/sql/v0.3.1` before a v0.3.1 tag, so
the registry routes stayed off (the page said 这个 AIHub 还没开通公共工作流).
`deploy.sh` now adds to its upgrade-SQL plan every `deploy/sql/<version>`
dir of the target's own tree that sorts after the running version — the
set the target's binary embeds, as `pf aihub migrate` already applies it
to a host's built-in AIHub; a dir whose own tag was never fetched no
longer slips through. Deploying v0.3.0-rc.1 over dev.31 therefore names
`v0.3.0` (its probe finds it applied: skipped) and `v0.3.1` (applied in
the window; a failed window runs its `rollback.sql`, and the dev.31
binary then recreates its three empty tables). The later formal v0.3.0
finds v0.3.1 applied and skips it. The retired internal `v2.x` dirs
never take part; a dir after the target on another major line is
refused.

**A `deploy/sql/<version>` dir is frozen from the first tag that carries
it, a dev or rc tag included.** Once rc.1 has shipped `deploy/sql/v0.3.1`,
an edit to it would be read as applied by its structural probe and never
run; `deploy.sh` refuses such a deploy, even with `--force` — a fix ships
as a new version dir.

For the AIHub's operator:

- Run the beta's dry-run first: its candidate line reads
  `v0.3.0 v0.3.1`. After the real deploy the registry answers (`pf
  workflows --public` carries no `registry_reason`).
- The deploying clone needs the running version's tag too (`git fetch
  --tags`): it is what the frozen check compares against. A clone that
  cannot list a tree's `deploy/sql` (a missing object) is refused.
- A downgrade is now judged by the two trees instead of the tags between
  them: it is refused (even with `--force`) when the running version's
  tree carries a `deploy/sql` dir the target's tree does not. Going back
  from v0.3.0-rc.1 to v0.3.0-dev.31 is allowed with `--force` — dev.31
  carries v0.3.1 and runs the registry on that store. A downgrade from
  v0.3.1 to a build that carries v0.3.1 is no longer refused. Going back
  from today's dev.31 (deployed without v0.3.1) to dev.30 is refused,
  although v0.3.1 was never applied there: check with its `probe.sql`
  (nonzero: not applied) and deploy dev.30 by hand, or stay on dev.31.

Rolling back to dev.31's `deploy.sh` brings back the old plan, which
leaves v0.3.1 to its own tag, judges a downgrade by tags and has no
frozen check; nothing on disk or on the wire changes.

## v0.3.0, the capability tier is gone (polyforge#316, rc.1)

A step's models are its own lists again, over one machine-level fallback,
the host default chain. The capability tier — a lane step's `model_tier`,
a lane's `defaults.tiers`, the workspace yaml's `tiers:`, the
`[step_tiers]` rows other than `default`, `pf override --tier` /
`--clear-tier`, the analysis report's 「步骤能力档建议」 section and the
Settings page 能力档 — is removed.

- **The chain.** `pf override --models` > `pf submit --models` > the
  workspace yaml's `steps.<project>.<step-id>.models` > the lane step's
  `model_candidates` > the yaml's `steps.<project>.default.models` > the
  host default chain (`cli.toml` `[step_tiers]` `default`) > the lane's
  `defaults.model_candidates`. Steps that named a tier — develop's
  `verification`, `publish` and `merge`, integrate's `collect`, `revert`
  and `close`, release's `release` and `deploy` — now run on the host
  default chain unless a list closer to them names their models. To keep
  a step on a cheaper model, name it: `steps.<project>.<step-id>.models`.
- **Only runnable pi models are dispatched.** A dispatch skips a `pi:`
  candidate the Cell's `step-agent/models.json` does not declare. A chain
  that loses every candidate falls back to the host default chain,
  narrowed the same way; when that is empty too the step runs on its
  harness's own default model and the daemon log names the step.
  `claude:` candidates are never skipped.
- **Old keys are accepted and never read.** A lane that still declares
  `model_tier` or `defaults.tiers` loads; `pf workflows check` warns
  `WFL-172`. A workspace yaml's `tiers:` section and a `cli.toml`
  `[step_tiers]` row other than `default` load too; `pf doctor`'s
  `workspace yaml` row warns naming each one. Delete them when you like;
  `pf config unset step_tiers.<name> --host` removes a row.
  `pf config set step_tiers.<name>` refuses any row but `default`.
- **Per-ticket overlays.** `pf override --tier` and `--clear-tier` are
  unknown flags; the station refuses a `tier` / `clear_tier` request field
  as unknown. A tier an older release recorded in a running capsule's
  overlay, or in this daemon's pending record of a queued ticket, is
  dropped as it is read: that step composes from the chain above.
- **Settings.** The 能力档 page is gone; Settings › Harness › 默认值
  edits the host default chain. A 子代理模型 of `tier:<name>` (Pi or
  Claude Code) is not converted: it reads as the harness's default
  (跟随父会话 for Pi, 沿用 Claude 默认 for Claude Code) until you pick
  主机默认回退链 (`default`). A custom subagent type's `model: tier:<name>`
  shows as invalid until you change it to `default`, `parent` or
  `inherit`.

Nothing to do on a host that set only `step_tiers.default`. A host that
set other rows: name those steps' models in the workspace yaml if they
should keep them.

Rolling back to dev.31: `cli.toml` keeps its format, so dev.31 reads it
as before. Lanes and capsule lane snapshots written by this release
carry no tier keys, which dev.31 accepts (its steps then compose down to
the `default` row). A 子代理模型 of `default`, or a type's
`model: default`, is not valid in dev.31: the setting reads as its
default and the type shows as invalid there.

## v0.3.0, the Mac app's red button, ⌘W and ⌘Q all quit it, after 「正在保存本机现场…」 (polyforge#332, rc.1)

Closing the Mac app's window — the red button or ⌘W, on a host page or on
the launcher — now quits the app, exactly as ⌘Q does. In dev.31 closing a
host page closed every page, stopped this Mac's host and showed the
launcher (「请稍候 · 正在等待本机清理…」, then 「本机已停止」); the app quit
only on a second close and ⌘Q. That middle page is gone.

- While this Mac's host runs, the window shows a box: 「正在保存本机现场…」
  with the seconds waited and a progress bar, and 「本机只停止、不删除，数据都
  保留。」 The host is stopped as before (`docker stop --time 90`) and kept;
  once it has stopped the app quits by itself, Dock icon included.
- A remote host is never stopped: its page only closes. When one was open
  the box adds 「远程主机只断开连接，不会停止。」 With only remote hosts open
  the app quits at once.
- A stop still running after 30 s adds 「停止本机比平常慢。可以继续等待，也可以
  强制退出。」 and a 「强制退出」 button; the box keeps waiting and quits when
  the stop ends. A stop that fails shows 「没能停止本机」 with the reason and
  「强制退出」; closing or quitting again then quits too. Either way the box
  says the host may still be running and that the next start takes it
  over, as after a crash. 「强制退出」 first clears a host key copied from
  设置 › 主机 off the clipboard, as a normal quit does (at most 2 s).
- An image upgrade running on a remote host still asks first (「镜像升级进行
  中，退出会中断升级」); 「仍然退出」 continues with the quit above.
- To move to another host, use the 主机 menu's 「切换主机」 (renamed from
  「主机列表」; same list, the local host keeps running) or the host page's
  own host menu.

The launcher page gains `polyforgeLauncher.onQuit` and `forceQuit` (the
Electron IPC `launcher:quit-status` and `launcher:force-quit`, taken only
from the launcher page's main frame and only while the box offers the
button; no host page and no step agent can reach them). The code keeps one
place for rc.2's background mode, where closing will only close the window
(`apps/client/src/main/app-quit.ts` `closeAction`).

Nothing to do on a host or an AIHub. Rolling back to dev.31 brings back its
close behaviour; nothing on disk or on the wire changed.

## v0.3.0, a session woken many times by background work shows only its current round (polyforge#328, rc.1)

A turn the agent is woken in many times — background work that ends
wakes it, a lane reporting back, say — no longer fills the page. Under
the user message, each wake (and each compaction of the context) starts
a round of the turn. While the turn runs, only the round since the last
wake is open; the rounds before fold under one line
「已唤醒 N 次 · M 条消息 · K 次工具调用」, each still showing its last reply,
which is often written to you. Ended, the turn folds as one, those
replies shown before its answer. Before, every round of a running turn
was open, often hundreds of rows. A turn with no wake reads as before.

- A page left open for hours no longer piles the calls of earlier turns
  under the last one: its fold counted them (「402 次工具调用」 under a
  turn of ten); nor, once a long turn ends, the turn's own first calls
  the page no longer holds; it now counts what a refreshed page counts.
- A turn that ended without an answer (stopped, or on a call) reads as
  it did while it ran, folded, also after a refresh; before, a refresh
  opened every row of it.
- A Claude session no longer shows a sub-agent's own background command
  as its background task, nor notes its end; an agent that stopped to
  wait for its own background work still shows running, and its end is
  noted once, when it finishes. Before, each such wait read as the
  agent's end. Claude still wakes the session for the wait: that round
  starts a round of its own on the page, with no line of its own.
- A compaction of the context leaves a line 「上下文已压缩」 in the
  conversation, Claude's and Pi's alike.
- A page that opens a session while the model thinks or writes a call's
  arguments names it at once (「思考中」, 「正在写 X 参数」).
- A pane divider removed while dragged (the window narrowed to one pane)
  no longer leaves its resize cursor over the panes.

Rolling back to dev.31 keeps every session: the compaction line and
the mark where a round starts with nothing to note are history rows
dev.31's page leaves out, and nothing else stored changed.


## v0.3.0, the phone keeps the main things and shows content in the first screen (polyforge#318, rc.1)

A phone — the Android or iPhone app at any width, or a touch browser up to
700 px wide — keeps the main things and leaves the rest to a computer or a
tablet: what it does not do has no entry there at all (owner 12-06). A
tablet's browser and a computer are unchanged; the phone app on a tablet
is a phone.

- Sessions: no tab bar. The session shown is named in the top bar, its
  status mark before the name; tapping the name opens the drawer, where
  sessions are switched (the phone app wider than 760 px keeps the
  rail beside the page, and the name moves the focus there). The host
  still saves the pane layout the phone opens sessions in; a split saved
  on a computer shows its selected pane alone. A prompt or an answer less than ten minutes after the
  last time shown has no time under it; tapping the message shows it with
  its actions.
- The top bar holds 工单, 团队消息, 文件 and 终端; the theme menu is gone
  (设置 › 外观 picks the theme) and the host button shows its icon and a
  dot for its state (green connected, amber reconnecting, red offline or
  refused).
- The drawer manages no workspace: no workspace ⋯, no 添加工作空间, no
  添加为工作空间, so no way to 数据迁移 either. A data page without a
  workspace says 「请在电脑或平板上添加工作空间。」.
- Files are read only: no 编辑, no edit toolbar.
- 回答提问 puts the question right under the work item's title, says
  「已完成 N/M 步」 beside the status and has no 「下次派发设置」. A work item's and a workflow's detail has one title row,
  「←」 then the name, instead of the page's head. The workflow list has no
  drafts; a draft left open as a wider touch screen turns into a phone's
  reads only, as before.
- AIHub: 运行态势 and 我的工单 only, always 只看我的. The sub-page and the
  lens are the visit's own: a phone never writes `dashboardTab` or
  `dashboardLens`, and a computer's saved ones do not move it. One head
  row holds the sub-pages, the AIHub and 「⋯」 (刷新, 管理 AIHub 连接, who
  reads, when); 运行态势 has five numbers (running, queued, awaiting my
  answer, lost, throttled); 我的工单 is the statuses' row over cards of two
  lines.
  No ops view, 执行池, 项目, 模型与 harness, filters or 「去设置 ›」 but the
  AIHub's own connection; an AIHub too old for 只看我的 says to look on a
  computer or a tablet.
- 设置 lists no 使用偏好, 开发环境, 项目, 用户 or 工作空间; 外观 has no
  会话宽度 or 窗格最小宽度, 连接 no 添加 AIHub, Git 与 GitHub no gh
  section, 健康检查 no button to a page a phone does not list. Opened at
  such a page from elsewhere, 设置 shows its name and 「请在电脑或平板上操作。」.

Nothing to do on a host. Scripts that drive the phone pages by the removed
entries (a session tab, the theme menu, a workspace's ⋯, 编辑, the AIHub
sub-pages and lens) find them on a computer only. Rolling back to dev.31
brings them back; no stored data changes, and the pane layout and the
AIHub choices a computer saved read as before.

## v0.3.0, upgrade a shared AIHub from Settings (polyforge#302, rc.1)

A shared AIHub's administrator can upgrade it from the Mac app: Settings
› AIHub › the AIHub › 「版本与升级」 shows the running version and the
channel's newest. 「设置 SSH 登录…」 saves a root SSH login to the AIHub's
server once (per AIHub address, prefilled from a host saved on the same
server); 「检查」 reads the server; 「升级…」 runs a drill first (read
only: from → to, the upgrade SQL, where the backup goes, the old backups
that would be deleted), then the upgrade once the new version is typed
again. There is no rollback button: a failed upgrade rolls itself back
(the page says so), and a manual one follows the commands deploy.sh
prints. The run lives on the server, so closing the app or losing the
connection does not stop it; 「检查」 finds it again.

What makes it work:

- **The Bundle channel carries the shared AIHub** (`aihub/amd64`,
  `aihub/arm64`): the image archive and a deploy package (deploy.sh,
  `sql/<version>/`, the compose example) under one signed envelope,
  built in every bundle and full release from the Bundle's own `aihub`.
  The channel's server needs its pf-channel reinstalled once
  (`tools/release/vm/PROVISION.md`); after aihub series are published it
  cannot go back to an older pf-channel without pruning them first.
- **`deploy.sh --on-server --package <dir>`** runs on the server from
  that package, configured by the running aihub container; the backup
  stays on the server, and it only upgrades.
- **One lock for both ways of deploying**: `<compose dir>/.deploy.lock`.

For the AIHub's operator:

- Before the first upgrade from Settings, check the deploy configuration
  of the command line deploy: `DEPLOY_LOCK_FILE` must be the
  `.deploy.lock` beside `COMPOSE_FILE` (deploy.sh refuses any other file
  now, exit 2), and `COMPOSE_FILE` must be the compose file the aihub
  container was started from (refused otherwise), so the two ways lock
  one file and never run at once.
- The server needs root SSH, Docker with the compose plugin, python3,
  zstd, rsync, flock and curl; the aihub container must be the compose
  service with `/data` bind-mounted (a named volume is refused) and port
  8080 published on the host. To keep more (or every) old backup, write
  `all` or a number into `.deploy.keep` beside the compose file; the drill
  names any backup the upgrade would delete.
- A release now refuses to cut the deploy package when a
  `deploy/sql/<version>` dir some shipped version carried has changed;
  the package seals its SQL files, and the server checks them.
- A backup made from Settings stays on the server
  (`aihub-backup-<version>-<time>` beside the data directory); keep an
  off-host copy with the command line deploy, which still makes one.
- Going back to v0.3.0-dev.31 is unaffected: nothing here changes the
  AIHub's data, and dev.31's deploy.sh deploys and rolls back as before
  as long as it locks the same file.

## v0.3.0, the release kit no longer needs the old /bundle channel server (polyforge#337, rc.1)

The development releases go to the distribution channel only
(`PF_RELEASE_DL_ORIGIN`, the distribution VM, the channel mirror). The
old channel, `/bundle/dev` and `/bundle/dev2` on the old machine's
`pf286-dev-bundle-http`, is retired, so `tools/release` stops depending
on it:

- `baseline` records the Docker state without requiring
  `pf286-dev-bundle-http` to run; `docker-restore` still proves that every
  container running at the baseline was not restarted.
- `preflight` no longer asserts `/bundle/dev` and `/bundle/dev2` from the
  release data's `public/`, no longer compares them online and no longer
  copies `W/channel-before/`. The distribution channel's checks (newer
  than every live series, the VM read-only, both certificates) stay.
- The release config no longer requires `PF_RELEASE_LEGACY_ORIGIN`. A line
  that still names it is accepted and not read; the template drops it.
  The release data's `public/` and `Caddyfile` have no reader any more.
- `cleanup_prefix` still never removes `pf286-dev-bundle-http`, should a
  machine still run it. The handoff no longer reports the old server.
- The Mac package's generic `UPGRADE.md` never used `{{VIA}}`; it is now
  the last full release, like `{{PREV}}`.

Nothing to do on a release machine. Rolling back to dev.31's kit: it still
requires `PF_RELEASE_LEGACY_ORIGIN`, the old server running and its
`public/` files, so keep that line in the release config while the
rollback window is open; this kit accepts it unread.

## v0.3.0, the release kit's rehearse copies across mounts and provision needs a DNS answer (polyforge#337, rc.1)

Two release-kit defects that only showed on a host container, where the
release data under the home and the run directory in the workspace are
two mounts of one filesystem:

- `rehearse` chose between a hard-link copy (`cp -al`) and a full copy of
  the channel mirror by comparing `st_dev`. Two mounts of one filesystem
  share `st_dev`, yet Linux refuses `link()` between them (EXDEV), so every
  file failed and `rehearse` stopped. It now tries one probe link from the
  mirror into the run directory (`can_hardlink` in `lib/common.sh`) and
  copies the whole mirror when that fails.
- `vm/provision.sh` turned the `dl` site off whenever `dig` printed
  something other than the VM's address, including when `dig` was not
  installed: the Caddyfile then lost the `dl` site and every download
  broke. It now stops before reaching the VM when `dig` is missing, the
  query fails or there is no answer; only an answer that names another
  address leaves `dl` out.

Nothing to do on a release machine beyond having `dig` (dnsutils /
bind-utils) before running `vm/provision.sh`. Rolling back to dev.31's
kit brings both defects back; no file format changes.

## v0.3.0, 数据迁移 finds docker in the old machine's ~/.local/bin (polyforge#319, rc.1)

数据迁移 logs in to the old machine over SSH and checks for docker
there. That check ran in the SSH login's own PATH, which is sshd's and has
no `~/.local/bin`; a v0.3 host's container engine puts its docker exactly
there, so such a machine was reported as 「那台机器上没有 docker」 and its
containers could not be listed. The check now also looks for
`~/.local/bin/docker`, and every docker command of that migration uses the
path it found. Machines with docker on the usual PATH behave as before.

Nothing to do on upgrade. A migration started on rc.1 and continued after
rolling back to dev.31 runs `docker` by name again: on such a machine its
container steps stop with an error saying docker was not found (start the
migration again after the rollback); on other machines nothing changes.

## v0.3.0, one analysis round per ticket across machines (polyforge#246, rc.2)

Until now `pf file analysis redo` and the create-time analysis only
refused a second round on the same machine: two machines sharing one AIHub
could each start a round on the same ticket and overwrite each other's
`## 分析`. The round now lives at the AIHub, as the ticket's lease of the new
`analysis` kind (one holder per ticket, 300 s on the AIHub's clock, renewed
every 60 s while the ticket has a request queued, a redo being prepared or
an analysis task running on the holding machine):

- a redo or a create-time analysis registers the round before anything is
  queued, spawned or written; a ticket another machine's round holds is
  refused (`DAEMON-409`, the AIHub's `CORE-409 LEASE_HELD`) naming that
  machine, the round and its expiry — the redo leaves the ticket unchanged,
  the create says 未安排分析;
- the redo marker and every draft write carry the round as the PATCH's new
  optional `lease_fence`; a round that lapsed, was released or was taken
  over is refused (`CORE-409 LEASE_LOST`) with the ticket byte-identical;
- a machine that crashes holding a round blocks the others for at most 5
  minutes; a restarted machine releases its old rounds and registers its
  replayed requests again.

Upgrade order: the AIHub first, then every machine. A machine on this
release refuses redo and the create-time analysis against an older AIHub,
with an answer saying the AIHub must be upgraded first (the older AIHub
does not serve the `analysis` kind). A machine still on the previous
release keeps working against the new AIHub but registers no round and
fences no write, so the one-round guarantee holds once every machine runs
this release.

No table changes and no `deploy/sql` step: a round is a row of the
existing `leases` table. Rolling the AIHub back to rc.1 leaves any
`analysis` rows unread (rc.1 only reads the `landing` kind) and they lapse
harmlessly; roll the machines back first, since an rc.2 machine refuses
analyses against the rc.1 AIHub. The machine's new
`<data-dir>/analysis-leases.json` (request ids only, no token) is ignored
by rc.1.

## v0.3.0, alerts for a silent host and a rate-limiting model, as AIHub team messages (polyforge#296, rc.2)

A host whose operator is an AIHub admin now patrols its AIHub every 60 s
(each Cell's station, on its own AIHub) and raises two alerts:

- **主机失联** (`machine_lost`): a machine whose last heartbeat is at
  least 10 minutes old and whose last heartbeat held a work item (a
  machine that went quiet with nothing in hand — a closed laptop — is not
  a loss). It clears at the machine's next heartbeat.
- **模型限流** (`rate_limit`): a harness and model with at least one job
  in a rate-limit backoff (`throttled` in the fleet's live view) at every
  patrol for 5 minutes. It clears after 10 minutes without one.

AIHub judges nothing: it keeps the records and the settings. A key
(`<kind>:<subject>`) has at most one open record, an open is atomic and a
clear is conditional, so when several admin hosts patrol at once exactly
one of them opens or clears a record, and only that request posts the
record's team message — 「【告警】…」 or 「【已恢复】…」 — to the group
conversation the settings name, inside the same transaction. No group
set, a group deleted, or a patrolling admin who is not in it: the record
still changes and lists, and no message goes. A cleared record is kept 30
days.

`pf fleet alerts [--all] [--json]` lists the open records (`--all`: the
cleared ones kept too); every key sees the rate-limit records and a
machine-lost record shows only to admins and the machine's operator.
`pf fleet alerts config [--group G] [--machine-lost-minutes N]
[--rate-limit-minutes N] [--json]` shows the settings and, with a flag,
writes them (an admin only): the group by id or by the name of a group you
are in (`--group ""` stops the messages), machine-lost 3–1440 minutes,
rate-limit 1–120, and 0 turns a kind off. The routes are `GET
/api/v1/alerts[?state=open|all]` and `GET /api/v1/alerts/settings` (any
key), `POST /api/v1/alerts`, `POST /api/v1/alerts/{id}/clear` and `PUT
/api/v1/alerts/settings` (an admin). A step agent reaches none of them: a
step process holds no AIHub key and the station's `/aihub` proxy refuses
a step or task agent.

Known limits: the patrol runs on the admins' hosts, so when every admin
host is down — or a team's only host is the one that went silent — no
host raises the machine-lost alert. A host whose operator is not an admin
does not patrol (it checks again every hour), and neither does one whose
AIHub predates the routes. A patrolling host keeps the 5-minute and
10-minute windows in memory: a station restart starts them again.

The tables ship as `deploy/sql/v0.3.3` (purely additive, one transaction,
run-once by its probe — `0` once both tables and the open-key index
exist; a binary carrying the version that opened the store first already
created them):

```sql
-- deploy/sql/v0.3.3/upgrade.sql — alert records and settings (polyforge#296).
CREATE TABLE IF NOT EXISTS alerts (
  id          TEXT PRIMARY KEY,
  key         TEXT NOT NULL,
  kind        TEXT NOT NULL,
  subject     TEXT NOT NULL,
  operator_id TEXT,
  detail      TEXT NOT NULL DEFAULT '',
  opened_at   TEXT NOT NULL,
  opened_by   TEXT NOT NULL REFERENCES users(id),
  cleared_at  TEXT,
  cleared_by  TEXT REFERENCES users(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_alerts_open_key ON alerts(key) WHERE cleared_at IS NULL;
CREATE TABLE IF NOT EXISTS alert_settings (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  group_id             TEXT,
  machine_lost_minutes INTEGER NOT NULL,
  rate_limit_minutes   INTEGER NOT NULL,
  updated_by           TEXT NOT NULL REFERENCES users(id),
  updated_at           TEXT NOT NULL
);
```

Rolling back:

- A shared AIHub whose deploy fails after the switch runs the version's
  `rollback.sql` in the same window: both tables go, and with them the
  records and settings written in the failed window (alert history only;
  the hosts judge the conditions again). A later downgrade across v0.3.3
  is refused by `deploy.sh`.
- A host's built-in AIHub going back to rc.1: the rc.1 `pf` does not embed
  v0.3.3, refuses the store as `aihub-schema-newer`, and the launcher
  restores the snapshot taken before the upgrade (the alert records and
  settings written since stay in the quarantined store).
- An rc.1 host on an rc.2 AIHub never patrols and never calls the routes.
  An rc.2 host on an older AIHub finds no alert route: its patrol stops
  for an hour at a time with one log line, and `pf fleet alerts` fails
  naming the AIHub as too old.

## v0.3.0, the Android app notifies the paired hosts' alerts, and a throttled job names its model between dispatches (polyforge#296, rc.2)

The host has a new read, `GET /api/alerts`: the open alert records of
every serving Cell's AIHub, each Cell's `alerts` (`id`, `kind`,
`subject`, `detail`, `openedAt`), or `unsupported` for an AIHub before
alerts, or `error` when the read failed. The host login only — a
browser's or a paired phone's; a step or task agent has none and gets
401.

The Android app (0.3.0-rc.2, versionCode 9) reads it from every paired
host once a minute while it runs — in the foreground, or in the
background while 「后台保持连接」 keeps it — and posts 「主机失联 · …」 /
「模型限流 · …」 on the new channel 「告警」; when a record is no longer
open its notification is replaced by a quiet 「已恢复 · …」 (channel
「告警已恢复」, gone after an hour). 设置 → 告警通知 turns them off or
mutes them for 1 or 8 hours on this phone; when the mute ends, what is
still open is notified. The app asks for the notification permission
once (Android 13+). It has no push service: with the app's process gone,
nothing is notified until it runs again. Its own reads use the latest
device login (a new one only when that is gone, shared with the page),
so the page is never logged out by them.

The fleet's live summary (`pf fleet live`, the AIHub's live view) now
names the harness and model of a job waiting out a rate-limit backoff:
the step's candidate, or `pi` alone for pi's default model. Before, such
a job had neither between dispatches, so a rate-limit alert could not
say which model it was about.

Nothing to do on upgrade. Back on rc.1: the rc.1 host has no `/api/alerts`
— the rc.2 app reads its 404 as "this host has no alerts" and notifies
nothing for it; an rc.1 app never asks. The two notification channels
stay on a phone that goes back to the rc.1 app, unused.

## v0.3.0, a host restarted within a second is no longer refused by its AIHub (polyforge#298, rc.2)

A host signs every request it sends its AIHub with the machine key. The
signature covered the request and its second only, so two identical
requests in one second carried the same signature and the AIHub refused
the second one as a replay (`AUTH-401 machine signature replayed`). A
host restarted within a second of its last heartbeat was refused and
waited two minutes before it reconnected; a scheduled job re-run right
after a crash could be refused the same way.

Every signed request now carries a fresh random nonce in a new
`X-PF-Nonce` header, and the signature covers it. The AIHub remembers
nonces instead of signatures: two identical requests in one second both
pass, the same nonce sent again is still refused.

Upgrade the AIHub first, then the hosts, as every release does. The new
AIHub still accepts the old signature (no `X-PF-Nonce`) from a host not
upgraded yet and treats it as before, so the hosts keep working while
they wait. Nothing stored changes.

Rolling back to rc.1: roll the hosts back first, then the AIHub. An rc.1
AIHub does not know the nonce and refuses every request an rc.2 host
signs (`AUTH-401 machine signature is missing, invalid, or out of the
±300 s window`); the host shows its AIHub as unreachable until one of
the two matches the other again.

## v0.3.0, the Mac host can keep running in the background (polyforge#331, rc.2)

设置 › 主机 › 此主机 › 资源与安装 on the Mac app gains 「运行方式」: 「前台（默认）」,
which is the rc.1 behaviour, or 「后台持续运行」. The choice applies from the
next start of this Mac's host; while it differs from the running host's
mode the section says 「尚未生效」 and offers 「立即重启」, which restarts only the
host container (the Kiri engine is left as it is) after asking.

In the background mode:

- The red button and ⌘W close the window only: the host pages close, the
  Dock icon goes and Polyforge stays in the menu bar, the host running on.
  The menu bar item shows the host's state (checked against Kiri every 30 s
  and on wake) with 「打开 Polyforge」, 「停止本机并退出」 and 「退出 Polyforge（本机
  继续运行）」.
- ⌘Q, the Dock's 退出 and install-mac.sh's quit leave the host and the Kiri
  engine running; phones and other machines stay connected. The next start
  of Polyforge takes the container over when its configuration is the same,
  or replaces it when a new image or setting needs that, and says which on
  the start page's container step. The update dialog says the host keeps
  running.
- 「停止本机并退出」, and a shutdown or logout in either mode, stop the host
  behind 「正在保存本机现场…」 first.
- An optional 「登录 Mac 时自动打开 Polyforge 并启动本机」 adds macOS's own login
  item; opened that way, Polyforge starts the host into the menu bar with no
  window. macOS may ask for approval under 系统设置 › 通用 › 登录项.
- The app does not keep the Mac awake: during sleep the host pauses and is
  unreachable, and resumes on wake.

The mode is `local-mode.json` in the app's data folder, written only for the
background mode. The local page's new bridge members (`hostMode`,
`setHostMode`, `restartForMode`; Electron IPC `local-workstation:host-mode`,
`local-workstation:set-host-mode`, and `local-workstation:restart` with
`'mode'`) answer only this Mac's own host page; no step agent can reach them.

Nothing to do on a host or an AIHub. Rolling back to rc.1: rc.1 ignores
`local-mode.json` and runs in the foreground; a container that rc.2 left
running is taken over by rc.1's next start (same configuration) and stopped
when rc.1 quits. A login item added by rc.2 stays and opens rc.1 at login
in the foreground; remove it under 系统设置 › 通用 › 登录项 if unwanted.
Nothing on the wire or in an AIHub changed.

## v0.3.0, 网页 tabs load dev pages from a preview port of their own, the Mac app's too (polyforge#333, rc.2)

A host now has a **preview origin**: its own name on another port, where the
station serves dev servers' pages (`/preview/<port>/`) and the 网页 tab's
frame page (`/frame/`) and nothing else. The 网页 tab loads a port from
there, so a dev page is of another origin than the host page: its scripts
can no longer reach the host page's window (in the Mac app, the app's
bridges on it: the host key, adding hosts, SSH installs) nor call the
host's `/api` with the owner's login. With that the Mac app opens 网页 tabs
again (a port's row, a reply's link; ⌘-click opens its preview window), and
a browser's 网页 tab, 新窗口 and ⌘-click open the preview origin's address.
The host's own `/preview/` stays for phones and pasted links but is never
framed (403). `GET /api/preview/ports` names the origin (`origin`), and the
page under `/app/` carries `Content-Security-Policy: frame-src <it>`.

Where it is, by how the host is reached:

- Mac app, local host: `http://127.0.0.1:30144` beside `30143`. The app's
  first start after the upgrade recreates the host container with the
  second port (its configuration changed); nothing to do.
- Linux host: the installer publishes `--preview-port` (default 8443 when
  `--port` is 443, else `--port` + 1) on the host's address, to the
  station's port over HTTP or to a second Caddy site on 8443 over HTTPS,
  and writes `PF_STATION_PREVIEW_ORIGIN` into the override. A host
  installed before gets it with `install-workstation.sh --upgrade` (the Mac
  app's 「升级镜像」 runs it). Open the port in a firewall or security group
  as you did the host's port.
- Until a Linux host has run the new installer it names no preview origin:
  a desktop browser then opens no 网页 tab either (rc.1's same-origin tab is
  gone) and a port opens in a page of its own.
- `--upgrade` without `--preview-port` whose default port another container
  or program holds goes on without one and prints why; rerun it with
  `--upgrade --preview-port <free port>`. A fresh install refuses a taken
  one before changing anything.
- Through an SSH tunnel or an outer proxy, forward the preview port too,
  on the same port number as on the server (the browser's Host must match
  `PF_STATION_PREVIEW_ORIGIN`, as for the host's own port), e.g.
  `ssh -L 3027:127.0.0.1:3027 -L 3028:127.0.0.1:3028 server`. Without it
  the tab says the preview port does not answer and offers 在新窗口打开.
- 对外访问 (ts.net): `https://<name>:8443`, which the host serves beside 443
  by itself (`tailscale serve --https=8443`); a host already connected gets
  it on its next serve self-heal.

Rolling back to rc.1: rc.1's station reads no `PF_STATION_PREVIEW_ORIGIN`,
so a request to the preview port (the published port, Caddy's 8443 site,
the tailnet's :8443) names no origin of it and is refused with 403 「请求的
Host 地址不属于此主机。」; rc.1's installer `--upgrade` reads the host's port
from the first published line, which stays the host's, and drops the
preview port; the rc.1 Mac app recreates its container with one port.
`client-state.json`, `auth-sessions.json`, the station socket and AIHub data
do not change.

## v0.3.0, each Harness edits its AGENTS.md in Settings (polyforge#334, rc.2)

设置 › Harness › Pi / Claude Code has a sixth tab, 「AGENTS.md」: the
Harness's global instructions file in a text area. Claude Code's is
`~/.claude/CLAUDE.md`; Pi's is the one file Pi reads in `~/.pi/agent`
(the first of `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`,
`CLAUDE.md`, `CLAUDE.MD` that exists, else `AGENTS.md`). A missing file
shows blank and the first save creates it (0600); a save replaces the
file atomically, keeps an existing file's permissions, writes through a
symlink, and is refused when the file changed elsewhere since the page
read it. The native sessions the host starts read the file when they
start, so a save reaches the next new session; work-item steps and tasks
and the 项目内隔离 / 只读隔离 sessions do not read it, as before. A phone
only says 「AGENTS.md 请在电脑上编辑。」. The route takes the host login, so
a step agent cannot reach it.

Nothing to do on upgrade. Rolling back to rc.1 removes the tab; the
files stay where the Harnesses have always read them, so what was saved
keeps applying.

## v0.3.0, the phone drawer's page links sit closer (polyforge#335, rc.2)

On a phone's touch screen, the drawer's page links (工单, 记忆, 工作流,
AIHub) were 45 px apart: 44 px rows with 1 px between them. They are
now 36 px rows with no gap, below the 44 px touch target (the owner
accepted that for this group). The group's foot is 2 px above its line
instead of 3. 工作空间 and the session list start 36 px higher (the
first session row moves from y 331 to 295). The icons and the text keep
their sizes; 设置 and 端口 at the drawer's foot stay 44 px. A desktop is
unchanged.

Nothing to do on upgrade. Rolling back to rc.1 brings back the 44 px
rows and their 1 px gaps.

## v0.3.0, a phone refreshes a session by pulling up at its newest end, and a refresh reconnects a silent watch (polyforge#336, rc.2)

A session's newest messages are at the bottom, and its top already
loads older ones. On a phone (the Android or iPhone app, or a touch
browser up to 700 px), the history now refreshes from the bottom: when
it is already at its newest end, pull up and let go past 64 px. A thin
note at the foot reads 「继续上拉刷新」, then 「松开刷新」, then
「正在刷新…」. A pull let go short does nothing. A desktop still
refreshes by pulling past the top, as before.

A refresh now also drops the session's watch and watches again, besides
reading the history and the status. This covers a watch that still
looks connected but no longer gets events, as after a phone slept or
changed networks without a visibility change. A host that keeps the
session's journal resumes the watch where it stood, so a streaming reply
stays whole; otherwise the new watch joins the reply as it stands. The
page also watches again by itself on `pageshow` from the back-forward
cache and on `online`, and on `focus` or becoming visible after 20 s or
more away.

Nothing to do on upgrade. Rolling back to rc.1 brings back the pull at
the top on a phone and refreshes without watching again.
## v0.3.0, 建工单 can open a session that files the work item (polyforge#339, rc.2)

建工单 had only its form, and many work items need a conversation before
their scope and acceptance can be written down. Off a phone the dialog
now has 「在会话里建」 beside the form's own button, usable once an
AIHub·项目 is chosen. It reads this host's workspaces again and opens a
new session, with the default Harness, in the one that maps that
project — several are offered to pick from, and none says to bind the
project in 设置 › 工作空间 first and opens nothing. The session's message
box holds the opening words (the project, how to file it with the
polyforge skill and `pf file create`, then 「想做的事：」 and what the form
held), for the owner to finish and send. A session reply's
`project#N` now opens that work item on the work page, as a team
message's link does; a bare `#N` in a session stays text.

Nothing to do on upgrade. A phone keeps the form only. Rolling back to
rc.1 takes the button and the reply links away; no stored data changes.

## v0.3.0, files a host makes are readable by other users (umask 022) (polyforge#340, rc.2)

A host used to run everything under umask 077: files made in a terminal,
by a session, by a work item's step or by a tool install came out 600 and
folders 700. Anything that hands files to another user or to a container
then failed to read them — an image build reading a `node_modules` that
`npm ci` made, an archive packed for someone else, a mount a container
reads as its own user. The host now runs under umask 022, as most machines
do: new files are 644 and folders 755.

What holds credentials and the host's state stays private by its own
explicit modes, not by the umask: the state directory and HOME are 0700,
and the station's and the launcher's state files, model connection keys,
pf's configuration files and the sockets are 0600.

设置 › 主机 › 健康检查 has a new row, 新建文件的权限 (under 磁盘与清理):
it shows the umask the host's terminals, sessions and steps get, 正常 at
0022 and a reminder when the group or other users cannot read new files.

Nothing to do on upgrade: the Bundle update brings it (the launcher sets
the umask itself, whatever image the host runs); `pf` run with
`docker exec` gets it once the host image is updated too. Files made
before keep their modes; to open up an existing tree, run
`chmod -R go+rX <folder>` in a terminal. Rolling back to rc.1 brings back
umask 077 for new files; files made meanwhile stay as they are.

## v0.3.0, a saved image runs by its name after a load into another Docker; how containers on a host differ from Docker (polyforge#341, rc.2)

The host's `docker save` (the wrapper that completes Kiri's archive into
an OCI layout) wrote the image's short name into `index.json`
(`busybox:1.37`). Docker 29's containerd image store loads such an
archive and lists the image, but looks images up by their normalized
name, so `docker run busybox:1.37` in, for example, a Docker-in-Docker
container said the image was not there and tried to pull it. The name is
now written as Docker's own save writes it, `docker.io/library/busybox:1.37`;
the archive's members, the image ID and the manifest digest are unchanged.

The host README has a new list, 「在主机里用容器：和 Docker 的差异」, of the
ways Kiri behaves unlike Docker, each with what to write instead: a new
network's bridge comes up only with its first container, `ps` shows the
host's own engine, a user namespace that maps only uid 0 cannot enter a
workspace directory a non-root user owns, `--init` runs `kiri-init`, and
`docker build` runs BuildKit in a container `docker ps -a` lists.
`apps/workstation/kiri/compat-probe.sh` probes each of them on a machine.

Nothing to do on upgrade: the Bundle update rewrites the wrapper's helper.
Archives saved before keep the short name; load them by image ID and tag
them again (`docker tag <ID> <name>`) where a Docker 29 store must find
them by name. Rolling back to rc.1 brings back the short name.

## v0.3.0, a message sent into Claude's own turn waits for it and goes once (polyforge#342, rc.2)

When background work woke Claude and it ran a turn by itself, a message
sent into that turn was refused (Claude takes no steer into its own turn)
and the page kept it under the message as 「未送达：这一轮由 Claude 自行发起，
暂不能插话；请等它结束后再发。」 with 「重试」 and 「改后重发」. The red line
stayed after the turn ended and the session read 「空闲」, until the user
acted on it.

The page now queues such a message instead: it waits in the session's send
queue above the composer with 「本轮结束后发送」 (polyforge#381 describes the
queue), and once the session is idle again it goes as the next prompt and
the row goes. It keeps the request ID minted when it was queued, so a
reload, a reconnect or a lost answer sends it once; if another turn starts
before it goes, it waits for that one too. Desktop and phone behave the
same. The host service is unchanged: the queue lives in the page, so a page
closed when the turn ends sends the message the next time it is open.

Nothing to do on upgrade. Rolling back to rc.1: see polyforge#381 — a
message still waiting in the queue is not sent by rc.1.

## v0.3.0, work items have ten main states and new doors move them (polyforge#346, rc.2)

A work item's status now says where it stands without reading anything
else. The seven old words become ten:

| status | meaning | old word |
|---|---|---|
| `draft` | being written; no lane, or not handed over yet | `queued` (no lane) |
| `needs_owner` | waits for the maintainer (an unconfirmed analysis, a gate) | `queued` (unconfirmed analysis) |
| `ready` | may be claimed | `queued` (lane bound) |
| `running` | a session holds it | `running` |
| `paused` | a session holds it, stopped | `paused` |
| `parked` | the run stopped and waits for a person | `blocked` |
| `wrapping` | the run finished; its wrap-up still holds the session | none |
| `done` | finished | `wrapped` |
| `canceled`, `failed` | unchanged | unchanged |

What changes for a user and a script:

- **One judge of every move.** The legal pairs and the door that owns each
  live in `conformance/tables/wi-status.json`; AIHub refuses any other
  move with `CORE-409` reason `ILLEGAL_TRANSITION`, naming both statuses
  and the door. Claims take `ready` only: a `draft` or `needs_owner` work
  item is not claimable, even with a lane bound.
- **The preparation door.** `POST /api/v1/work-items/{id}/transition`
  `{from, to, note}` moves among `draft`, `needs_owner` and `ready`,
  compare-and-set on `from` (`CORE-409 STATUS_CHANGED` when the status
  moved first). A content `PATCH` may carry the same move as its
  `transition` field, in the write's own transaction. `pf file create
  --bundle` and `pf file edit --bundle` still hand the work item over
  (draft → ready), an analysis written with the unconfirmed marker moves
  it to `needs_owner`, `pf file analysis confirm` moves it to `ready`,
  and `pf submit` moves a prepared one to `ready` before claiming:
  binding a lane is still enough to submit.
- **A session's end.** A finished run moves to `wrapping` first (its
  session kept, repeatable) and then to `done`;
  a session end can no longer write `done` straight from `running`.
  `failed`, `parked` and back to `draft` clear the session. An operator's
  pause never goes to `wrapping`; only a daemon replaying a run that had
  already finished does. `pf ops end-session` (force-end) also takes a
  `wrapping` work item back to `ready`.
- **Parked.** `resume-blocked` is gone; `POST
  /api/v1/work-items/{id}/resume-parked` `{to: ready|draft,
  accept_lost_work}` takes its place: `ready` keeps the seal for another
  round on the same branch, `draft` clears it for a new direction. The
  seal key in attrs is now `parked_seal`. `pf resume` opens it (`--replan`
  for back to draft). A parked work item waits on `owner`, as a
  `needs_owner` one does.
- **Cancel and wrap.** Cancel takes `draft`, `needs_owner`, `ready`,
  `paused` and `parked`; a `running` or `wrapping` work item is paused or
  force-ended first. `pf wrap` closes a prepared or parked work item as
  `done`; `pf wrap --fail` is gone (a failure is the run's own verdict).
- **Where a work item came from.** A new `source` column: `human`, `ai`
  or `schedule:<name>`. AIHub trusts a body's `source` only on a
  machine-signed create; the station stamps it (a create the page makes
  is `human`; a create through the station's `/aihub` proxy is `ai` — a
  `pf file create` too, run by a person in a terminal, a session agent
  or a script; a step's filing `ai`, a step whose `hub.attrs` lists
  `claim_for` keeps its scheduled work item's `schedule:<name>`). Only a
  `schedule:<name>` create with a lane may be filed straight as `ready`.
  `pf queue --source human|ai|schedule|schedule:<name>` filters by it.
- **Relations.** Dependencies take two more kinds, `fixes` and
  `follows_up`, which hold nothing back; a create may carry
  `relations: [{kind, from}]`, written in the same transaction (`pf file
  create --relation KIND:ID`, `pf file dep add --kind`).
- **Reserved attrs.** `current_step` (`{step, since, machine}`) is written
  by the daemon holding the session as each step starts and cleared when
  the session ends; `claim_for` (`{user, reason: "fixes:<id>"}`) is written
  only by a step whose `hub.attrs` lists it, through the station, and
  cleared by the claim. A create and a plain attrs write refuse both, and
  `pf step hub attrs` refuses `current_step` whatever the lane lists.
- **Old words are refused.** `pf queue --status queued` (and `blocked`,
  `wrapped`) is `CORE-400`; the lanes, scripts and pages use the new
  words. Error reason `ADOPT_NOT_QUEUED` is now `ADOPT_NOT_IN_PREPARATION`
  and `NOT_BLOCKED` is `NOT_PARKED`.

The store change ships as `deploy/sql/v0.3.2`: one transaction that
rebuilds `work_items` (the new status CHECK, the `source` column) and
`wi_dependencies` (the two new kinds), creates every index on them again
and fails when a rebuilt table breaks a foreign key. A `queued` row whose
first analysis section holds the unconfirmed auto-analysis marker (the
same test as `pf file analysis`'s) becomes `needs_owner` and waits on
`owner`; another `queued` row becomes `ready` with a lane bound and
`draft` without; `blocked` becomes `parked`, `wrapped` becomes `done`,
`blocked_seal` moves to `parked_seal`, every row's `source` is `human`.
`updated_at` and the event history are not touched. Its probe answers `0`
once `work_items` carries the new CHECK and the column and
`wi_dependencies` admits `follows_up`:

```sql
-- deploy/sql/v0.3.2/upgrade.sql — the work-item main states.
--
-- Applied by .polyforge/deploy.sh INSIDE the switch window, and by
-- `pf aihub migrate` to a host's built-in AIHub, as ONE SQLite transaction
-- (see docs/upgrade.md). SQLite cannot change a CHECK in place, so
-- work_items and wi_dependencies are rebuilt (create, copy, drop, rename, with
-- the runner's connection having foreign_keys OFF, as for v0.3.0) and every
-- index on them is created again. The rows keep their bytes except:
--   status  queued with an unconfirmed auto-analysis marker in its
--           analysis section -> needs_owner (waiting_on owner when it
--           had none); other queued -> ready when a lane is bound, else
--           draft; blocked -> parked; wrapped -> done.
--   source  new column, 'human' on every existing row.
--   attrs   the blocked_seal key moves to parked_seal.
--   kind    wi_dependencies admits fixes and follows_up.
-- updated_at and wi_events are not touched. The marker test is the same
-- as AnalysisUnconfirmed (internal/common/workflow/analysis.go): the
-- first `## Analysis` / `## 分析` section, up to the next level-one or
-- level-two heading, holds a line that trims to
-- `<!--\s*pf:auto-analysis\s+\S+\s+unconfirmed\s*-->`;
-- upgrade_v032_test.go holds the two equal. The last two statements fail
-- the transaction when a rebuilt table breaks a foreign key.
CREATE TEMP TABLE v032_section (id TEXT NOT NULL, line TEXT NOT NULL);
INSERT INTO v032_section (id, line)
WITH RECURSIVE walk(id, rest, line, st, body) AS (
  SELECT id, content || char(10), '', 0, 0 FROM work_items
   WHERE status = 'queued' AND content IS NOT NULL
  UNION ALL
  SELECT id,
         substr(rest, instr(rest, char(10)) + 1),
         trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)),
         CASE WHEN st = 0 THEN (CASE WHEN (substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 1, 2) = '##' AND length(substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 3)) > length(ltrim(substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 3), char(9,10,12,13,32))) AND ((substr(lower(replace(ltrim(substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 3), char(9,10,12,13,32)), 'ſ', 's')), 1, 8) = 'analysis' AND (length(lower(replace(ltrim(substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 3), char(9,10,12,13,32)), 'ſ', 's'))) = 8 OR substr(lower(replace(ltrim(substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 3), char(9,10,12,13,32)), 'ſ', 's')), 9, 1) NOT GLOB '[A-Za-z0-9_]')) OR substr(ltrim(substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 3), char(9,10,12,13,32)), 1, 2) = '分析')) THEN 1 ELSE 0 END)
              WHEN (substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 1, 2) = '# ' OR substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 1, 3) = '## ') THEN 2 ELSE 1 END,
         CASE WHEN st = 1 AND NOT (substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 1, 2) = '# ' OR substr(trim(substr(rest, 1, instr(rest, char(10)) - 1), char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288)), 1, 3) = '## ') THEN 1 ELSE 0 END
    FROM walk WHERE rest <> '' AND st < 2
)
SELECT id, replace(replace(replace(replace(line, char(9), ' '), char(10), ' '), char(12), ' '), char(13), ' ')
  FROM walk WHERE body = 1;
CREATE TEMP TABLE v032_unconfirmed (id TEXT PRIMARY KEY);
INSERT OR IGNORE INTO v032_unconfirmed (id)
SELECT id FROM (
  SELECT id, ltrim(substr(b1, instr(b1, ' ')), ' ') AS c, instr(b1, ' ') AS sp FROM (
    SELECT id, ltrim(substr(a1, 17), ' ') AS b1, a1 FROM (
      SELECT id, ltrim(substr(line, 5), ' ') AS a1 FROM v032_section WHERE line GLOB '<!' || char(45, 45) || '*'
    ) WHERE a1 GLOB 'pf:auto-analysis *'
  )
) WHERE sp > 1 AND c GLOB 'unconfirmed*' AND ltrim(substr(c, 12), ' ') GLOB char(45, 45, 62) || '*';
CREATE TABLE work_items_v032 (
  id           TEXT PRIMARY KEY,
  seq          INTEGER NOT NULL,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  goal         TEXT NOT NULL,
  content      TEXT,
  parent_id    TEXT REFERENCES work_items(id),
  status       TEXT NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft','needs_owner','ready','running','paused',
                                 'parked','wrapping','done','canceled','failed')),
  priority     TEXT NOT NULL DEFAULT 'normal'
               CHECK (priority IN ('low','normal','high','urgent')),
  milestone    TEXT,
  labels       TEXT NOT NULL DEFAULT '[]',
  attrs        TEXT NOT NULL DEFAULT '{}',
  reporter     TEXT NOT NULL REFERENCES users(id),
  assignee     TEXT REFERENCES users(id),
  waiting_on   TEXT,
  bundle_name  TEXT,
  source       TEXT NOT NULL DEFAULT 'human'
               CHECK (source IN ('human','ai') OR source GLOB 'schedule:[a-z]*'),
  repo_inventory TEXT,
  lane_pin     TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  closed_at    TEXT,
  session_hash        TEXT,
  session_fingerprint TEXT,
  session_machine     TEXT,
  session_started_at  TEXT,
  clean_pause         INTEGER NOT NULL DEFAULT 0,
  UNIQUE (project_id, seq)
);
INSERT INTO work_items_v032 (id, seq, project_id, goal, content, parent_id, status, priority,
  milestone, labels, attrs, reporter, assignee, waiting_on, bundle_name, source, repo_inventory,
  lane_pin, created_at, updated_at, closed_at, session_hash, session_fingerprint, session_machine,
  session_started_at, clean_pause)
SELECT id, seq, project_id, goal, content, parent_id,
       CASE
         WHEN status = 'queued' AND id IN (SELECT id FROM v032_unconfirmed) THEN 'needs_owner'
         WHEN status = 'queued' AND bundle_name IS NOT NULL AND bundle_name <> '' THEN 'ready'
         WHEN status = 'queued' THEN 'draft'
         WHEN status = 'blocked' THEN 'parked'
         WHEN status = 'wrapped' THEN 'done'
         ELSE status
       END,
       priority, milestone, labels,
       CASE WHEN json_type(attrs, '$.blocked_seal') IS NOT NULL
            THEN json_set(json_remove(attrs, '$.blocked_seal'), '$.parked_seal', json(json_extract(attrs, '$.blocked_seal')))
            ELSE attrs END,
       reporter, assignee,
       CASE WHEN status = 'queued' AND id IN (SELECT id FROM v032_unconfirmed) AND waiting_on IS NULL
            THEN 'owner' ELSE waiting_on END,
       bundle_name, 'human', repo_inventory, lane_pin, created_at, updated_at, closed_at,
       session_hash, session_fingerprint, session_machine, session_started_at, clean_pause
  FROM work_items;
DROP TABLE work_items;
ALTER TABLE work_items_v032 RENAME TO work_items;
CREATE INDEX idx_wi_status     ON work_items(status, priority DESC, created_at);
CREATE INDEX idx_wi_assignee   ON work_items(assignee) WHERE status IN ('running','paused','parked','wrapping');
CREATE INDEX idx_wi_waiting_on ON work_items(waiting_on) WHERE waiting_on IS NOT NULL;
CREATE INDEX idx_wi_parent     ON work_items(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX idx_wi_milestone  ON work_items(project_id, milestone) WHERE milestone IS NOT NULL;
CREATE TABLE wi_dependencies_v032 (
  blocking_wi_id TEXT NOT NULL REFERENCES work_items(id),
  blocked_wi_id  TEXT NOT NULL REFERENCES work_items(id),
  kind           TEXT NOT NULL CHECK (kind IN ('blocks','supersedes','related','fixes','follows_up')),
  created_at     TEXT NOT NULL,
  PRIMARY KEY (blocking_wi_id, blocked_wi_id, kind),
  CHECK (blocking_wi_id <> blocked_wi_id)
);
INSERT INTO wi_dependencies_v032 (blocking_wi_id, blocked_wi_id, kind, created_at)
SELECT blocking_wi_id, blocked_wi_id, kind, created_at FROM wi_dependencies;
DROP TABLE wi_dependencies;
ALTER TABLE wi_dependencies_v032 RENAME TO wi_dependencies;
CREATE INDEX idx_dep_blocked ON wi_dependencies(blocked_wi_id, kind);
DROP TABLE v032_section;
DROP TABLE v032_unconfirmed;
CREATE TEMP TABLE v032_fk_check (violations INTEGER NOT NULL CHECK (violations = 0));
INSERT INTO v032_fk_check (violations)
SELECT (SELECT COUNT(*) FROM pragma_foreign_key_check('work_items'))
     + (SELECT COUNT(*) FROM pragma_foreign_key_check('wi_dependencies'));
DROP TABLE v032_fk_check;
```

Upgrading:

- **A host's built-in AIHub** takes the version through the Bundle's
  transaction (`pf aihub migrate`) before the same release's station
  starts; nothing to do by hand.
- **A shared AIHub** (`.polyforge/deploy.sh`) applies it in the switch
  window. A shared AIHub has no `schema.json`, so it runs this probe as it
  starts and refuses to start (`aihub-schema-pending`) on a store that has
  not taken it. An rc.1 host on an rc.2 AIHub fails clearly rather than
  quietly: its session end's old words get `CORE-400` (the end stays queued
  for a retry) and it claims nothing. So before the shared AIHub's window,
  run `pf ops drain --upgrade` on every host using it, upgrade the AIHub,
  then the hosts right after.
- The built-in lanes carry no version in their pin, so a work item on
  one runs the new scripts (`integrate.py`, `release.py` and `gate.py` now
  read `done`). A user lane or a published version that copied those
  scripts, or any script that passes a status word to `pf step hub list`,
  still says `wrapped`, `queued` or `blocked` and is refused with
  `CORE-400`: change the words and publish a new version; `pf workflows
  install` re-pins the work items never claimed, and a parked one moves
  with `pf resume <id> --lane-version v<M>`.

Rolling back: `deploy/sql/v0.3.2/rollback.sql` is the reverse (deploy.sh
runs it for a window that fails; by hand, with the service stopped,
before deploying an older AIHub). It loses the `fixes` and `follows_up`
dependencies, the `source` column, and which `queued` work item was
`draft`, `needs_owner` or `ready` (a `needs_owner` row's owner wait is
cleared); `wrapping` goes back to `running` with its session, `parked` to
`blocked`, `done` to `wrapped`, and `parked_seal` back to `blocked_seal`.
A built-in AIHub restores its snapshot instead.

## v0.3.0, run notes: a step records what it chose, doubted or noticed, and a person concludes the pending ones (polyforge#347, rc.2)

A running step no longer has to stop for a person. What it would have
asked, a revocable choice it made, a doubt it went past on the safest
default, something to watch, a finding outside the work item, a risk —
it records as a **run note** of its own work item and goes on. Each note
carries its kind (`decision`, `question`, `notice`, `out_of_scope`,
`risk`), a one-line title, the reason, the evidence, the step, round and
dispatch that wrote it, the session's machine and the host's stamp of the
call (`noted_at`; the agent supplies no time).

A note's `state` holds its three stages: `open` when written; the run's
wrap marks it `handled`, `pending` (a person should look), `follow_up` or
`dropped`; a person concludes a pending note — `agreed`, `disagreed`
(which files a follow-up work item) or `deferred` to a milestone or a
work item. Nothing about notes is stored on the work item: the pending
count and what blocks a release are read from the notes when asked.
**Unresolved** is a pending note, or an open one whose work item stopped
(parked, done, failed, canceled) without its wrap marking it; with a
milestone it also takes the notes deferred to that milestone.

AIHub routes:

- `POST /api/v1/work-items/{id}/notes` and `POST
  /api/v1/work-items/{id}/notes/{nid}/mark` — signed machine requests:
  only the machine holding the work item's current session writes and
  marks its notes, while that session runs. A note carries a `dedup`;
  the same dedup answers the stored note instead of a second one. A work
  item carries at most 200 notes; a note's text that looks like a secret
  is refused (`CORE-422`) and never stored.
- `GET /api/v1/work-items/{id}/notes` (whoever reads the work item) and
  `GET /api/v1/notes[?project=P][&milestone=M][&state=unresolved|<state>][&related=1]`
  — the notes the key's projects hold, oldest first, with the work items
  they belong to; `related=1` keeps the ones the caller may conclude.
- `POST /api/v1/notes/{nid}/resolve` `{decision: agree|defer, reason,
  defer_milestone | defer_wi}` — the work item's reporter, a project
  maintainer or an admin; a deferral names exactly one target. The note
  records who concluded it and in which role (`resolved_basis`: `admin`,
  else `maintainer`, else `reporter` — the strongest that holds).
- `GET /api/v1/notes/{nid}` (whoever reads its work item) reads one note;
  `POST /api/v1/work-items` takes `resolves_note: {id, reason}` with a
  `follows_up` relation to the note's work item: the new work item is the
  follow-up of a person's disagreement, and the note is concluded
  `disagreed` in the same transaction (the same people may do it; a note
  already concluded refuses the create `CORE-409 NOTE_RESOLVED`, naming
  its follow-up).

A step agent reaches the write routes only through its station, which
fills in the work item from the step's own token: a step holds no AIHub
key, and the station's `/aihub` proxy refuses a step or task agent.

Commands:

- `pf step note --kind <decision|question|notice|out-of-scope|risk>
  --title "<one line>" [--evidence "<…>"]... <reason>` (the kinds also as
  自行决定, 待确认, 注意点, 范围外, 风险), `pf step note list` and `pf step
  note mark <id> --as <handled|pending|follow-up|dropped>` — inside a
  workflow step, any step, no lane declaration. The station takes the work
  item from the step's token and the time from the call ledger's stamp,
  refuses args naming either (`DAEMON-400`), and makes the note at once on
  its machine key, kept whatever status the dispatch hands off with. An
  AIHub without the routes, or one that does not answer, is `DAEMON-503`.
  Every step's prompt header now names the command.
- When a lane wraps, the daemon gives every note still open its kind's
  default mark before it ends the session: `decision`, `question`, `risk`
  → `pending`; `notice`, `out_of_scope` → `follow_up`. A mark it cannot
  make only logs (the note then counts as unresolved).
- `pf file note list [<id>] [--project P] [--milestone M] [--state S |
  --unresolved] [--related] [--json]` reads every page into one document;
  `pf file note resolve <note> --agree | --defer (--milestone M | --wi W)
  [--reason R] | --disagree "<one sentence>"` concludes one.

The table ships as `deploy/sql/v0.3.4` (purely additive, one transaction,
run-once by its probe — `0` once the table and its state index exist; a
binary carrying the version that opened the store first already created
them):

```sql
CREATE TABLE IF NOT EXISTS wi_notes (
  id                TEXT PRIMARY KEY,
  work_item_id      TEXT NOT NULL REFERENCES work_items(id),
  kind              TEXT NOT NULL CHECK (kind IN ('decision','question','notice','out_of_scope','risk')),
  title             TEXT NOT NULL,
  body              TEXT NOT NULL DEFAULT '',
  evidence          TEXT NOT NULL DEFAULT '',
  step              TEXT NOT NULL DEFAULT '',
  round             INTEGER NOT NULL DEFAULT 0,
  spawn             INTEGER NOT NULL DEFAULT 0,
  machine_id        TEXT NOT NULL,
  dedup             TEXT NOT NULL,
  noted_at          TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  state             TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','handled','pending','follow_up','dropped','agreed','disagreed','deferred')),
  mark_reason       TEXT,
  marked_at         TEXT,
  resolution_reason TEXT,
  resolved_by       TEXT REFERENCES users(id),
  resolved_at       TEXT,
  resolved_basis    TEXT CHECK (resolved_basis IN ('reporter','maintainer','admin')),
  followup_wi_id    TEXT REFERENCES work_items(id),
  defer_milestone   TEXT,
  defer_wi_id       TEXT REFERENCES work_items(id),
  UNIQUE (work_item_id, dedup)
);
CREATE INDEX IF NOT EXISTS idx_wi_notes_state ON wi_notes(state, work_item_id);
```

Rolling back:

- A shared AIHub whose deploy fails after the switch runs the version's
  `rollback.sql` in the same window: the table goes, and every note with
  it — marks and conclusions included; the follow-up work items a
  disagreement filed stay. Run by hand before deploying rc.1, it goes
  before the rollback of `deploy/sql/v0.3.2` (the notes reference work
  items). A later downgrade across v0.3.4 is refused by `deploy.sh`.
- A host's built-in AIHub going back to rc.1: the rc.1 `pf` does not embed
  v0.3.4, refuses the store as `aihub-schema-newer`, and the launcher
  restores the snapshot taken before the upgrade (the notes written since
  stay in the quarantined store).
- An rc.1 host never calls the routes. An rc.2 host on an older AIHub
  finds none: a step's note fails naming the AIHub as too old, and the
  wrap's marking only logs.

## v0.3.0, the station decides a finished analysis: ready, waiting on a person, or a reviewed plan first (polyforge#348, rc.2)

Until now every auto-scheduled analysis waited for the owner's
`pf file analysis confirm` before the auto-pull would take its ticket. The
analysis is now the ticket's preparation, and the station decides it
mechanically when the analysis task finishes:

- the report has eight fixed items: scope with the estimate line and a new
  `组件：N 个（…）` line; each acceptance criterion as an action, an exact
  command and an observable result
  (`(proof: <command>, run in <dir>; expect: <result>)`, `[能失败]`,
  `[人工核对: …]`, `[需要能力: …]`); old tests and documents; dependencies;
  memory; risks; `### 7. 已定（原型验证）` (what a small prototype in the
  task's scratch directory settled, and the points decided on the
  recommendation); `### 8. 问人清单` (only questions naming a trigger:
  与已有裁定冲突、改变产品行为、删除数据或对外写入、凭据或权限、验收写不清).
  The 「升级 epic 建议」 section is gone: size no longer recommends an epic.
- questions, an unclear acceptance, a malformed report, a failed or
  canceled blocker, `confirm_plan: true`, or an AI-started ticket no
  maintainer approved → the ticket waits on a person (needs_owner), its
  questions in one comment; a change of more than 20 files or 3+ components
  → an independent plan review task first (`## 方案审查`, at most two
  rounds); otherwise → ready. A body that carries its own analysis, or the
  owner's dated 「免分析」, is decided at `pf file create`.
- the analysis task's drafts no longer move the ticket: it stays draft
  until the task has ended and the station decides it, and
  `pf file analysis confirm` refuses a draft (an analysis still running
  or not decided), so a half-written analysis cannot be confirmed.
- a person answers a waiting ticket with `pf file analysis confirm <id>`
  (every recommendation into `## 已定`, ready) or
  `pf file analysis answer <id> --content <answers>` (answers into
  `## 已定`, back to draft, an update round). An AI-started ticket needs a
  maintainer's approval: the work item page, or `--approve` on either
  command when the owner says so. The preparation is what holds an
  unapproved AI-started ticket (it waits in needs_owner): `pf submit`
  does not refuse one, and `pf submit --approve` only records the
  approval on its move to ready. Every ticket filed through the `pf` CLI
  counts as AI-started.
- the AIHub records the approval on the move out of needs_owner (the
  transition's approve flag, granted to a maintainer only) and the next
  analysis round reads it, so an approved ticket is not asked again.
- every host, through the built-in schedule `prep-cascade`, lists its
  projects' ready work items once a minute and moves
  one whose dependency blocker failed or was canceled to needs_owner, with
  a comment naming the three ways on (remove the edge and confirm, cancel,
  or answer with a new plan).

The decision, the transitions and the approval ride the work item states
and the transition entry of the same release; upgrade the AIHub first, then
every host. A ticket analyzed before this release keeps its old 7-item
section: the auto-pull still skips it while it carries the unconfirmed
marker, and `pf file analysis redo <id>` re-analyzes it in the new format.

Rolling back to rc.1: the station's analysis queue file and task records
gain optional fields an rc.1 station ignores; a plan review task an rc.1
station finds is an ordinary task whose write it refuses. Nothing else is
stored.

## v0.3.0, a running work item whose goal or acceptance changes goes back to draft (polyforge#348, rc.2)

A running work item now notices an edit of its goal or of its acceptance
section at its next step boundary (blank lines and trailing spaces do
not count): no further step runs, a landing in progress gives up its
lock, the lane is rewound to its first step and the session closes to
`draft`. The station that ran it schedules a replan analysis round —
the old analysis archived in `## 历次分析`, the task told the branch is
the new plan's input — and the next claim runs the lane from its first
step on the kept branch. `pf resume <id> --replan` on a parked work item
does the same: it asks this machine's station for the replan round, and
the next claim starts over. `pf file edit` says so on stderr when it
changes a running work item's goal or acceptance; priority, labels and
milestone still take effect at once.

Rolling back to rc.1: a station that crashed while closing such a run
recorded the close as `draft`, which an rc.1 station does not know: it
finishes that close blocked for a person instead. A capsule rewound for a
replan reads as a blocked workflow whose current step is the first one,
which an rc.1 claim resumes there.

## v0.3.0, a lane declares what it fits, and the analysis may suggest the lane (polyforge#348, rc.2)

A lane may now declare the machine-checkable part of what it fits under
`fits:` in its `workflow.yaml`: `conf_paths` (a `.polyforge/verify-scope.conf`
key whose paths every touched repository declares), `paths` (globs of its
own) and `max_files`. The shipped `micro` declares `conf_paths: micro_path`.
The analysis report gains `涉及路径：<repo>:<path>` lines under item 1
(missing ones make the report incomplete) and a ninth item,
`### 9. 建议车道` (`建议车道：<lane>` and a short reason). When the
expected paths or the file count break a bound lane's `fits`, the ticket
waits on a person instead of going ready.

`pf file create --suggest-lane` (the page: 工作流 「由分析建议」) files a
ticket without a lane for the analysis to suggest one, from the built-in
lanes and the lanes installed on the project's AIHub (a workspace's own
lanes count as installed). Such a ticket always waits on a person:
`pf file analysis confirm <id>` binds the suggested lane, `--bundle <lane>`
another, in the same write that moves it to ready; the page's 待人回答
box preselects the suggestion. Moving a ticket on from waiting on a person
is refused to anyone but its reporter, a project maintainer or an admin;
the CLI and the page now say so, and say when the ticket moved on
meanwhile, instead of printing the bare refusal.

A lane without `fits` behaves as before. Rolling back to rc.1: an rc.1
loader refuses a `workflow.yaml` carrying `fits` (unknown key), so roll the
lanes back with the release; a ticket filed with `--suggest-lane` is a
registration ticket to rc.1 (no lane) until a lane is bound with
`pf file edit --bundle`.

## v0.3.0, the work item page lists the questions and marks a parked blocker (polyforge#348, rc.2)

A work item waiting on a person now lists the analysis's questions, each
with the trigger it names, above 按建议放行 and 回答并重新分析 (the
station's own questions — a failed blocker, the approval — stay in the
comment). A work item whose dependency blocker is parked for a person is
marked 前置被搁置 in the list and its detail, and `pf queue` adds
`(前置被搁置)` to its STATUS cell (`"blocker_parked": true` in the merged
`--json`); it is only a mark, the work item moves on once the blocker
finishes.

Rolling back to rc.1: nothing is stored; the page and `pf queue` simply
stop showing them.

## v0.3.0, the review ends in merge, fixup or redo, and heavy commands take a slot one by one (polyforge#349, rc.2)

The develop lane's review judges the diff against the work item's brief —
its acceptance criteria, its `## 已定` rulings and its approved plan, which
`facts.py brief` writes to `artifacts/brief.md` — and blocks, from its
first round, only on five classes: `bug`, `ac_gap`, `regression`, `ruling`
and `project_rule` (`test_weakened` and `guarantee` are gone; the
test-quality bar is the build's and its hand-off gate's). It runs every
acceptance criterion through `review.py run` to `pass`, `fail`,
`undetermined` or `unreachable` (the missing prerequisite named), keeps a
blocking finding only when its run failed alike twice, and writes its
record to `artifacts/review.json`. `review.py record` — the review step's
new `record_proof` — checks the record, renders `artifacts/review.md` and
names the one hand-off status the daemon accepts: `done` (merge), the new
`fixup`, or `fail` (redo).

`fixup` runs the lane's new `fixup` step (`fixup_only: true`): one round,
finding by finding, a test committed red before its fix, the fix inside
the scope the review declared, the test added to the change analysis.
`facts.py fixup` is its `facts_proof`; a finding it cannot fix in place is
its `fail`, back to build like a redo. After any other review pass the step
is recorded skipped. `sync` starts from the fixup step's heads when it ran.

The review no longer takes the heavy-run admission for its whole dispatch
(develop's and epic's): its replay and analysis lines run under the new
`pf step heavy -- <command>`, which takes one slot of the same Host queue
for one command (the same slots, load gate, order and `pf watch` position;
a dispatch already holding a slot re-enters at once). While it waits the
supervisor judges nothing; past half the step's shell-call bound it exits
75 and the same line keeps its place for 90 s.

Rolling back to rc.1: a capsule whose lane snapshot carries `fixup_only`
or `record_proof` is a lane rc.1 does not know, and rc.1 parks it with
kind `contract` instead of resuming it; finish or cancel such work items
before the rollback. rc.1's station answers `pf step heavy` and a `fixup`
hand-off as unknown. No AIHub data changes.

## v0.3.0, 纯文档票交接不再要求单元 (polyforge#350, rc.2)

A develop build of a docs-only ticket now hands off with no unit. When
every criterion of the judged list is covered `doc` in the plan's
`## Coverage` and the change touches only files under `docs/` or `*.md`
files, `facts.py build` and the hand-off gate's D1 take an empty (or
absent) `artifacts/build/units.json` as docs-only (`details.docs_only`)
instead of refusing it, and the build's hand-off says 「文档票，无单元」.
Any other change with no unit is still refused, its summary saying which
path or criterion makes it no docs-only ticket. Nothing on disk outside a
capsule, no station protocol and no AIHub data changed.

## v0.3.0, build 交接门扩项、逐单元推送与提示瘦身 (polyforge#350, rc.2)

The develop lane's build hands off `done` only when its mechanical gate
(`facts.py handoff`, the lane's `facts_proof`) has nothing to say about
more than before. Next to the unit replays, the plan's conformance, the
e2e `carries:` headers and the change analysis, it now also refuses:

- a missing or incomplete `artifacts/build/reconcile.json` — every
  acceptance criterion once, with its check and a `pass` (or `manual` with
  a reason) result, a behavior-changing one naming the units whose red
  replay shows it can fail, and a behavior-change table (or a stated
  `none`) that names every changed `golden_path=` file;
- a plan without `## Pinned tests` (the existing tests that pin the
  change, each listed in the change analysis), or a unit without its
  test-quality lines (`Observes:`, `Expected from:`, `Catches:`,
  `Stays green on:`);
- an added fixed wait in an e2e suite, an added test line that leans on
  the host (a home path, the real home directory, a fixed port, `/etc`,
  the default locale), and an added swallowed error or skipped
  prerequisite (`|| true`, `set +e`, a pipe without `pipefail`,
  `command -v x || exit 0`);
- a relaxed gate — a new skip or xfail, a raised timeout or budget, a lint
  suppression or downgrade, a removed check or loosened selection key, a
  new line in a `relax_path=` file — and every lint exception, unless its
  line carries `pf-relax: <reason>; until=YYYY-MM-DD; by=<approver>;
  approval=decided:<n>|note:<id>` citing a decided ruling of the ticket or
  a run note a maintainer agreed to. Without one the build records the
  question and hands off `blocked`, which parks the work item;
- the feature branch not on origin at HEAD, or a unit whose verified
  commits no recorded push holds: the build now pushes
  `polyforge/<capsule>` after every verified unit (`branch_push.py`,
  fast-forward only, never forced), so another host can continue it;
- a failing `handoff_check=` the repository declares;
- a sub-item the gate cannot judge — it is no longer let through.

A skip added after a unit's test commit is now a relaxed gate (D15)
rather than D5's marker, and a cited finding no longer exempts it.

New `.polyforge/verify-scope.conf` keys, read at the change's base and
ignored by the verification-scope engine: `handoff_rule=`,
`handoff_rule_off=`, `relax_path=`, `golden_path=`, `handoff_check=`,
`handoff_exempt=`
([config](reference/config.md#polyforgeverify-scopeconf--the-verification-bar)).
An older engine diagnoses them as unknown keys and ignores them.

The build starts from the same brief review judges with (`facts.py brief`,
`artifacts/brief.md`), and review records its own judgment of each listed
relaxation's reason. The build step and its skill now state each rule once (the build prompt
is 30 % smaller); the close runs the facts in the gate's one line instead
of four. The epic fix build keeps its own lines. Nothing on disk outside
a capsule, no station protocol and no AIHub data changed: rolling back to
rc.1 only brings the old gate back.

## v0.3.0, verification reuses the build close under the same environment; release checks by path; merge commits only (polyforge#351, rc.2)

- **Environment settings and fingerprint.** A repository may declare
  `env_umask=<octal>` and `env_tool=<name>…` in
  `.polyforge/verify-scope.conf`. `workflows/_shared/scripts/env-fingerprint`
  reads them: it prints the `env.*` lines a check result holds for (umask,
  user, HOME, container engine, the declared tools' resolved paths) and the
  declared umask. Verification, the build's checks and the integration gate
  run every command under the declared umask; without a declaration nothing
  changes. A malformed declaration refuses every command, naming the line.
- **Verification reuses the build close.** The develop lane's verify line
  now passes `--reuse artifacts/build/scoped-close`. A command the build
  close ran green is not run again when the close was green, the sync merged
  nothing (same head, same working tree) and the environment probed where
  the bar runs equals the close's (same fingerprint, isolation and image).
  The result's per-repo `reuse` record says what was reused or why nothing
  was. The close's result gains `details.reuse_basis` and, when it left
  any, `details.release_checks_left`.
- **Release checks by path.** `release_check=<name>|<glob>[,<glob>…]|<command>`
  registers a check otherwise run only for a release. A light or scoped
  report selects it when a change touches one of its paths (source
  `release`); the full tier never carries it; every JSON report echoes the
  whole list as `release_checks` for the release's seal. Verification runs
  it on the host, never skips it — a missing declared prerequisite is a red
  marked `pf-release-check-unmet` the owner may waive — and the build's
  checks leave it to verification. polyforge declares the desktop smoke,
  the local host smoke and the release kit's self-test.
- **A person's merge lands only as a merge commit.** With
  `steps.<project>.merge.by: human`, a PR merged with *Rebase and merge* or
  *Squash and merge* is recognised and refused by name (exit 3, the step
  puts it to the owner: revert it and merge again with *Create a merge
  commit*); it is no longer wrapped `landed`.
- **Release kit (this repository).** `dev-release.sh` and `precheck.sh` take
  their umask from the declaration (`tools/release/lib/env-settings.sh`)
  instead of a hard-coded 022; the gate records' fingerprint carries the
  `env.*` lines, so a record made under another umask, user, HOME, engine or
  tool path is reused for nothing, and `--resume verify --only` refuses a
  changed environment. Records written before this change carry no `env.*`
  lines and are never reused. `tools/release/lib/run-check.sh <check>` runs
  one of the release verify's checks on a checkout, as a `release_check`
  does.
- **Rollback to rc.1.** No AIHub data, station protocol or capsule format an
  rc.1 reader depends on changes. An rc.1 scope engine diagnoses the new
  conf keys as unknown and ignores them (no release check runs there); an
  rc.1 verify line passes no `--reuse` and ignores the close's new fields.
  An rc.1 release kit reads only its five toolchain lines of a gate record
  and hard-codes umask 022, as before.

## v0.3.0, a silent host's work items go back to ready by themselves (polyforge#352, rc.2)

The built-in schedule `stall-watch` runs once a minute per project, on one
host at a time (it holds the schedule's lock): a `running` or `wrapping`
work item whose holding host has sent no heartbeat for 10 minutes goes
back to `ready`, and any host claims it and continues from its last push.
A `paused` work item and one a session claimed are left alone. Nothing to
configure; switch it off on a host with `pf ops schedules disable
stall-watch`.

`POST /api/v1/work-items/{id}/force-end-session` (`pf ops end-session`)
now admits two more callers besides an admin or a project maintainer: the
current operator of the machine holding the session (a project writer),
and any project writer whose request names the holder in
`holder_offline: {expect_machine, session_fingerprint}` — AIHub admits
that one only when the session and machine are still those
(`CORE-409 SESSION_CHANGED`) and its own record of the machine's last
heartbeat is at least its machines staleness threshold old (`--stale-after`,
default 5 minutes; `CORE-409 HOLDER_NOT_OFFLINE`). The `session_superseded`
event records the caller's `basis` and, with `holder_offline`, the
evidence. No data changes. An rc.1 AIHub ignores the new field and keeps
its admin-or-maintainer rule, so a host's `stall-watch` against it is
refused (`AUTH-403`) and changes nothing.

A built-in schedule that declares `lock: true` now runs only while it
holds the schedule's lease.

## v0.3.0, a work item parked for want of a usable model resumes by itself (polyforge#352, rc.2)

The built-in schedule `stall-local` runs once a minute on every host: a
work item the host parked because no model of its step was usable (`no
usable model: …`) is resumed by itself after 5, 10, 20, 40 and then every
60 minutes — the next wait instead while a job on the same model is still
rate-limited — through the same door and claim as `pf resume`, on the
same host. Each automatic resume's `wi_resumed` event carries the note
`自动续跑：模型不可用，第 n 次`; the count and the next time are kept in
`<data-dir>/schedules/model-wait.json`. Switch it off on a host with `pf
ops schedules disable stall-local`.

`POST /api/v1/work-items/{id}/resume-parked` takes an optional `note` (at
most 500 characters), recorded on `wi_resumed`. An rc.1 AIHub refuses a
body carrying it (`CORE-400`, unknown field) and changes nothing; an rc.2
host never talks to an rc.1 AIHub.

## v0.3.0, schedules: a contract, the workflow registry and the host scheduler (polyforge#352, rc.2)

A schedule is a timed job a host runs on its own clock, defined the way a
lane is: a directory `<name>/schedule.yaml` (with its `scripts/`) under
schedule contract 1. A workspace's own schedules live in
`.polyforge/schedules/<name>/` (`pf doctor` accepts the directory); the
built-in ones ship in the host Bundle under `workflows/_schedules/`. The
contract is in `docs/reference/schedule-contract.md`, its JSON Schema in
`workflows/_schema/schedule-1.schema.json`, and `pf workflows validate
<dir>` judges a schedule directory with SCH-* codes (file:line, YAML
path), as it judges a lane with WFC-* codes.

The AIHub workflow registry keeps schedules beside lanes: one name space,
the same routes and the same `pf workflows publish | clone | install |
uninstall | widen | delete`, the kind read from the directory
(`schedule.yaml` or `workflow.yaml`). Every registry read answers one
kind — `GET /api/v1/workflows` and `GET /api/v1/projects/{id}/workflows`
answer lanes unless asked `?kind=schedule` — and echoes it (`"kind"`), so
a reader that knows only lanes never meets a schedule, and a pf that asks
for schedules refuses an AIHub whose answer carries no echo (it keeps no
schedules). A name keeps its kind: a later version of another kind, a
work item pinned to a schedule, or re-pinning on a schedule's install is
refused `CORE-409 WORKFLOW_KIND_MISMATCH`.

Every host now runs a schedule clock per Cell. It reads its catalog — the
Bundle's built-in schedules, each mapped workspace's own and the
schedules installed in each project it serves (fetched by content hash
into `<data-dir>/schedules/cache/`) — and runs a built-in one unless
switched off, any other only at the exact content its operator confirmed
on this host (`<data-dir>/schedule-confirmations.json`; `pf workflows
install … --yes` confirms on the installing host, `pf ops schedules enable
<name>` on any host). The ready-queue pull is now the built-in schedule
`pull-ready` (every 5 s, as before; `pf ops auto` stays its switch) and
the alert patrol the built-in `alerts-scan` (every 60 s); the Cell's two
timers are gone. `pf ops schedules [list] | enable | disable | run` reads
and drives them; each run is recorded in `<data-dir>/schedules/runs.jsonl`.

A locked schedule holds the AIHub lease kind `schedule` (keyed by the
project and the schedule's name, 120 s, renewed while it runs, refused at
once while another host holds it: the run is `lock_busy`). A work-item
create may carry `idempotency_key`: the first one with a key in the
project files the work item (`201`, `X-Pf-Idempotency: created`), any later
one answers it unchanged (`200`, `replayed`) — a schedule's file action
always sends one, so two hosts or a retry after a crash file once. A
schedule's `limits.open` rides the same create as `open_max`: the AIHub
judges it after the key's replay and in the create's transaction, so a
rerun always finds its work item and two hosts never file past the bound. A host
whose AIHub answers no such header refuses the action
(`IDEMPOTENCY_ABSENT`) rather than filing on every fire.

The ready queue's executable segment now puts the most waited-on work
item first (the unfinished work items waiting on it through `blocks`
edges, directly or not), then priority and age; its `?view=items` rows
add `waited_by`, `required_capabilities` and `claim_for`. The built-in
`pull-ready` claims in that order, leaves a work item to its claimant's
host (`claim_for`, else its reporter) for 10 minutes when that user operates a host that is up, and claims one that
lists `required_capabilities` only on a host whose checks found them —
capabilities a repository declares in `.polyforge/capabilities.json`
(`pf-capabilities/1`). A host's live summary carries the capabilities it
has. `pf queue` lists in the new order.

The registry's schedule rows and the idempotent work-item create's keys
ship as `deploy/sql/v0.3.5` (purely additive, one transaction, run-once
by its probe — `0` once both tables exist; a binary carrying the version
that opened the store first already created them):

```sql
-- deploy/sql/v0.3.5/upgrade.sql — schedules in the registry and the idempotent create (polyforge#352).
CREATE TABLE IF NOT EXISTS workflow_kinds (
  name TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('schedule'))
);
CREATE TABLE IF NOT EXISTS wi_idempotency (
  project_id   TEXT NOT NULL REFERENCES projects(id),
  key          TEXT NOT NULL,
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  created_at   TEXT NOT NULL,
  PRIMARY KEY (project_id, key)
);
```

Rolling back:

- A shared AIHub whose deploy fails after the switch runs the version's
  `rollback.sql` in the same window: every schedule leaves the registry
  (its installs, versions and name) and the idempotency keys go; every
  lane and every work item stays. A later downgrade across v0.3.5 is
  refused by `deploy.sh`.
- A host's built-in AIHub going back to rc.1: the rc.1 `pf` does not embed
  v0.3.5, refuses the store as `aihub-schema-newer`, and the launcher
  restores the snapshot taken before the upgrade.
- An rc.1 binary on a store that still carries schedules (no rollback
  run) lists them as lanes; a host that tries to run one refuses it (no
  `workflow.yaml`), so nothing runs.
- The lease rows of kind `schedule` are short-lived and read by kind: an
  rc.1 AIHub on the same store never reads them, and they lapse within
  120 s. The run log, the confirmations and the cache stay on the host;
  rc.1 reads none of them, and its station runs the ready-queue pull and
  the alert patrol from its own timers again.

## v0.3.0, 默认并发按主机资源计算 (polyforge#353, rc.2)

A host that never set them now sizes its capacity from its own CPUs and
memory instead of fixed numbers. The CPUs are the ones the station may use
(a container's or VM's CPU quota counts), the memory its limit when one is
set, else the machine's:

- `max_concurrent_jobs` (work items running at once): CPUs − 2, at most one
  per 2.5 GiB of memory, at least 1 — was 4. A 22-CPU, 58 GiB host now runs
  20; the Mac app's default VM (70 % of a 10-core, 16 GiB Mac) still runs 4.
- `max_concurrent_bars` (heavy runs at once: the verification, the
  integration gate, the release steps): one per 16 CPUs, at least 1 — was 2.
  A host under 32 CPUs now runs one heavy run at a time.
- `bar_load_threshold` keeps its default (CPUs − 4). A further heavy run
  beside a running one now also waits 60 s after the last one started,
  since the 1-minute load average shows a new run's load only after about a
  minute; its queue reason reads `load settling after the last start`.

设置 › 此主机 ›「运行容量」 shows the three values and their defaults and
edits them in place; a blank field removes the key so the default applies
again. `pf config get <key> --host` prints the default too.

Nothing to do on upgrade: a value already in `cli.toml` is kept. To keep the
old behaviour, set `max_concurrent_jobs = 4` and `max_concurrent_bars = 2`.
Rolling back to rc.1 reads the same keys: a value set here is kept, an
unset key returns to rc.1's defaults (4, 2, CPUs − 4); no file format
changes.

## v0.3.0, one owner release of a set of reds holds for the whole work item (polyforge#355, rc.2)

- **Released once, honoured after.** A red the change did not cause — the
  base already red on a check — is released by the owner once per work
  item. The step that parks for it (`blocked --park approval`) hands off on
  the owner's word with the new `pf step handoff --accepts <result file>…`
  beside `--per-owner <at>` (on `done` or `waive`); the daemon records the
  released reds (`runtime-state/accepted-reds.jsonl`). A later step red on
  exactly the same checks cites that message (`waive --per-owner <at>
  --accepts artifacts/verify/result.json`) instead of parking again; the
  develop lane's build and verification and the micro lane's evidence say
  so in their texts.
- **A different red asks again.** The daemon compares the checks and
  failure signatures the later step's result names with the released ones;
  any red added or gone is refused `DAEMON-400`, naming them, and the step
  parks to ask the owner about the new set.
- **Visible on the work item.** The done close writes every release into
  the new `attrs.released_reds` (the step, the owner's words, who wrote
  them, the message's stamp, the reds), and a waiver resting on an earlier
  release names that step in `attrs.waivers[].accepted_from`. The ledger's
  hand-off records `accepts` and `accepted_from`; an older station reads
  both as absent. No AIHub data changes.

## v0.3.0, the develop, micro and epic lanes ask nothing at run time (polyforge#355, rc.2)

- **No automatic reply.** The daemon no longer answers a step's question by
  itself (the low-star card rule is gone). The `[daemon]` keys
  `ask_auto_reply_enabled` and `ask_auto_reply_timeout` are removed: a
  config file that still sets either is refused at load with
  `[daemon] <key>: removed: the daemon no longer answers a step's question by itself; delete this line`
  — delete the line before upgrading the station. The daemon writes no
  `awaiting` line to `runtime-state/asks.jsonl` any more; a reply an older
  capsule recorded under `daemon:auto-recommendation` is still delivered
  and still never counts as the owner's word.
- **Two rewinds.** The develop, micro and epic lanes declare
  `max_rewinds: 2` (was 3): a gate FAIL past the second automatic rewind
  no longer rewinds by itself.
- **A lane takes run-time questions only when it says so.** The new lane
  key `owner_asks` (bool, default false): `pf step ask` from a step of a
  lane that does not declare `owner_asks: true` is refused `DAEMON-400`
  (`ask: this lane takes no questions at run time: …`) and nothing is
  recorded. A workspace lane whose steps ask the owner must add
  `owner_asks: true`; no shipped lane declares it.
- **A spent rework budget parks the work item.** A gate's `fail` on a
  spent budget (`max_rewinds`, or the lane's `uncounted_rewinds` cap) is
  no longer refused at `pf step handoff`: the FAIL sends the work back to
  the gate's `on_fail` target as before, and the same write parks the work
  item with a reason starting `rework exhausted:` — its slot freed. A
  resume continues from that target (one more round; a message given with
  it rides into that step); otherwise rewrite the plan or cancel. This
  holds on every lane, integrate included. The simulate scenario key
  `owner:` on a fail outcome is removed (a run on a spent budget now stops
  `blocked`), and `max_rewinds: 0` / `uncounted_rewinds.max: 0` mean every
  such FAIL parks.
- **A gate that parks itself resumes in place.** A gate step's own
  `blocked` hand-off inside a lane's `landing_lock` interval no longer
  marks the interval's re-entry: the resume dispatches that gate again
  (as a gate's ask always did), so a person's merge or review is not
  followed by another sync and verification round.
- **Parks say why.** `pf step handoff --status blocked` takes `--park
  question|human-gate|approval|env` (default `env`; any other status
  refuses it), kept on the call ledger. The note every park sends the
  AIHub now opens with `parked:<kind>: ` — the four step kinds,
  `rework-exhausted`, or `engine` for the daemon's own parks
  (`conformance/tables/park-kinds.json`). An older station reads the
  ledger's new `park` field as absent.
- **The second rework checks its premises first.** Once charged rewinds
  have sent the work back to the same step twice (and the latest one did),
  that step hands off `done` only once `artifacts/rework/premises.json` is a passing
  result of its round, written by the new shared script `premises.py`
  (`run` checks one premise with a command it runs itself, `drop`
  retires one, `record` writes the file). Without it the hand-off is
  refused naming the commands; `--per-owner` releases it.
- **The shipped lanes ask no one.** No step of develop, micro or epic
  calls `pf step ask` any more, and no question card appears while they
  run. A step records what it chose (`pf step note --kind decision`), a
  doubt it went past on the safest reading (`question`) or a finding
  (`notice`, `out-of-scope`) and goes on — the wrap marks a decision or a
  question pending for you, a finding a follow-up (`pf file note list
  --unresolved`). A decision only a person can take parks the work item
  instead (`blocked --park question|human-gate|approval|env`), its slot
  freed: `pf answer <wi> --text …` wakes it with your words (a gate wakes
  in place), `pf resume <wi>` continues an `env` park once fixed, and
  `pf cancel <wi>` calls it off. What used to be a question is now: build's
  `confirm_plan` stop and a ticket without acceptance — a `question` park
  right after the plan; a merge done by a person (`steps.<p>.merge.by:
  human`) — a `human-gate` park naming each PR and the verified head, the
  person's merge reported with `pf answer`; a red verification or micro
  evidence cannot place — an `approval` park (`waive` or `fail` on your
  word); a sync conflict it doubts, micro out of bounds (after narrowing
  fails), an epic's big problem (its fix ticket drafted) — a `question`
  park. Review on a tree and units.json its last round judged redoes the
  findings that stand instead of asking; verification on a tree an
  earlier round failed parks.

## v0.3.0, integration batches start themselves; a step's filed ticket carries its relations (polyforge#356, rc.2)

A new built-in schedule, `integrate-trigger` (its handler `landing-batches`),
files integration batches by itself. It is **off on every host** after a
fresh install or this upgrade, because a batch writes where others see it
(it tags the project's repositories and runs the gate): nothing changes
until a host's operator runs `pf ops schedules enable integrate-trigger`
there (`pf ops schedules disable integrate-trigger` switches it off again;
the switch is recorded in `<data-dir>/schedule-confirmations.json` under
`enabled`). A built-in schedule declares this with `run: {opt_in: true}`.

Switched on, it runs once a minute for each project the host serves. For
the default branch and each open epic's children branch with no unfinished
integration batch, it counts the landings since that branch's last done
batch over the host's own bare copies of the project's repositories
(`<data-dir>/landing-cache/<project>/<repo>.git`, fetched from the
project's repository URLs with the operator's git credentials) and, at
three landings, files a batch `ready` on the `integrate` lane, stamped
`schedule:integrate-trigger`, with attrs `integrate: {branch (an epic's
only), trigger: {landings, frozen, heads}}`. While an open version ticket
records `release.frozen_at`, one landing on the default branch is enough.
A branch no batch ever covered gets one batch on the first look — so a
project whose default branch has landings and has never run a batch gets
its first batch within a minute of switching it on. Several hosts file one
batch between them: the create's idempotency key is
`integrate-trigger:<branch>:after:<previous batch | none>`. A batch filed
this way is claimed like any ready work item (`pf ops auto on`, or `pf
submit`).

A step's `pf step hub file` takes `--relation KIND:ID` (repeatable; in a
`pf step hub batch` write, `relations: [{kind, from}]`), each an edge from
work item ID — an id, a slug or `key:<K>` of a ticket the same step round
files — to the filed ticket, written in its create. The integration lane's
fix tickets now carry theirs: `fixes` to the culprit's work item and, for a
fix that did not hold, `follows_up` to the earlier fix ticket.

Rollback to rc.1: the cache directory and the batches already filed stay
and are read by nobody new (rc.1 keeps the record's `enabled` list only
until it next writes the record); rc.1 has no `integrate-trigger` and refuses a
step's `relations` field (`DAEMON-400`), which only this release's lane
sends.

## v0.3.0, 小批量合入按分支计落地、已知红与修红票 (polyforge#356, rc.2)

The integration lane gates a target branch over every landing since the
branch's last batch — a lane's merge, a session's, a person's: each
first-parent commit, attributed by `pfstep/landings.py` — instead of a
pool of develop work items. A batch names its branch in attrs
`integrate.branch` (none: each repo's default branch); the default branch
and every open epic's children branch each carry their own line of
batches, one unfinished batch per branch. The lane no longer declares
`exclusive: true`: a second batch on the same branch refuses itself at
`collect`.

No step of the lane asks anyone. The holds (`red_rounds`, `fix_tickets`,
`hold_cleared` on a develop work item's `integration` record), the revert
step, `revert.py` and the `reverted` state are gone, and so are the moves
of a landed record to `merged`: a develop work item's `integration` record
stays as its merge step wrote it. A red the batch does not repair in place
is handed over by `integrate.py handoff`: one urgent fix ticket per culprit
landing on the develop lane (relation `fixes` to the culprit's work item,
attrs `claim_for` its reporter), one for the reds no landing is blamed for,
each carrying its reds as attrs `known_red`. Later batches on the branch
still run a known red's test but leave it out of their verdict until a
batch sees it pass (`fixed`) or sees its fix ticket landed with the test
still red (`not_fixed`, the next ticket to the same person). A unit is
flaky only when three isolated re-runs and a re-run of its whole command
under the gate's parallelism pass, and never twice on one branch. The
step `revert` is now `land` (`land.py`): it lands the batch's repair
branches under the merge lock and writes the gate's pins.

A fix ticket's verification runs the light tier like any ticket's — the
`integration_fix` marker is gone; the red tests it fixes ride its change
analysis. The batch record `integration_batch` gains `branch`, `from`,
`landings` (`{repo, sha, ticket, tickets, how, at}`), `landing_count`,
`new_red`, `culprits`, `known_red` and `flaky`; `main` is the batch's end in
every repo (the next batch's start); a red batch whose only failures are
known reds says `new_red: false`; and `waived`, `green_items`,
`hold_rulings` and `reverts` are gone. The release lane
releases only a `green` batch of the default branch: a batch recorded
before this release names no branch and is no release object — run a new
batch before the next release.

Nothing is migrated and no table changes. Rolling back to rc.1: rc.1's
`release.py` reads the batch record's result and `main` as before (a batch
recorded by rc.2 names every repo in `main`); rc.1 ignores `known_red` and
`claim_for` on fix tickets
and verifies a fix ticket on the light tier (its marker is gone); a batch
filed by rc.2 is drained before the downgrade like any running work.

## v0.3.0, the follow-up ledger moves into an AIHub table (polyforge#357, rc.2)

The follow-up ledger — the items a delivered work item leaves for later —
is an AIHub table now instead of `doc.track` memories tagged `followup`.
One row stands for one item of a project: items whose text has the same
fingerprint (the ledger's 7-step rule, unchanged) are the same item, and
every work item that reported it is one of its sources, so a recurrence
adds a source and never a second row. A row is `unclaimed`, `claimed` by
a work item of its project, or `dismissed` with a reason; a claim whose
work item was canceled or failed reads as unclaimed again, and an item
reported again after its claiming work item finished goes back to
unclaimed.

- `pf file followup list|add|claim|dismiss` reads and writes it (see
  `docs/reference/commands.md`); `pf file followup import-memories`
  copies the old memory ledger into the table once (below).
- A project writer claims; a reporter of a work item that reported the
  item, a project maintainer or an admin dismisses; a work item's
  reporter, a project maintainer or an admin reports for it. A work item
  create may claim items in the same transaction (`claims_followups`):
  one that is not unclaimed refuses the whole create.
- A workflow step reports only through the station, on the machine that
  holds its work item's session while the work item wraps up.

The same version adds `run_summaries`: the host holding a work item's
session writes one run summary (`pf-run-summary/1`,
`conformance/tables/run-summary.schema.json`) at every session end that
leaves the capsule — done after the wrap step, parked, failed — through
`PUT /api/v1/work-items/{id}/run-summary`, signed by that machine. The
same session and outcome written again replace their row, so a parked
and resumed work item keeps one row per end.

The tables ship as `deploy/sql/v0.3.6` (purely additive, one transaction,
run-once by its probe — `0` once all three tables and four indexes exist;
a binary carrying the version that opened the store first already
created them):

```sql
-- deploy/sql/v0.3.6/upgrade.sql — the follow-up ledger and the run summaries (polyforge#357).
CREATE TABLE IF NOT EXISTS followups (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  fp          TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  area        TEXT NOT NULL DEFAULT '',
  severity    TEXT NOT NULL DEFAULT 'unrated',
  state       TEXT NOT NULL DEFAULT 'unclaimed' CHECK (state IN ('unclaimed','claimed','dismissed')),
  claim_wi_id TEXT REFERENCES work_items(id),
  reason      TEXT NOT NULL DEFAULT '',
  created_by  TEXT NOT NULL REFERENCES users(id),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  resolved_by TEXT REFERENCES users(id),
  resolved_at TEXT,
  UNIQUE (project_id, fp)
);
CREATE INDEX IF NOT EXISTS idx_followups_state ON followups(project_id, state, area);
CREATE TABLE IF NOT EXISTS followup_sources (
  followup_id  TEXT NOT NULL REFERENCES followups(id),
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  note_id      TEXT NOT NULL DEFAULT '',
  step         TEXT NOT NULL DEFAULT '',
  machine_id   TEXT NOT NULL DEFAULT '',
  created_by   TEXT NOT NULL REFERENCES users(id),
  created_at   TEXT NOT NULL,
  PRIMARY KEY (followup_id, work_item_id)
);
CREATE INDEX IF NOT EXISTS idx_followup_sources_wi ON followup_sources(work_item_id);
CREATE TABLE IF NOT EXISTS run_summaries (
  id                  TEXT PRIMARY KEY,
  work_item_id        TEXT NOT NULL REFERENCES work_items(id),
  project_id          TEXT NOT NULL REFERENCES projects(id),
  capsule_id          TEXT NOT NULL,
  session_fingerprint TEXT NOT NULL,
  outcome             TEXT NOT NULL CHECK (outcome IN ('done','parked','failed')),
  lane_name           TEXT NOT NULL,
  lane_source         TEXT NOT NULL,
  lane_version        INTEGER,
  lane_hash           TEXT NOT NULL DEFAULT '',
  session_ended_at    TEXT NOT NULL,
  written_at          TEXT NOT NULL,
  machine_id          TEXT NOT NULL,
  summary             TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  UNIQUE (work_item_id, session_fingerprint, outcome)
);
CREATE INDEX IF NOT EXISTS idx_run_summaries_lane ON run_summaries(lane_name, session_ended_at);
CREATE INDEX IF NOT EXISTS idx_run_summaries_wi ON run_summaries(work_item_id, capsule_id);
```

After the AIHub is upgraded, copy the old ledger once, per project:
`pf file followup import-memories --project <P>` reads every
`follow-up ledger: …` memory (`doc.track`, tag `followup`), takes each
title's newest record, and reports its rows — an owning row with its
state, claim and dismissal reason, a pointer row as one more source of
the item it points to. Running it again adds nothing. The memories are
not changed or deleted. The command goes with the v0.3.0 release, once
every ledger has been copied.

Rolling back:

- A shared AIHub whose deploy fails after the switch runs the version's
  `rollback.sql` in the same window, before the rollback of any older
  version of the release: all three tables go, and with them every item
  reported, claimed or dismissed and every run summary written since the
  upgrade. The old memory
  ledger is still there, as it was before the import; a later downgrade
  across v0.3.6 is refused by `deploy.sh`.
- A host's built-in AIHub going back to rc.1: the rc.1 `pf` does not
  embed v0.3.6, refuses the store as `aihub-schema-newer`, and the
  launcher restores the snapshot taken before the upgrade.
- An rc.1 host never calls the ledger routes. An rc.2 host on an older
  AIHub finds no ledger route: `pf file followup` fails naming the AIHub
  as too old.

## v0.3.0, the shipped delivery, epic, integration and release lanes end with a wrap step (polyforge#357, rc.2)

The shipped lanes develop, micro, epic, integrate and release end with
a new step, `wrap`, declared with the new step key `wrap: true` (the lane's
last step, no gate, never skipped, one per lane). The work item shows
**wrapping** (收尾中) while it runs: the daemon marks it so before the
step dispatches. The step writes the run's conclusion and evidence
(registered as the `wrap_report` attr the work item closes with), marks
every run note still open, reports what the delivery leaves for later to
the project's follow-up ledger (`pf step followup`, the wrap step's
only), and writes the work item's wrap summary — all through one script,
`wrap.py`, whose every write is repeatable: a wrap cut off half-way, or
taken over by another machine after its host went silent, runs again to
the same end. The steps that used to end a lane (`merge`, `publish` when
merge is skipped, `close`, `deploy`) no longer write the wrap summary.

- A follow-up reported a second time (by another work item, or judged the
  same as an existing item) files a draft work item, source `ai`, to
  encode it as a check — a test, a lint or a gate — claiming the item, so
  a third report files nothing. It waits for a maintainer's approval like
  any work item an agent files.
- The wrap step hands off `done` or `blocked` only; a blocked wrap parks
  the work item (`pf resume` runs the wrap again). An operator
  `pf pause` while it runs is refused `DAEMON-409`; `pf wrap` closes the
  work item at once.
- The wrap summary is stored once per work item and step: a retried,
  restarted or re-claimed wrap step gets the stored summary back.
- At every session end that leaves the capsule (done, parked, failed) the
  host writes the run summary (above) before the end.
- A lane of your own without the `wrap` key wraps up as before.

Rolling back to rc.1: a capsule or a work item pinned to an rc.2 shipped
lane carries the `wrap` key, which rc.1 does not know — its loader
refuses the lane snapshot (`WFC-111`, "a newer release may define it")
and parks the work item as a contract park, dispatching nothing. Finish or
cancel such work items before going back.

## v0.3.0, two built-in schedules sweep the follow-up ledger and close finished planning tickets (polyforge#357, rc.2)

Every host runs two more built-in schedules, once per project and one
host at a time (each under its schedule lock):

- `followup-sweep` (every 6 hours): once the project's follow-up ledger
  holds 50 unclaimed items (`params.threshold`), it files one sweep
  ticket — a draft with no lane, source `schedule:followup-sweep`, its
  body the items by area — that claims them (at most 500; the rest wait
  for the next one) as it is filed. While it is open no second one is
  filed. Its preparation splits the work into tickets by area, each
  waiting for a maintainer's consent.
- `parent-wrap` (every 10 minutes): a `ready` work item with no lane whose
  children all finished, none failed, is closed `done` through the hub's
  wrap door, the close's note one line per child (goal, end status, the
  first line of its wrap conclusion). A failed child, or a host operator
  who is not the reporter, a maintainer or an admin, leaves it to a
  person.

`pf ops schedules disable followup-sweep` (or `parent-wrap`) switches one
off on a host. The wrap step's `wrap_report` now counts the work item's
run notes by state and lists every follow-up its wrap step reported, an
earlier run's included, so a wrap taken over by another host closes with
the same report; and AIHub replays a step memory's idempotency key for the
host that took the work item over even when another operator runs it, so
the wrap summary stays one (before, that host's summary was refused
`MEM-409 IDEMPOTENCY_KEY_REUSED` and missing from its report).

Rolling back to rc.1: its Bundle carries neither schedule, so nothing
more is filed or closed; a sweep ticket already filed stays a draft
holding its claims, and a closed planning ticket stays done.

## v0.3.0, 会话认领纳入流程 (polyforge#358, rc.2)

A work item the owner works by hand in a session now goes through the same
lifecycle as one a lane runs: `pf submit <id> --session` runs the submit
checks, moves a ticket in preparation to `ready` and claims it at AIHub
for the session — `running`, its current step `session`, no capsule and
no lane run, skipped by the host's auto-pull. `pf step note --wi <id>`
records its run notes; `pf pause` / `pf resume` keep the claim; `pf wrap
<id>` takes it through `wrapping` (the notes marked) to `done`. The claim
is kept in the Cell's data directory as `session-claims.json` (0600; it
holds the session secret); a restart finishes a lost claim or a wrap past
`wrapping`.

A lane may no longer name a step `session` (`WFC-130`): that is the
current step a session claim shows. No built-in lane does; a user lane
that did is refused until the step is renamed.

Rolling back to an rc.1 host: an rc.1 station does not read
`session-claims.json`, so wrap or pause every session claim before the
downgrade; one left `running` stays so until a maintainer ends it (`pf ops
end-session <id> --reason …`). An rc.1 station has no session-claim
route: `pf submit --session` against it fails with that station's 404 and
claims nothing.

The preparation door (`POST /work-items/{id}/transition`, and a PATCH's
`transition`) takes `approve: true`, a maintainer's approval (an AI-filed
work item allowed to start, a release confirmed): only a project
maintainer or an admin may send it (`AUTH-403` else). Every
`status_changed` event of the door now records `basis` — what the
caller's right rested on (`admin`, `maintainer`, `reporter`, `writer`) —
and `approved: true` on an approval, so a gate reading it never re-derives
a role. An rc.1 hub has no such door.

A new built-in schedule, `branch-sweep`, judges each project repository's
ticket branches (`polyforge/<project>-<seq>`) every 30 minutes: a landed
work item's (done, its head in the default branch) and one canceled 7 days
ago with nothing pushed since. It deletes nothing until the repository
opts in with `delete=true` in `.polyforge/branch-sweep.conf` on its
default branch (`docs/reference/config.md`); until then the list is kept
in `<data-dir>/branch-sweep/<project>.json`. A deletion is compare-and-set
on the judged head and leaves a comment with the head to push it back.
`pf ops schedules disable branch-sweep` stops it on a host. Rolling back
to rc.1: its station has no such schedule; branches already deleted stay
deleted (each comment names its head).

## v0.3.0, 提出人与维护者的权限 (polyforge#358, rc.2)

Installing, upgrading and uninstalling a project's public workflow (a
lane, a schedule) is now a maintainer's or an admin's: a project writer
gets `AUTH-403` "workflow install requires admin or project maintainer"
from `pf workflows install` / `uninstall` and from the page. A
one-person project changes nothing — its creator is its maintainer. A
team that let writers install: make the installer a maintainer
(`pf projects members set-role <project> --user <user> --role maintainer`).

The full matrix of who may do what on a work item — the reporter, a
writer, a maintainer, an admin, a viewer, a non-member and a reporter
who left the project, door by door — is
`conformance/tables/wi-roles.json`, and AIHub is tested against it cell
by cell. Nothing is migrated and nothing changes on disk; an rc.1 hub
keeps its own rule (a writer installs).

Landings — commits on a target branch's first-parent chain — are judged
by one rule, `workflows/_shared/scripts/pfstep/landings.py`: a landing
record's work items, else the `<project>#<seq>` its message names, else
its author, marked unticketed (counted all the same). A repository may
declare more subject patterns in an optional `.polyforge/landings.conf`
(`ref=<regexp>` with one group, the work item number;
`docs/reference/config.md`). This repository declares the session lanes'
`(#N … LANE-TAG)` subject form.

## v0.3.0, version tickets, the release gate and the maintainer's confirmation (polyforge#359, rc.2)

A release is now its milestone's version ticket, and only a maintainer's
confirmation binds the release lane. AIHub refuses a work item filed on
the release lane (`CORE-409 RELEASE_NEEDS_CONFIRM`) and binds it only by
one PATCH carrying the move `needs_owner` → `ready`, from a project
maintainer or an admin; a bound one never goes back to `draft` or
`needs_owner` (`RELEASE_BOUND`). `pf file create --bundle release` no
longer files a release: use `pf file release new`, then `pf file release
confirm <id>` once the gate holds. A maintainer waives a known red for a
release with `pf file release waive <fix-id> --reason R --until T`; no other
write sets `known_red.waived` (`CORE-400 KNOWN_RED_WAIVER_RESERVED`).

Two built-in schedules run on every host: `release-ticket` files the
version ticket of every milestone an open work item names (only in a
project whose repository carries `.polyforge/release.sh` in its local
clone) and `release-gate` judges the version tickets in preparation every
ten minutes, writes `## 发版门禁` into them, raises the work items holding a
release back to `high` once, and moves a ticket whose items 1–5 hold to
`needs_owner`. Switch either off on a host with `pf ops schedules disable
<name>`. Past a version's cutoff (`## 版本计划`, `pf file release plan`),
`pf file create`/`edit --milestone M` and the host page's create file the
work item into the next milestone; `--after-cutoff` keeps M.

After the upgrade the hosts file a version ticket for each milestone that
has open work items and none yet: cancel the ones you do not release this
way. Rolling back to rc.1: a version ticket not yet confirmed is an
unbound work item there and nothing runs it; a confirmed one (bound,
ready) is one rc.1 would claim and release by its own rules — finish or
cancel confirmed version tickets before rolling back. The waiver and the
version-ticket attrs (`release`, `release_gate`, `known_red.waived`) are
attrs rc.1 ignores; no table or column changed.

## v0.3.0, a release takes the latest batch only when it is green and asks nobody (polyforge#359, rc.2)

The release lane's object is now the latest finished integrate batch of
the owner repo's default branch, and only while it is releasable:
`release.py` refuses `PF-RELEASE-BATCH_RUNNING` while a batch of the
branch is unfinished, `PF-RELEASE-LATEST_NOT_GREEN` when the latest one
is red, and `PF-RELEASE-KNOWN_RED` while a known red of the branch is
neither fixed nor waived with a reason, a signer and an end later than
now. It no longer falls back to an older green batch, a batch record
without a `branch` counts for none, and the pins file no longer carries
`red_batches_after` (`.polyforge/release.sh` stops reading it).

The lane asks nobody. Everything that stops it before the version is
claimed — a refusal, the deploy preflight, a procedure that exits before
its claim, a deploy procedure that refuses before touching production —
hands off `blocked`: the work item is parked, nothing was published, and
the same work item runs again once the cause is fixed. A failure after the
claim still fails it. A README, install or upgrade document out of step
with the changes since the last release passes only when the work item's
`## 已定` carries a 【照发】 ruling naming it; otherwise the release parks
with the mismatches listed.

Nothing to do on upgrade. A release run right after it needs a batch
closed by this release's integrate lane (one with a `branch`). Rolling
back to rc.1 brings the old lane text back with its host Bundle; a pins
file without `red_batches_after` is one rc.1's procedure reads as before.
## v0.3.0, release rehearsals run as their own lane and hold a release on their red (polyforge#360, rc.2)

A repository may now declare its release rehearsal in
`.polyforge/rehearsal.json` (rehearsal contract 1: the procedure, its
re-run of named checks, the release paths, the capability a host needs,
an environment probe and the daily time; `pf workflows validate
<path>/rehearsal.json` judges it). The new built-in lane `rehearse` runs
the procedure on the newest default-branch commit — `rehearse` →
`settle` → `close`, asking no one — and records the commit it ran as the
wrap attr `rehearsal`. A red rehearsal is handed over like a red
integration batch: the culprit landing is found by bisecting with the
declared re-run, and urgent fix tickets carry the checks as known reds of
source `l3`, which hold a release back until they are fixed or waived; one
isolated re-run at the head is the flaky standard. Nothing changes for a
repository that declares no rehearsal.

The built-in schedule `l3-rehearsal` files those rehearsals: every 10
minutes on a host that has every capability the declaration requires
(`.polyforge/capabilities.json`), at once when the host's environment
fingerprint changed since the last rehearsal, a landing touched a release
path or a fix for a rehearsal's red landed, else once a day after the
declared time when something landed. It is off on every host until its
operator runs `pf ops schedules enable l3-rehearsal` there; polyforge
declares the capability `release-env` (the host holding the release
config).

polyforge declares its own: `.polyforge/rehearse.sh` runs the release kit's
new `dev-release.sh full --rehearsal` — every step through `rehearse` on
the `test` channel, signed with a key made for the run (the release's
private key is never read), the distribution VM never asked, Docker back to
its baseline and the key deleted afterwards, release state and artifacts
read through copies — after assembling the upgrade-note fragments in a
throwaway worktree as a release does. `RELEASE_RUN_LOCK_WAIT` lets a run
wait for the one-release-at-a-time lock.

Rolling back to rc.1: rc.1 hosts do not know the `rehearse` lane and cannot
claim its work items (rc.1 claims no `ready` work item); the `rehearsal`
attr and the `l3` known reds are plain attrs an rc.1 AIHub keeps and rc.1
never reads. No AIHub table, route or data shape changes.

## v0.3.0, review-firstpass metrics read L3, the freeze check and park kinds (polyforge#361, rc.2)

`tools/review-firstpass --metrics` fills the rows that waited for their
records:

- `--hub` reads the rehearsals among the work items (attrs `rehearsal`)
  for the L3 red rate (red over green and red; error and none counted
  apart), and an integrate batch's own `closed_at` and `new_red`: a batch
  that failed only on known reds is no new red. Without `--freeze-at` the
  freeze is the earliest `frozen_at` of the version tickets (attrs
  `release`) in the set; the reds found after the freeze are the new red
  batches and the red rehearsals closed at or after it, and the row names
  the freeze it used.
- A run of the built-in `release` lane (capsule or run summary) whose
  `release` step handed off `fail` or `blocked` at least once is a red
  freeze check: the freeze-check red rate.
- Parks count by the park kind their note opens with (`parked:<kind>:`,
  `conformance/tables/park-kinds.json`) in the run summaries and the AIHub
  history; `rework_exhausted` now prints as `rework-exhausted`.
- `--summaries` also reads pages of `GET /api/v1/run-summaries`
  (`{items: [{summary}], next_cursor}`) saved as files.

## v0.3.0, development-process metrics in review-firstpass and `pf file show --events` (polyforge#361, rc.2)

`tools/review-firstpass --metrics` appends the development-process
metrics: first-pass merge rate, rework rounds, fix-up rate, parked rate,
prep questions per ticket, owner answer wait, ready-to-claim wait, phase
durations, L1/L2/L3 red rates, the freeze check's red rate, reds found
after the freeze, pending notes and tokens per ticket. Each source prints
its own block on its own caliber (the tool's docstring states them): the
capsules directory (with `--task-reports <dir>` the analysis tasks'
tokens), and with `--session-run <run-dir>` a session-driven run's ledgers
(`agents.tsv`, the gate logs' summary lines, `pending-owner.md`; with
`--transcripts <dir>` the sub-agents' token usage and spans; with
`--freeze-at <UTC>` the reds found after the freeze). A metric a source
keeps no record for prints `n/a (<why>)`; tokens are numbers only, summed
from the records that exist, and a ticket with some usage unknown is
marked `partial`. `--since` and `--until` also take a UTC instant
(`YYYY-MM-DDTHH:MMZ`); `--csv` adds `<csv>.metrics.csv`, one row per
ticket. Without `--metrics` the report is unchanged, and the capsules
directory may be left out when `--session-run`, `--summaries` or `--hub`
is given.

Two more sources: `--summaries <dir>` reads run summaries — the shape
`conformance/tables/run-summary.schema.json` (`pf-run-summary/1`, with an
example beside it) that the host holding a work item writes at each
session end — and a capsule a summary covers is read from the summary
instead; `--hub <dir>` reads `pf file show <id> --events --json` answers
and replays each work item's states for the parked rate, the entries into
`needs_owner`, the answer wait, the ready-to-claim and created-to-claim
waits and the time in each state, with `--notes <file>` (the AIHub's
`GET /api/v1/notes` answers) for the pending notes and how long they
waited; the integrate batches among those work items (`integration_batch`
attrs) give the L2 red rate, and with `--freeze-at` the red batches closed
after the freeze.

`pf file show <id> --events` also reads the work item's AIHub event
history (`?include=events`): `--json` prints it in `attrs.events`, the
human face lists one line per event. A step agent cannot run it. An older
`pf` refuses the flag as unknown.
## v0.3.0, a work item's detail opens beside the list on a narrower page (polyforge#362, rc.2)

The 工单 page put a work item's detail in the list's place whenever the
window was 900 px or narrower or the page 650 px or narrower — the Mac
app's default 1280 px window with the right panel open leaves the page
about 510 px, so the list disappeared there. Off a phone the list and the
detail now stay side by side down to a 500 px page, the list at least
220 px or 42 % of the row: opening another row changes only the detail,
and the list keeps its filters, the pages read and its scroll position.
The detail beside the list closes with a new 「关闭详情」 (×) at the end of
its title row instead of 「返回列表」; a link (a team message, the right
panel's 「完整工单」) also scrolls the work item's row into view. Below
500 px the detail takes the list's place with 「返回列表」 as before; a
phone, the memory page and the 工作流 page are unchanged.

Nothing to do on upgrade. Scripts that clicked 「返回列表」 on a wide 工单
page click 「关闭详情」 there. Rolling back to rc.1 brings the old
breakpoints back; no stored data changes.
## v0.3.0, a work item's body, questions and step replies read as Markdown (polyforge#363, rc.2)

The 工单 page showed a work item's body as plain text, folded under
「工单正文」 when long, so tables, headings, lists, code blocks and the
```svg diagrams many bodies carry read as raw source. The body, its
comments, the pending question (on the work page and in the right panel's question
card, and the earlier questions' drafts) and the step agent's replies in
a step's conversation now render with the same Markdown component as a
session's replies, under the same rules: raw HTML stays text, only data
images show, an SVG loses scripts, event attributes and references
outside the picture, and nothing external is loaded. A long body shows its
first screen or so (less on a narrow screen, so a phone still sees the
steps first) fading out, with 「展开全文」 and 「收起正文」 instead of the
「工单正文」 fold. On the work page, `#123` (the work item's own project)
and `project#123` in that text are buttons that open the work item there,
as a team message's link does. The comments — which the page did not show
before — come with the detail (the host passes the AIHub's thread on,
the latest 200) under the steps in time order, each with its author and
time; a reply first quotes a line of the comment it answers.

Nothing to do on upgrade. Scripts that opened the 「工单正文」 fold click
「展开全文」. Rolling back to rc.1 shows the text plain again and the
comments go (an rc.1 host does not send them, an rc.1 page ignores them);
no stored data changes.

## v0.3.0, a refused host update says what held the host (polyforge#364, rc.2)

An update the host refused with 「主机正忙」 never said what was busy, and
the 调试 panel did not show most of what can refuse it, so the only way
out was restarting the host service. Now:

- The station's maintenance refusal (409 on
  `/api/workstation/maintenance`) carries `busy`: each item that held it
  — a write request in flight, a Settings job (Harness install, terminal,
  Claude login, GitHub, remote access, host environment, container
  engine, system packages, 重建环境) or a session with what holds it
  (its turn, an input request, the runtime's own busy report, a start or
  retirement under way, a command in progress).
- The Bundle runtime's `upgrade` (and the online `revert`) puts them in
  the result as `detail` beside `reason: maintenance-busy`; the page and
  the Mac app's update say 「主机正忙：<items>。请等它们结束后重试…」
  instead of the general sentence.
- The 调试 panel's 主机 section lists them under 「维护阻挡」, and each
  session row shows 「锁定」 and 「运行时报告忙」. The debug snapshot is
  `version: 2` with `holds`, and each row has `locked` and `runtimeBusy`.
- A session whose directory was removed after it ran no longer holds
  maintenance: its idle host used to count as busy until the service
  restarted, which is how an update kept failing on an idle host.

Nothing to do on upgrade. After rolling back to rc.1: rc.1's page reads a
rc.2 host's debug snapshot (version 2) as 「主机的应答不是调试快照」 and
rc.2's page reads rc.1's the same way — the panel's page sections still
show; rc.1's runtime and pages ignore `busy` and `detail` and show the
general 「主机正忙」 sentence.

## v0.3.0, a phone's page reaches the screen's bottom edge (polyforge#366, rc.2)

Under a session's composer, a phone showed a band in another colour: in
the Android app, the app's own background behind the navigation bar; in
the iPhone app and an installed PWA, the page's canvas in the bottom
safe area. Now the strip under the page takes the colour of what ends
above it: the composer's (or an open side panel's) surface, or the
canvas on the data pages.

- The Android app (0.3.0-rc.2, versionCode 9) lays its WebView under the
  navigation bar once the page says it pads its own bottom (the bridge's
  new `onBottomInset`), and tells the page the bar's height (0 while the
  keyboard covers it). A page that never says so keeps the WebView above
  the bar, as before.
- The page reads one bottom safe area, the browser's or the app's
  (`--pf-safe-bottom`), for every bottom padding it had for the iPhone's
  home indicator, so the drawer, panels, dialogs and the image viewer
  keep clear of the Android navigation bar as they do of the indicator.

Nothing to do on upgrade; install the new Android app to get it there.
Rolling back: an rc.1 host page in the new app never calls
`onBottomInset`, so the app keeps the WebView above the bar; the rc.2
page in an rc.1 app finds no `onBottomInset` and gets no inset, which
is the old look with the band.

## v0.3.0, the phone's session tabs are back and its top bar and composer row are slimmer (polyforge#366, rc.2)

On a phone (the Android or iPhone app, or a touch browser up to 700 px):

- The session tab bar is back. Each session opened from the drawer
  opens a tab; a tap switches tabs, 「×」 closes one and 「＋」 opens a
  new session. A tab is at most 140 px wide and shows the session's
  status mark. There is still only one pane: no pane switcher, no split
  and no 「关闭窗格」. A split saved on a desktop shows its selected pane
  and that pane's tabs. This overturns rc.1's 「no tab bar on a phone」.
- The top bar no longer names the open session, so the host button
  (its icon and status dot) always shows. The four tools (工单, 团队消息,
  文件, 终端) are 36 px wide instead of 44.
- The row under the message box (添加附件, model, Effort, 权限, the
  context use) is 32 px tall instead of 39. Its buttons are 30 px tall,
  and the model and Effort buttons are still at least 44 px wide.

The tabs are the same layout the host already keeps (`paneLayout` in
the client state). A phone writes it as before, now also when a tab is
closed.

Nothing to do on upgrade. Rolling back to rc.1 brings back the session
name in the top bar and hides the tab bar again; the saved layout reads
the same.

## v0.3.0, a session shows the model's thinking summary above each reply (polyforge#369, rc.2)

A reply's thinking now shows above its text as a fold 「思考过程」. It
is open and streams while the model thinks; once the reply's text
starts, or the reply ends, it folds to one line
「思考过程 · 已思考 N 秒」. Before, a session showed only 「思考中 N 秒」
and never the thinking.

- Claude: the host asks each Claude session for thinking summaries
  (a control request when it starts; Claude Code in this mode sends
  none otherwise). Summaries cost nothing more. A Claude Code release
  that refuses the request runs on as before, without them.
- Pi already asked for summaries; the host and the page used to drop
  them.
- A reply that only thinks before it calls a tool is a row of its own
  with just its 「思考过程」. It folds with the turn's process and counts
  as no message.
- The summaries are kept in the session's history, each block up to
  64 KB, so a reload shows them. Replies written before this version
  have none.
- 设置 › 界面 › 使用偏好 › 「显示思考过程」 (on by default) turns the
  display off; then only 「思考中」 shows while the model thinks. The
  host keeps asking for summaries either way.
- Work item steps are unchanged.

Rolling back to rc.1 keeps every session. rc.1 reads the history rows
with thinking and shows their text without the thinking; a row of
thinking alone does not show. Claude goes back to sending no thinking
text. Nothing else stored changed.

## v0.3.0, a running sub-agent folds with its turn's other calls; the running list is its one live place (polyforge#370, rc.2)

A turn that started sub-agents and answered while they still run no
longer shows them as a 「子 Agent」 group between its fold line and its
answer. They fold with the turn's other calls and count among them
(「1 条消息 · 15 次工具调用」); the running list above the composer,
which already listed each of them, is where they show while they run.
Before, fifteen background sub-agents filled a screen with cards, the
list over the composer naming the same fifteen.

- An item of the running list opens the fold that holds its card and
  brings the card into view, opened, as before for a card in a fold. An
  item with a detail panel (a background sub-agent, Claude's or Pi's)
  still opens the panel; its 「定位」 does the same.
- A sub-agent that ends leaves the list; its card, in the fold, says how
  it ended. The turn's answer shows under the fold as before.
- The same on a phone, and for a Pi session's background work.

Rolling back to rc.1 keeps every session: nothing stored changed, and
rc.1's page shows a running sub-agent outside the fold again.

## v0.3.0, a sent message shows once, whichever way it went (polyforge#371, rc.2)

A message sent while the turn before it still ran could show twice in the
session page — once inside the earlier turn, above its answer, and once at
the end — until the page was refreshed. The page matched the live copies of
messages to the history it read by comparing the history's last rows with
its live ones in order: when the page's event stream ran behind the history
(a proxy buffering it), a read already held a row the stream had not
delivered yet, nothing matched, and every live message stayed beside its
history copy. Its own optimistic copy was matched by text or by which user
row came first.

The host now names, on each live `message_end` it records, the history row
it is recorded under (`entryId`), and on a user message the page's request
ID of the send it echoes (`requestId`, the `Idempotency-Key`); the history
row keeps that request ID. The page drops a live copy whose row a read holds
and takes the user message carrying its own request ID as its sent
message's echo, so a plain send, a steer, a message queued for the end of
Claude's own turn and one with a picture each show once, after the answer
before it, before and after a refresh.

Nothing to do on upgrade. Rolling back to rc.1: rc.1 reads the history rows
rc.2 wrote and ignores the `requestId` kept beside a user message; its page
matches messages as before, so the duplicate can show again.

## v0.3.0, a sub-agent's detail panel reads like pi-web's: one head line, its task, its process, its result (polyforge#372, rc.2)

The panel a running list item opens over the foot of the conversation
now has pi-web's layout. Before, it had a head, a separate row of
状态 / 耗时 / Profile, a separate 「定位到卡片」 button and a numbered list
of cut command lines; the task and the result did not show.

- One head line: the sub-agent's profile (a task's 「任务」 badge), its
  name, its state (pulsing while it runs), the time, 「定位」 (it
  opens the fold that holds the card and shows the card), a task's stop
  and ×. A pane too narrow for it wraps after the name.
- A sub-agent's body: 「任务」, the prompt it was given; 「过程」, its
  replies and its calls as the conversation's own tool cards on a line,
  the first 25 shown and 「再显示 N 条」 for the rest; once it ended,
  「结果」, its card's result as Markdown, or 「没有结果」.
- Its foot is the main composer's box. A running Pi sub-agent the host
  can steer takes text there as before (Enter sends, on a phone the send
  button). A Claude sub-agent takes it too, as pi-web's relay: the text
  goes to the main session as its own message (a steer while a turn
  runs, else its next prompt) asking it to pass the text on with
  SendMessage, also to an agent that ended, which then runs again (a
  foreground one still running is first moved to the background:
  polyforge#399), and one whose agent id is not known yet cannot take it
  at all — the box says why, as for any other sub-agent that takes no
  text. A failed run's left edge
  is red.
- A task's panel keeps its log and its stop (still asked first).

Rolling back to rc.1 keeps everything: nothing stored or sent changed;
the panel reads as before there.

## v0.3.0, 数据迁移 and 重建环境 open as tabs that keep their progress (polyforge#373, rc.2)

A workspace's 「⋯ → 导入」 and 「⋯ → 重建环境」 now open a tab in the
selected pane, `数据迁移 · <workspace>` or `重建环境 · <workspace>`,
instead of a page that covered the sessions. There is one of each per
workspace: opening it again brings the tab forward and keeps what it was
choosing (the old page started over each time). Switching to a session
and back keeps the chosen source, container, package and progress. The
page's 「重新开始」 (it was 「新的迁移」) starts over, and it shows as soon
as a source is chosen. The import step's 「打开对话」 opens the conversation
in another pane when the layout is split, else in a new tab right after
the migration tab, which stays open. The client never splits the
layout for it.

The tabs are saved with the panes in the host's interface state, as
`migration:<path>` and `rebuild:<path>` entries, so a reload or a
restart brings them back. A transfer under way is picked up from the
target host's job as before, but choices made before a transfer started
are not kept. The key `migrationPanel` (the side panel the old page
kept) is no longer written or read. On a phone these tabs show in the
tab bar, but only a computer can open them.

The package list now shows one row per sha256, with every place it was
found in the row's tooltip. Each row says where the package was exported
(workspace, environment, export time) and marks the ones this host
imported. Test packages are folded under 「另有 N 个测试数据包」 and
nothing is chosen until the owner picks a package.

Rolling back to rc.1: rc.1's page skips the saved `migration:`/`rebuild:`
entries like a session that is gone and keeps the other tabs; it opens
the old full page again.

## v0.3.0, the 数据迁移 package list tells packages apart, and the export asks for a pruning fetch (polyforge#373, rc.2)

The export skill now asks to run `git fetch --prune` in each repository
before an export (it said `git fetch`). A plain fetch keeps the record of
a branch the remote has deleted, so the export counted the commits that
are only on that branch as pushed and left them out of the package; the
import then could not build the branch and only said so in a note. The
export itself still never fetches.

`export-v02.mjs build` takes `--test-mark <label>` (a lowercase label of
up to 32 characters) for test runs only: the manifest gets a top-level
`test` field, which `manifest.schema.json` allows and the import ignores.
The release's `migrate-e2e` step marks its exports `migrate-e2e` and the
migx e2e marks its packages `migx`, so test packages left on a machine
are listed apart by the new host's 数据迁移 page. Packages that earlier
releases' tests left behind carry no mark; delete them by hand if they
are in the way.

`GET /api/migrations` gains `imported`: the sha256 of every package this
host imported (`<state>/imports/<sha256>/import-state.json` with status
`done`; an undone import is not listed). A found package's `manifest`
summary gains `test`.

Rolling back to rc.1: rc.1's page ignores both new fields and lists test
packages like any other; rc.1's import reads a marked package as usual.

## v0.3.0, Settings shows a Harness's plain environment variables (polyforge#374, rc.2)

设置 › Harness › 环境变量 now shows each variable's value in place and
edits it in plain text, with no 「显示」. A variable whose name looks like
a secret — TOKEN, KEY, SECRET, PASSWORD, PASSWD, CREDENTIAL or AUTH
anywhere in it, in any case — stays masked as before: the host leaves its
value out of the list and sends it only on 「显示」, and its input is
masked. Adding a variable types the value in plain text and masks it as
soon as the name looks like a secret. The gateway's pair and the sign-in
variables stay read only with no value; a phone still only says to edit
them on a computer. Pi and Claude Code behave the same.

Nothing to do on upgrade. The list's rows gain a `value` for plain
variables; an rc.1 page ignores it and keeps masking every value, and
this page on an rc.1 host, which sends no values, masks them all and
offers 「显示」 as before. Nothing on disk changes.

## v0.3.0, the sidebar folds to a strip of icons; its foot is icons only (polyforge#375, rc.2)

On a desktop the sidebar's brand icon is 15% larger (34.5 px); the name
and version keep their size. The foot of the sidebar is three icons on
one line at any width: 设置, 端口 (the count of listening ports sits on
the icon's top right corner; its accessible name is 「端口」, the count
its description) and, at the end, 「收起侧栏」. That button folds the
sidebar to a 52 px strip: the brand icon, the icons of 工单, 记忆, 工作流
and AIHub, and the foot's three buttons, the last one now 「展开侧栏」;
the workspaces, the sessions and the width handle are hidden, and every
icon in the strip has a tooltip. The fold is this device's own choice,
kept in the page's localStorage (`polyforge.rail-collapsed`), not in the
host's interface state, so it survives a reload and leaves other devices
alone. A window 760 px wide or narrower, where the sidebar is a drawer,
never folds. A phone's drawer is unchanged.

Nothing to do on upgrade. Rolling back to rc.1 brings back the labelled
foot and an unfolded sidebar; the stored key is left unread.

## v0.3.0, the task and sub-agent panels: actions on the status line, a thin edge, a press outside closes them (polyforge#376, rc.2)

The panel a running list item opens is quieter and gets out of the way.

- A task's 「停止」 and 「定位」 sit at the right of its status line (state
  and time) instead of a row of their own; 「定位到卡片」 and a sub-agent
  panel's 「跳到启动处」 are both 「定位」 now. A line too narrow for them
  wraps them under it, right-aligned.
- The left edge is a 2 px soft accent, in the light and the dark theme;
  a failed run's is red, as thin. Before, it was a thick, saturated line.
- A press outside the panel (the conversation, the composer, the side
  bar) or a Tab out of it closes it; the focus stays where you put it.
  A running list item switches it to that item; typing, dragging its top
  edge or selecting text in it keeps it, and so does a stop waiting for
  its confirmation. Esc and × close it as before.

Rolling back to rc.1 keeps everything: nothing stored or sent changed.

## v0.3.0, a lost connection is said once, by the connection bar (polyforge#377, rc.2)

When the page gets no answer from the host (no connection, a request that
runs out of time, a proxy in front of the host that cannot reach it),
only the bar at the top says so: 「网络断开，正在重连…」 with 「立即重试」, and
「n 条消息待发送」 while messages wait to go.

- The red 「主机请求超时或已取消。」 above the composer is gone, and so are
  the sidebar's 「无法读取工作空间：…」, the side panel's 「无法读取工单列表，
  请检查连接。」 and the work and memory pages' 「无法连接主机」 for a read
  that got no answer. Those places keep what they showed and read again
  by themselves once the host answers.
- A message sent meanwhile waits in the send queue and goes once when the
  connection is back, as before.
- A refusal the host answered, a lost login and an action whose outcome
  is unknown still say so where they happened.
- The same holds on the settings pages, in team messages, on the workflow
  pages, in the file panel and preview, and in a running task's or
  sub-agent's detail.

Rolling back to rc.1 keeps everything: nothing stored or sent changed.

## v0.3.0, a phone on a mobile network loses the connection less often and gets it back sooner (polyforge#378, rc.2)

Measured on a simulated mobile path (a carrier NAT, radio fades, a
network switch, a page in the background), the page now:

- shows the connection bar after 10 s, not 3 s, while only short
  requests go unanswered and the event stream carries on (a stall of a
  few seconds on a mobile link no longer flashes 「网络断开，正在重连…」);
- treats an answer to any short request as the host being back, for
  all of them, and asks the host itself after 2 s, 4 s, then every 5 s
  while they are down (3 s per try, a fresh one each time), at once when
  the page comes back, the system goes online or the network changes;
  once the host answers again, an event stream still stuck from the
  outage is replaced at once;
- hears the host's heartbeat every 5 s instead of 10 s and counts a
  stream silent for 15 s (not 30 s) as dropped; coming back or after a
  network change, a stream silent for 8 s is reopened at once;
- keeps a reply that was streaming when the connection dropped on screen
  until what replaces it arrives (the live reply, or the history once the
  turn has ended): it no longer goes blank for a moment on the way back;
- keeps its latest 20 outages (when, how long, which links) and its
  streams' ends by reason in the 调试 panel's 「复制 JSON」.

The Android app's 「复制诊断」 now says how its built-in Tailscale reaches
each host (`paths`: direct, through a peer relay or through DERP and its
region, online, the last handshake, bytes each way; never an address).
This takes the next APK; the app's routing is unchanged.

Rolling back to rc.1 keeps everything: the page comes from its own host,
so the two always match; nothing stored changed.

## v0.3.0, opening a session shows its shape at once and reads only its latest rows (polyforge#379, rc.2)

Opening a session left the page blank but for a small 「正在读取历史…」
until the history arrived, and a first read that failed showed the session
as empty (「开启一段新对话。」). The host read the whole `history.jsonl`
into memory and parsed every row for each page, so a page's cost grew with
the session's length, and the answer went uncompressed.

The page now shows the conversation's shape while the history is read,
says how long it has waited once that passes 2 seconds, and on a failed
first read says why (a lost connection is the connection bar's to say)
with a 「重试」. A session opened from nothing reads its latest 20 rows
first; earlier ones follow as the thread scrolls up, 50 at a time. A
session the page showed before (the last eight, in memory) shows at once
when opened again while a read brings it up to date. The host reads a page
from the end of `history.jsonl`, and the two history routes answer
gzip-compressed to a request that accepts it.

Nothing to do on upgrade. Rolling back to rc.1: the history file is
unchanged, and rc.1's page and host read and answer it as before; an rc.1
page asks for 50 rows, which an rc.2 host answers, and an rc.2 page's
request for 20 is within what an rc.1 host accepts.

## v0.3.0, 紧凑列表 takes effect on a phone too (polyforge#380, rc.2)

设置 › 界面 › 外观 ›「紧凑列表」 used to change nothing on a phone: its
styles only applied above 700 px. On a phone's touch screen it now
brings the drawer's workspace rows (44 px without it) and session rows
(48 px without it) down to 36 px, below the 44 px touch target (the
owner accepted that), with their lines closer; a row's 「＋」 and 「⋯」
keep their width. At the phones' real heights (780, 844 and 915 px) the
drawer's first screen holds 3 more sessions with it on. On a phone the
switch's description says so. A desktop's compact rows are unchanged.

Nothing to do on upgrade. Rolling back to rc.1 makes the switch do
nothing on a phone again; the saved choice stays.

## v0.3.0, one send queue above the composer: what cannot go at once waits there, in order (polyforge#381, rc.2)

The session page had three separate ways of holding a message back: a
message sent while one was still on its way was not allowed (the send
button waited), a message sent offline waited at the end of the
conversation (one per session), and a message refused by Claude's own
turn waited there too. A steer the host had taken disappeared from the page
until the runtime started on it, which for Claude could take minutes.

Now each session has one send queue above the composer. A message to an
idle session, with nothing waiting and the connection up, still goes at
once and shows at the end of the conversation. Anything else joins the
queue, one row each, and goes to the host strictly in the order it was
sent: offline (「离线 · 恢复后发送」), behind the one before
(「等前一条发出」), for the end of the running turn (「本轮结束后发送」:
a message sent while idle, a Claude follow-up, a staged edit, and a steer
the runtime takes no message for yet — Claude's own turn, Claude not ready,
Pi compacting), or taken by the host and waiting for the runtime
(「已收到，等待处理」, 「后续消息 · 等本轮结束」). A row leaves when the
conversation shows the message (by its request ID). A row not yet at the
host can be recalled into the composer or cancelled; one the host holds
cannot. A failed or unknown row holds the ones after it. A running Claude
session now offers 「后续消息」 too: the page keeps it until the turn ends.
The connection bar's 「N 条消息待发送」 opens the session whose message
waits longest. Desktop and phone behave the same.

The queue lives in the page's localStorage under a new key,
`polyforge.sendQueue.v2`; the earlier one-per-session queue
(`polyforge.sendQueue.v1`) is read into it once and removed. Nothing to do
on upgrade.

Rolling back to rc.1: rc.1 does not read the new key, so messages still
waiting in a page's queue when the host goes back to rc.1 are not sent and
not shown — they are lost (accepted). Nothing is sent twice.

## v0.3.0, a session read back offers a way to its newest message (polyforge#382, rc.2)

When a session's history is scrolled back more than about a quarter of a
screen from its newest message, a round 「↓」 button shows at the foot of
the history, centred, above the composer and the queue. Screen readers
name it 「回到最新消息」. It is 36 px on a desktop and 44 px on a touch
screen. A click, a tap or Enter scrolls smoothly to the newest message,
and the button goes. New rows or a streaming reply that arrive while the
history is scrolled back put a blue dot on it, described as 「有新消息」.
On a phone the button is gone at the newest end, so a pull up there
still refreshes (polyforge#336).

Nothing to do on upgrade. Rolling back to rc.1 removes the button.

## v0.3.0, from 发送 to the reply's first words the session always says where the turn is (polyforge#383, rc.2)

After a message is sent, the end of the conversation always has a line
saying where the turn is: 「正在发送…」 under the message, then, once the
host took it, 「已送达，等待模型… N 秒」 under it, counting from then.
The model's first sign (thinking, a call's arguments, text, a call, a
permission question) turns it into that state. Past 20 seconds of
silence it reads 「模型响应较慢，仍在等待…」; nothing is judged failed.

Before, from the host taking the message until the Harness echoed it
(the seconds a runtime takes to start) nothing showed under the message,
and 「正在处理」 stood above it. A message still in the send queue shows
no wait line.

Rolling back to rc.1 keeps everything: only the page changed.

## v0.3.0, a notice of background work that ended is a one-line card (polyforge#384, rc.2)

A background command, a background sub-agent or a compaction that ends
now shows in the conversation as a one-line card in the tool cards'
look. It shows what the work was (the description of the call that
started it, else the start of its command), how it ended (已完成,
失败 with the exit code, 已停止) and how long it took, written as
「8 分 36 秒」. 「定位」 shows the card of the call that started it. Opened,
the card shows the whole command, which can be copied, and where its
output is. Before, the notice's raw words filled several lines: the
whole command and 「duration 516.9s」.

- Words the page cannot read stay on one line until opened.
- Rows saved before this version read the same way: the page reads
  the words they already hold.

Rolling back to rc.1 keeps everything: only the page changed.

## v0.3.0, a reply's 复制 no longer covers its text (polyforge#385, rc.2)

Every reply keeps 复制 in the row under its text, as a turn's answer
does; only the answer shows its time there. Before, a reply before the
answer floated 复制 over its first line, covering the line's last
words. The button still shows on hover or keyboard focus, or when the
reply is tapped on a phone, and keeps its name. On a phone a reply's row
takes no line until it is tapped, as before.

Rolling back to rc.1 keeps everything: only the page changed.

## v0.3.0, the run summaries read back by lane (polyforge#388, rc.2)

AIHub answers `GET /api/v1/run-summaries?lane=<name>` (`project`,
`since`, `until`, `after`, `limit` optional): one lane's run summaries,
newest session end first, across the projects the key reads, at most 200
a page, each with its work item's slug and project. A lane's analysis
reads it through the station's own key; no table or column changes. An
older AIHub answers its router's plain 404, which the analysis reports as
an AIHub that predates run summaries.

## v0.3.0, a lane's analysis and 改进 on the 工作流 page (polyforge#388, rc.2)

The 工作流 page gains 分析 on a built-in, local or installed lane. The
station of the workspace's AIHub reads the lane's run summaries
(`GET /api/v1/run-summaries` on the AIHub, newest first, at most 2000, the
last 90 days unless chosen; every host's work items count), counts the
statistics per ticket and per version, numbers the recurring problems as
findings with their tickets, and only then spawns one ordinary task on the
project's task models for suggestions; a suggestion that names no finding
is dropped and the evidence shown is the finding's. Fewer than three
tickets, or no finding, is said without a model. New station routes
`POST /lane-analysis`, `GET /lane-analysis`, `GET /lane-analysis/{id}`
(the user face only; records under `<data dir>/lane-analyses/`, the newest
20 per project and lane) and host routes `/api/workflow-analyses`; no
`pf` verb changes.

An AIHub without the run-summary route answers the analysis `DAEMON-503`
(the page says the AIHub predates run summaries); nothing is recorded.

改进 hands the chosen suggestions to a draft: the owner's own public lane
continues as its next version, someone else's and a built-in lane become a
copy named `<lane>-<project>` (the page says their upstream updates will
not reach it), a local lane becomes a draft of it. The editor opens with
the suggestions in the conversation's composer. Publishing the next
version of an installed lane offers its install at once (unclaimed work
items re-pinned by default; claimed ones keep their version), and an
installed lane's detail offers 回到上一版 vN−1, the same install of the
version before.

Rolling a host back to rc.1 leaves `<data dir>/lane-analyses/` unread; no
AIHub data or wire shape changes here.

## v0.3.0, scratch directories are named by a readable UTC time (polyforge#389, rc.2)

A run's scratch directory now starts with its UTC time written as
`yyyy-mm-dd-hhmmss`: a session's is `scratch/sessions/<yyyy-mm-dd-hhmmss>-<id>/`
(for example `2026-12-07-080424-rc2-main`), a raw batch
`scratch/raw/<yyyy-mm-dd-hhmmss>-<source id>-<unique suffix>/`. Background
tasks get their raw batch under the new name; the workspace layout section
`pf init` writes, the polyforge skill and the command reference say the same.

- An existing workspace's layout section still names the old shape
  (`<UTC time>-<id>`), so `pf doctor` reports it outdated: run
  `pf init <workspace>` once to refresh it. Nothing else in the notes file
  changes.
- Existing directories keep their names. Retention goes by the files'
  modification times, never by the name, so `pf doctor` and
  `--prune-scratch` judge old and new names alike.
- Rolling back to rc.1: rc.1's `pf doctor` reports the refreshed section
  outdated in the same way, and its `pf init` writes the old text back;
  directories made under either name stay valid.

## v0.3.0, the file tree creates, renames and deletes from a row's menu (polyforge#390, rc.2)

A right click on a row of the files panel's tree (a two-finger press on
a Mac trackpad), or the row's 「⋯」 — shown under the pointer, with
keyboard focus in the row, and always on a touch screen — opens one
menu: 新建文件, 新建文件夹, 重命名, 删除, 复制路径, 在终端打开. A new name
is typed in place, and so is a rename within the same folder; a name
already taken is refused where it was typed and nothing is replaced.
A delete asks first, naming the path and, for a folder, that everything
in it goes; nothing goes to a trash. 在终端打开 starts a terminal in that
folder of the session's directory. A row lights up whole under the
pointer, with focus in it or its menu open, as a sidebar row does.

The host takes these through `POST`, `PATCH` and `DELETE
/api/sessions/<id>/file-entry`, below the session's directory only, each
level opened without following a symlink, as the file reads do; a
terminal's open takes an optional `path`, a folder below the session's
directory, walked the same way. Both need the host login, so a step
agent cannot reach them.

Nothing to do on upgrade. Rolling back to rc.1 removes the menu: an rc.1
host answers the route 404 and refuses a terminal open with `path`
(400), and the page says why.

## v0.3.0, lanes install for the whole AIHub, and a workflow market (polyforge#391, rc.2)

A lane is installed once per AIHub, and every project of that AIHub may
choose it: `PUT /api/v1/lane-installs/{name}` (`pf workflows install
<name>`, no `--project`) installs, upgrades or moves it, `DELETE`
uninstalls it, `GET /api/v1/lane-installs` lists them. A work item's
public `lane_pin` names the AIHub's current install of its lane. An
admin or the maintainer of any project installs and uninstalls a lane,
with a key not scoped to one project; an upgrade's re-pin of unclaimed
work items covers every project for an admin and the projects a
maintainer maintains otherwise. A schedule still installs per project
(`/api/v1/projects/{id}/workflows/{name}`, which now answers schedules
only: a lane there is `CORE-409 WORKFLOW_KIND_MISMATCH`, a listing
without `?kind=schedule` is `CORE-400`).

Workflows have no project scope any more: every workflow is visible to
every key of the AIHub, a publish names no `scope` or `project` (a body
that still does is `CORE-400`), `POST /api/v1/workflows/{name}/widen` is
gone, and a delete is the original publisher's or an admin's. A first
publish may carry `install: true` to install the new lane at once, under
the lane install's right.

On the hosts: `pf workflows install <name>` and `pf workflows uninstall
<name>` take no `--project` for a lane (a schedule still names one),
`pf workflows publish` takes `--install` instead of `--project|--global`,
`pf workflows widen` is gone, and the listing's `--project <p>` became
`--installs`. The host page's 工作流 lists 内置 and 已安装 (the AIHub's
installs, then the workspace's local lanes marked 本地) above the drafts;
its 工作流市场 lists every lane of the AIHubs the workspace maps and of a
public AIHub's market, and a project's settings no longer have a 工作流
section. The public AIHub is a product default (`DEFAULT_MARKET_URL`),
changed or turned off under 设置 › AIHub › 工作流市场 and kept in the host
service's `<state>/workflow-market.json`; an http address is marked
未加密连接. A lane copied from it becomes a new workflow of your AIHub
after its review (the content hash and every script confirmed one by
one), installed for every project, its source recorded as
`market:<origin>/<name>@v<N>#<hash>`.

The market: an admin opens it with `pf workflows market --open` (`PUT
/api/v1/market {"open":true}`);
while it is open, anyone who reaches the AIHub reads its active lanes
without a key (`GET /api/v1/market`, `/api/v1/market/workflows[/{name}
[/versions/{n}]]`, `/api/v1/market/archives/{hash}`); while it is closed
those reads answer `CORE-404` with `extra.reason` `MARKET_CLOSED`.

Nothing is migrated: the per-project lane installs and the project
scopes an rc.1 store carries stay as rows that nothing reads, so every
lane is installed again after the upgrade. The two tables ship as
`deploy/sql/v0.3.11` (purely additive, one transaction, run-once by its
probe — `0` once both tables exist; a binary carrying the version that
opened the store first already created them):

```sql
-- deploy/sql/v0.3.11/upgrade.sql — lanes installed AIHub-wide and the workflow market's switch (polyforge#391).
CREATE TABLE IF NOT EXISTS lane_installs (
  name         TEXT PRIMARY KEY,
  version      INTEGER NOT NULL,
  installed_by TEXT NOT NULL REFERENCES users(id),
  installed_at TEXT NOT NULL,
  FOREIGN KEY (name, version) REFERENCES workflow_versions(name, version)
);
CREATE TABLE IF NOT EXISTS workflow_market (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  open       INTEGER NOT NULL CHECK (open IN (0, 1)),
  changed_by TEXT NOT NULL REFERENCES users(id),
  changed_at TEXT NOT NULL
);
```

Rolling back:

- A shared AIHub whose deploy fails after the switch runs the version's
  `rollback.sql` in the same window: both tables go with the installs and
  the switch written there; nothing is restored. The rc.1 binary reads
  its own per-project installs and scopes, which the upgrade left as they
  were.
- A host's built-in AIHub going back to rc.1: the rc.1 `pf` does not embed
  v0.3.11, refuses the store as `aihub-schema-newer`, and the launcher
  restores the snapshot taken before the upgrade.

## v0.3.0, 连接已有主机 can find the host over SSH (polyforge#392, rc.2)

The Mac app's 「添加远程主机 › 连接已有主机」 offers two ways: 「地址 + 密钥」, as
before, and 「通过 SSH」. The latter takes a name and the same SSH login as
「新建 Docker 主机」 (server, port, root, the app key or a one-time password,
the fingerprint check), lists the Polyforge hosts already on that server
and connects to the one chosen (or starts it first): the app reads the
host's address and key over SSH, as the install wizard's 「直接连接」 does,
and remembers the SSH target for 「升级镜像」. The key never reaches the
page or a log. A server without hosts says so and offers 「新建 Docker
主机」. When this Mac cannot reach the host's address, a host published on
its server's loopback gets the SSH tunnel command to run, and another one
the firewall hint or the container logs, with 对外访问 as the way around a
closed port. Phones keep 「地址 + 密钥」 only.

Nothing to do on a host or an AIHub; nothing on disk or on the wire
changed. Rolling back to rc.1 removes 「通过 SSH」; hosts added this way stay
as ordinary saved remote hosts with their SSH targets.

## v0.3.0, a shared AIHub can be served at a domain over HTTPS, with certificates Caddy gets and renews (polyforge#393, rc.2)

`.polyforge/deploy.sh` reads an optional `AIHUB_DOMAIN` from the deploy
configuration. Set (for example `AIHUB_DOMAIN=aihub.example.com`, with the
domain's DNS `A` record pointing at the server), the command line deploy
keeps a Caddy front before the AIHub — the compose service `aihub-https`
on 80, 443 and 443/udp, with a Let's Encrypt certificate Caddy gets and
renews, proxying to the AIHub; its Caddyfile and certificate dirs persist
beside the compose file. Step 0, the dry-run included, refuses unless the
domain resolves to the server and 80 and 443 reach it from the deploying
machine, naming the cause. The plain `:8080` stays published
(`AIHUB_PLAIN_PORT=open`) until `AIHUB_PLAIN_PORT=local` binds it to the
server's loopback address only, which is refused while no front answers
for the domain.
[release.md](reference/release.md), "Domain and HTTPS", has the details.

Nothing to do on upgrade: without `AIHUB_DOMAIN` the deploy's output and
compose edit are byte for byte as before. To serve a domain, add its DNS
record, set `AIHUB_DOMAIN` and deploy; after `https://<domain>/` works and
the hosts use it, set `AIHUB_PLAIN_PORT=local` and deploy again. Rolling
back to rc.1's deploy.sh: it leaves the `aihub-https` block, the Caddyfile
and the certificates in place and edits only the AIHub service, so the
front keeps serving; it does not change it any more, and it publishes no
port the compose file does not already name (a `local` binding stays).

## v0.3.0, a sub-agent waiting on its own background commands stays in the running list (polyforge#394, rc.2)

A Claude background sub-agent that ends its turn to wait on background
commands it started itself now stays in the running list above the
composer: 「<名称> · 等待后台任务（N）」, N the commands still running, the
time counted from when it began to wait, a shade lighter than a running
one. Its panel lists those commands (what each runs, how long it has
run, its state), never their output. When they report, the agent runs
again and its item reads 运行中; when it ends, the item leaves. Before,
Claude stopped listing such an agent among its live tasks and the page
dropped it: it looked stopped while it still worked.

- The commands' notices still never reach the conversation.
- A Pi sub-agent has no background commands of its own: nothing
  changes there.

Rolling back to rc.1 keeps everything: the field is only on the event
stream, which rc.1's page ignores; nothing stored changed.

## v0.3.0, the composer's context use is green, yellow or red by how full the window is (polyforge#396, rc.2)

The ring and the percent beside the composer, and the bar in the usage
detail, now take a colour by the share of the context window used:
green under 70%, yellow from 70% to 90% (both ends included), red over
90%. A use the host has not reported keeps the neutral colour. The
colours are the theme's own green, amber and red, in the light and the
dark theme alike. Before, the ring was always blue and the percent
grey, so a nearly full window did not stand out.

Rolling back to rc.1 keeps everything: only the page changed.

## v0.3.0, session page: streaming follows without forced layouts, background work listed after a switch (polyforge#398, rc.2)

- While a reply streams, the transcript keeps its tail in view from a size
  observer after the browser's own layout, instead of reading `scrollHeight`
  after every chunk. In a session of about 500 messages the page's scripts
  forced about one extra layout of the whole transcript per chunk; now none.
- The session lease (`POST /api/agent/<id>/lease`) carries `background`, the
  number of background tasks and sub-agents still running, when there is any.
  A page opening or switching back to an idle session with such work now
  watches it, so the running list above the composer shows that work at once
  instead of only after the next turn starts.

Rolling back to rc.1: nothing on disk or in AIHub changes. An rc.1 page ignores
`background` in the lease and lists the work only once a turn runs, as before.

## v0.3.0, session page follow-ups: steers, refusals, opening, edits, approvals (polyforge#398, rc.2)

- A steer the host has taken shows in the send queue as 「已收到，等待处理」 until
  the runtime starts on it (Claude may take minutes while a tool step runs).
- When the host cannot take a steer or follow-up at that moment it now says
  why (`reason` on the 409: `turn-ended`, `turn-starting`, `turn-stopping`,
  `turn-busy`). The page then keeps the message for the end of the turn and
  sends it as the next prompt, instead of marking it 「未送达」.
- Opening a session reads its status beside the history, so the composer's
  model and permission show at once. Messages queued in the page still wait
  for the first history read before they go.
- 「从此处编辑」 on an idle session no longer fails with "Session is busy"
  because the runtime is still starting (恢复, the 「/」 palette) or still
  going (a stop, a permission change): the host waits for it. A session that
  really cannot be edited is refused with a Chinese reason (`turn-running`,
  `awaiting-input`, `session-busy`, `background-work`), and the page shows that
  reason without the HTTP status. While background work runs, the button is
  disabled and its tooltip says why. The host's other busy refusals read
  「会话正在处理另一条命令，请稍后再试。」 (`reason: session-busy`).
- Approval and question cards name who asks: 「会话「<名称>」」, and for a
  Claude sub-agent also 「子 Agent「<名称>」」 (the dialog event's new `agent`
  field).
- The keyboard focus ring in the sidebar's session list is drawn inside its
  control, so the list no longer clips it.
- A report from a background sub-agent of an earlier turn the page has not
  loaded (or never saw start) no longer adds an untitled 「Agent」 card to the
  end of the turn in progress; the running list still shows it. Such cards
  had folded that turn's answer into 「1 条消息 · N 次工具调用」.
- Background sub-agents that end after their turn: the host now saves a
  card's sub-agent as soon as its id is known, and saves its end when it is
  reported later, so the card reads 已完成 / 失败 after a reload. Cards saved
  as running by earlier versions take their end from the end's notice in the
  history instead of 「结果未知」.

Rolling back to rc.1: AIHub data does not change. A session's history may
hold one more tool row per background sub-agent (a card saved while it runs,
the shape rc.1 writes too), which rc.1 reads as before. An rc.1 page ignores
the new `reason` values and the dialog's `agent` field and shows the
refusals as before.

## v0.3.0, a Claude sub-agent running in the foreground takes a 转话 too (polyforge#399, rc.2)

A Claude sub-agent's detail panel relays text through the main session
(SendMessage), and Claude takes a SendMessage to a sub-agent only from
the background. A foreground one still running could not take it until
it ended. Now, as in pi-web, sending first asks the host to move it to
the background — Claude's own `background_tasks` request naming the
`Agent` call, the TUI's Ctrl+B: the call returns at once, the main
agent no longer waits for its result (the send button's hint says so),
and the sub-agent runs on and reports as a background one — and then
relays the text. The move goes only once the main session could send;
when the host or Claude does not move it, or the relay does not go
after the move, the text stays in 「已发送的插话」 with the reason in red,
to retry or edit.

New host route: `POST /api/sessions/<id>/background/<agentId>/detach`
(Claude sessions; host login only, so a step agent cannot reach it).

Nothing to do on upgrade. Rolling back to rc.1: the rc.1 host has no
such route and answers 404, which this page shows as
「此主机版本不能转话前台运行的子 Agent，请先升级主机。」 with nothing relayed;
nothing stored changed.

## v0.3.0, the migration export carries every instructions file Pi reads (polyforge#399, rc.2)

Pi reads its global instructions from the first of `AGENTS.override.md`,
`AGENTS.md`, `CLAUDE.md` (and their upper-case `.MD` spellings) that
exists in `~/.pi/agent`. The export offered only `pi/AGENTS.md`, so a
machine whose Pi read `AGENTS.override.md` or `CLAUDE.md` lost those
instructions on migration. The export now also offers
`pi/AGENTS.override.md` and `pi/CLAUDE.md` (harness-rules entries, chosen
item by item like the others), and the import places them in
`~/.pi/agent`. The import treats Pi's files as one set: when the new host
already has instructions of its own under any of the names Pi reads (a
file identical to one in the package does not count), every Pi
instructions file from the package lands beside as `<name>.v02`, so Pi
keeps reading the host's own; otherwise each is placed under its name.
Undo removes what the import placed, `.v02` copies included.

Nothing to do on upgrade. An older import (rc.1) skips the two new
entries without an error; re-export with this release's kit, or import
with this release, to carry them.

## v0.3.0, run notes on the work item detail, in pf watch and in migration packages; packages on this Mac show where they came from (polyforge#400, rc.2)

The host page's work item detail lists the work item's run notes under
「运行记录」, above the comments: each note's kind, title and state, the
step, round and time, its text and evidence, then the wrap's mark and a
person's conclusion (a follow-up work item or where it was deferred).
Read-only; a pending note is still concluded in the 「待确认」 tab. The
detail route (`GET /api/polyforge/work-items/<ref>`) reads them with an
in-process `pf file note list <id>` once the work item is known to be in
scope, and answers them as `notes`, or `notesError` with the reason when
they cannot be read (an AIHub without run notes says so); the rest of the
detail stands either way. A step agent still cannot read this route: it
takes the host login.

`pf watch <wi> --once` ends with a `notes:` block — how many, how many are
pending, then one line per note (id, kind, state, title) — read from the
work item's AIHub. A work item without notes prints nothing more; an
AIHub that cannot answer prints `notes: unavailable (<reason>)` and the
exit stays 0. `--json` is the station's snapshot alone, as before.

The Mac app now reads each package's manifest when 数据迁移 lists the
packages in a container of this Mac's Docker, or a path typed for this
Mac's own files, the way the host's own search already did: a package
row names the workspace, the environment and the time it was exported
instead of 来源未知, and a test run's package is listed apart. A file of
the package's name that holds no export manifest is no longer listed (the
host's search already left it out). The head read grows from 256 KiB up
to 16 MiB while a manifest runs past it; past that the package is listed
without its summary. The summary rule (`manifestSummary`) now lives in
`@polyforge/shared`, used by the host and the Mac app alike.

A migration export (`export-v02.mjs`, the work-items category) now
carries the AIHub's run notes as `records/notes.jsonl` (every column of
`wi_notes`, oldest first; `records.files.notes` and `records.counts.notes`
in the manifest, which `manifest.schema.json` allows). A store from before
run notes has no such table and its package no such file. The import does
not write them back as run notes — only the machine running a step may
add one — but copies them: each imported work item gets one comment
holding its notes (kind, title, state, where and when, text, evidence, the
wrap's mark and a person's conclusion), marked `[v02-notes:<old id>]` so a
retry writes no second, and every work item's reference file under
`v02-import/<pkg8>/work-items/` gains a 「运行记录」 section. **Imported
notes do not appear in the 「待确认」 tab**: a pending one is handled in
its comment. `inspect` counts them as `notes`, the apply report as
`noteComments`; undo leaves the comment with the canceled work item like
every other imported comment.

Rolling back to rc.1: rc.1's page and pf do not read run notes and show
neither block; an rc.1 Mac app lists those packages without their source,
as before; rc.1's import skips a record file it does not know, so it
imports a package with run notes as before, without them. Nothing on the
wire or in AIHub changes.

## v0.3.0, pf watch speaks the queue's state words (polyforge#401, rc.2)

`pf watch <wi> --once` headed its snapshot `status: completed` or
`status: blocked` while `pf queue` showed the same work item as done or
parked. The status line now says `done` and `parked` (and `failed`,
`canceled`, `paused` as before); the `workflow:` line under it is still
`execution.json`'s own word (`completed`, `blocked`). A script that read
the old words from the status line reads the new ones.

## v0.3.0, a step's TMPDIR is a short link into its capsule (polyforge#401, rc.2)

A step's `TMPDIR` was `<capsule>/artifacts/downloads/tmp/`. Under a real
workspace path a unix socket below it (a test's `mkdtemp`, then a socket
name) passed the 107-byte limit and failed `listen EINVAL`. A step now gets
`/tmp/pf-<uid>/<12 hex>`, a link to that same capsule directory made before
the harness starts, so the files still live in the capsule. When
`/tmp/pf-<uid>` is not the station user's own `0700` directory the step
keeps the capsule path. Nothing to do on upgrade.

## v0.3.0, the landing lock takes a file:// repository (polyforge#401, rc.2)

A project could declare a `file://` repository with `pf projects patch`,
and the AIHub's landing lock then refused it `LEASE_REPO_INVALID`. A file
URL on this machine (empty host or `localhost`) now keys the lock as
`file/<path>`; one naming another host is still refused. Nothing to do on
upgrade.

## v0.3.0, a revoked machine key is reported, not idled on (polyforge#401, rc.2)

A degraded Cell skipped its auto-pull waves whole, so after
its key was revoked the heartbeat usually met the 401 first and the
`queue_fetch_denied` event never came: the Cell went silently idle. A Cell
degraded only by a failed AIHub round trip now still reads its projects'
ready queues every wave (every 5 s) and claims nothing, so a refused key is
reported once as `queue_fetch_denied`; nothing to do on upgrade.

## v0.3.0, a file tree's rename no longer overwrites an entry that took the new name (polyforge#402, rc.2)

The file tree's 重命名 could silently overwrite a file that appeared at the new name in the microseconds between the service's check and its rename. A rename now never covers what holds the new name: a taken name answers 409 「已有同名的文件或文件夹：<名>」 and the entry someone put there keeps its content. Rolling back to rc.1 brings the window back.

## v0.3.0, a Pi session's options unlock as soon as its compaction ends (polyforge#402, rc.2)

During a compaction the host still refuses to change a Pi session's model
or effort. Before, the session stayed busy after the compaction ended,
until the end of the next round, so a change kept being refused and the
maintenance lease stayed held. The session now reports idle as soon as
the compaction ends. Rolling back to rc.1 brings the stuck busy back.

## v0.3.0, the running pane reads again on its own (polyforge#403, rc.2)

The right-hand 工单 pane reads its 工单, 任务 and 待确认 tabs whenever you
open the pane, and reads a tab again each time you switch to it. While the
pane is open and the page is in view, the tab on screen is also read again
every 15 seconds as long as at least one job or task is running. Before
this, a job or task that started after the pane's first read only appeared
after a click on 刷新 or a page reload. When the pane is collapsed, the page
is in the background, or nothing is running, no timed reads happen; 刷新
works as before.

This changes only the page. It needs no host, AIHub or data change and has
nothing to migrate. Going back to rc.1 restores the old behaviour: the
pane reads once, then only on 刷新.

## v0.3.0, a step asks no one: `pf step ask`, the owner wait and their keys are gone (polyforge#397, rc.3)

Since rc.2 no shipped lane asked the owner while a step ran: a decision only
a person can take parks the work item with its question, and `pf answer`
wakes it. rc.3 removes what was left of the asking mechanism.

- **`pf step ask` is gone.** `pf step ask …` answers `step: unknown
  subcommand "ask"`, and the station refuses the `ask` verb. A step that
  needs a person hands off `blocked` with its park (`--park question`,
  `approval`, `human-gate` or `env`).
- **The owner wait is gone**: the `awaiting_owner` state and event, the warm
  window that kept an asking process resident, and the owner-wait facts.
  `[daemon] ask_warm_window` is refused by name when a configuration file
  still carries it (`pf config` and the station's start name the line):
  delete the line. The `--ask-warm-window` engine flag is gone.
- **Lane keys.** The lane key `owner_asks` and the step key `protected_stop`
  are removed; a lane that still declares either is refused as an unknown
  key (`WFC-111`). The shipped develop, micro and epic lanes drop their
  `protected_stop` lines. User lanes: delete every `owner_asks:` and
  `protected_stop:` line. The change is workflow contract 2; a contract 1
  lane that still carries either key loads through the contract 1 adapter,
  which drops them (see the workflow contract 2 section).
- **Wire fields.** `pf watch --once` (and `GET /jobs/{wi}/watch`) carries no
  `pending_question`; a job is never `needs_input`; a fleet live row
  (`pf fleet live`) carries no `question`; `pf status` has no QUESTION
  column. `pf answer` records `kind: "message"` lines only, and its ack has
  no `ask_at`. A script that read any of these reads the park's reason
  instead (`pf watch <wi> --once`).
- **`pf workflows simulate`.** A scenario has no `ask` outcome and no `asks`
  count, and a run never ends `awaiting_owner`. A step a person does
  (`by: human`) hands off `blocked` with the park `human-gate` (the
  `handoff` event names it), so its run ends `blocked`.
- **The host page.** The 工单 page has no 「等待答复」 status filter and no
  answer box; the AIHub dashboard has no 「等待答复」/「待我答复」 count and no
  本机待答/他机待答 reasons.

Before upgrading: no work item may be waiting for an owner's answer. Run
`pf ops status` and `pf queue --status running`; answer or cancel any work
item still awaiting the owner. A develop, micro or epic work item claimed
before the upgrade keeps `protected_stop` in its contract 1 lane snapshot;
rc.3 reads it through the contract 1 adapter, so the work item keeps
running and the lanes need no drain (a capsule or hand-off change another
section names still does).

Rolling back to rc.2: rc.2 reads rc.3's records (message-only lines);
rc.2's page shows 0 waiting answers. rc.3's lanes and lane snapshots declare
contract 2, which rc.2 refuses: see the workflow contract 2 section.

## v0.3.0, AIHub keeps what an analysis round found about a work item (polyforge#404, rc.3)

AIHub reserves two attrs keys for the facts a work item's analysis round
finds: `components`, the `"<repo>:<component>"` names it touches
(deduplicated and sorted, at most 32), and `foundational`, whether it
changes something others build on. The one way to write them is the new
signed route `PUT /api/v1/work-items/{id}/analysis-facts`, both at once,
from the machine holding that work item's live analysis lease; another
machine is refused `CORE-409 ANALYSIS_LEASE_NOT_HELD`. A create, an attrs
write (a step's `pf step hub attrs` included) and a session end carrying
either key are refused `CORE-400 ANALYSIS_FACTS_RESERVED`. The ready
queue's items view carries both on each row (`components` is `null` until
written). A step agent cannot reach the route: it holds no AIHub key.

Nothing is migrated: no table or column changes and no stored value
changes shape, so there is no `deploy/sql` directory. Only a lane that
wrote its own attrs key named `components` or `foundational` is affected;
none of the built-in lanes does. Going back to rc.2: rc.2 has no such
route (404) and takes both keys as plain attrs; the values written stay
in the work item's attrs and rc.2 ignores them.

## v0.3.0, an analysis compares its ticket with the project's work items and records what it waits for (polyforge#404, rc.3)

A running task can list its own project's work items with `pf task queue`
(the station route `GET /task/work-items`, task token only, read only):
every unfinished work item and every one finished since the last release
or 30 days ago, whichever is earlier, each with its analysis facts and
expected paths, and for a work item this machine runs, its current step
and changed files; `--q <keyword>` searches the older finished ones.
Before an analysis task runs, the station clones each of the ticket's
repositories at its default branch's head into the task's scratch
directory and names the clones in the prompt.

The report's item 4 now compares the ticket with each overlapping work
item and ends with one line `依赖：after #N[, after #M]` or `依赖：无`. When
the ticket is made ready — by the station's decision or by
`pf file analysis confirm` — each `after #N` is written as the edge
"#N blocks this ticket" before the ready move, so the claim waits for
#N. `confirm` stops, writing nothing more, when the AIHub refuses such an
edge (an unknown or ended work item, a cycle): correct the line and
confirm again. A report without the line writes no edge, as before.

Nothing is migrated and no stored shape changes: the edges are ordinary
`blocks` dependencies. Going back to rc.2: rc.2 has no `GET /task/work-items`
(404) and no `pf task queue`, does not clone, ignores the 依赖 line and
writes no edge; edges already written stay and hold their tickets as any
`blocks` edge.

## v0.3.0, a claim waits for a busy component, a foundational work item and the project's cap (polyforge#404, rc.3)

AIHub now judges three holds inside the claim's own transaction, so two
hosts claiming at once cannot both start conflicting work items. Within a
project, a ready work item is not claimed while:

- one of its analysis `components` is taken by a work item that is
  running, wrapping or paused;
- it is not `foundational` and a foundational work item that is ready (on
  a lane) or in flight shares a component with it — unless that
  foundational work item waits on it, directly or through others;
- the project's running and wrapping work items reach its `max_running`.

A work item whose analysis wrote no components meets only the cap. A held
claim is refused `CORE-409 CLAIM_HELD`, its detail saying what holds it —
a host's auto-pull and `pf submit` alike. The ready queue's items view
carries the same text on each held row as `held_by`, and a host's
auto-pull skips such a row, logging the reason once.

`max_running` is a new project field, default 8, from 1 to 1000: the
project answer carries it and `PATCH /api/v1/projects/{p}` with
`{"max_running": N}` sets it (a project maintainer or an admin; a step
agent cannot reach it, it holds no AIHub key). The column ships as
`deploy/sql/v0.3.13` (purely additive, one transaction, run-once by its
probe — `0` once the column exists); every existing project takes 8:

```sql
-- deploy/sql/v0.3.13/upgrade.sql — the project's cap on running work items.
ALTER TABLE projects ADD COLUMN max_running INTEGER NOT NULL DEFAULT 8
  CHECK (max_running BETWEEN 1 AND 1000);
```

Rolling back:

- A shared AIHub whose deploy fails after the switch runs the version's
  `rollback.sql` in the same window: the column goes with the caps set
  there, and the rc.2 binary schedules without holds.
- A host's built-in AIHub going back to rc.2: the rc.2 `pf` does not embed
  v0.3.13, refuses the store as `aihub-schema-newer`, and the launcher
  restores the snapshot taken before the upgrade.
- An rc.2 host on an rc.3 AIHub does not read `held_by`: it may still try
  a held work item and meet `CLAIM_HELD`, recorded as a refused submit;
  nothing is claimed twice.

## v0.3.0, a release waits for a green rehearsal that covers it (polyforge#435, rc.3)

A version ticket's release gate (item 2 of `## 发版门禁`) now also reads
the release rehearsals of its branch. Once the branch carries any
rehearsal record, the gate passes only when the latest finished rehearsal
is green and covers the commit the release batch pins: that commit is the
rehearsed head, or a first-parent ancestor of it with no change to a
release path in between. Otherwise item 2 names
`PF-RELEASE-REHEARSAL_NOT_GREEN` (no rehearsal finished, or the latest is
not green) or `PF-RELEASE-REHEARSAL_STALE` (the latest names no repo of
the batch, or does not cover its pin), and the ticket stays in `draft`. A
branch with no rehearsal record requires none; the report says so.

The rehearse lane now records, per repo, `covers`: the commits it vouches
for, newest first, from its head back to the newest one that changed a
release path (at most 500). A rehearsal recorded before this change has no
`covers` and covers nothing, so the first release after the upgrade needs
one new green rehearsal of the branch. This repository's release paths
also take the host service (`apps/workstation/service/**`),
`apps/workstation/test-host.mjs` and the client's local page interface
(the launcher, the local workstation bridge, the browser transport, the
renderer entry, `local-*.ts` and the client's build config), so a landing
there fires a rehearsal at once.

Nothing is migrated: the record is a work item's attrs value, no table or
column changes and no `deploy/sql` directory ships. Going back to rc.2:
rc.2's gate does not read rehearsals and its rehearse lane ignores
`covers`; the field written stays in the attrs and nothing reads it.

## v0.3.0, a phone's top bar has the theme menu again and shows the host's short name (polyforge#409, rc.3)

A phone's top bar gains the desktop's theme menu after its four tools,
36 px wide like them and touching them; a tap opens it and a pick is
applied and saved at once, the same choice as 设置 › 外观. The tools keep
rc.2's size and spacing. The host button at the left now shows the
current host's short name beside its icon and state dot: a tailnet
suffix (`.tailXXXX.ts.net`) is never shown, a long name is cut with an
ellipsis, and below 370 px the icon gives way, never the name or the
tools. The host list shows short names and addresses without the
tailnet suffix, on a phone and in the Mac app alike.

This changes only the page. It needs no host, AIHub or data change and has
nothing to migrate. Going back to rc.2 brings the old top bar back.

## v0.3.0, a Cell moves to another address of its AIHub in place (polyforge#415, rc.3)

Settings › AIHub shows 修改 beside a named Cell's AIHub 地址 (a phone only
reads it). Use it when an AIHub you reach at `http://<IP>:8080` gets an https
domain: the Cell keeps its workspace mapping, key, ceiling and timeouts
instead of being removed and added again.

- **Same AIHub, same user only.** The new address must answer the Cell's
  current key (`GET /api/v1/me`) with the Hub user the Cell's `identity.json`
  records. Another AIHub, another user, an address that does not answer or
  one another Cell already uses is refused and nothing changes. The default
  Cell's address stays the Host's own.
- **A Cell with work switches once idle.** Until then it refuses new submits
  and automatic claims (`DAEMON-409`, as a key rotation does) and `pf cell
  list` keeps showing the old address; then the Host restarts the Cell on the
  new one. Ended capsules kept from before still name the old address in their
  git remote; only a manual fetch in one of them fails once the old address
  is gone.
- **New on disk.** The pending change is recorded as `pending_server` in
  `cells/<profile>/effective-connection.json`, written before the Cell file
  names the address so a crash between the steps resumes it.

Rolling back to rc.2: a Cell that already switched works as before. A Cell
caught mid-change (its file on the new address, `identity.json` still on the
old one) is refused by rc.2 with the new-profile message; put the old address
back in its `cli-<profile>.toml` (or let rc.3 finish the switch first) and it
serves again.

## v0.3.0, the sidebar's foot keeps its icons together at the right (polyforge#417, rc.3)

On a desktop the sidebar's foot now reads, from the left, 设置, 端口 and
收起侧栏, all three together at the right end; 设置 and 端口 used to sit at
the left with 收起侧栏 alone at the right. It stays one line at the
narrowest sidebar, and the folded strip is unchanged. A phone's drawer
foot is now the same two icons, 设置 and 端口 with the count of listening
ports on its corner, at the right end, each a 44 px square, instead of
two buttons with words. Their accessible names stay 「设置」 and 「端口」.

This changes only the page. It needs no host, AIHub or data change and has
nothing to migrate. Going back to rc.2 brings the old foot back.

## v0.3.0, the sidebar's top is two cards, polyforge and 工作空间; 普通对话 is 对话 (polyforge#419, rc.3)

The sidebar's four page links (工单, 记忆, 工作流, AIHub) now sit in a
card of their own, 「polyforge」, above 「工作空间」 and in rank with it;
对话 follows both. The polyforge card is open at first and its fold is
kept in the host's interface state (`polyforgeFolded`), so a reload keeps
it. A card's items — the four links, the workspaces, the rows under
未初始化目录 and 已删除的工作空间 — no longer carry an arrow; they start
one indent in, under the card's name, and an open workspace shows by its
sessions under it. 「普通对话」 is now 「对话」 everywhere on the page,
「新建普通对话」 included.

The folded strip now holds three icons, polyforge, 工作空间 and 对话, in
place of the four page links; pointing at one (or focusing or pressing
it) opens a flyout beside the strip with that card's items, the
workspaces' sessions and the filter included. In the Mac app's window
mode the brand's icon and name centre in the whole brand block, beside
the traffic lights rather than in their row.

This changes only the page. It needs no host, AIHub or data change and has
nothing to migrate. Going back to rc.2 brings the old sidebar back; an
rc.2 page ignores `polyforgeFolded` in the saved interface state.

## v0.3.0, signed step commits, a cheaper wrap, owner-word sections in the run summary, a release that keeps its event (polyforge#421, rc.3)

- **Step commits name their model.** Every named step gets
  `PF_COMMIT_TRAILER` (`Co-Authored-By: <model> via <harness>
  <noreply@polyforge.invalid>`, the model without its provider, `default
  model` when none is pinned) and the build skill and the fixup step ask
  each commit to end with it. `branch_push.py` refuses to push a commit without such a line
  (exit 1; not pushed yet, so its message can still take the line),
  `facts.py handoff` reports it as D19 and `facts.py fixup` as X5. Merge
  commits and the daemon's own are not judged, nor anything when the
  variable is unset. The author stays the git identity the station's
  `HOME` gives the repository's remote (设置 › 主机 › Git 与 GitHub).
- **The wrap step reads a digest.** `wrap.py --digest` prints and writes
  `artifacts/wrap/digest.json` (`pf-wrap-digest/1`): the acceptance list,
  each stamped section's header facts with its conclusion, problems and
  open items (a step's earlier dispatches shorter), the events, the open
  run notes, the work item's ledger reports and the project's open items
  by title, the review's non-blocking findings, the delivery note's head
  and an earlier wrap, every text cut and marked. The wrap skill judges
  from it and opens a source only where it was cut.
- **The run summary lists owner-word sections.** `pf-run-summary/1`
  gains a required `events` object: the stamped sections whose status is
  `rewind`, `cancel` or `waive`, one list each, every entry a `steps`
  entry without its status; their tokens count in the usage sums. The
  schema tag stays: the AIHub judges only the envelope, so an rc.2 AIHub
  stores these summaries and an rc.2 reader ignores the field.
- **A release no longer loses its event.** A work item released because
  another session holds it or the AIHub no longer has it
  (`session_superseded`, `session_released`, `work_item_gone`), and a seal
  finished locally (`seal_finished_locally`), write the event before they
  drop the job record. A station killed between the two releases the work
  item again at its next start, so the event may appear twice; before, it
  could be lost.

## v0.3.0, every Cell runs on the Settings › Harness credentials; [model] source is retired (polyforge#425, rc.3)

A named Cell no longer declares where its model credentials come from.
Every Cell, named or not, runs on the models and credentials set in
Settings › Harness: pi's `auth.json` and `models.json` are copied from the
Host `operator_agent_dir` into the Cell's own harness root, and claude
steps run on the operator's `~/.claude`, as `shared-default` did before. A
Cell is never closed for want of a credential source any more
(`execution disabled: no model-credential source declared` is gone), a
Cell added in Settings › AIHub or by writing its file executes as soon as
it maps a workspace, with no Host restart, and the 「模型凭据来源」 row and
its restart note are gone from Settings › AIHub.

The `[model]` table is retired. A file that still carries one, in a named
Cell's file or in `cli.toml`, loads as before and the table is never read,
whatever it declares — a directory a Cell used to run on is no longer
used. `pf doctor`'s config row for that file turns warn and names the
table; delete it by hand or with `pf --profile <cell> config unset
model.source`. `pf config set model.source` and `pf config get
model.source` refuse with the retirement. The harness facts in `pf
doctor --json` (`cells.<cell>.harnesses`) and `GET /status?harnesses=1` no
longer carry `source` and `source_kind`.

Rolling back to rc.2: rc.3 writes no `[model]` table, so a Cell added on
rc.3 has none, and rc.2 starts that Cell with its execution plane closed
(`no model-credential source declared`), its data plane serving. Before
the rollback, add `[model]` with `source = "shared-default"` to each such
`cli-<profile>.toml` (or set it in rc.2's Settings › AIHub and restart the
Host). Files that kept their `[model]` table run on rc.2 as before.

## v0.3.0, 主机资源 curves cover a chosen time window (polyforge#426, rc.3)

The 调试 panel's 主机资源 card has a time choice beside its title: 最近 5
分钟 (the default), 10 分钟, 15 分钟, 60 分钟, 6 小时 or 24 小时, kept per
host in that host page's browser storage. Opening the panel now shows the
chosen window at once instead of starting an empty curve: the host
service samples CPU, network and disk read/write every 5 s from its start
and keeps them in memory only (the last hour at 5 s, 24 hours as 1-minute
averages, bounded), and `GET /api/workstation/resources?window=5m|10m|15m|1h|6h|24h`
returns that window as `history`. Without the query the read answers as
before. The host keeps nothing on disk: after a restart the curves start
again, and a window that reaches back before the start says
「自主机启动起记录（…），更早的部分留空」. Memory and disk values are
unchanged by the window.

Nothing to migrate: no AIHub, data or configuration change. Going back to
rc.2 brings the 5-minute curve that starts when the panel opens; an rc.2
host answers a `window` query with 400, and its own page never sends one.

## v0.3.0, the analysis records each ticket's components and whether it is foundational (polyforge#431, rc.3)

The pre-submit analysis report's item 1 gains a line after `组件：`:
`底层：是（<reason>）` or `底层：否（<reason>）` — 是 when the change alters a
shared interface, a state name, a wire protocol or a storage schema
others build on. The `组件：` line now names each component as
`<repo>:<component>` (a bare name on a single-repository ticket takes
that repository). When an analysis task finishes, the station writes the
two lines into the ticket's reserved attrs `components` and
`foundational`, before deciding the ticket; a report without both lines
writes neither and the station log says why. An analysis task that
finishes without writing any report item is run once more under the same
round; a second empty run sends the ticket to needs_owner with the reason
and the run's last words, instead of the bare incomplete-report question.

This repository's `.polyforge/verify-scope.conf` divides it into 17
components (one per package and app part, the station's analysis apart
from the rest of the station) instead of 7, so a ticket's component count
for the plan-review rule may be higher than before.

Nothing is migrated and no stored shape changes. Going back to rc.2: rc.2
ignores the 底层 line and the qualified names (it reads only the count),
never writes the facts, and does not retry an empty analysis; facts
already written stay in attrs, unread.

## v0.3.0, workflow contract 2: a contract 1 lane runs through an adapter (polyforge#437, rc.3)

The workflow contract moves from 1 to 2: contract 2 removes the lane key
`owner_asks` and the step key `protected_stop` (a step no longer asks the
owner at run time). Every shipped lane now declares `contract: 2`, and the
lane schema is `workflows/_schema/workflow-2.schema.json`.

- **A contract 1 lane still loads.** The daemon implements contract 2 and
  reads contract 1 through an adapter: before the loader judges a
  `contract: 1` lane, the adapter drops `owner_asks` and every
  `protected_stop`. Nothing replaces either: a step that needs a person
  hands off `blocked` with its park and the work item waits until someone
  answers, and a gate is protected on its own. Every other rule applies as
  to a contract 2 lane.
- **What cannot be rewritten.** The adapter rewrites `workflow.yaml` only.
  A step definition or skill that still runs `pf step ask` fails at that
  call (`step: unknown subcommand "ask"`); the step header's blocked
  hand-off applies. Rewrite such text to hand off `blocked` with a park.
- **Where it shows.** `pf workflows check` warns `WFL-101` once per adapter
  note (the lane still passes), and `pf --json workflows show` carries
  `adapted: {from, notes}`. Move a user lane to contract 2 by deleting its
  `owner_asks:` and `protected_stop:` lines and setting `contract: 2`.
- **The window.** The daemon loads the current contract and the one before
  it (`MinContractVersion`). An older lane is refused `WFC-102` naming this
  section; a newer one stays `WFC-101`. `pf --json version` and `GET
  /status` report the range as `contract: {min, max}`.
- **A `contract` park says which way.** A work item whose lane snapshot
  this release cannot run still parks with kind `contract`; the reason now
  tells an earlier release's snapshot (no contract, a retired one, a
  `workflow.md`, or keys the adapter does not drop: cancel and re-file it,
  naming this section) from a newer release's (a newer contract, or keys
  this release does not know yet: upgrade pf).

Work items in flight: no drain for the lanes. A work item claimed before the
upgrade keeps its lane snapshot of contract 1, and the adapter reads it, so
it keeps running instead of parking with kind `contract`. The capsule and
hand-off formats need their own drain where another section says so.

Rolling back to rc.2: rc.2 implements contract 1 alone. A lane that declares
`contract: 2` is refused there (`WFC-101`), and a work item rc.3 claimed
keeps a contract 2 snapshot, which rc.2 parks with kind `contract` naming
both versions; cancel and re-file it after the rollback, or let it finish
before rolling back. A user lane moved to contract 2 must go back to
`contract: 1` to run on rc.2 (it carries neither removed key, so only the
number changes).

## v0.3.0, environment declarations: `.polyforge/envs/<name>.json` (polyforge#449, rc.3)

A repository may now declare the environments it can be deployed to, one
file each: `.polyforge/envs/<name>.json`, `"format": "pf-env/1"` — the
kind (`personal`, `shared`, `production`), the `deploy` command and its
bound, optional `health`, `teardown` and (shared only) `e2e`, and the
names and purposes of the `vars` and `credentials` the host supplies.
The file holds how, never where or the keys (docs/reference/config.md,
「`.polyforge/envs/<name>.json` — environment declarations」). This
release only reads and checks declarations; nothing deploys yet.

- The build hand-off gate (`facts.py handoff`) has an item D18: a
  secret-shaped literal in any file a change leaves under
  `.polyforge/envs/`, or a declaration `pf-env/1` refuses (an unknown key
  or value, a bad name), refuses the hand-off; an address-shaped literal
  (an IP, a URL's host, a `user@host`, a home path; loopback never
  counts) is a notice in `details.env_notices` and the summary.
- `pf doctor` has a row `environment declarations` after `host
  prerequisites`: `fail` for a refused declaration, `warn` for an
  address-shaped literal, `pass` otherwise (also when no mapped
  repository declares one).

Nothing to migrate: no AIHub, data or configuration change, and a
repository without `.polyforge/envs/` sees only the new `pass` row.
Going back to rc.2 drops the doctor row and the gate item; rc.2 never
reads `.polyforge/envs/`.

## v0.3.0, deploying a personal environment: `pf ops envs` (polyforge#450, rc.3)

A personal environment a repository declares (`.polyforge/envs/<name>.json`,
`"kind": "personal"`) can now be deployed from this host:
`pf ops envs deploy <env> [--commit <c>] [--wi <wi>]`. The station reads
the declaration at the commit from its own bare copy of the project's
repositories, runs `deploy` and then `health` in a temporary checkout,
and answers `ok`, `failed` or `timeout` with the redacted tail of the
output (docs/reference/commands.md, 「`pf ops envs`」).

- This host's values live in `~/.config/polyforge/envs/<project>.<env>.vars`
  and `.credentials`, `0600` JSON files written only by `pf ops envs set
  <env> NAME=VALUE` and `pf ops envs credential set <env> NAME` (the value
  from stdin). A file others can read is refused. They are not committed,
  not sent to the AIHub and not in a migration package: set them again on
  a new host.
- A credential reaches only the deploy's processes; output is redacted
  before it is kept or answered, and `--wi` appends only `env`, `kind`,
  `commit`, `result`, `at` and `machine` to the work item's attrs
  `env_deploy`.
- A `shared` or `production` environment is refused here; a deploy cut by
  a station stop is marked `interrupted` at the next start and never run
  again by itself.
- New station routes `GET /ops/envs`, `GET /ops/envs/show`,
  `POST /ops/envs/{set,credential,deploy}`, for a human session only.
- New data under the data dir: `envs/` (bare copies, last-deploy records,
  redacted logs).

Nothing to migrate: no AIHub schema or data change (`env_deploy` is an
ordinary attrs key). Going back to rc.2 drops `pf ops envs` and its
routes (`DAEMON-404`); rc.2 never reads `envs/` in the data dir or the
config dir — remove them by hand if wanted — and shows `env_deploy` as
any other attrs key.

## v0.3.0, environments in the lanes: `pf step env deploy`, develop's smoke deploy, integrate's e2e (polyforge#451, rc.3)

A step can now have the station deploy a declared environment for its own
work item: `pf step env deploy <env>` deploys at the work item's commits
(each capsule clone's HEAD) with this host's values and records the outcome
on the work item (attrs `env_deploy`); the step gets the outcome and the
redacted tail, never a value (docs/reference/commands.md, 「`pf step`」).

- A `personal` environment runs deploy and health; a `shared` one runs
  deploy, health and e2e under the project's AIHub lease of the new kind
  `env` (300 s, renewed while the run lasts, one run across every host),
  then its teardown whatever came of it; a `production` one is refused. A
  host without the environment's values answers `skipped` and runs nothing.
- develop: the build step's new parameter `env_smoke` (default empty)
  names a personal environment the build deploys once at its close —
  evidence on the work item, never a gate of the hand-off. Set it with
  `steps.<project>.build.params.env_smoke` in the workspace config.
- integrate: the full-gate step's new parameter `e2e_env` (default empty)
  names a shared environment: once every repo passed, and before any green
  tag, the gate deploys the batch's pins there and runs its e2e. A red e2e
  is a red batch (no green tag): it goes to the fix ticket for the reds no
  landing is blamed for (`env_or_flaky`), or counts as a known red when
  one carries it. The gate's result records `details.e2e`, the batch's
  record `e2e`. A skip or a held environment leaves the gate not judged.
- New step call verb `env.deploy` (step agents only).

Nothing to migrate: no AIHub schema change — the lease kind lives in the
server's built-in table, and `e2e` and `env_deploy` are ordinary attrs
keys. Going back to rc.2: an rc.2 AIHub refuses the kind `env`
(`CORE-400`), so a shared environment's deploy fails with that named and
the integrate gate stays not judged; an rc.2 station refuses the verb
(`no pf step verb "env.deploy"`); an rc.2 lane declares neither
parameter — remove `env_smoke` and `e2e_env` from the workspace config
before going back.

## v0.3.0, the step mark says how the previous step ended (polyforge#452, rc.3)

- **`current_step` carries `last`.** As each step starts, the station now
  writes `{step, since, machine, last}`: `last` is `{step, outcome,
  ended_at}`, how the step before it ended (`done`, `fixup`, `fail` or
  `rewind`). The first step a station runs for a work item after its own
  start carries no `last`. AIHub refuses a `last` of another shape
  (`CORE-400`).
- **The `attrs_written` event of a `current_step` write carries the
  value.** The work item's events now replay its step history: each mark's
  `last`, then the step it starts; the last step's end is the session's
  end. Other keys' events are unchanged.
- **Rollback to rc.2.** No stored data changes shape for an rc.2 AIHub: it
  reads the extra `last` and `value` without complaint. An rc.2 AIHub
  refuses an rc.3 station's mark that carries `last` (`CORE-400`); the
  station logs the refusal and the step goes on, as with any failed mark.

## v0.3.0, feedback becomes a GitHub issue the user submits (polyforge#467, rc.3)

A problem report to the harness maintainers is a public GitHub issue on
the harness repository, submitted by the user with their own GitHub
account; polyforge sends nothing itself. `pf feedback preview` gathers
the draft as before (versions, the system and container engine, a work
item's state, steps and recent events, a log's tail; the conversation and
code changes only when asked for). `pf feedback issue --from FILE|-`
checks the reviewed draft for secret-shaped text (`CORE-422` naming the
item) and prints a prefilled new-issue link; a body too long for the link
is cut and the rest is printed below it, to paste into the issue. The
user's own issues there are their report list. The routing skill's
`feedback` verb shows the draft, says the issue is public and hands over
the link on the user's yes (still 19 routing verbs).

The host page's 反馈 dialog says 「将公开发布到 GitHub」, and 「到 GitHub 提交」
opens the prefilled page (the desktop app hands it to the system browser;
it lets through only that page and the user's issue list); a rest too
long for the link goes to the clipboard. 设置 › 帮助与反馈 › 「我的反馈」
links to the user's GitHub issues. A screenshot is pasted on the GitHub
page.

Nothing of this release's earlier feedback design ships: no
`pf feedback send` or `pf feedback list`, no AIHub feedback intake
(`--feedback-project`, its tables, `deploy/sql/v0.3.12`), no install
feedback key, no local outbox and no station resend; `PF_FEEDBACK_ENDPOINT`
and `PF_BUILD_FEEDBACK_ENDPOINT` mean nothing.

Rolling back to rc.2: rc.2 has no `pf feedback` and no 反馈; nothing on
disk or in the AIHub changes with this release's feedback.

## v0.3.0, a work item runs on its executor's primary host (polyforge#468, rc.3)

A work item now runs on the host of the person it belongs to. Its
**executor** is its `assignee`; with none, the user its `attrs.claim_for`
names; with neither, its reporter. Each user has one **primary host**: the
first machine they register, until they name another. AIHub judges this
inside the claim's own transaction, before the component, foundational and
`max_running` holds: a machine other than the executor's primary host is
refused `CORE-409 CLAIM_HELD`, its detail `waits for the primary host <m>
of its executor <name> (<usr>)` — a host's auto-pull and `pf submit` alike.
When the primary host is offline the work item waits; nothing hands it to
another host. A user who registered no machine holds nothing, and their
work items go to any host.

- Change the executor: `pf file edit <wi> --assignee <usr_id>` (`""`
  clears it: back to the reporter), on a work item in draft, needs_owner
  or ready; `PATCH /api/v1/work-items/{id}` takes `assignee`. A claim
  still sets the assignee to the claimant.
- Change your primary host: `pf machines primary <machine>` names a
  machine you operate (`PUT /api/v1/machines/{id}/primary`); `pf machines
  primary` alone shows it, and `GET /api/v1/me` carries it as
  `primary_machine_id`. A step agent reaches neither: it holds no AIHub
  key.
- A workspace moved off a v0.2 workstation (数据迁移, a team AIHub or
  bare-metal package): the workstation registered first, so it is still
  the primary host, and the import's `RESUME.md` names
  `pf --profile <cell> machines primary <this host>` between
  `pf ops end-session` and `pf submit`; without it the submit is refused.
- The ready queue's items view takes `?machine=<id>`: each row's
  `held_by` then also says when it waits for its executor's primary host.
  A host's auto-pull asks for its own machine and skips such rows.

The host's ten-minute head start for the reporter's host (`pull-ready`'s
`reporter_grace_minutes`, and the per-minute read of which hosts are up)
is gone: the primary host rule replaces it.

The column ships as `deploy/sql/v0.3.14` (one transaction, run-once by its
probe — `0` once the column exists). No machine row records when it
registered, so the upgrade gives a user who operates machines, among those
heard from in the last day, the one inserted first; when none was heard
from, the one heard from last. Check yours with `pf machines primary`
after the upgrade:

```sql
-- deploy/sql/v0.3.14/upgrade.sql — each user's primary machine.
ALTER TABLE users ADD COLUMN primary_machine_id TEXT;

UPDATE users SET primary_machine_id = COALESCE(
  (SELECT m.id FROM machines m
    WHERE m.operator_id = users.id
      AND m.last_heartbeat_at >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day')
    ORDER BY m.rowid LIMIT 1),
  (SELECT m.id FROM machines m
    WHERE m.operator_id = users.id
    ORDER BY m.last_heartbeat_at DESC, m.rowid LIMIT 1));
```

Rolling back:

- A shared AIHub whose deploy fails after the switch runs the version's
  `rollback.sql` in the same window: the column goes, and the rc.2 binary
  lets any host claim.
- A host's built-in AIHub going back to rc.2: the rc.2 `pf` does not embed
  v0.3.14, refuses the store as `aihub-schema-newer`, and the launcher
  restores the snapshot taken before the upgrade.
- An rc.2 host on an rc.3 AIHub asks the ready queue without `machine`:
  it may try a work item another host executes and meet `CLAIM_HELD`,
  recorded as a refused submit; nothing is claimed twice.

## v0.3.0, the daemon runs no schedules (polyforge#469, rc.3)

- **The schedule mechanism is gone.** A host runs no built-in schedule
  any more (`pull-ready`, `alerts-scan`, `branch-sweep`, `prep-cascade`,
  `parent-wrap`, `followup-sweep`, `stall-watch`, `stall-local`,
  `integrate-trigger`, `l3-rehearsal`, `release-ticket`, `release-gate`),
  and user schedules go with it: `pf ops schedules`, a workspace's
  `.polyforge/schedules/`, `pf workflows publish|clone|install|uninstall`
  of a schedule (`--project` is gone from `pf workflows`), the schedule
  contract and its schema. `pf workflows validate` judges lanes and
  rehearsal declarations only.
- **No auto-pull either.** A host no longer claims ready work by itself:
  the auto-pull timer and `pf ops auto` are gone (polyforge#475 below).
  Until the butler ships, ready work runs when someone pulls it, `pf ops
  pull`, or submits it, `pf submit <wi>`.
- **What is no longer automatic.** A silent host's work item is returned
  with `pf ops end-session`; a dead blocker's dependents and a parent
  whose children finished are handled by AIHub itself (below); integration batches, rehearsals and version
  tickets are filed by a person (or by the butler once it ships); `pf file release check` judges the gate
  and writes nothing. The merge step still deletes a landed ticket branch
  where `.polyforge/branch-sweep.conf` says `delete=true`; a canceled
  work item's branch is no longer deleted. No host raises an alert any more (a
  silent machine, a rate-limiting model): `pf fleet alerts` lists the
  records an earlier host opened.
- **The AIHub registry keeps lanes only.** A publish or a catalog read
  naming `kind=schedule` is `CORE-400`, the per-project install routes
  (`/api/v1/projects/{id}/workflows…`) are gone, and so is the `schedule`
  lease kind. Workflows an earlier AIHub kept as schedules stay in the
  store, never listed and never run (no `deploy/sql` change).
- **`pf ops end-session`'s usage line** names every caller the AIHub
  admits: admin, maintainer, or a project writer operating the holder's
  machine.

Nothing to do before upgrading. Left over and safe to delete by hand: a
host's `<data-dir>/schedules/`, `schedule-confirmations.json`,
`landing-cache/`, `rehearsal-cache/` and `branch-sweep/`; a workspace's
`.polyforge/schedules/` (`pf doctor` now lists it as an entry outside the
workspace layout). A `.polyforge.yaml` with a `schedules:` section is
refused as an unknown key, as on rc.2.

Rolling back to rc.2: its Bundle carries its own schedules and data-dir
files again, and the AIHub's data is unchanged. An rc.2 host on an rc.3
AIHub cannot take a schedule's lease or read a project's schedule
installs: its locked schedules' runs fail and installed ones do not load,
while its other built-in schedules run.

## v0.3.0, AIHub moves a dead dependency's dependents and closes finished parents itself (polyforge#470, rc.3)

Two moves a host's built-in schedules made once a minute or every ten
minutes are now made by AIHub, in the transaction of the status change
that calls for them:

- **A ready work item whose `blocks` blocker failed or was canceled** moves
  to `needs_owner` (note `前置票取消或失败`, no actor) with a comment by the
  person or host that closed the blocker, naming the three ways on. The
  same holds when such a work item is moved into ready again while the edge
  stands: it goes straight back to `needs_owner`. Remove the edge first
  (`pf file dep rm <blocker> <work item>`), then confirm it.
- **A ready parent with no lane whose children all finished, none failed**,
  is closed `done` (a `work_item_closed` event with no actor, its note one
  line per child) as its last child closes, or as it is moved into ready.
  A failed child still leaves the parent to a person.

Nothing is stored differently and no wire shape changes; no step is needed
on upgrade. Rolling back to rc.2 brings the built-in schedules back, which
make the same moves again a minute later.

## v0.3.0, a step with no usable model waits and retries instead of parking (polyforge#471, rc.3)

When a model error leaves a step with no candidate model to switch to, the
work item no longer parks with `no usable model: …`. It stays running and
retries the step's first candidate in a new conversation after 5, 10, 20,
40, then every 60 minutes. Rate limits are unchanged: the third in a row on
one model still switches to the next candidate.

- **Each wait is a `model_wait` event** in the station's event log: the
  step, the cause and reason, the model that died, the candidate it will
  retry, the count and the next try (`until`). A restart serves what is
  left of the same wait (the event again, with `resumed: true`).
- **The count and the next try live in the capsule**: `execution.json`
  gains `model_waits` and `model_wait_until` under the step's
  `supervision`. A station restart or a kill -9 neither restarts the count
  nor shortens a wait. The owner's continue of a blocked step resets the
  count.
- **A waiting work item holds its job slot** while it waits, as any running
  one does. `pf pause` then `pf cancel` ends it; an edit of the step's
  `models` in `.polyforge.yaml` applies at the next try.
- **Work items rc.2 parked with `no usable model: …`** stay parked after
  the upgrade: `pf answer` them (or `pf cancel`).
- **Rolling back to rc.2**: rc.2 ignores the two new fields. A work item
  that was waiting is dispatched again on rc.2 at once, on the head of the
  list; a later chain-end death parks it the rc.2 way.

## v0.3.0, the merge step deletes the landed ticket branch (polyforge#472, rc.3)

- **Where `.polyforge/branch-sweep.conf` says `delete=true`, the delivery
  lanes' merge step now deletes the ticket branch it just landed.** Right
  after every PR landed, `merge.py` reads the setting from the target
  branch and deletes each repository's ticket branch from the remote —
  compare-and-set on the landed head, only when that head is in the
  target branch. The merge result's `details.repos[]` gains
  `branch_deleted` (the head it went at; the summary names the push that
  brings it back) or `branch_kept` (why it stays). A refused or failed
  deletion is recorded there and in the summary and never fails the step.
- **Nothing to do for a repository without the file or with
  `delete=false`**: its branches stay, as before. The file takes
  `delete=` alone: a `canceled_days=` line left from the retired
  branch sweep makes the read fail and the merge step keeps the branch
  (recorded in its result) — delete the line.
- **Rollback to rc.2.** No stored format changes: an rc.2 merge step
  simply deletes nothing, and an rc.2 reader of the merge result ignores
  the two extra keys. A branch deleted by rc.3 is pushed back with the
  command the result names.

## v0.3.0, a host runs its installed lanes; a work item is pinned at its first claim (polyforge#473, rc.3)

A host's lanes now live on the host: `<data-dir>/workflows/`, the workflows
dir its engine runs. The host Bundle ships its release's lanes again, as
factory lanes beside the shared tree and their official set
(`workflows/_official.json`); every engine start brings them in.

- **First start after the upgrade.** The station copies the factory lanes,
  `_butler/`, `_shared/`, `_schema/`, `_authoring/` and `_official.json` into
  `<data-dir>/workflows/` and records them in `_installed.json`. Nothing to
  do by hand. A development checkout's `workflows/` (no `_official.json`) is
  still run as it is.
- **Later upgrades.** A lane nobody changed follows the release. A lane
  edited on the host is kept as it is; `_installed.json` notes the newer
  factory version, and the owner restores the factory lane or keeps theirs.
  Lanes the owner added, and factory lanes a release stops shipping, stay.
  The butler's handbook (`_butler/`) is kept the same way: an edit stays
  and the owner may restore the factory version.
  A start cut short (kill -9, power loss) leaves only `.tmp-` entries; the
  next start removes them and finishes.
- **A lane that does not load** (for example an edited lane with a mistake)
  no longer stops the engine: the daemon log names it and a claim on it is
  refused. Before, any built-in lane that did not load refused the start.
- **Pins.** A bind (`pf file create --bundle`, the page, `pf file edit
  --bundle`, a step's `pf step hub file --lane`) writes no `lane_pin`. The
  first claim writes `{source: installed, name, hash}` (or `{source:
  workspace, name, hash}`), the content hash of the lane the claiming host
  ran. AIHub refuses `builtin` and `public` pins on every write
  (`CORE-400`).
- **Queued work items pinned by an earlier release** (`builtin:<lane>` or
  `public:<lane>@vN`) run the host's installed lane of that name, edited or
  not, and the claim records a `lane_changed` event (the old pin → the
  hash it ran). A host without a lane of that name refuses the claim
  (`WFC-123`: create the lane on the workflows page or restore the factory
  lane of that name) and the work item stays queued.
- **The engine no longer reads public workflows.** It neither fetches pinned
  versions from AIHub nor checks `lane-confirmations.json`; the `lanes/`
  cache and that file stay on disk untouched. `pf workflows --json` and
  `validate` name the installed lanes' source `installed` (was `builtin`).
- **Run summaries** carry `lane.source` `installed` or `workspace`, and
  `lane.version` is always `null`; AIHub refuses another source.

**Upgrade and roll back the AIHub and its hosts together.** An rc.2 host
backfills a `builtin` pin on every first claim; an rc.3 AIHub refuses it
(`CORE-400`), so an rc.2 host cannot claim from an rc.3 AIHub, and an
rc.3 host's run summaries and pins are refused by an rc.2 AIHub.

Rolling back to rc.2: rc.2 ignores `<data-dir>/workflows/` and runs its own
Bundle's lanes. A work item filed under rc.3 and never claimed carries no
pin and runs on rc.2 as before. One an rc.3 host already claimed carries
`{source: installed, …}`, frozen by that claim: an rc.2 host refuses its
claim (`WFC-123`: a lane source it does not know) and it stays queued —
cancel and file it again, or upgrade again. An rc.2 AIHub refuses such a
pin on a write and refuses an rc.3 run summary (`CORE-400`). No AIHub
table or column changed.

## v0.3.0, AIHub keeps no lane: the workflow registry, the market and `pf workflows publish|clone|install|uninstall|delete|market` go (polyforge#474, rc.3)

AIHub no longer serves a workflow catalog, publish, lane install, repin or
market: every `/api/v1/workflows*`, `/api/v1/workflow-archives/*`,
`/api/v1/lane-installs*`, `/api/v1/work-items/{id}/repin` and
`/api/v1/market*` route answers the router's 404, and
`PF_AIHUB_REGISTRY_PUBLISH` is no longer read. The registry's tables and
rows stay in the store, unread (no `deploy/sql` version: an AIHub of an
earlier release rolled back onto the store still finds them).
`work_items.lane_pin` is the work item's own record and stays.

`pf workflows` keeps the listing, `validate`, `show`, `check` and
`simulate`; `publish`, `clone`, `install`, `uninstall`, `delete`,
`market`, the listing's `--public` and `--installs` and `show
<name>@v<N>` are gone. The listing names each installed lane's `state`
(`factory`, `modified`, `update`, `user`, `retired`) on a host whose
release installs its lanes. `pf doctor`'s `workflow lanes` and `lanes
available` rows judge the installed lanes and the workspaces' user lanes
only; `lanes available` no longer points at `pf workflows market --init`.

The host page's 工作流 edits this host's installed lanes: a draft named
like an installed lane and started from it edits that lane, and
「保存到已安装」 replaces it once the owner ticked every script and
high-risk key of a fresh review (looser access among them — the
`<data-dir>/lane-confirmations.json` of earlier releases is no longer read
and stays as it is). An edited factory lane is restored to its factory
version (its diff shown first) or kept when a newer factory version
waits; the owner's own lanes and factory lanes a release stopped shipping
are removed — a factory lane the release ships is never removed. The
page's 工作流市场, 初始化车道, public workflow details, install and
upgrade dialogs, the one-time migration of dev.30's published lanes and
the work item's 确认并继续 are gone, with their host routes
(`/api/public-workflows/*`, `/api/workflow-installs*`,
`/api/workflow-market*`, `/api/workflow-migrations`,
`/api/workflow-confirmations`, a draft's `…/publish`); a draft's
`published` record reads as never saved. 设置 › 使用偏好 › 入门 has three
steps again.

The release kit has no `lanes` step: a host installs its own release's
lanes. A release config's `PF_RELEASE_AIHUB_ORIGIN` and
`PF_RELEASE_AIHUB_ADMIN_KEY` are accepted and ignored; delete them.

Rolling back to rc.2 restores its registry routes over the tables left in
place. As with the installed lanes (polyforge#473), the AIHub and the hosts
go up and down together.

## v0.3.0, the butler's source; a host pulls only when asked (polyforge#475, rc.3)

- **No auto-pull of its own.** A host no longer looks at the ready queue
  by itself: the 5-second timer, `pf ops auto on|off` and the station's
  `--auto` launch flag are gone, and `POST /ops/config` with `auto` is refused
  `DAEMON-400`. `pf ops pull [--project P]` pulls once now — what it
  enqueued and what it left to another host (`POST /ops/pull` answers
  `{"enqueued":[…],"held":[{"work_item","reason"}]}`); the butler runs it
  every few seconds. **Until the butler ships, nothing claims ready work
  automatically**: run `pf ops pull`, or `pf submit <wi>`. `pf ops status`
  and the machines heartbeat still say `auto` — while a pull arrived in
  the last minute. A host's `daemon-state.json` is no longer read or
  written (it stays for a rollback; delete it by hand once on rc.3).
- **The butler's source.** A work item records `source` `butler` when pf
  runs as the butler (`PF_ACTOR=butler`; the station's `/aihub` proxy
  keeps that stamp, any other create through it is `ai`). Only a
  `butler` create with a lane is filed `ready` (`CORE-400
  READY_NEEDS_BUTLER`, renamed from `READY_NEEDS_SCHEDULE`); a new
  `schedule:<name>` source is refused, older rows keep theirs and `pf
  queue --source schedule` still lists them. A step that names
  `claim_for` on the butler's work item files its fix as `butler` too. A
  person approves the butler's work items as an AI's, save such a fix;
  its batch and rehearsal tickets are filed `ready`. `pf file create
  --ready --idem <key>` is the butler's only: on a lane the project's
  `.polyforge/butler.conf` lists (`ready_lanes=`; nothing declared,
  nothing is filed ready), from the user's primary host. The butler is
  refused `pf aihub`, `pf config set|unset`, `pf ops drain`, `pf file
  release`, `pf api-keys` and `pf users`.

The source column's CHECK ships as `deploy/sql/v0.3.15` (one transaction,
run-once by its probe — `0` once the CHECK admits `butler`). SQLite cannot
change a CHECK in place, so `work_items` is rebuilt with every row's bytes
kept:

```sql
-- deploy/sql/v0.3.15/upgrade.sql — the butler's work-item source.
CREATE TABLE work_items_v0315 (
  id           TEXT PRIMARY KEY,
  seq          INTEGER NOT NULL,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  goal         TEXT NOT NULL,
  content      TEXT,
  parent_id    TEXT REFERENCES work_items(id),
  status       TEXT NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft','needs_owner','ready','running','paused',
                                 'parked','wrapping','done','canceled','failed')),
  priority     TEXT NOT NULL DEFAULT 'normal'
               CHECK (priority IN ('low','normal','high','urgent')),
  milestone    TEXT,
  labels       TEXT NOT NULL DEFAULT '[]',
  attrs        TEXT NOT NULL DEFAULT '{}',
  reporter     TEXT NOT NULL REFERENCES users(id),
  assignee     TEXT REFERENCES users(id),
  waiting_on   TEXT,
  bundle_name  TEXT,
  source       TEXT NOT NULL DEFAULT 'human'
               CHECK (source IN ('human','ai','butler') OR source GLOB 'schedule:[a-z]*'),
  repo_inventory TEXT,
  lane_pin     TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  closed_at    TEXT,
  session_hash        TEXT,
  session_fingerprint TEXT,
  session_machine     TEXT,
  session_started_at  TEXT,
  clean_pause         INTEGER NOT NULL DEFAULT 0,
  UNIQUE (project_id, seq)
);
INSERT INTO work_items_v0315 (id, seq, project_id, goal, content, parent_id, status, priority,
  milestone, labels, attrs, reporter, assignee, waiting_on, bundle_name, source, repo_inventory,
  lane_pin, created_at, updated_at, closed_at, session_hash, session_fingerprint, session_machine,
  session_started_at, clean_pause)
SELECT id, seq, project_id, goal, content, parent_id, status, priority,
  milestone, labels, attrs, reporter, assignee, waiting_on, bundle_name, source, repo_inventory,
  lane_pin, created_at, updated_at, closed_at, session_hash, session_fingerprint, session_machine,
  session_started_at, clean_pause
  FROM work_items;
DROP TABLE work_items;
ALTER TABLE work_items_v0315 RENAME TO work_items;
CREATE INDEX idx_wi_status     ON work_items(status, priority DESC, created_at);
CREATE INDEX idx_wi_assignee   ON work_items(assignee) WHERE status IN ('running','paused','parked','wrapping');
CREATE INDEX idx_wi_waiting_on ON work_items(waiting_on) WHERE waiting_on IS NOT NULL;
CREATE INDEX idx_wi_parent     ON work_items(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX idx_wi_milestone  ON work_items(project_id, milestone) WHERE milestone IS NOT NULL;
CREATE TEMP TABLE work_items_v0315_fk_check (violations INTEGER NOT NULL CHECK (violations = 0));
INSERT INTO work_items_v0315_fk_check (violations)
SELECT COUNT(*) FROM pragma_foreign_key_check('work_items');
DROP TABLE work_items_v0315_fk_check;
```

Rolling back:

- A shared AIHub whose deploy fails after the switch runs the version's
  `rollback.sql` in the same window: the table goes back to the older
  CHECK and a `butler` row becomes `ai` (the older binary asks a person
  to approve it).
- A host's built-in AIHub going back to rc.2: the rc.2 `pf` does not embed
  v0.3.15, refuses the store as `aihub-schema-newer`, and the launcher
  restores the snapshot taken before the upgrade.
- An rc.2 host keeps its own auto switch and timer (its
  `daemon-state.json` is as it left it); an rc.2 `pf ops auto` against an
  rc.3 station is refused `DAEMON-400`.

## v0.3.0, nobody concludes a run note any more (polyforge#476, rc.3)

Run notes stay what a step recorded and how the wrap marked it; the
person's conclusion on top of them is gone.

- **Marks.** The wrap marks a note `handled`, `follow_up` or `dropped`;
  `pending` is gone (`pf step note mark --as pending` and its Chinese name
  待确认 are refused `DAEMON-400`, AIHub refuses the state `CORE-400`). A
  note the wrap leaves open gets its kind's default: `decision` →
  `handled`, every other kind → `follow_up`. A choice or doubt a person
  still has to decide is a follow-up of the ledger whose title says what
  is to be decided. The note kind `question` (待确认 as a kind name) stays.
- **Gone:** `pf file note resolve` (agree, defer, disagree),
  `pf file note list --unresolved` and `--related`, `POST
  /api/v1/notes/{nid}/resolve`, a work item create's `resolves_note`
  (now an unknown field the create ignores), `GET /api/v1/notes`'s
  `related` and `state=unresolved`, the note fields `resolution_reason`,
  `resolved_by`, `resolved_at`, `resolved_basis`, `followup_wi`,
  `defer_milestone`, `defer_wi`, and the host page's 「待确认」 tab, its
  `/api/polyforge/notes` routes and the jobs button's amber mark.
  `pf file note list [<id>] [--project P] [--milestone M] [--state S]`
  and a work item detail's 运行记录 remain, read-only.
- **Release gate.** Item 3 is now 「没有待人回答或搁置的票」: no ticket of
  the milestone other than the version ticket is `needs_owner` or
  `parked`. Item 5 is 「每个人工核对项都有记录」: every `[人工核对]`
  acceptance item of a done ticket has its run note titled
  `人工核对 ACn`, whatever its mark (what the check found is written in
  the record).
- **A relaxed gate's approval.** A `pf-relax:` exception cites
  `approval=decided:<n>` only; `approval=note:<id>` (a note a maintainer
  agreed to) is a hit now.

The store change ships as `deploy/sql/v0.3.16` (one transaction, run-once
by its probe — `0` once `wi_notes` has no `resolution_reason`). Every note
that was `pending`, `agreed`, `disagreed` or `deferred`, or carried a
conclusion, is copied first (its id, state and the seven conclusion
columns) to `wi_notes_v0316_bak`, then becomes `handled`:

```sql
-- deploy/sql/v0.3.16/upgrade.sql — run notes without a person's conclusion.
CREATE TABLE wi_notes_v0316_bak (
  id                TEXT PRIMARY KEY,
  state             TEXT NOT NULL,
  resolution_reason TEXT,
  resolved_by       TEXT,
  resolved_at       TEXT,
  resolved_basis    TEXT,
  followup_wi_id    TEXT,
  defer_milestone   TEXT,
  defer_wi_id       TEXT
);
INSERT INTO wi_notes_v0316_bak (id, state, resolution_reason, resolved_by, resolved_at, resolved_basis,
  followup_wi_id, defer_milestone, defer_wi_id)
SELECT id, state, resolution_reason, resolved_by, resolved_at, resolved_basis,
       followup_wi_id, defer_milestone, defer_wi_id
  FROM wi_notes
 WHERE state IN ('pending','agreed','disagreed','deferred')
    OR resolution_reason IS NOT NULL OR resolved_by IS NOT NULL OR resolved_at IS NOT NULL
    OR resolved_basis IS NOT NULL OR followup_wi_id IS NOT NULL
    OR defer_milestone IS NOT NULL OR defer_wi_id IS NOT NULL;
CREATE TABLE wi_notes_v0316 (
  id                TEXT PRIMARY KEY,
  work_item_id      TEXT NOT NULL REFERENCES work_items(id),
  kind              TEXT NOT NULL CHECK (kind IN ('decision','question','notice','out_of_scope','risk')),
  title             TEXT NOT NULL,
  body              TEXT NOT NULL DEFAULT '',
  evidence          TEXT NOT NULL DEFAULT '',
  step              TEXT NOT NULL DEFAULT '',
  round             INTEGER NOT NULL DEFAULT 0,
  spawn             INTEGER NOT NULL DEFAULT 0,
  machine_id        TEXT NOT NULL,
  dedup             TEXT NOT NULL,
  noted_at          TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  state             TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','handled','follow_up','dropped')),
  mark_reason       TEXT,
  marked_at         TEXT,
  UNIQUE (work_item_id, dedup)
);
INSERT INTO wi_notes_v0316 (id, work_item_id, kind, title, body, evidence, step, round, spawn,
  machine_id, dedup, noted_at, created_at, state, mark_reason, marked_at)
SELECT id, work_item_id, kind, title, body, evidence, step, round, spawn,
       machine_id, dedup, noted_at, created_at,
       CASE WHEN state IN ('pending','agreed','disagreed','deferred') THEN 'handled' ELSE state END,
       mark_reason, marked_at
  FROM wi_notes;
DROP INDEX IF EXISTS idx_wi_notes_state;
DROP TABLE wi_notes;
ALTER TABLE wi_notes_v0316 RENAME TO wi_notes;
CREATE INDEX idx_wi_notes_state ON wi_notes(state, work_item_id);
CREATE TEMP TABLE v0316_fk_check (violations INTEGER NOT NULL CHECK (violations = 0));
INSERT INTO v0316_fk_check (violations)
SELECT COUNT(*) FROM pragma_foreign_key_check('wi_notes');
DROP TABLE v0316_fk_check;
```

Rolling back:

- A shared AIHub whose deploy fails after the switch runs the version's
  `rollback.sql` in the same window: `wi_notes` is rebuilt in its v0.3.4
  shape, every backed-up note gets its state and conclusion back from
  `wi_notes_v0316_bak`, and the backup table goes. A note written after
  the upgrade keeps its row.
- A host's built-in AIHub going back to rc.2: the rc.2 `pf` does not embed
  v0.3.16, refuses the store as `aihub-schema-newer`, and the launcher
  restores the snapshot taken before the upgrade.
- The backup table stays in an upgraded store until a later version drops
  it; nothing reads it but `rollback.sql`.

**`pf resume` is gone: `pf answer` is the one way to talk to a running
work item.** `pf answer <id> --text "<words>"` sends the words to the
current step and, when the work item is parked or paused, continues it
first: the parked door and this machine's claim, or a paused one's
`clean_pause` cleared and its holder's in-place resume — also when this
machine holds no scene of it, or its agent could not start when it parked
(the station refuses the message `DAEMON-409 WAKE_BY_CLAIM` or
`WAKE_CANNOT_START`, and the command continues the work item by a claim —
which parks it again when the cause is not fixed — then sends the words;
when the step does not run yet it says the words were not recorded). The butler uses it; a person asks the butler, though
nothing refuses a person who runs it.

- `pf resume <id>` → `pf answer <id> --text "<why it goes on>"`.
- `pf resume <id> --accept-lost-work` → `pf answer <id> --text "…"
  --accept-lost-work` (parked work items only, as before).
- `pf resume <id> --replan` and `--lane-version vN` have no replacement:
  to change direction tell the step to go back (it hands off `rewind`), or
  `pf cancel` it and file it again; AIHub's `{to: draft}` door and its
  repin route stay, with no pf verb calling them.

Nothing on disk or in AIHub changes. An rc.2 `pf` keeps its own `pf
resume` against an rc.3 station: the station's claim and resume-paused
routes are unchanged.

## v0.3.0, every mapped project gets its butler session (polyforge#477, rc.3)

The host now starts a butler session for each project it maps, with no switch. Nothing needs doing on upgrade, but check that each project has a model the host can run (`steps.<project>.default.models` in the workspace yaml, else the host default chain `pf config set step_tiers.default '["<harness>:<model>"]' --host`): without one, 设置 › AIHub › 自动运行 shows the project as 没有可用模型 and no ready ticket is pulled for it. Until a project's butler runs, `pf ops pull` and `pf submit` still start work by hand.

- **What runs.** The session runs as the butler (`PF_ACTOR=butler`) in the workspace that maps the project. It starts the shipped watcher `workflows/_butler/watch.mjs` in the background, which runs `pf ops pull` every few seconds and wakes the session only when a run stops, stalls, waits too long for a model or a ready ticket is held. The session keeps its 「待你确认」 questions on the host, and the 运行态 panel answers them.
- **Restarts and handovers.** A session whose process dies is started again (5 s, then longer, up to 5 minutes; after five failures in a row it shows 已停止 until 重启). At the handover threshold (600 000 tokens by default, 自动运行's one setting) it writes a handover and the host opens the next session from it.
- **Its handbook and scripts.** The general handbook, `watch.mjs` and `pending.mjs` are the host's installed copy under `_butler/` beside the installed lanes. You, or the butler at your word, may edit them; an upgrade keeps an edited copy and 自动运行's 手册 says a newer shipped one waits, and 恢复出厂 puts the shipped ones back. The project's own part is its newest `rule.butler` memory.
- **Where it keeps things.** `<state>/butler/` holds the threshold, and per project the handovers, the pending list, the watcher's heartbeat, log and state. The sessions are ordinary session directories of kind `butler`, left out of the session list.

Rolling back to rc.2: an rc.2 host skips the butler sessions' directories (their kind is unknown to it) and leaves them as they are, and it never reads `<state>/butler/`. Its own pull switch takes over again. Delete both by hand once you stay on rc.2.

## v0.3.0, the host page's jobs panel becomes 运行态 (polyforge#478, rc.3)

The top bar's 工单 button is now 运行态. The panel opens the same way, but what it shows has changed:

- **Running cards** for this host's running work items and tasks, and a 分析 card for each work item whose analysis is waiting on you. A click opens the run detail next to the panel. It shows the lane graph with run counts and rewinds, the step settings (per-step Harness, model, thinking level, fallbacks and skip, written with `pf override`), the rounds, the step agent's live conversation and the log tail. A 分析 card's detail shows the analysis and the same 按建议放行 / 回答并重新分析 decision as the work page.
- **A tab per project's butler**, with its state, its questions for you and its session. 设置 › AIHub gains 自动运行: one status row per project, a restart button, and the handover threshold.
- **The 任务 and 待确认 tabs are gone.** Running tasks are cards. The run notes' 待确认 tab and the amber mark on the button go away with the run notes' conclusions.

A page from this release talks to the host through `GET /api/butler` and `GET /api/polyforge/run`. A host that does not serve them yet shows 无法读取管家 in the panel and in 自动运行, and an error in the run detail; the cards and the step settings keep working. Rolling the page back to rc.2 brings the old panel back. No data changes either way.

## v0.3.0, a workspace's www/ opens in the browser at `/files/<workspace>/` (polyforge#482, rc.3)

Static pages a session makes — reports, prototypes, charts — open in the
browser without a dev server.

- **`www/` in every workspace.** `pf init` creates `<workspace>/www/`
  beside `scratch/` and reports it (`www/  created`; `--json` adds
  `"www": "created"` or `"exists"`); the layout section it writes names
  it, so an existing workspace's section reads outdated in `pf doctor`
  until `pf init <workspace>` runs again. `pf doctor` counts `www/` as
  part of the layout and never cleans it. A `www` that is a file or a
  symlink makes `pf init` refuse, as a broken `scratch` does.
- **`/files/<workspace>/<path>`** serves a file of that workspace's
  `www/` (`<workspace>` is its folder name). It is served only on the
  host's preview origin, behind the host login (and 对外访问's account
  check on the tailnet name's preview port), so a page there is of
  another origin than the host page; the host's own address redirects
  there, and a host without a preview origin answers a page saying so.
  Read-only: a folder opens its `index.html` and is never listed; a dot
  segment, an encoded separator, a dot-name or a symlink out of `www/`
  is 404. Step agents cannot use it (no host login).
- **Sessions** get a third session rule: put a static page in
  `<workspace>/www/<folder>/` and give the link `/files/<workspace>/<folder>/`.
  A reply's `/files/…` address is a link like a `/preview/` one, and
  clicking a file path that lies in a workspace's `www/` (relative to the
  session's workspace, or absolute) opens that page instead of the files
  panel. The Mac app opens it in its preview window with the host login.

Nothing to migrate. Rolling back to rc.2: `/files/` is 404 there and
`pf doctor` lists `www/` as an entry outside the layout (a warning; the
folder and its files stay).

## v0.3.0, the page notices a dropped connection sooner (polyforge#485, rc.3)

The host's event stream beats every 2 s instead of 5 s, and the page's
connection timings follow it; nothing to do on upgrade, the page and the
host it is served by always share one version.

| What | rc.2 | rc.3 |
|---|---|---|
| host heartbeat on the event stream | 5 s | 2 s |
| page ends a stream with no frame (three heartbeats) | 15 s | 6 s |
| back in the foreground or on a network change, a stream this quiet is reopened | 8 s | 3 s |
| a stream not open after this is opened again | 25 s | 10 s |
| while short requests are down, the host is probed after | 2 s, 4 s, then every 5 s | 1 s, 2 s, then every 2 s |
| each probe's time limit | 3 s | 2 s |
| the connection bar shows after a drop of | 3 s | 2 s |
| … while only short requests are down | 10 s | 5 s |
| 调试 panel: 「连接已断开」 is an issue after (the bar's threshold) | 3 s | 2 s |
| 调试 panel: 「事件流…没有收到数据」 after (two heartbeats) | 20 s | 4 s |

An open event stream now carries a heartbeat of about 20 bytes every 2 s;
a stream is open only while its page is.

## v0.3.0, 手机会话上拉时显示连接状态 (polyforge#486, rc.4)

手机会话停在最新消息附近，自动重连时底部显示「连接中…」，再次上拉不会重复发起刷新。重连完成后可继续上拉；手动刷新失败也不会一直占用刷新手势。桌面手势和连接重试时长不变。

## v0.3.0, 手机会话的 Harness 控件行贴安全区 (polyforge#487, rc.4)

手机完整会话页的 Harness／模型／思考控件行不再额外留 6px 底部空白：它紧贴系统安全区上沿，无安全区时贴底。键盘避让、原生桥接和桌面布局不变。

## v0.3.0, 任务卡不再使用提示词作标题 (polyforge#490, rc.4)

运行态与工单页使用任务的显式标题。新工单分析任务显示「分析 <票号>：<目标>」，车道分析显示其车道名；无标题的旧记录以关联工单 ID 或任务 ID 标识。任务记录只有一个新增可选键 `spec.title`，无需迁移；回退到 rc.3 时旧读者忽略该键并恢复原显示行为。

## v0.3.0, 运行态工单详情更宽，回退链纵排 (polyforge#491, rc.4)

桌面上的工单详情浮框宽度上限从 580 px 增至 812 px，窄窗口仍限制在视口内；手机上继续整屏显示。步骤设置的「来源」列按派发顺序编号，每个模型单独一行，不改变实际派发顺序。

运行态票卡按面板宽度排版，目标最多两行，类型和状态标签不折行。右上角用项目管家标签替换项目下拉框：点项目同时筛选票卡、切换管家；「全部卡片」只恢复全部票卡，不切换管家。
## v0.3.0, the shared AIHub's development builds ship like rc and stable (polyforge#496, rc.4)

The shared AIHub's two entry points take the development builds of the three-channel model. `.polyforge/release.sh --channel dev --version <version> --commit <sha>` now accepts an rc `vX.Y.Z-rc.N` or a development build `vX.Y.Z-rc.N.dev.M` (`vX.Y.Z.dev.M` before a stable release) and publishes it like any other: the annotated tag, the image `ghcr.io/silgrid/polyforge-aihub:<tag>` and a GitHub pre-release, all under that exact name, e.g. `v0.3.0-rc.4.dev.1`. The retired `vX.Y.Z-dev.N` form is refused as a new version; its existing tags still count when the new version is checked to rank above every release tag on origin.

Both scripts order versions by the product's release order (`packages/shared/src/release-order.mjs`, the order hosts and the Mac app use): a development build sorts after the previous rc and the bridge `0.3.0-rc.3.1` and before its anchor, so `v0.3.0-rc.3` < `v0.3.0-rc.4.dev.1` < `v0.3.0-rc.4` < `v0.3.0`. For `deploy.sh` this decides whether a target is an upgrade (a development build over its own anchor is a downgrade that needs `--force`), and which `deploy/sql/<version>` directories of the target's tree run in the window: the same ones its anchor's tree would. Before, `deploy.sh` ordered by plain SemVer, which puts `v0.3.0-rc.4.dev.1` above `v0.3.0-rc.4`. `release.sh` now needs node for the dev channel (its preflight already requires it); the server side of `deploy.sh` needs nothing new.

Nothing to do on upgrade: deploy a development build with `.polyforge/deploy.sh v0.3.0-rc.4.dev.1 --confirm v0.3.0-rc.4.dev.1` from a checkout that has fetched its tag.
## v0.3.0, 主页的主频道取第一个有 Mac 版的频道 (polyforge#496, rc.4)

- 主页的主区（首屏按钮、`install-mac.sh`）按预览版 rc、正式版 release、开发版 dev 的顺序，取第一个已有 Mac 版的频道；预览版还没有 Mac 版时，主页以开发版为主区，预览版一栏显示尚未发布。
- Mac 应用的「检查更新」安装命令一律用所选频道自己的脚本 `install-mac-<频道>.sh`，不再用 `install-mac.sh`。

## v0.3.0, three public release channels with one key, chosen by the user (polyforge#496, rc.4)

Polyforge now ships through three public channels that work the same way: `release` (正式版), `rc` (预览版) and `dev` (开发版), at `https://dl.polyforge.silgrid.ai/channels/release/`, `…/channels/rc/` and `…/channels/dev/`. The channel name is the directory and the `channel` field of every signed envelope in it. There is no `stable` channel (it was never published) and no separate development key: all three channels are signed by the one public key, key id `dev-1a312310322d2bf5` (`https://dl.polyforge.silgrid.ai/keys/dev.pem`), and all three are publicly downloadable.

rc.4 itself is published to `rc`. A host whose image already follows `rc` with that key updates to rc.4 through its normal Bundle update, with no new image and no migration. Which channel a host or the Mac app follows is the user's choice in Settings (a host offers `dev` once it is signed in to the official AIHub); switching only moves forward: an update is offered once the chosen channel's latest is newer than what runs, never a downgrade.

The home page has one download section per channel, each with its own fixed links `https://dl.polyforge.silgrid.ai/channels/<channel>/mac/latest`, `…/mac/latest.dmg` and `…/android/latest`; its main buttons point at `rc`. The one-line installer `curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh` installs the `rc` Mac app; `https://polyforge.silgrid.ai/install-mac-<channel>.sh` installs a given channel's (present for every channel that has a Mac release).

For whoever publishes: `tools/release/dev-release.sh --channel release|rc|dev` is the one pipeline for all three channels, always signing under the key name `dev`; version admission and order follow `packages/shared/src/release-order.mjs` (`0.3.0-rc.N.dev.M` is accepted and sorts before `0.3.0-rc.N`). The local-only development tools (`dev-target.sh`, `dev-bundle-local.sh`, `DEVELOPMENT-DELIVERY.md`) are removed. The kit keeps the last full release per channel (`last-full-<channel>.env` in the release state); before the first run after this change, rename the existing `last-full.env` to `last-full-rc.env` and add `LAST_CHANNEL=rc` to `last-release.env` (the rc.3 images are what the `rc` host runs). Provisioning the distribution VM with this kit serves `/channels/release`, `/channels/rc` and `/channels/dev` from `/srv/polyforge/dl/channels/` and replaces any hand-added `/channels/rc` route.

## v0.3.0, Mac 应用可选更新频道 (polyforge#496, rc.4)

Mac 应用在 设置 › 界面 › 使用偏好 →「Mac 应用」节新增「更新频道」：正式版、预览版（默认）、开发版（与主机相同，只在当前显示的主机有开发版资格时列出和生效，否则按预览版），分别对应 `https://dl.polyforge.silgrid.ai/channels/release|rc|dev/`，三个频道用同一把公开钥匙（key id `dev-1a312310322d2bf5`）。应用更新、「新建 Docker 主机」的安装包、主机镜像和共享 AIHub 升级都从所选频道读取。版本按发布顺序比较（`X.dev.N` 在 `X` 之前，`0.3.0-rc.3.1` 在 rc.3 与 rc.4 之间）。切换频道只往前走：所选频道的最新版比当前的新才提供更新，从不降级。旧应用读的是 `/channels/dev`，升级到 rc.4 应用后默认改读 `/channels/rc`；选择保存在应用数据目录的 `update-channel.json`，无需迁移。应用更新的安装命令按频道取主页上的 `install-mac.sh`（预览版）或 `install-mac-release.sh`、`install-mac-dev.sh`。主机自己的频道在主机设置里单独选择。
## v0.3.0, the host's update channel (polyforge#496, rc.4)

设置 › 主机 › 版本 has an 「更新频道」 picker: 正式版 (`release`) and 预览版 (`rc`), plus 开发版 (`dev`) on a host logged in to the official AIHub. If a host that chose 开发版 loses that login, its checks use the image's channel again until it is logged in. The choice is one line in `<state>/components/update-channel` (`GET`/`POST /api/settings/update-channel`, host login only). Without it the host reads its image's channel, as before. Choosing a channel installs nothing. The next Bundle check and image check read `/channels/<choice>` with the image's key and origins. Updates only move forward: if the chosen channel's newest release is not newer than the one running, the check reports no update. A release installed from any of the three channels still boots and can still be rolled back to after a switch.

The development pin is gone: there is no image `dev-channel.json` or separate development key. One key signs every channel, and all of them are publicly downloadable. The official-AIHub login check now only decides whether 开发版 is offered. The 「开发频道：」 line is gone. The rc.3 migration helper (`kiri/prepare-rc-migration.mjs`, `MIGRATE-RC3.md`) is also deleted. A host whose image still carries the old development pin (an image built before this release) keeps its image's channel: the picker shows only that channel until the host image is updated. Its Bundle updates from that channel as before. No data migration is needed.
## v0.3.0, 「开发版」按官方 AIHub 地址识别，不再因默认端口写法不同而隐藏 (polyforge#496, rc.4)

- 主机判断能否看到「开发版」时，官方 AIHub 地址写不写默认端口 `:443` 视为同一个地址（路径、斜杠、查询串等其他差异仍不算）。此前配置为 `https://aihub.polyforge.silgrid.ai` 的主机永远看不到开发版。
- 主机「更新频道」在当前频道已不在可选列表里时（例如失去官方登录的开发版主机），仍显示当前频道，不再误显示为正式版。
## v0.3.0, Developer channel visibility on the download site (polyforge#507, rc.4)

Before publishing the updated homepage, provision the distribution VM with the updated Caddyfile. Separately manage the optional root-owned, Caddy-readable `/etc/polyforge/site/dev-channel-hashes` outside the published site: one lowercase SHA-256 hex digest of the exact UTF-8 AIHub key per line, each ending in a newline. Replace atomically to grant/revoke without republishing. No file means the dev entry stays hidden. Do not store keys or the list in source, uploads, or release artifacts. Users visit with `#key=<URL-encoded key>`; the fragment is not sent to the server, but must not be shared. The list is publicly readable and hides UI only: direct dev downloads remain public.
## v0.3.0, 系统软件包启动后自动重装 (polyforge#511, rc.4)

开启「主机启动后自动重装」并在清单中保存系统软件包后，容器重建时 station 会等待 Bundle 启动器完成健康探测、开放控制 socket，再在后台重装缺少的包。等待不影响主机启动和健康门；每轮 station 只尝试一次，安装失败后仍需在开发环境手动重试。

主机日志会记录启动自动重装的等待或跳过原因码、开始与完成或失败。`GET /api/host/system-packages` 新增 `startup` 状态（`waiting`、`checking`、`running`、`done`、`failed` 或 `skipped`）与可选的 `reason`、`message`，可用来查看本轮未执行自动重装的原因。「健康检查」中的系统软件包行也会显示等待、跳过或失败的原因，即使当前安装支持状态为 `unsupported`。
## v0.3.0, remove retired development release and channel-pin paths (polyforge#513, rc.4)

The shared AIHub no longer carries the unused development-release authorization fixture. Hosts running the replaced image no longer need the old image-channel pin transition: update-channel choices now apply directly to Bundle checks and upgrades. The live development release script and historical version ordering remain unchanged.
## v0.3.0, 主机更新频道移至此主机设置 (polyforge#516, rc.4)

主机的「更新频道」现在位于 设置 › 主机 › 此主机 › 版本，独立于 Bundle 版本弹层；弹层只显示当前频道并按主机设置检查更新。Mac 应用自身的频道仍位于 设置 › 界面 › 使用偏好，不受影响。更换主机频道后旧频道的更新提示失效，下次检查按新频道读取；此操作不会安装或降级 Bundle。
## v0.3.0, 桌面页浏览器验证提速 (polyforge#517, rc.4)

浏览器测试在空闲机器上默认最多使用 8 个 Playwright worker（此前最多 6 个）；发版验证的并行 browser 车道默认使用 4 个 worker（此前为 2 个，仍可用 `VERIFY_BROWSER_WORKERS` 覆盖）。手机视口相关断言仍覆盖 360／390／412；与视口无关的测试只在 390 跑。
## v0.3.0, 完整验证改在本地门禁、CI 只核对签名结果 (polyforge#521, rc.4)

仓库的完整验证移进 `tools/gate/`：在门禁主机（就是发版主机）上，对要推送的提交的干净 worktree 跑 `tools/gate/gate.sh`（发版用 `--release`），它写门禁记录并用发版签名私钥签一份结果；推送后 `tools/gate/post.sh <提交>` 把结果贴到提交上（一条提交评论和 `pf-gate` 状态）。GitHub CI 不再跑测试，`pf-ci.yml` 只剩 `gate-verify`，核对这份签名结果。发版的 preflight 要求冻结的提交有有效的签名结果，不再等 CI。`tools/release/precheck.sh` 去掉了 `--gates`（门禁的 G8 在归档快照上跑它）。

升级时这台主机要做的：

- 门禁主机以 root 跑 `gate.sh`（它在私有挂载命名空间里把签名私钥遮住再跑测试），并让 `gh` 保持登录：`post.sh` 用它贴评论、设状态、重跑 CI；登录的账号要能写这个仓库的提交评论、提交状态和 Actions。
- 合入后由 owner 在 GitHub 的 main 分支规则里把 `gate-verify` 设为必过检查（来源选 GitHub Actions），`ticket-ref` 照旧。设置之前 CI 的红只是提示。
- 旧的 `precheck --gates` 写的门禁记录里 14 项的名字没有 `G8.` 前缀，发版 verify 不再复用它们：第一次发版前在冻结提交上跑一次 `gate.sh --release` 即可。
- 会话目录里的旧门禁脚本（`run-g.sh` 等）在本批发版做完新旧对照后停用。

## v0.3.0, 步骤脚本要求 Python 3.12 (polyforge#521, rc.4)

workflow 步骤脚本的 Python 下限从 3.9 提到 3.12：station 启动时、`pf doctor` 的 python3 行、设置里的健康检查都按 3.12 判断，`.polyforge/release.sh` 的 preflight 也要求 python3 ≥ 3.12。主机镜像自带的 python3 是 3.12，一般无需操作；如果在 `[daemon] python` 里指定过别的解释器，确认它是 3.12 或更新，否则 station 会拒绝启动。
## v0.3.0, 发布 images 步骤只在本机架构跑镜像内测试，新增原生冒烟门禁 (polyforge#522, rc.4)

无需操作：这只改发布机上的 images 步骤，主机镜像的内容、导出文件的格式和读取方式都不变，已安装的主机与 Mac 应用照常升级。

- 发布机（x86）在 QEMU 下构建的 arm64 主机镜像只跑镜像门禁，不再跑镜像内测试组；amd64 照旧门禁和测试组全跑。arm64 的测试组改在真 Mac 上跑（`apps/TESTING-real-devices.md` S1）。
- 门禁由 8 道变为 9 道，新增原生冒烟：在两个架构的镜像里逐个加载本次同架构 Bundle 里的全部原生模块（`.node`），并运行 `git --version`、`ssh -V`、`node -e`；任何一项失败（例如混入另一架构的模块）发布即停止。
- 两个镜像导出仍是多线程 `zstd -19 -T0`，产物照旧由 Mac 应用与 Linux 安装器读取。
## v0.3.0, 基础镜像只留 Ubuntu 与 stage 0，开发工具首启后后台装，Harness 用自己的 Node (polyforge#523, rc.4)

需要操作，和上一节（stage 0 改为 Go，polyforge#529）的切换是同一次：换上本版镜像以后，镜像里**没有** Node、npm、python3、git、ssh、curl、unzip、gcc/make、mise、govulncheck、go 了。镜像只有 Ubuntu 24.04、CA 证书和 stage 0。

变了什么：

- **默认系统软件包**：station 起来后在后台装 git、openssh-client、curl、python3、unzip、build-essential、libatomic1，再用「设置 › Git 与 GitHub」的安装器把 gh 装到 `~/.local/bin`。和「系统软件包」清单、各工作空间仓库在 `.polyforge/environment.json` 里声明的 `systemPackages` 一起装（开关「主机启动后自动重装」管全部）。新容器第一次启动要联网下载约 250 MB。装好之前执行引擎不启动，主机不领工单，页面写「执行引擎未运行：组件未装好：缺 …」；健康检查的「系统软件包」一行标红，「全部重装」重试。这时应用内更新也会被拒绝（`components-missing`）。
- **Harness 用自己的 Node**：Pi 和 Claude Code 用 PATH 上的 `node`、`npm` 安装和运行，不再用 Polyforge 自己的 Node。新镜像里没有 Node，所以装或更新 Harness 时会提示「PATH 上没有 Node.js」，并给出「安装 Node.js」按钮：把 nodejs.org 的当前 LTS 装进 `~/.local`（在状态卷上），作为默认版本。`~/.local/bin` 现在排在镜像 PATH 的最前面。要换别的版本，自己用 nvm 等装好，再把选定的 node 链接到 `~/.local/bin/node`。主机不写任何 npmrc，也不设 `NPM_CONFIG_PREFIX`、`PREFIX`。
- **govulncheck 不在主机上了**：依赖审计的全量门禁在 verify 容器（`.polyforge/Dockerfile.verify`）里跑，那里有它。要在主机上跑时自己装（见下面第 4 步）。
- 已装的 Pi、Claude Code、gh 在 `~/.local` 里，不受影响；mise 装的工具链还在 `~/.local/share/mise`，但镜像里没有 mise 了，它们用不上。

**这台（owner 的）主机**：按上一节换完镜像与 Bundle 之后，在主机终端里依次执行：

1. 等默认系统软件包装好：打开「设置 › 主机 › 健康检查」点「开始检查」，「系统软件包」一行变绿。也可以在终端里确认：`dpkg-query -W git python3 build-essential`。装失败（例如断网）时点「全部重装」。装好后 1 秒内执行引擎会自己启动。
2. 把发版和本地门禁要用的其余 apt 工具放进「系统软件包」清单，以后换容器会自动装回：「设置 › 主机 › 开发环境 › 系统软件包」输入 `jq rsync zstd shellcheck iproute2 dnsutils openssh-server`，点「安装」。然后在终端执行 `mkdir -p /run/sshd`。
3. 装 Node.js：「设置 › Harness」装或更新 Harness 时点「安装 Node.js」。然后在终端确认 `command -v node npm` 都在 `~/.local/bin`，`node --version` 是 LTS 版本。
4. 装 Go 与 govulncheck 到 `~/.local`（发版工具和 `make` 要用）。下面是 amd64 的命令，Go 1.26.11 的 sha256 取自 go.dev：

   ```sh
   curl -fsSLo /tmp/go.tgz https://go.dev/dl/go1.26.11.linux-amd64.tar.gz
   echo '9849f4e04ee35303714e34fbc3ac8ab44ea3e448a95aa182f91e3b9b79c710ec  /tmp/go.tgz' | sha256sum -c
   rm -rf ~/.local/go && tar -C ~/.local -xzf /tmp/go.tgz && rm /tmp/go.tgz
   ln -sf ../go/bin/go ~/.local/bin/go && ln -sf ../go/bin/gofmt ~/.local/bin/gofmt
   GOBIN=$HOME/.local/bin go install golang.org/x/vuln/cmd/govulncheck@v1.10.0
   ```

5. 让旧的 mise shims 不再挡在 PATH 前面。终端、会话和工单步骤的 PATH 里，mise 的 shims 排在最前，而 mise 已经不在了。执行 `mv ~/.local/share/mise/shims ~/.local/share/mise/shims.off`；要撤回就改回原名。
6. 核对：`node --version`、`go version`、`govulncheck -version`、`gh --version` 都能运行；`pf doctor` 的「audit tools」一行不再警告。仓库自己声明的主机要求（`host_requires`）在后续版本处理。

**回退**：与上一节相同，回到旧镜像和旧 Bundle 后，旧镜像自带的 Node、python3 等照常可用。第 2–5 步装进 `~/.local` 和系统软件包清单的东西不影响旧版本，可以留着。第 5 步改名的目录要改回 `shims`，旧版的 mise 才能用。
## v0.3.0, 去掉 mise：开发工具自己装到 ~/.local (polyforge#524, rc.4)

主机不再安装语言工具链。「设置 › 主机 › 开发环境」的「工具链」一节（Node.js、Python、Go、Java、Rust）没有了，换成「开发工具」卡片：一段可复制给 AI 的提示，让它把需要的工具装到 `~/.local`。`~/.local` 在状态卷上，容器重建后还在；`~/.local/bin` 排在终端、会话和工单步骤的 PATH 最前面。终端、会话和步骤的环境里不再有 mise 的 shims 和 `MISE_*` 变量。「重建环境」不再有「工具链」一组，也不再读仓库根目录的 `.mise.toml`；`.polyforge/environment.json` 里写了 `tools` 这类键的，整份按「不认识的键」拒绝。「下载源」开关挪到「系统软件包」一节，已选的值不变（仍存在 `host-env.json`）。本仓库要的主机工具改由 `.polyforge/verify-scope.conf` 的 `host_requires=` 声明（`node-lts`、`go-toolchain`、`go-vulncheck`、`container-engine`，加上原有的 `mypy`），健康检查的「项目要求的主机工具」一行逐项核对，缺了给出装到 `~/.local` 的提示。

**这台（owner 的）主机**：在上一节（polyforge#523）第 3–5 步做完之后（Node.js、Go、govulncheck 已装进 `~/.local`，旧 shims 已改名），在主机终端里：

1. 看 `pf config list` 里的 `command_path`。如果它写了 `~/.local/share/mise/shims`（以前 doctor 这样建议过），去掉：不需要别的目录时执行 `pf config unset command_path`（不设时步骤用 station 交给引擎的 PATH，`~/.local/bin` 在最前），否则用 `pf config set command_path '<去掉 shims 后的目录>'` 重设。
2. 安卓用的 `~/.local/jdk-21` 和 `~/.local/go1.27` 现在是指向 `~/.local/share/mise/installs/…` 的链接。删 mise 的目录之前先换成真目录：

   ```sh
   for d in jdk-21 go1.27; do
     if [ -L ~/.local/$d ]; then t=$(readlink -f ~/.local/$d) && cp -a "$t" ~/.local/$d.new && rm ~/.local/$d && mv ~/.local/$d.new ~/.local/$d; fi
   done
   ```

   「重建环境」里这两项现在只检查目录在不在，缺了说明去哪下载，不再链接。
3. 如果 `~/.bashrc` 里有 `mise activate`，删掉那一行（mise 已经不在镜像里）。
4. 核对：「设置 › 主机 › 健康检查」点「开始检查」，「项目要求的主机工具」里 polyforge 的 `node-lts`、`go-toolchain`、`go-vulncheck`、`container-engine`、`mypy` 都是通过；终端里 `command -v node go govulncheck` 都在 `~/.local/bin` 或其下的目录。
5. 确认没问题后，可以删掉 mise 留下的目录，腾出空间：`rm -rf ~/.local/share/mise ~/.config/mise ~/.cache/mise ~/.local/state/mise`。不删也无害，没有程序再读它们。

其他主机：无需操作；要用的开发工具按「开发工具」卡片的提示装到 `~/.local`。

**回退**：按上一节回到旧镜像和旧 Bundle。旧版的「开发环境」页又能用 mise 装工具链；第 5 步删掉的目录需要在那里重新安装。第 1–3 步的改动对旧版无害。
## v0.3.0, 数据迁移改为三步提示词引导 (polyforge#525, rc.4)

「数据迁移」页不再经 SSH 或 Mac 应用从旧机器取包，也不再有传输任务和迁移历史。页面改为三步：① 复制一段提示词交给旧环境的 AI，它从 `https://polyforge.silgrid.ai/export-v02/<sha256>.tar` 下载导出 skill、核对 sha256，按契约 `pf-v02-export/2` 导出；② 自己把导出的 `.tar.gz` 拷进这个工作空间的 `v02-import/`（页面给出 Mac 与 Linux 的完整路径）；③ 点「导入」，主机打开导入会话。工作空间「⋯」菜单的「导入」「导出」照旧。

主机升级时无需操作。旧版本留下的东西不再有用、也不会被读取，可以按需手动删除：主机状态目录下的 `migrations/`（旧传输任务与一次性钥匙），以及工作空间 `v02-import/` 里的 `.part-*` 半截文件。已经导入过的 `v02-import/<8 位>/` 照旧可以撤销。旧机器上若还留着旧任务装的临时钥匙，它在 24 小时后自动失效（`authorized_keys` 里带 `pf-migx:` 标记的行，也可手动删除）。
## v0.3.0, 测试提速第二段 (polyforge#526, rc.4)

只改开发者跑的测试、测试入口和发版 verify 的跑法，主机无需操作：发布出去的 Bundle、station 与 launcher 的行为不变。开发者可见的变化：`npm run test:station` 分三路（launcher、channel 各一路，其余四段一路）；channel 的 segfetch.sh 用例在 dash 与 bash 下同时跑；launcher 的测试文件在 8 个 CPU 以上六个一起跑，`two-stage.test.mjs` 拆成 `two-stage`、`two-stage-switch`、`two-stage-revert-loss`、`two-stage-hub` 四个文件。发版 verify 与本地门禁 G8 的 14 项按 `VERIFY_LANES` 分五路同时跑（Playwright、launcher、channel、其余 station 四项、其余各项），负载超过上限时照旧串行。门禁 G8 的六个包的单测合成一项 `G8.unit-packages`（`tools/test-unit.sh` 同时跑），按旧项名 `G8.unit-<包>` 查记录的脚本要改用新名字。
## v0.3.0, 测试提速第一段 (polyforge#526, rc.4)

只改开发者跑的测试与测试入口，主机无需操作：发布出去的 Bundle、station 与 launcher 的行为不变（station 与 tailscaled 的就绪时限仍是 20 s）。开发者可见的变化：`npm run test:unit` 现在同时跑各 workspace（`tools/test-unit.sh`，CPU 少于 8 个或设 `TEST_UNIT_SERIAL=1` 时逐个跑），每个 workspace 结束时整段打印，最后列出各自的退出码和秒数；`test/e2e-parallel.sh` 的 `E2E_JOBS` 默认改为 CPU 数的四分之三（至少 1，最多 24），每次运行（含 `E2E_RUN`／`E2E_SKIP` 收窄的）都把测得的耗时并入耗时缓存，下次慢的先跑；`TestPF286SimulateParityDevelop`／`Epic` 各拆成 `…Gates`、`…Rewinds`、`…Switches` 三个顶层测试，按名字挑测试的命令要换成新名字；launcher 的测试经 stage 0 替身运行时用 `PF_LAUNCHER_TEST_READY_MS` 把就绪时限缩到 10 s（真 stage 0 会删掉这类变量）。
## v0.3.0, 答复搁置工单不再撞上自动领取 (polyforge#527, rc.4)

无需操作。`pf answer` 唤醒一张搁置（parked）工单时，先在 AIHub 打开门、再由本机领取；这两步之间工单是 ready，管家的 watcher 可能抢先把它领走，以前答复会被拒 `DAEMON-409 … already active (state running)`，话也没记下。现在本机的唤醒排在该工单自己的队列里：若已被本机另一次领取接走，话直接转给那次运行；若搁置的收尾还没结束，答复等收尾完再处理。只改了站内逻辑，没有配置、数据或命令变化，升级后自动生效。
## v0.3.0, 健康检查分「主机」「工作空间」两块 (polyforge#528, rc.4)

设置 › 主机 › 健康检查的结果不再分 5 类，改成两块：「主机」放主机自己的项（版本、执行引擎、Harness、系统软件包、镜像、容器、对外访问、状态卷磁盘、磁盘用量、临时目录、权限、Git 身份、AIHub 连接与密钥、下载源、容器网络），「工作空间」放各工作空间和仓库的项（映射、目录、配置、工作流、记忆策略、仓库克隆、项目要求的主机工具、环境声明、仓库声明的系统软件包、胶囊保留、可重建产物）。mise 的工具行没有了，语言工具链缺了指向开发环境的「开发工具」。系统软件包分「默认列表」「主机清单」两部分写缺什么、给「全部重装」；仓库声明的缺包在工作空间块里，点「加入主机清单」装上并记进主机清单。

升级时这台主机要做的：无需操作。只改了页面的分组和显示，主机的路由、数据和配置都没有变。
## v0.3.0, 容器被强行结束后重新启动，主机不再提前报「已就绪」 (polyforge#529, rc.4)

无需操作。主机容器没有正常停止（被强行删除、断电）时，stage 0 以前在新容器刚启动的一小段时间里，会把上一个容器的 Bundle 报成「正在运行且就绪」，重新运行安装器时它的健康检查可能因此在主机真正起来之前就放行。现在 stage 0 一启动就先把这条旧记录清掉，安装器会等到主机真正就绪。随新 Bundle 与新镜像一起生效，主机上不用做任何事。
## v0.3.0, stage 0 改为 Go 程序，Bundle 自带 Node：主机手工切换一次 (polyforge#529, rc.4)

需要操作，每台主机一次：本版的主机镜像（level 5）和 Bundle 互相要求对方，旧镜像不运行本版 Bundle（`check` 报需要新镜像），本版镜像也不运行旧 Bundle。切换就是把旧的 `components/` 改名留着，让新镜像把卷当空卷，从频道首装最新 Bundle（需要联网）。会话、工作空间、凭据、内置 AIHub 的数据、对外访问都在 `components/` 之外，原样保留。

变了什么：镜像里的 stage 0 改成一个 Go 静态程序 `/opt/polyforge/bootstrap/bootloader`（`/usr/local/bin/pf` 指向它），不再用镜像里的 Node、Python、unzip、flock；每个 Bundle 带自己的 Node（`runtime` 组件），stage 1、station 和 `pf` 都跑在所在 release 的 Node 上，换 Node 只需发新 Bundle。几个 release 用同一个 Node 时它只占一份空间（硬链接）。镜像里的命令从 `node /opt/polyforge/bootstrap/bundle.mjs …` 改为 `/opt/polyforge/bootstrap/bootloader …`（参数与输出不变）。dev.22–25 的旧卷不再被接管。

没准备就升级：新镜像遇到旧的 `components/` 时不改 release 与 selection，停在 hold；Linux 安装器的健康门和 Mac 应用的启动门判失败，自动回到上一个镜像，旧镜像照常启动（它把新写的 `boot-state.json` 判为无效并重建，日志一行 `boot-state-invalid`）。之后按下面的步骤重来即可。

**Linux 主机**（以 root 在服务器上执行；`D` 为安装时的 `--data-dir`，`S` 为 station 容器：`S=$(docker ps -q --filter label=com.docker.compose.service=station --filter "label=com.docker.compose.project.working_dir=$D/.pf-station")`）：

1. 保留旧版的安装包目录（`install-workstation.sh` 与 `image.json`），回退时要用。确认没有进行中的升级：`docker exec "$S" /opt/polyforge/node/bin/node /opt/polyforge/bootstrap/bundle.mjs status` 的 `transition` 是 `null`。
2. 停主机并把旧组件改名：`docker stop --time 90 "$S"`，然后 `mv "$D/station/components" "$D/station/components.before-stage0-3"`。旧的 `update-channel` 留在改名后的目录里，不复制回来：首启用镜像自带的频道。
3. 用新安装包升级：`printf '%s\n' "$KEY" | ./install-workstation.sh --upgrade --data-dir "$D" --key-stdin`。首启从频道下载、验签并启动最新 Bundle，安装器等到它健康。

**Mac 本机主机**（终端里执行；`D="$HOME/Library/Application Support/polyforge-client/kiri-runtime/Kiri.app/Contents/Resources/bin/docker"`，`U="$HOME/Library/Application Support/polyforge-client"`）：

1. 保留旧版应用的 dmg。退出 Polyforge 应用，再 `"$D" --context kiri stop --time 90 polyforge-kiri-workstation`。
2. 备份应用存的主机镜像：`cp -a "$U/host-base" "$U/host-base.before-stage0-3"`（回退时旧应用要用它，新应用会删掉旧镜像文件）。
3. 把旧组件改名（借旧镜像的 sh，不联网）：`img=$("$D" --context kiri inspect -f '{{.Image}}' polyforge-kiri-workstation)`，然后 `"$D" --context kiri run --rm --network none --user 0:0 --entrypoint /bin/sh -v polyforge-kiri-state:/s "$img" -c 'mv /s/components /s/components.before-stage0-3'`。
4. 安装并打开新版应用：它发现存的镜像低于 level 5，从频道下载新镜像，主机首启下载最新 Bundle。

**回退**（只在切换后发现问题时；不能在新镜像上回退到旧 Bundle）：停主机（同上第 1、2 步的停止命令），删掉新的 `components/`，把 `components.before-stage0-3` 改回 `components`（Linux 直接 `rm -rf`、`mv`；Mac 用第 3 步那条 `run`，命令换成 `rm -rf /s/components && mv /s/components.before-stage0-3 /s/components`）。然后 Linux 用旧安装包 `--upgrade`（旧镜像还在 Docker 里，作为上一个镜像保留）；Mac 删掉 `$U/host-base`、把备份改回 `host-base`，再装回旧版应用。新版本若已迁移过内置 AIHub 的库，旧版的 AIHub 会以 `aihub-schema-newer` 停着：在 `<state>/aihub/snapshots/` 里找新版首启前拍的 `<UTC>-enable-<新版本>` 快照，用旧镜像恢复：`docker exec <station 容器> /opt/polyforge/node/bin/node /opt/polyforge/bootstrap/bundle.mjs aihub restore <快照名>`（Mac 的容器名是 `polyforge-kiri-workstation`，`docker` 换成 `"$D" --context kiri`）。

**清理**：新版稳定运行后删掉 `components.before-stage0-3`（约 110 MB）和 Mac 的 `host-base.before-stage0-3`。

## v0.3.0, 发布与开发：stage 0 用 Go 构建，Bundle 多一个 runtime 组件 (polyforge#529, rc.4)

只影响发布机和开发者，主机的操作见上一节。

- 构建镜像要先编 stage 0：`GOARCH=<arch> make bootloader-build OUT=<目录>/bootloader`（静态、可复现），以构建上下文 `bootloader=<目录>` 交给 `kiri/Containerfile`。发布工具的 pf 步骤为两种架构编好并写进 SHA256SUMS。
- `bundle/package.mjs` 新增必填 `--runtime DIR`（正好 `bin/node` 与 `LICENSE`），Node 的版本与 sha256 钉在 `apps/workstation/bundle/runtime.json`，发布工具的 package 步骤按它下载 nodejs.org 的 tarball；`--requires-base` 取 5，`--stage0` 默认 3。Bundle 的 `bin/` 是 `pf`（固定的 sh 包装）和 `pf.mjs`（TS pf），payload 有 5 个组件。
- 镜像 level 5、stage0 3（`common.sh` 的 `BASE_LEVEL`、`STAGE0`），基础镜像 B 的 level 跟着改成 5，下一次 image 或 full 发布会重建一次 B 并存档到 `ARTIFACTS/base/L5/`。
- `apps/workstation/boot/` 的测试改为驱动编好的 Go 程序：测试机需要 Go 工具链（或用 `PF_BOOTLOADER_BIN` 指定现成的程序）。`smoke-bundle` 只剩无种子镜像首启一例，`drill` 与 `smoke-local` 不再跑 legacy-adopt。
## v0.3.0, 开发版身份与后台预下载 (polyforge#530, rc.4)

主机是不是开发版、跟哪个更新频道，现在都存在主机自己的 `<数据目录>/station/components/host-info.json` 里（`{"schema":1,"dev":…,"channel":…}`），不再联网核验「是否登录官方 AIHub」。文件只在主机第一次启动时按容器参数写一次（开发版 Mac 应用建的主机、`install-workstation.sh --dev` 装的主机带 `PF_STATION_DEV=1`），之后只在 设置 › 主机 › 版本 里改。主机检查所选频道和比它稳定的频道（开发版 → 开发版、预览版、正式版），取最新的版本。检查只有一条路径：主机每 6 小时自己查（失败 30 分钟后重试）、页面「检查更新」、改频道都是它；发现新版本就下载、校验、装好但不切换（`components/staged.json` 记着它，重启容器也不删）。校验与解压以最低优先级运行；状态卷空间不够就不下，健康检查会提醒；下载、切换、回退不会同时进行。页面显示「正在下载 X」或「X 已下载，可更新」；点「更新到 X」= 下载好就切换（已下好直接切，还在下就下完再切）。

这台主机升级时要做的（一次）：

1. 照常更新到这一版。已有的主机容器建的时候没有这个参数，所以升级后主机按「非开发版、预览版」起步：只会提示比当前更新的预览版或正式版，不会降级。
2. 打开 设置 › 主机 › 此主机 →「版本」：打开「开发版」，「更新频道」选「开发版」。保存后主机立即重新检查。
3. 旧的选择文件 `<数据目录>/station/components/update-channel` 不再有人读写，可以删掉（`rm`），留着也无害。

Mac 应用：从 dev 频道更新到这一版的应用就是开发版应用（第一次启动时记进本机的 `app-edition.json`，以后从预览版、正式版更新也保持开发版），「更新频道」里照旧有开发版；无需操作。

回退：按 `529.md` 的说明（这一版随新镜像一起发，回退要装回旧镜像和旧状态）；`host-info.json`、`staged.json` 对旧版本无影响。
## v0.3.0, 开发者名单从公开 AIHub 自动生成 (polyforge#531, rc.4)

主机：无需操作。主机内置 AIHub 只多了一个仅 admin 可用的只读接口（`GET /api/v1/projects/{id}/key-hashes`，列出项目成员未吊销 key 的 sha256），没有表结构或数据变化，随 Bundle 升级即可。

发版机器与分发 VM（只做一次，在第一次用这一版发布工具发布到 release、rc 或 dev 之前）：

1. 公开 AIHub 先升级到带这个接口的版本（`.polyforge/deploy.sh`，照常先于主机 Bundle）；否则刷新拿到 404，publish-vm 会在发布完成后报错（发布不回退）。
2. 在发布配置（`~/.config/polyforge-release/release.env`）里加三项：`PF_RELEASE_VM_DEVLIST_KEY=<开发者名单 ssh 私钥的绝对路径，文件可以还不存在>`、`PF_RELEASE_AIHUB_ORIGIN=<公开 AIHub 的 https 地址>`、`PF_RELEASE_AIHUB_ADMIN_KEY=<存 admin api key 的文件路径，0600>`。以前 lanes 步留下的后两项如果还在，原样保留即可，现在会被读取。
3. 跑一次 `tools/release/vm/provision.sh`：生成开发者名单 ssh 密钥（文件不存在时），在 VM 上装 `/usr/local/bin/pf-dev-hashes`，并在 root 的 authorized_keys 里加一行只能执行它的强制命令（其它行原样保留）。
4. 跑一次 `tools/release/vm/refresh-dev-list.sh`，确认输出「开发者名单已刷新」。此后每次发布到 release、rc、dev 都会自动刷新；有人入组、退组或吊销 key 后可随时手动再跑。原来手工写 `/etc/polyforge/site/dev-channel-hashes` 的做法不再需要，下一次刷新会整份替换它。

回退：在 VM 上删掉 root authorized_keys 里含 `pf-dev-hashes` 的那一行和 `/usr/local/bin/pf-dev-hashes` 即可；名单文件保持最后一次写入的内容。
## v0.3.0, 开发版 Mac 应用默认跟开发版频道 (polyforge#544, rc.4)

从开发频道下载的 dev.4 Mac 应用是开发版应用，但没选过「更新频道」时它读的是预览版频道；预览版频道里还没有 Mac 版、安装包和主机镜像，于是本机启动报「分发频道暂时没有这台 Mac 可用的主机镜像」，「添加远程主机」里没有「新建 Docker 主机」和「连接已有主机 › 通过 SSH」，应用也收不到更新。现在开发版应用没选过频道时读开发版频道；选过的照旧（开发版应用选了预览版或正式版仍按所选的读，非开发版应用不变）。

已经装了 dev.4 的开发版应用自己收不到这次更新（它还在读预览版频道），二选一：

1. 从主页用开发版的安装命令（`install-mac-dev.sh`）重新安装这一版；或
2. 退出应用，写入频道选择后再打开（之后「检查更新…」会提供这一版）：

   ```
   printf '{"schema":1,"channel":"dev"}\n' > ~/Library/Application\ Support/polyforge-client/update-channel.json
   chmod 600 ~/Library/Application\ Support/polyforge-client/update-channel.json
   ```

只改了 Mac 应用读哪个频道，没有数据或配置格式变化；回退到 dev.4 应用时，已写入的 `update-channel.json` 照样生效。
## v0.3.0, Mac 应用打开旧版主机页面不再报错 (polyforge#530, rc.4)

0.3.0-rc.4.dev.4 的 Mac 应用打开 Bundle 还停在 dev.3 或更早的主机时，页面显示「Polyforge 页面无法启动 — …updateChannel?.eligible is not a function（错误代码：render）」：旧页面每次检查开发版资格都会把结果报给应用，而 dev.4 应用删掉了接收它的方法。这一版的应用把这个方法留着、收到就忽略，旧页面照常显示；旧页面「Mac 应用 › 更新频道」那一行可能不显示当前选中项，点选仍然有效，主机升级到 dev.4 或更新后恢复正常。

Mac 应用：安装这一版的 Mac 应用（菜单「检查更新…」）。主机：无需操作，主机端没有变化。

回退：装回旧的 Mac 应用即可；打开 dev.3 或更早的主机会重新出现上面的报错，先把主机升级到 dev.4 或更新可避开。
## v0.3.0, Linux 原生主机预览 (polyforge#545, rc.5)

旧容器线（截至 0.3.0-rc.4.dev.5）不在原生客户端与主机的兼容范围内；0.3.0-rc.5 是首个原生版本，没有可配对测试的上一原生版本。已有主机不会自动转换。若要从 Linux 容器切换，按[手工切换说明](install.md#moving-from-a-linux-container-host)先等工作结束，停旧主机并关闭它的自动重启，原样保留旧容器和数据。用带原生远程主机入口的桌面应用，在已有 systemd 和系统 Tailscale 的 Linux 上通过 root SSH 选受信任的开发包全新安装；内置 AIHub 从空库开始。用工作空间的真实路径和新的 `ts.net` 地址，不复用旧容器状态或旧客户端地址。确认新主机可登录、两项服务运行正常并跑通一个小工单后再继续使用。

需要退回时，等原生操作结束，先停原生服务，再启动保留的旧容器；原生主机上的新写入不会带回旧库。阶段 A 的 Mac 本机仍用 Kiri，不执行 Linux 切换步骤。
## v0.3.0, 管家执行守卫 (polyforge#546, rc.5)

无需单独操作。新守卫记录每张票的运行快照和决定台账，供管家在中断后继续判断；不读取或转换旧执行数据。
## v0.3.0, 车道改用 LANE.md (polyforge#546, rc.5)

使用出厂车道无需操作。自定义车道在工作空间 `.polyforge/workflows/` 下按「车道格式 1」重新编写或安装；不会迁移旧定义，也不会自动合并上游修改。
## v0.3.0, 场景回放测试夹具 (polyforge#546, rc.5)

无需操作。夹具仓、临时内置 AIHub 和假步骤剧本只供仓库测试使用，不改变主机配置或运行数据。
## v0.3.0, 管家场景回放夹具 (polyforge#546, rc.5)

无需操作。新增的车道、步骤剧本和产物检查仅用于隔离测试，不安装到主机或工作空间。
## v0.3.0, 在会话里写车道 (polyforge#546, rc.5)

无需手工安装。主机启动时把同一份 `lane-authoring` 技能链接给 Claude 和 Pi，
在新会话里请它新建或修改 `LANE.md` 即可。已有的同名自建技能不会被覆盖。
## v0.3.0, 车道执行工具 (polyforge#546, rc.5)

无需操作。新工具在场景装配里验证，不改现有主机的命令和数据。
## v0.3.0, 普通账户首装绑定已批准身份 (polyforge#547, rc.5)

现有主机升级无需操作。测试普通账户首装时，桌面客户端和 Linux 原生主机包都须从包含此改动的源码重建。频道或开发包的引导程序会把批准时的账户名、UID 和主目录交给已校验的 `root-setup`；缺少绑定，或 sudo 调用者、系统账户记录与批准不一致，就不发布系统文件。没有旧调用的回退，也没有开启普通账户产品入口。直接 root 安装和 Kiri 不受影响。
## v0.3.0, 普通账户卸载清理安装文件 (polyforge#547, rc.5)

升级无需操作。普通账户的内部卸载接口在已批准的系统卸载成功退出后，才以原安装账户删除核对过的安装目录和匹配的 `pf` 入口；已不存在的路径跳过，不留档。主机状态、`hold`、AIHub 数据和工作空间原样保留。尚未接入桌面或命令行，也不支持删除数据。
## v0.3.0, 普通账户保留数据卸载编排 (polyforge#547, rc.5)

升级无需操作。普通账户保留数据卸载的内部事务接口尚未接入桌面或命令行。它在默认端口的原生安装上先暂停、排空并写入 `hold`。系统卸载失败或结果不明时保留操作记录和 `hold`，不清理文件；用户可以重试同次操作。已批准的系统卸载成功退出后才进入保留数据清理，不改变 root 主机卸载。
## v0.3.0, 普通账户卸载的系统权限边界 (polyforge#547, rc.5)

升级时无需操作。普通账户原生首装发出的那一次管理员批准会同时安装一个 root 私有卸载助手，不新增免密授权；助手不会提权执行安装账户目录里的版本文件。此增量不开放普通账户卸载入口，仍需接上普通账户的暂停、续跑和文件清理。系统卸载只尝试关闭与默认回环端口 30141/30142 精确匹配的 443/8443 HTTPS 映射；其他映射不动。关闭失败或无法核验时单独提示，不视为系统服务移除失败，也不会自动重试。首次设置系统服务前会重新核对账户、主目录归属和助手依赖；不满足条件时不会发布单元或 sudoers 片段。已有 root 安装的卸载方式不变，不清理任何用户数据。
## v0.3.0, Linux 原生主机操作 (polyforge#547, rc.5)

原生主机包里的 `hostop` 处理安装、升级和回滚；客户端负责发起并查询结果。升级会暂停接活，四项就绪检查连续稳定五秒后才恢复。候选版本未通过检查时尝试回到原版本；如果操作中断，请在客户端恢复同一操作，勿手动切换版本目录或移除 `hold`。首次安装需要管理员配置两个 systemd 服务；普通账户的后续服务启停只使用针对这两个服务的授权。

## v0.3.0, 主机操作的强制继续与取消 (polyforge#547, rc.5)

无需操作。支持此接口的客户端会用同一安装账户向新版 Linux 主机包提交「强制继续」或「取消」。如果该次操作已结束或已不再接受请求，客户端会重新查询进度；不会用信号中断主机操作，也不需要额外的 sudo 授权。
## v0.3.0, Linux 普通账户命令入口目录权限 (polyforge#547, rc.5)

升级通常无需操作。普通账户安装时，新建的 `~/.local/bin` 权限为 `0755` 或更严；已有目录和 root 安装不变。若卸载在批准前因该目录允许组或其他用户写入而被拒绝，先确认它是原安装账户拥有、无需共享的真实目录，再以该账户运行 `chmod go-w "$HOME/.local/bin"` 后重试，无需重装。
## v0.3.0, 主机操作结束时确认结果 (polyforge#547, rc.5)

无需操作。客户端发现远程主机操作进程已经退出时，会再读一次该操作的状态和日志，避免刚完成的回滚被误判为需要续跑。不改变主机数据、配置或服务。
## v0.3.0, 原生主机识别待迁移的 AIHub 数据库 (polyforge#547, rc.5)

无需手工改库、服务或配置。按正常流程升级 Linux 原生主机；新包能正确识别内置 AIHub 报告的待迁移版本。若先前升级因此回退，请改用带修复的包重试，不要跳过快照或手动修改数据库。
## v0.3.0, 原生主机操作传输 (polyforge#547, rc.5)

无需操作：这次只加入客户端内部的 Linux 原生主机取包、脱离 SSH 启动和重连查询能力，尚未接入主机管理界面。现有主机、SSH 信任记录和 Mac 本机运行方式不变。
## v0.3.0, 普通账户卸载恢复 systemd 重载 (polyforge#547, rc.5)

Linux 普通账户的固定卸载助手现在正常禁用两个服务，并可在禁用或删除单元文件时中断后重试原操作。主机包升级不会替换此前开发版安装的固定助手。如果旧助手卡在禁用步骤，请由主机管理员修复助手后再重试原操作；不要清除卸载记录。数据和工作空间保留规则不变。
## v0.3.0, Linux 原生主机卸载并保留数据 (polyforge#547, rc.5)

升级时无需操作。root 安装的原生 Linux 主机可由支持此接口的客户端发起「卸载并保留数据」：停止并移除本产品的两个系统服务，撤下属于该主机的 Serve 映射与 `pf` 入口。不删除内置 AIHub、主机状态或工作空间，不支持删数据或普通账户提权卸载。

安装文件撤到 `/opt/polyforge.uninstalled`，不会自动删除。若断线或进程中断，先续跑同一操作并确认终态；之后留档可由管理员另行审查清理。客户端应提示留档和任何未改动的 Serve 映射，不应自动清理。原留档仍占用该路径时，下次卸载会拒绝覆盖。
## v0.3.0, 原生主机操作进度与恢复 (polyforge#547, rc.5)

无需操作。本增量仅增加原生 Linux 主机操作的状态和恢复记录，不迁移现有数据，也不改变已安装主机的启动方式。实际安装、升级和回滚入口尚未接入。
## v0.3.0, 内置 AIHub 异常停机检查 (polyforge#548, rc.5)

无需额外操作。Linux 原生主机的安装流程会为内置 AIHub 启用启动检查，不需要手工改服务或迁移数据库。上次未正常退出时，AIHub 会在接收请求前检查数据库；如果日志报 `aihub-integrity-failed`，服务不会启动，请通过主机管理从可用快照恢复，不要手工删除 `running.json` 来跳过检查。若检查达到十分钟上限，服务会记录 `aihub-check-timeout` 并继续启动。共享 AIHub 和 Mac 的 Kiri 主机不受影响。
## v0.3.0, Linux 原生主机包 (polyforge#548, rc.5)

已有主机无需因打包格式变化单独操作：Mac 本机继续用 Kiri 和原有五组件 Bundle。现有 Linux 容器不会原地转换；切换时，在客户端添加 Linux 原生主机，按迁移说明全新安装，保留旧容器的数据以便退回。不要在现役主机上手工解包覆盖 `current` 或改 systemd 单元。

开发者可用 `tools/dev-build.sh host --min-client <版本>` 把本机开发 tar 和校验文件产出到 `~/.polyforge/dev-builds/host/`；构建不会安装或重启主机。要使用此包，在支持 Linux 原生主机的客户端选择开发版并确认安装。
## v0.3.0, Linux 原生主机的只读健康检查 (polyforge#549, rc.5)

无需操作。升级后，在「设置 → 主机 → 健康检查」点「开始检查」，即可查看两个 systemd 服务、是否有未完成的主机操作或 hold、Tailscale Serve 配置，以及状态目录和安装目录的磁盘用量。此页不会安装软件、修改服务或清理文件；Tailscale 一行不是实际连通性检查。阶段 A 的 Kiri 主机检查保持原样。
## v0.3.0, 首次安装自动接通内置 AIHub (polyforge#549, rc.5)

无需手动填写密钥。Linux 全新原生安装时，station 会验证安装脚本生成的初始密钥，把默认 Cell 接到本机内置 AIHub；已有的默认 Cell 配置和已保留的库不会被替换。若首次安装报默认 Cell 验证失败，先按安装界面提示修复后重试，不要把密钥复制到命令行或环境变量。Kiri 本机和已配置的主机无需操作。
## v0.3.0, 隔离旧版主机的维护租约测试 (polyforge#549, rc.5)

无需操作。只在测试夹具中关闭自动安装，避免后台安装影响租约测试；实际主机的维护规则和设置不变。
## v0.3.0, 原生主机登记和注销工作空间 (polyforge#549, rc.5)

已有工作空间无需迁移。Linux 原生主机可以登记服务账户能写入的已有目录；登记使用真实路径，不必把项目搬到主目录下。注销只移除登记，目录、文件和 pf 项目绑定保持原样；有运行中的会话、终端或本地工单时，先处理占用再重试。Kiri 主机仍用原来的工作空间界面和行为。
## v0.3.0, Linux 原生主机的就绪与停接 (polyforge#549, rc.5)

在 Linux 上通过客户端安装原生主机包，让 systemd 用安装账户的 HOME 直接启动 `station.mjs`。不需要把旧容器的 HOME、工作站状态或密钥环境变量搬进去；保留旧容器数据供退回。远程使用系统 Tailscale Serve，页面与预览分别转发至两个回环端口。阶段 A 的 Mac 本机仍用 Kiri，无需操作。

升级时不必手动暂停工单。主机操作负责停接、检查就绪并在转正时恢复接活；有未完成操作时重启也不会接新活。手动排查可用 `pf --json pause --host` 查看 `idle`（退出 0 不表示已空闲），只在可以接活时由安装账户运行 `pf resume --host`。
## v0.3.0, 普通账户开发包首装编排 (polyforge#550, rc.5)

升级无需操作。桌面主进程可把开发端独立核实的开发包交给既有的单次批准流程；批准确切完成后才以普通账户准备和启动，结果不明时只查不重试。普通账户开发包首装没有新增产品入口，现有 root 安装、升级和 Kiri 不变。
## v0.3.0, 普通账户开发包暂存前置 (polyforge#550, rc.5)

升级无需操作。客户端能用开发端独立核实的整包摘要校验 root 私有副本，而不是信任普通账户目录里的校验文件。普通账户安装和卸载入口仍未开放，现有 root 安装和 Kiri 不变，无需改账户或 sudo 设置。
## v0.3.0, 从桌面启动器安装远程 Linux 主机 (polyforge#550, rc.5)

已连接的主机、本机 Kiri 与保存的连接无需操作。首次安装远程 Linux 时，在桌面启动器点「安装远程 Linux 原生主机」，不必先连接另一台主机。用已授权的客户端 SSH 公钥连接 root，核对服务器指纹，预检并选定可信的开发包，确认安装。完成后用「通过 HTTPS 保存并打开」连接新主机；已有主机仍可用原来的地址和密钥添加。
## v0.3.0, 旧容器主机连接提示 (polyforge#550, rc.5)

无需为此提示改动主机。添加原生主机时，如果版本接口要求认证，桌面端仍会拒绝连接，不会读取主机密钥或改走旧协议。若确认目标是旧容器主机，请按[手工切换说明](install.md#moving-from-a-linux-container-host)保留数据并全新安装原生主机，不要在旧容器上原地升级。
## v0.3.0, 远程原生主机保留数据卸载 (polyforge#550, rc.5)

升级客户端无需操作主机。要卸载已由 root 安装的原生 Linux 主机，用原 SSH 地址和账户登录桌面端的「远程 Linux 原生主机」，选「检查是否可卸载」，核对主机和版本后再点「卸载并保留数据」。需当前可信主机包支持该命令。主机等待空闲时，可对当前操作请求「强制继续」或「取消主机操作」；主机接受请求不表示操作已经完成，请查看进度。

卸载成功后，数据、工作空间和主机列表条目仍在，安装文件留在 `/opt/polyforge.uninstalled`，不会自动清理。仅关闭核对属于该主机的 Serve 映射，进度会提示已识别的未改动映射。固定留档位置已占用时不会覆盖。若只想删客户端列表条目，请用列表原有的「移除」，它不会卸载主机。此入口不能删除数据，也不能为普通账户提权。
## v0.3.0, Linux 桌面客户端用户安装 (polyforge#550, rc.5)

Linux amd64 桌面客户端改用 `tar.gz`。普通账户把归档解到 `~/.local/lib/polyforge-client/`，将版本目录里的 `.desktop` 和图标复制到用户的应用菜单和图标目录，详见 [Linux 桌面客户端](../apps/desktop/README.md#linux-amd64-桌面客户端)。以后换版时解开新版并替换菜单入口，不需要管理员权限；本次不提供自动更新。已有客户端的用户配置不迁移也不删除；关闭旧客户端后再启动新版。本机不使用 Linux 客户端的用户无需操作。
## v0.3.0, 原生主机签名目录读取 (polyforge#550, rc.5)

无需操作。桌面主进程已能查找原生 Linux 主机的签名频道制品，并只返回兼容此客户端的版本。尚未接到安装或更新入口，不会下载制品或更改现有主机；旧频道和手选开发包的用法不变。
## v0.3.0, 普通账户安装远程 Linux 主机 (polyforge#550, rc.5)

现有主机升级无需操作。新主机可在桌面启动器用普通账户的 SSH 公钥登录，再选本机可信开发包首装。先把同一原始归档复制到该账户的 `~/.polyforge/dev-builds/host/`；管理员批准失败或断线后，可选同一个包重试，不会自动重发。现有 root 和 Kiri 入口不变；此入口尚不提供普通账户升级、回滚或卸载。
## v0.3.0, 普通账户卸载并保留数据 (polyforge#550, rc.5)

升级无需操作。配套的桌面客户端和 Linux 主机包支持在原普通 SSH 账户下卸载并保留数据。确认后只对固定系统卸载批准一次；普通账户删除安装文件和 `pf` 入口，状态、AIHub 和工作空间保留。断线后可重试原操作；如果只剩文件清理，则无需再次输入管理员密码。
## v0.3.0, 普通账户手动升级与回滚 (polyforge#550, rc.5)

现有主机无需操作。普通账户可从桌面原生主机管理对话框手动升级到该账户目录内的新版开发包，或回滚到有匹配快照的上一版。不需再次输入管理员密码或调整授权；断线后可重新连接，查询并按提示重试原操作。
## v0.3.0, 普通账户原生首装前置 (polyforge#550, rc.5)

升级无需操作。桌面端当前仍只开放原有的 root 开发包首装；Kiri 不变。普通账户的已签名首装编排可在隔离测试中运行，但当前没有独立的系统管理员批准通道和正式频道取包入口，不能在界面发起。不要增加 sudo 规则、把密码交给客户端，或用 sudo 运行普通账户可修改的安装文件。

首装编排核对 SSH 主机指纹、登录账户、版本、平台、最低客户端版本和签入的归档摘要。系统管理员只批准固定的 `root-setup`；归档在 root 私有暂存中再次核对摘要后才可提取。收到明确的批准完成结果后，才以普通账户准备和启动；进度必须和该次安装的制品及操作记录一致。若不能确认批准或启动结果，只查当前记录，不会自动重发。此切片不提供普通账户修复、升级、卸载或断点重启。
## v0.3.0, 普通账户安装包下载校验前置 (polyforge#550, rc.5)

无需操作。客户端新增尚未接入安装入口的私有下载校验：只取受信频道选定的签名归档，核对完整下载副本与固定成员后删除暂存，不解包安装、不改系统权限。普通账户首装仍未开放。
## v0.3.0, 普通账户原生安装的管理员步骤前置 (polyforge#550, rc.5)

升级无需操作。此改动不开放普通账户的安装入口，也不修改已有系统服务或 sudoers。不要用 sudo 运行普通账户安装目录中的 Node 或脚本，也不要用无签名的开发包做管理员安装。

客户端主进程的前置适配器复用频道验签，按所选版本、Linux 平台和最低客户端版本核对原生主机制品。管理员批准的是绑定上述选择、制品摘要、安装账户和是否配置远程访问的一次调用，不是 sudo 授权规则。将来接入时须为同一安装账户提供系统自己的批准界面；适配器只生成固定调用，标准输入只接收归档，不接收认证材料。目标须有系统 `/usr/bin/python3`，且 `/var/lib` 及其父目录由 root 控制。归档副本先校验摘要，再从中取出固定入口到 root 独占目录；只在元数据一致后执行该目录中的 `root-setup`。中断不能报告为安装成功；强制终止或断电可能留下该次 root 私有暂存目录，没有自动扫除其他目录的逻辑。

目前原生打包只产出无签名 tar 和摘要，旧的签名频道描述的是容器线组件。正式签名频道契约和管理员批准接线到位前，此前置只能用隔离制品测试，不表示可安装普通账户主机。
## v0.3.0, 普通账户首装的单次管理员批准 (polyforge#550, rc.5)

升级无需操作。现有 root 首装和 Kiri 不变；普通账户首装仍未在桌面启用。客户端已将单次认证与归档下载分开：认证输入只属于此次固定的 `root-setup`，下载、校验和固定入口的提取都在同一 root 私有目录内完成，不会提权运行安装账户目录中的文件。

只有与本次调用匹配的完成回执才会启动普通账户安装。关闭、超时或结果不明不会自动重发；管理员应先核对主机上已有的单元及 sudoers 状态。不要通过增加 sudo 授权或把密码粘贴到普通 SSH 安装入口绕过限制。正式启用仍需可信的专用认证通道、隔离桌面提示及支持的 sudo/PAM 主机策略验收。
## v0.3.0, 普通账户首装的隔离批准窗口 (polyforge#550, rc.5)

升级无需操作。现有 root 首装和 Kiri 不变。普通账户首装的独立本地窗口只显示本次已核对的 SSH 账户、主机指纹和签名制品，只接收该次批准；普通启动器与主机页面没有密码提交接口。关闭、取消、导航或切换视图会使待批准的请求失效，结果不明时不会自动重发。

生产入口仍关闭。启用前须确认目标主机的登录分派和 sudo/PAM 输入审计策略可信，并验收正式签名制品与真实首装。不要增加 sudo 授权或将认证输入交给通用 SSH 安装界面来绕过此限制。
## v0.3.0, 普通账户首装回执不明时的只读核对 (polyforge#550, rc.5)

升级无需操作。普通账户首装的生产入口仍关闭；现有 root 首装和 Kiri 不变。

管理员批准回执不明时，客户端只在原记忆的 SSH 公钥登录和安装账户一致时观察两个固定系统服务的文件属性与加载状态，并检查固定 sudoers 片段是否可读。它不读取片段内容，也不能确认规则是否生效；请由管理员独立核对。观察到文件缺失、部分存在或看似一致，都不证明原调用已结束或安装就绪。客户端会保留原首装记录，不会重发批准、改写文件或启动安装。已启动的普通账户安装仍按原操作记录查询进度。
## v0.3.0, 普通账户首装的专用 SSH 通道 (polyforge#550, rc.5)

升级无需操作。客户端已加入单次 sudo 批准的专用 SSH 通道，普通账户首装仍未在生产桌面开放。现有 root 首装和 Kiri 不变；无需修改 sudoers 或主机 SSH 设置。

通道仅供授权桌面主进程在已固定指纹的公钥登录上使用。它只接收本次签名制品的固定调用，认证输入与 root 私有下载分开。SSH 会话在打开时明确拒绝，表示命令未分派；执行请求失败、退出 1 或断线不能可靠区分认证失败和已发生变更，客户端不会自动重发，请先核对主机状态。生产启用仍需隔离的桌面提示、对服务端分派和输入审计的信任，以及真实主机验收。
## v0.3.0, 原生主机升级提示的显式确认 (polyforge#550, rc.5)

无需操作：只增加桌面主进程内的一次性激活与确认后复核，未开放产品提示或新接口给主机页面。现有手动升级、进度查询及 Mac 自更新不变。
## v0.3.0, 原生主机升级提示样式 (polyforge#550, rc.5)

无需操作：本次只增加左下角原生主机更新提示及其隔离测试，大字号和主按钮会随窄窗收紧；尚未接入桌面产品。现有主机升级入口不变，不会自动开始升级，也不影响 Mac 应用自更新。
## v0.3.0, 原生主机升级准备与启动分开 (polyforge#550, rc.5)

无需操作：仅加入桌面主进程内的 Linux root 开发包准备检查，未接入产品提示。准备校验归档和已落包版本，但不开始升级、不写操作意图，也不写 `prepared.json`。现有手动升级与确认方式不变；频道升级未开放。
## v0.3.0, 原生主机工作空间登记和注销 (polyforge#550, rc.5)

已有登记无需操作。要添加目录，在 Linux 原生主机页面打开「设置 → 工作空间 → 添加工作空间」，填写主机上已存在且服务有权限读写的绝对目录；页面暂不能浏览主机文件夹。登记使用主机返回的真实路径，不创建目录、不自动初始化或改绑定。「维护 → 注销工作空间」只撤销登记，不删目录、文件或 capsule，不改 pf 映射和记忆策略；会话留为只读历史。阶段 A 的 Mac 本机 Kiri 保持原样。
## v0.3.0, 桌面客户端远程原生 Linux (polyforge#550, rc.5)

无需为客户端改动 Mac 本机主机：阶段 A 仍用 Kiri。需要切换旧容器主机时，先按原生主机的手工切换步骤保留原容器数据与工作空间，再全新安装；不要在这个入口直接升级旧容器。没有兼容声明的旧容器主机不会通过原生连接检查。

安装远程原生主机前，将桌面客户端和 Linux 主机登录到同一 Tailscale 网络，启用 HTTPS 证书并确认 Serve 的 443/8443 未被其他服务占用。首个增量使用已授权的桌面 SSH 公钥以 root 登录，并要求核对主机指纹。将可信的 Linux 主机开发版 tar 和同名 `.sha256` 放在远端 root 的 `~/.polyforge/dev-builds/host/`，然后从桌面主机菜单的「远程 Linux 原生主机」预检和选择版本。安装后从同一窗口通过 Tailscale HTTPS 保存并打开主机；证书校验失败不会继续登录。断线后可从这个入口重新连同一 SSH 地址，查询此前的安装、升级或回滚。

此入口暂不支持普通账户安装、频道自动更新、强制/取消和 Mac 本机原生管理。使用带此入口的桌面客户端和原生 Linux 主机包；仅用浏览器不能发起安装。
## v0.3.0, Darwin arm64 原生主机打包（polyforge#551, rc.5）

现有主机无需操作：这是构建和校验入口，Linux 包不变，不会把 Mac 的 Kiri 主机切换为原生主机。要生成真实 Darwin 包，构建者需提供真实的 arm64 PTY 助手和已钉定 SHA-256 的官方 Node 归档；Mac 上的运行与升级另验。
## v0.3.0, Darwin 原生终端助手 (polyforge#551, rc.5)

无需操作。Mac 原生网页终端使用随 Bundle 交付的 `bin/pf-pty` 和系统 Bash，不用另装 PTY 助手。Linux 终端不变。
## v0.3.0, Darwin 原生主机监督内核 (polyforge#551, rc.5)

无需操作。本次只加入未接线的桌面主进程监督内核；Mac 上的现有本机主机启动方式和数据不变。原生主机切换及真机验收另行进行。
## v0.3.0, 原生主机兼容预检 (polyforge#552, rc.5)

`0.3.0-rc.5` 是第一个原生版本，没有上一原生版。仅此版本的原生双向兼容检查记为不适用，不是通过。旧容器主机不能直接接入新客户端：请按切换步骤保留数据并手工新装原生主机，不要原地升级容器。新客户端应明确提示迁移，不能把缺失的最低客户端声明当成兼容。

后续原生发布前，维护者须在隔离环境中用上一原生发布的真实制品核对两个连接方向，并实测超范围时明确提示先更新客户端或先升级主机。缺制品、缺声明、未接入测试驱动或实测失败都挡发布。状态层测试不代替真机恢复或数据迁移验证。
## v0.3.0, Darwin 原生主机包离线签验与暂存 (polyforge#552, rc.5)

无需操作。维护者现在可在本地镜像副本中用现有信封签验、暂存和回退 `darwin/arm64` 原生主机包，保留原始归档和信封。Darwin 主机仅供同一台 Mac 本机使用；现有发布频道和安装方式不变。
## v0.3.0, 离线签验原生主机包 (polyforge#552, rc.5)

无需操作。维护者可以离线为 Linux 原生主机包生成并核验签名信封，将它与包的完整字节、版本、平台、最低客户端版本和频道绑定。现有频道及发布流程没有变化，也没有新增主机安装入口。
## v0.3.0, 原生主机包离线暂存 (polyforge#552, rc.5)

无需操作。维护者可以在本地镜像副本上暂存并验证预先签名的 Linux 原生主机包，回退和保留清单会跟踪原始归档。现有发布频道及主机安装方式不变。
## v0.3.0, 按主机类型查安装与运维说明 (polyforge#553, rc.5)

无需操作：本项只更新文档，不改主机配置或数据。查阅[安装说明](install.md)时先区分 Linux 远程原生预览、Mac 本机 Kiri 和旧容器主机；旧容器的安装和镜像升级命令不能用来维护原生主机。受支持的 root 原生主机需要卸载时，参照[保留数据卸载](install.md#uninstall-and-keep-data)，不要把卸载和从客户端列表移除混为一谈。
## v0.3.0, 统一协议代码目录 (polyforge#562, rc.5)

无需操作。客户端和主机共用的消息类型、解析器和协议常量已集中到 `packages/contract`，消息格式、主机配置和安装方式不变。
## v0.3.0, 记忆模块归位 (polyforge#562, rc.5)

无需操作。记忆策略、步骤记忆与页面服务只调整了源码位置，配置、已有记忆和使用方式不变。
## v0.3.0, 工单代码归入独立包 (polyforge#562, rc.5)

无需操作。工单、队列、看板与会话认领只调整了源码位置，命令、接口与落盘格式不变。
## v0.3.0, AIHub 连接代码归入 hub 包 (polyforge#562, rc.5)

无需操作。连接、管理和待写队列的代码移入同一包，命令、配置文件、数据目录和通信格式均不变。若步骤开始后才确定执行它的 harness，主机会提前发送心跳更新 `pf fleet live`，不再等到下次定时心跳。
## v0.3.0, 身份模块归包 (polyforge#562, rc.5)

无需操作。主机登录、设备配对、来源判断和派发令牌的代码移到 `packages/identity`，接口和存储格式不变。
## v0.3.0, 文件与消息模块归包 (polyforge#562, rc.5)

无需操作。文件浏览、预览、工作空间终端和消息处理只调整了源码位置，命令、数据格式和配置不变。
## v0.3.0, 主机代码按领域归档 (polyforge#562, rc.5)

无需操作。主机检查、反馈、hostop 和 station 打包工具只调整了源码位置，安装布局、命令与配置不变。
## v0.3.0, 会话代码归入独立包 (polyforge#562, rc.5)

无需操作。会话适配器和步骤驱动只调整了源码位置，主机上的会话记录、配置与扩展加载位置不变。
## v0.3.0, 设置与工作空间代码分包 (polyforge#562, rc.5)

无需操作。设置、工作空间和步骤覆盖的代码移入独立包，配置路径和读写格式不变。
## v0.3.0, 执行模块归入独立工作区 (polyforge#562, rc.5)

无需操作。执行相关代码和测试移入 `packages/execution`，现有车道加载、步骤执行和胶囊格式不变。
## v0.3.0, 应用源码目录调整 (polyforge#562, rc.5)

无需操作。站点、命令行和桌面应用的源码分别移到 `apps/station`、`apps/pf` 和 `apps/desktop`，不改变已安装主机的目录、配置、命令或页面操作。
## v0.3.0, 场景中的车道管理与信箱答复 (polyforge#562, rc.5)

无需操作。这些接口和执行工具仅在场景装配中启用，现有主机入口、页面与配置不变。
## v0.3.0, 统一主机入口权限表 (polyforge#562, rc.5)

无需操作。主机页面和本机套接字使用同一份操作契约，现有访问方式和线上字段不变。场景测试的执行工具不在生产入口开放。
## v0.3.0, 命令行与主机共用领域操作 (polyforge#562, rc.5)

无需操作。此次调整仅改变 `pf` 内部的参数解析、显示与调用分工，命令、输出、退出码和主机调用方式不变。
## v0.3.0, 健康检查与工单命令的内部实现 (polyforge#562, rc.5)

无需操作。健康检查、工单列表、消息与记忆的内部处理改用原生类型，命令、检查项、输出和已有记录的格式不变。
## v0.3.0, 执行服务的输入与持久化 (polyforge#562, rc.5)

无需操作。仓库操作、分析队列和步骤请求改用原生类型，已有命令、记录格式及工作区设置不变。
## v0.3.0, 工作区与会话服务内部实现 (polyforge#562, rc.5)

无需操作。工作区布局、AIHub 请求、工单与记忆校验、会话记录读取改用原生类型，不改变命令、协议或已有文件的约定。
## v0.3.0, 基础包的文件写入与协议编码 (polyforge#562, rc.5)

无需操作。基础包改用 Node 文件接口与原生类型，原子替换、写锁、配置诊断和命令行 JSON 的约定不变。
## v0.3.0, 增加模块边界检查 (polyforge#562, rc.5)

无需操作。检查与搬迁工具只在开发仓库中使用，不改变主机运行方式或数据。
## v0.3.0, 修正分析与步骤中的工单引用 (polyforge#562, rc.5)

无需操作。分析和步骤读取 `项目#序号` 或已转义的工单引用时，Hub 客户端只转义一次；分析写回和评论也会送到完整的工单地址。配置和存储格式不变。
## v0.3.0, AIHub 网页控制台退场 (polyforge#562, rc.5)

请改用客户端的 AIHub 页面查看项目。服务器不再提供 `/web/`，原来的浏览器书签不再可用。此次移除不改变 AIHub 数据和 API，无需迁移数据。
## v0.3.0, 主机事件续传 (polyforge#562, rc.5)

无需操作。主机只在内存保留近期事件；断线太久或主机重启后，订阅方从领域快照重新读取，不需迁移事件数据。
## v0.3.0, 按行为命名门禁测试 (polyforge#562, rc.5)

主机无需操作。开发门禁按行为选择改名后的测试，网络与离线分组、文档快检和排除范围不变。
## v0.3.0, 门禁按包复用并分片跑浏览器测试 (polyforge#562, rc.5)

主机无需操作。变化只在开发门禁：包单测按依赖闭包复用，浏览器测试按领域分片；真模型场景回放降为手动参考，不进任何门禁轮，红灯不拦发版。
## v0.3.0, 主机健康检查清单 (polyforge#562, rc.5)

无需操作。`pf doctor` 和设置中的健康检查共用一份检查清单；检查顺序、结果含义、主机操作的就绪条件及更新频道选择不变。
## v0.3.0, 拆出共享基础库 (polyforge#562, rc.5)

无需操作。共享的文件、进程、解析和错误处理代码移入 `packages/kernel`，仍随主机包交付，命令和配置格式不变。
## v0.3.0, 代理信箱 (polyforge#562, rc.5)

无需操作。代理信箱由工作站按需创建，不导入旧待答文件，也不改变团队会话的历史记录。
## v0.3.0, 主机入口可达性契约测试 (polyforge#562, rc.5)

无需操作。本项只增加开发时的本地测试，不改变主机入口、登录方式或配置。
## v0.3.0, 在设置中管理 AIHub (polyforge#562, rc.5)

界面拆分无需单独操作。连接主机后，在「设置 → AIHub」选中连接：详情中可设主主机，在「项目」中添加成员、改角色或移除成员，在「用户 → API 密钥」中查看标识并确认吊销。列表不显示密钥正文。主机配置仍需按新格式重新登记。
## v0.3.0, 共享测试夹具变化时重跑相关检查 (polyforge#562, rc.5)

主机无需操作。开发门禁按测试与类型检查实际导入的共享夹具判断能否复用结果。
## v0.3.0, 新主机从空配置开始，登记原工作空间 (polyforge#562, rc.5)

切换到 0.3.0-rc.5 时，请在新主机上从空配置开始。产品和主机安装工具不会转换旧配置或导入旧执行状态。先在原主机收尾在跑的工单，保留原目录，不要让两台主机同时操作它。

1. 请 AI 按新格式整理一份 `config.toml` 草稿。逐项核对 AIHub 连接、工作空间路径、项目映射、管家与步骤设置。develop 和 epic 的 `verification` 改为 `verify`；没有对应新步骤的覆盖逐项确认，不要照搬。由主机所有者在本地补齐凭据，不把凭据写进对话或日志。
2. 把核对好的文件放在新主机的 `~/.config/polyforge/config.toml`，权限设为 `0600`。将旧主机数据目录作为工作空间登记，可用 `/workspace` 软链接指向原目录。不要把它当新站点的状态目录。到设置页核对映射并重配其余设置，运行 `pf doctor`。
3. `station.env`、独立设置小文件、仓库的 `.polyforge/*.conf` 和 `envs/` 保持独立。自定义车道按格式 1 编写 `LANE.md` 与步骤说明，在工作空间中校验后再提交新工单。安装的车道是本地副本，重新安装前先另存自己的修改。
4. 检查本机自动化：主机状态用 `pf --json watch --host`，查看某票参数及来源用 `pf override <工单>`，检查工作流用 `pf workflows validate <目录>`。连接、成员、密钥、主主机与工作空间在设置页管理。项目的步骤策略首次认领时冻结，回复不会让已认领工单改用新默认值。
## v0.3.0, 单人项目的跨机信箱 (polyforge#565, rc.5)

先升级 AIHub，再升级各主机的 Bundle。项目只有一名人类成员时，代理信箱可在首次跨机投递时自动建群，无需添加其他用户。普通群仍须至少再有一名成员。
