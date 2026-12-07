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
  machine-signed create; the station stamps it (a page or `pf file create`
  is `human`, a step's filing `ai`; a step whose `hub.attrs` lists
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
-- deploy/sql/v0.3.2/upgrade.sql — the work-item main states
-- (polyforge#346 STATE-MODEL).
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
