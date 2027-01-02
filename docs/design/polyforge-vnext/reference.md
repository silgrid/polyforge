# Polyforge reference — services and protocols

This design reference includes historical implementation notes. Use the
[command reference](../../reference/commands.md), [configuration schema](../../reference/config.md)
and [lane format](../../reference/workflow-contract.md) for current instructions.

> What exists in this tree, derived from the code; every claim names its source file.
> **The code is the authority**; where this file and the code disagree, fix this file. Decisions and
> their rationale live in [v2-converge.md](v2-converge.md) (decision authority); the
> parent/child/bundle contract in [wi-kind-contract.md](wi-kind-contract.md); bundle authoring in
> [01-workflow-skills.md](01-workflow-skills.md); memory in [06-memory-search.md](06-memory-search.md);
> capsule base migration in [08-capsule-base-migration.md](08-capsule-base-migration.md). The v0/v1
> design set is in [archive/](archive/) — history only, do not build from it.
> Anchors use `<!-- §N -->`; `tools/check-xrefs.py` (run by `make check`) resolves every backticked
> name.md#§N reference.

## 1. System overview <!-- §1 -->

AIHub is the shared data plane. A host's service manager runs one station;
`apps/pf` reaches its services over the station socket. The station owns
sessions, execution and the connections to AIHub. See [architecture](../../architecture.md).

Trust model: team-internal; harnesses are logged in by a human; the daemon never manages credentials;
no heavy isolation (#135 frozen). Guards exist against **accidents** (wrong push target, skipped human
gate, unreviewed release, agent driving the daemon) — `v2-converge.md#§0`.

### 1.1 Glossary <!-- §1.1 -->

- **WI** — work item (aihub row). Slug `<project>#<seq>`; `seq` is unique per project.
- **bundle** — a workflow lane, `LANE.md` with referenced briefs. `bundle_name` marks an execution ticket (`wi-kind-contract.md#§1`).
- **session** — the claim lock: a daemon-minted secret whose hash aihub stores (§3). Not a chat.
- **chat** — `PF_CHAT_ID`, a notification label for an interactive harness session; never a credential (`v2-converge.md#§4`). Retired: see §6.1.
- **capsule** — the per-WI directory + git chain (§8). **task repo** — a project repo cloned under `repos/<name>/`.
- **spawn / spawn_n** — one step process dispatch and its per-WI monotonic counter.
- **step agent** — the harness process running one step. **operator** — the human.

## 2. Work items <!-- §2 -->

### 2.1 Statuses and transitions <!-- §2.1 -->

Statuses (`internal/common/api/types.go`): `draft needs_owner ready running paused parked wrapping done
canceled failed` (single-l `canceled`; polyforge#346). In preparation: `draft needs_owner ready`; held by a
session: `running paused wrapping`; terminal: `done canceled failed` (`core/wistatus.go` `isTerminal`). The
one table of legal moves, each owned by exactly one door, is `conformance/tables/wi-status.json`;
`core/wistatus.go` `transitions` holds the same pairs (`wistatus_test.go` keeps the two equal) and
`legalTransition` refuses any other pair `CORE-409 ILLEGAL_TRANSITION`, naming both statuses and the
door. A plain PATCH never sets status (`patchableFields`); its `transition` field is the preparation
door inside the content write's transaction. Every transition is one guarded UPDATE in one transaction.
`waiting_on` is `owner` in `needs_owner` and `parked` and cleared on leaving them (a `dependency:` wait
the owner set stays).
PATCH records the authenticated caller as the `wi_content_updated` event's actor (
the payload stays empty and historical events are not backfilled).

**Deactivated projects (polyforge#30).** A project in the `deactivated`
state is READ-ONLY on the server: every write door above (create, patch,
comment, thread, claim/attach, session-end, cancel, wrap, force-end,
resume-parked, transition, dependency add/remove, the machine face's attrs write) —
plus `POST /memories`, `/memories/{id}/redact` and `/memories/{id}/thread` — answers `CORE-403
PROJECT_DEACTIVATED` naming the project, BEFORE any state changes; the
reads (list, detail, events, the memory faces, the ready queue) keep
answering under the existing permissions. The project's own management
(PATCH members/repos/description, api keys, soft delete) keeps its
gates: deactivation stops the WORK, not the administration. The state's
doors are the project lifecycle routes below; deactivation and soft delete both refuse
while any work item that is not terminal remains (409 `NON_TERMINAL_WORK_ITEMS`), so no
in-flight work is ever canceled — a deactivated or soft-deleted project holds terminal
work items only, and restoring it makes every door work again at once. Soft deletion
sets `status='deactivated'` together with `deleted_at` (`deploy/sql/v0.3.26`), hides the
project from lists, dashboard, search, machine live IDs and background sync/cleanup without
removing any rows or bare git repos, invalidates project-scoped keys until restored, and
requires an admin to list (`GET /projects?deleted=1`) or restore it.

| Transition | Door (route → function) | Guard / effect |
|---|---|---|
| — → draft (— → ready) | `POST /work-items` → `WIManager.CreateIdempotent` | writer on the project; files `draft`; `status: ready` only with `source` `butler` (`CORE-400 READY_NEEDS_BUTLER`) and a bundle (`READY_NEEDS_BUNDLE`); `source` (`human`, `ai`, `butler`; a new `schedule:<name>` is refused, older rows keep theirs) is read from the body only on a machine-signed create (the station stamps it), else `human`; `relations: [{kind, from}]` are written in the create's transaction (a bad one creates nothing); `repo_inventory` frozen at create (names only, must be project repos — `core/inventory.go`); `attrs`: a top-level key that carries a dot is `CORE-400` (the nested path it names is the one accepted shape — the CLI nests dotted `--attr` paths, `detail` shows the object); `exclusive: true` (needs `bundle_name`, else `CORE-400`) refuses the create `CORE-409 OPEN_ON_BUNDLE`, naming the open work item and its status, while another work item of the same project on the same bundle is not done/failed/canceled — checked inside the create transaction, so racing creators never both commit (the integration lane's one open batch per project) |
| draft ⇄ needs_owner ⇄ ready | `POST …/transition` `{from, to, note, approve}` → `Transition` (or a PATCH's `transition` field) | writer on the project; leaving `needs_owner` the work item's reporter, a project maintainer or an admin; `approve: true` (a maintainer's approval) a project maintainer or an admin (`AUTH-403` else; `conformance/tables/wi-roles.json`); compare-and-set on `from` (`CORE-409 STATUS_CHANGED`); event `status_changed` `{from, to, note, basis, approved}` — `basis` what the caller's right rested on (`admin`, `maintainer`, `reporter`, `writer`) |
| ready → running | `POST …/claim` → `core/session.go` `Claim` | §3.2; `ready` only, a bundle bound, the claim's `machine_id` is the executor's primary machine (`core/claimhold.go` `executorHold`: the executor is the assignee, else the `attrs.claim_for` user, else the reporter; the primary machine is `users.primary_machine_id`, the first machine the user registered until `PUT /machines/{id}/primary` names another; a user with none holds nothing), no project-wide hold (`core/claimhold.go`: a component taken by a running, wrapping or paused work item; a ready or in-flight foundational one sharing a component with a non-foundational one that it does not wait on; the project's running and wrapping work items at its `max_running`) — else `CORE-409 CLAIM_HELD`; clears `attrs.claim_for` |
| running → paused | `POST …/session-end` `status=paused` → `Pause` | must be running (`ILLEGAL_TRANSITION`; a `wrapping` one cannot be paused); session kept; `clean_pause` set atomically; event `session_paused` |
| paused → running | `POST …/session-attach` → `Attach` | hash mismatch → `CORE-403 STALE_SESSION`; not paused or `clean_pause=true` → `CORE-409 NOT_ATTACHABLE`; event `session_attached`; operator unpause = PATCH `clean_pause:false` |
| running/paused → wrapping → done; running/paused/wrapping → parked/failed; running → draft | `POST …/session-end` → `End` | hash-fenced; `wrapping` keeps the session (a repeat is the same verdict; event `session_wrapping`; from `paused` only when the pause was the daemon's — an operator pause, `clean_pause=1`, is `ILLEGAL_TRANSITION`); `done` only from `wrapping`; `done`/`failed`/`parked`/`draft` clear the whole session row and `current_step`; done/failed set `closed_at`; parked sets `waiting_on='owner'` and, with `head_sha`, `attrs.parked_seal` (§3.5); `draft` clears the seal; done with `attrs` merges them key by key into the work item's attrs (the develop lane's `integration` hand-off; any other verdict with `attrs`, or a reserved key, is `CORE-400`); event `session_ended` (naming the merged keys under `attrs`) |
| running/paused/wrapping → ready | `POST …/force-end-session` `{reason, holder_offline?: {expect_machine, session_fingerprint}}` → `ForceEndGuarded` | admin or project maintainer; a project writer only as the holding machine's current operator (`machines.operator_id` of `session_machine`, a host ending its own session), or with `holder_offline` (a host returning a silent holder's work item); a viewer or other writer → `AUTH-403`. `holder_offline`, from any caller, is checked in the force-end's transaction: the session or machine is another → `CORE-409 SESSION_CHANGED`; the machine's `last_heartbeat_at` is younger than the machines staleness threshold (`--stale-after`, default 5 min) or missing → `CORE-409 HOLDER_NOT_OFFLINE`. Reason required; terminal → `CORE-410`, no session → `CORE-409 NOT_HELD`; clears session, seal and `current_step`; event `session_superseded` (old fingerprint, `basis` `admin`/`maintainer`/`holder_operator`/`holder_offline`, and with `holder_offline` the `evidence` `{machine_id, last_heartbeat_at, floor_seconds}`). A step agent cannot reach it (no AIHub key). CLI: `pf ops end-session <wi> --reason …` |
| parked → ready / parked → draft | `POST …/resume-parked` `{to, accept_lost_work?, note?}` → `ResumeParked` | reporter/maintainer/admin, or the holder machine's current operator as a project writer or maintainer (below); terminal → `CORE-410`; status parked (`NOT_PARKED`) ∧ no session (`SESSION_HELD`); `to` required, `ready` or `draft` (`CORE-400`); `ready` keeps `attrs.parked_seal` for another round, `draft` clears it (the branch stays); `note` over 500 characters → `CORE-400`; event `wi_resumed` (`{from, to, seal_cleared, note}`, plus `basis: holder_operator` and the holder `machine_id` when holding the machine is the caller's sole basis); `accept_lost_work:true` also clears the seal in the same transaction with event `parked_seal_abandoned` `{head_sha, machine_id}` (§3.5). CLI: `pf resume <wi> [--accept-lost-work] [--replan]` |
| draft/needs_owner/ready/paused/parked → canceled | `POST …/cancel` → `Cancel` | reporter/maintainer/admin; on a **parked** work item only, also the holder machine's current operator as a project writer or maintainer (below); running or wrapping → `CORE-409 ILLEGAL_TRANSITION` (pause or force-end first); terminal → `CORE-410`; event `work_item_canceled` (`{reason, question_id}` when given, plus `basis: holder_operator` and the holder `machine_id` when holding the machine is the caller's sole basis) |
| draft/needs_owner/ready → done (no bundle); parked → done | `POST …/wrap` `{note?}` → `Wrap` (an unknown field such as the retired `fail` is `CORE-400`) | reporter/maintainer/admin; terminal → `CORE-410 TERMINAL_STATE`; session held → `CORE-409`; bundle bound and not parked → `CORE-409` (the daemon wraps execution tickets); a child not terminal → `CORE-409 OPEN_CHILDREN`; sets `closed_at`; event `work_item_closed` `{status, note?}`. CLI: `pf wrap <wi> [--note …]` when the daemon is unreachable or has no local job for it |

The parked WI has three exits: `pf resume` (another round = resume-parked to `ready` + a fresh claim),
`pf resume --replan` (resume-parked to `draft`, a new direction) and `pf cancel` (abandon) —
`v2-converge.md#§6`. Both exits also admit the **holder operator**:
the current `machines.operator_id` of the machine named by the work item's latest
`session_claimed`/`session_attached` event (`WIManager.HolderMachine`), when that user is a project
writer or maintainer now. No liveness test applies — a parked work item has no session, an offline
machine's operator keeps the right, and a handover of the machine row moves it; a later claim or
attach moves the holder; a latest event with no machine, or a machine row with no operator, means no
holder. The holder basis never widens cancel on a work item in preparation, running or paused (the reserved
`cancel` answer's probe of a running work item keeps the reporter/maintainer/admin gate), paused
resume (a writer-level PATCH `clean_pause:false`) or `wrap`. A refused member on a parked work item
with a holder gets `AUTH-403` naming the holding machine's id and that its operator may resume or
cancel — never the operator's user id; with no holder the existing wording stands. "Resume is a human
verb" is a code convention, not a hub check: only the `pf resume` CLI calls the resume-parked door
and the daemon never does; the hub cannot and does not tell a human operator from that operator's
own daemon. `end_pending`, `recovering`, `sealing`, `claiming` are
**daemon-local job states** (`internal/polyforge/runtime/state.go`), not hub statuses.

### 2.2 Dependencies, parents, ready queue <!-- §2.2 -->

- Edge kinds `blocks` (default), `supersedes`, `related`, `fixes`, `follows_up` (`core/workitem.go` `AddDependency`, or a create's `relations`); same project only; no self-edge; a `blocks` blocker must be an execution ticket (`CORE-400 BLOCKER_NOT_EXECUTABLE`); `blocks` and `supersedes` edges refuse cycles (`CORE-409 DEPENDENCY_CYCLE`); `fixes` and `follows_up` take any status on the other side and hold nothing back. Only a **done** blocker releases a `blocks` edge (`core/owner.go`, #161).
- Parent/child and bundle binding rules: `wi-kind-contract.md#§2` (one nesting level `PARENT_DEPTH`, bundle frozen at first claim; polyforge#77: any ticket may be a parent, and a bundle-bound parent waits for its children not yet done — the claim gate, the ready queue and `waiting_for` (entries with `via: "child"`) read one relation, `waitEdgesSQL` in `core/owner.go`, `blocks` edges ∪ those children, and `DEPENDENCY_CYCLE` walks it too; a child is detached by clearing `parent_id`; a claimed child freezes the parent's bundle, `PARENT_BUNDLE_FROZEN`).
- Ready queue `GET /projects/{p}/ready-queue` (`core/queue.go`): `{project, items, running, paused}`; `items` = the project is active (a deactivated project contributes NOTHING — polyforge#30's auto-claim source; the claim door answers `PROJECT_DEACTIVATED` in any case) ∧ `ready` ∧ `waiting_on` empty ∧ no unfinished `blocks` edge or child not yet done of a bound parent ∧ has a bundle ∧ inventory repos still exist; ordered by the ready order (polyforge#352, `conformance/tables/ready-order.json`, which the claiming host holds to too): the most waited-on first — the unfinished work items waiting on it through `blocks` edges, directly or not, each once — then priority (`urgent high normal low`), then `created_at`; `running` and `paused` stay priority then `created_at`. No `parked` segment; `running` holds the running and wrapping rows. `?view=items` (polyforge#295, the auto-pull's poll) answers `{project, view: "items", items}`: the same executable segment, read without the running and paused rows, each row without `content` and `attrs` (both `null`) and with the summary rows' `content_facts`, plus `waited_by` (that count), `required_capabilities` (the attrs key of that name: the capability ids a claiming host must have; a value that is not a list of strings answers `["(malformed)"]`, which no host has), `claim_for` (the user `attrs.claim_for` names, omitted when unset), `components` (the analysis facts' list, `null` when never written or not a list of strings), `foundational` (`false` unless written `true`) and `held_by` (why a claim of it would be refused `CLAIM_HELD` now, `core/claimhold.go`; omitted when nothing holds it; with `&machine=<id>` — the items view only, else `CORE-400` — also when that machine is not the row's executor's primary machine, the auto-pull asking for its own); another `view` value is `CORE-400`. A host reads its executable rows' facts from `content_facts` when the answer echoes the view, else (an older AIHub ignores the parameter and answers the three segments) from each row's content.

### 2.3 attrs: no execution state <!-- §2.3 -->

`attrs` is a free JSON object written at create; aihub never stores workflow execution state in it.
Execution state lives only in the capsule's `execution.json` (§7.3). Three top-level keys are
reserved, refused on a create (`CORE-400 EXECUTION_STATE_REJECTED`, `core/workitem.go` `checkAttrs`)
and on a plain attrs write: `parked_seal` — aihub itself writes it when a daemon's session-end reports
`parked` with a head (§3.5), through a direct update; `current_step` `{step, since, machine, last?}` — written
only by the holding daemon through the signed attrs write (aihub checks `session_machine` is the
signing machine and `last`, how the step before ended, is `{step, outcome, ended_at}` with outcome
`done`/`fixup`/`fail`/`rewind`; the write does not move `updated_at`; its `attrs_written` event
carries the value, so the events replay the step history) and cleared when the session ends or is
force-ended; `claim_for` `{user, reason: "fixes:<id>"}` — written only for a step whose lane lists it
in that step's `hub.attrs`, through the station, on a work item in preparation, checked (an existing user, the reason's shape) and
cleared by the claim. Two more top-level keys, `components` and
`foundational` (the analysis facts, `core/analysisfacts.go`), are written only through
`PUT …/analysis-facts` by the machine holding the work item's live analysis lease; a create, an attrs
write (a step's included) or a done session end carrying either is `CORE-400 ANALYSIS_FACTS_RESERVED`.
A top-level attrs key that carries a dot is refused the same way — plain `CORE-400`,
whose `detail` spells the nested path it names: every reader (`GET /work-items`'s
`json_extract`, the attrs write's `if`) walks dot paths, and the CLI writes a dotted
`--attr` key as the nested path it names, so a flat dotted key would be a value no
query reaches (polyforge#174; deploy/sql/v0.2.4 moves the old flat `split.origin`/
`split.unit` rows of the pre-fix creates).

### 2.4 landing_lock: the read-only queue projection <!-- §2.4 -->

A work item's read (`GET /work-items`, `GET /work-items/{id}` and the ready
queue) may carry one optional `landing_lock` object (polyforge#245 epic
3/3, Q11): `{state, observed_at, as_of, age_ms?, keys:[{repo, branch,
position, since}]}`. `state` is `waiting`, `none`, `stale` or
`unavailable`; `position` is the 1-based rank of this ticket among the live
waiters of that key (the holder is not a position; an expired waiter is
not counted); `since` is the server's first-seen stamp. It is derived from
the lease tables on every read, never a second authority, and the read
never cleans, grants or writes. It carries only the caller's own ticket:
the holder, its token, a machine id, a request id or another ticket never
appear. A cached projection older than the 15 s window is `stale`; no
readable evidence is `unavailable`; an old reader that predates the field
ignores it. `pf queue` and `pf watch` consume the same
shape (`等待合入锁` with the `position`).

## 3. Sessions and fencing <!-- §3 -->

### 3.1 Secret, hash, fingerprint <!-- §3.1 -->

- **secret** `session_id`: 32 random bytes hex, minted by the daemon (`runtime/runtime.go`), journaled before the claim call (§3.5). Lives only in the daemon's data dir — the claiming journal (`claiming.json`) and the job record (`runtime-state.json`) — and in a one-shot `GIT_ASKPASS` file; never in the capsule, argv or step env.
- aihub stores only `session_hash = hex(sha256(secret))`; public **fingerprint** = first 16 hex chars (`api.SessionHashHex`, `api.SessionFingerprint` in `internal/common/api/types.go`). WI reads expose `session_fingerprint`, `session_machine`, `session_started_at`, `clean_pause`.

### 3.2 Claim <!-- §3.2 -->

`POST /api/v1/work-items/{id}/claim` body `{work_item_id, session_id, machine_id}`
(`api.SessionClaimRequest`); caller needs writer/maintainer membership or admin (key scope alone does
not authorize). A caller without access — a non-member, or a key scoped to another project — gets the
same missing-work-item `CORE-404` an unknown reference gets, before any body decoding;
a member below writer keeps `AUTH-403`. The submitted `machine_id` resolves inside the claim transaction:
a machines row owned by the caller records its id; a row owned by another operator is
refused `AUTH-403` with nothing written (admins follow the same rule); a machine whose row is absent or
operator-less is recorded by the name it gives, so its first heartbeat makes it the holder — until then a
progress/artifact query for that run gets the `CORE-410` missing-holder answer. One
transaction (`core/session.go` `Claim`), checked in order: not terminal (`CORE-410 TERMINAL_STATE`),
no session (`CORE-409 ALREADY_HELD`), `ready` (`NOT_CLAIMABLE`), no
unfinished blocker (`DEPENDENCY_BLOCKED`), bundle present (`NOT_CLAIMABLE`); then
`UPDATE … WHERE status='ready' AND session_hash IS NULL` (0 rows → `CORE-409 RACE_LOST`); a declared inventory repo that left the project → `CORE-409 INVENTORY_REPO_GONE`. Response `{claim, work_item}`
(`api.SessionClaimResponse`; `claim.repos` = the inventory-filtered project repos; `sealed_head` /
`sealed_machine` from the parked seal). Idempotency is keyed on the session secret (an `idempotency_key` an older
daemon sends is ignored): a repeat by the session that holds the WI answers the same claim, re-read from the row, with no
write; a secret whose `session_claimed` event exists but that no longer holds the WI (force-ended,
superseded, ended) → `CORE-403 STALE_SESSION` before any gate, so it never claims again.

### 3.3 Verify, attach, end <!-- §3.3 -->

Access gates: `session-verify` requires project read (any membership or admin);
`session-attach` and `session-end` require writer or above, like claim. A caller without access gets the
same missing-work-item `CORE-404` an unknown reference gets — a leaked live session secret does not lift
the membership gate — and the refusal precedes any body decoding or state change. A member below writer
keeps the route's `AUTH-403`.

- `session-verify` `{session_id}` → `{work_item_id, matches, status, current_fingerprint, clean_pause}`; compare-only, no state change. Used at restart, by the claiming-journal replay, and by the M4 revalidation (§3.5).
- `session-attach` `{work_item_id, session_id, machine_id}` → same shape as claim; same-session resume of a paused WI (restart reconciliation, `pf resume` of a paused WI via daemon `POST /jobs/{wi}/resume-paused`, `v2-converge.md#§7`). The submitted `machine_id` resolves under the same ownership rule as claim: caller-owned records, another operator's row is `AUTH-403` with nothing written, absent or operator-less records the name given; an absent `machine_id` keeps the recorded machine.
- `session-end` `{session_id, status: wrapping|done|failed|parked|paused|draft, note, clean_pause, head_sha, attrs}` (`api.SessionEndRequest`; `attrs` on done only; an old word — `wrapped`, `blocked` — is `CORE-400`). Hash mismatch (or a lost race on the guarded UPDATE) → `CORE-403 STALE_SESSION`.

**De-membered holder (accepted mid-run behavior)**: when the operator of a running work item loses project
membership, its daemon's verify and end answer the missing-work-item `CORE-404`; the hub leaves the work
item running — no implicit termination, reassignment or repair — with its session and events unchanged.
The accepted recovery is a maintainer/admin `force-end-session`, which returns the WI to `ready` under the
existing behavior (the daemon-side reaction is §3.5's ordinary 404 handling).

### 3.4 Git push auth <!-- §3.4 -->

`/git/<wi>.git` (`internal/aihub/git/proxy.go`, `core/owner.go` `CheckSessionCredential`): Basic user
must be the WI id, password the live session secret. No session → `GIT-401 NO_SESSION`; mismatch →
`GIT-401 BAD_CREDENTIAL` (message names the current holder fingerprint); status ≠ running →
`GIT-403 PAUSED` (checked on every smart-HTTP request, so fetch/clone are refused too). Fencing covers the
aihub proxy only — pushes a step makes to an external origin are not fenced.

### 3.5 Daemon-side session state <!-- §3.5 -->

- **Claiming journal** `<data-dir>/claiming.json` (`runtime/claiming.go`): `{work_item_id, session_id, models}`, keyed by the canonical work-item id, written durably **before** the claim call (write failure refuses the claim); cleared when the start settles (RUNNING record persisted), when the hub refuses the claim, or when a post-claim failure is compensated with `SessionEnd(parked)` (a compensation that does not land keeps the session in an `end_pending` record). A lost claim answer keeps the entry. Replay (a later Start, or Restart through a CLAIMING placeholder): verify transport error → keep; no match → drop; a record already carrying the session → drop; else re-claim with the same session secret. The clone and materialize of an adopted replay run after Restart returns, on the work item's actor (a shutdown defers it, entry kept). Like every claim, a replay quarantines whatever scene sits at the capsule path (`<name>.quarantined.<ts>`, bytes kept) and clones afresh — no scene is reused. Corrupt file → quarantined `claiming.json.corrupt.<ts>`.
- **Job record** `<data-dir>/runtime-state.json` (`runtime/state.go`): secret, fingerprint, job state, capsule/git dirs, remote, `spawn_n`, recovery-failure count, per-step candidate snapshot.
- **M4 revalidation**: the monitor re-verifies every running job's session (default every 30s, `--revalidate-every`, `observe/session.go`; a boundary push the git face refuses for its credential re-checks at once, and a recovery push refused that way stops the work item once a verify confirms the mismatch); `matches=false` → kill tree, quarantine the capsule (`<name>.quarantined.<ts>`), drop the record, event `session_superseded`; no hub transition. A retained **paused** record has no monitor; the runtime revalidates it at the same cadence (`runtime/restart.go` `revalidatePaused`, one check per record on its actor; polyforge#217): `matches=false` settles it as the restart would (a canceled/done/failed/parked/in-preparation work item → record dropped; another holder → released), so a `pf cancel` (direct to aihub, from any machine) or a hub-side session end of a paused work item frees the holder's record within ~30s, without a restart; a match changes nothing (the operator pause stands; a cleared `clean_pause` still waits for `pf resume` on the holder or its next start); a `CORE-404` releases the record (`work_item_gone`, no hub transition; polyforge#305 — the same tick also checks the idle `end_pending` and `sealing` records, where a close the hub refused parks); any other verify error waits for the next tick.
- **end_pending** (`runtime/runtime.go` `pendingClose`, `restart.go` `closeBlocked`; retried by the work item's actor, `actor.go` `retry`): a failed `SessionEnd(parked)` is retried (pushing the local chain first) with the actor's growing backoff until aihub accepts it, verify shows the session is no longer held, or the retry chain reaches its bound (`EndRetryWindow`, 24h from the chain's first retry; then a `retry_exhausted` event leaves the record `end_pending` for a human, a close door answers that the chain is exhausted, and a daemon start reconciles it afresh). A typed 4xx refusal is parked on the spot (`close_refused`) and never retried. A permanently rejected chain push is recorded on the job record (`end_push_gave_up`) and the retry, restarts included, closes without it.
- **Run ownership:** the guard serializes mutations per ticket. Use `pf watch --host` for local activity and `pf watch <wi> --once` for an individual ticket.
- **Parked seal**: `End(parked)` with `head_sha` stores `attrs.parked_seal={head, machine}`; a claim whose clone head differs continues from the sealed head only on the sealing machine, which fetches it from a quarantined git-dir of the work item (`<git-dir>.quarantined.<ts>`, newest first, a materialized generation preferred) and moves the chain to it — the next publish pushes it — and restores the task repos (carrier head and uncommitted work, through the carrier lane into a local `pf-carrier-sealed-*` store) from the same quarantined capsule; a claim by another machine, or a sealing machine that holds the head nowhere, is refused `DAEMON-518` (`runtime.go` `verifySealedHead`; `v2-converge.md#§E`). The owner's override is `pf resume <wi> --accept-lost-work`: the resume-parked door clears the seal (event `parked_seal_abandoned` with the abandoned head and machine; actor and time on the event) and a later claim on any machine continues from the aihub chain — whatever the sealing machine never pushed is lost.
- **Single daemon per data dir**: `<data-dir>/daemon.lock` flock taken before the socket probe (`daemon/daemon.go` `acquireDataDirLock`); a live listener on the socket also refuses a second daemon.

## 4. aihub service <!-- §4 -->

### 4.1 HTTP routes <!-- §4.1 -->

Registered from `internal/aihub/server/server.go` `routes()`, which also takes agent mail's (`server/agent_mail.go` `agentMailRoutes`), dashboard's (`server/dashboard.go` `dashboardRoutes`), Slack's (`server/slack.go` `slackRoutes`), Jira's (`server/jira.go` `jiraRoutes`), shared items' (`server/shares.go` `shareRoutes`), and global workflows' (`server/registry.go` `registryRoutes`). Every `/api/v1/` answer of at least 1 KiB is gzip-compressed for a request whose `Accept-Encoding` takes gzip (`server/gzip.go`, polyforge#286; `Vary: Accept-Encoding` on each): never the `/machines/inbox` long-poll, an answer whose handler flushes, one neither JSON nor text, nor `/git/`. Auth: **key** = Bearer API
key (`s.auth`), **admin** = key of a `role=admin` user (`s.authAdmin`). Project access
(`canRead`/`canWrite`): any membership (`viewer`/`writer`/`maintainer`) reads, `writer`+ writes, a global
admin does both; a key scoped to one project is refused elsewhere (`AUTH-403` on project routes).
Work-item-addressed routes (the shared `wiGrant`): a caller without access — a non-member
with no retained reporter right, or a key scoped to another project — gets the same missing-work-item
`CORE-404` an unknown reference gets, before any body decoding or state change; a member whose role is
too low keeps the route's `AUTH-403`. A reporter who left the project keeps cancel/wrap/resume-parked;
a parked work item's holder operator (§2.1) is admitted on cancel/resume-parked only as a current
project writer or maintainer.
A holder who loses membership mid-run sees a missing work item on verify/end while the WI stays
running until a maintainer/admin `force-end-session` — the accepted recovery. Two routes take no key,
`/jira/callback` and `/t/{project}/{seq}`; there is no health route. All paths under `/api/v1` except `/git/` and `/t/`.

| Method | Path | Auth / gate | Notes |
|---|---|---|---|
| POST | `/work-items` | key + project writer | create (`bundle_name`, `repo_inventory`, `parent_id`, `exclusive`, `lane_pin`, …); `exclusive: true` → `CORE-409 OPEN_ON_BUNDLE` while the project has an unfinished work item on the same bundle (§2.1 table); `lane_pin` `{source, name, hash}` (`core/lanepin.go` `checkLanePinTx`): `name` = `bundle_name`; `source` `installed` or `workspace`, with the lane's content hash (`sha256:<hex>`) and no version (any other source, a `builtin` or `public` an earlier release wrote included, `CORE-400`); a store without deploy/sql/v0.3.1 ignores it; `idempotency_key` (polyforge#352, one line ≤ 256 bytes, `wi_idempotency`): the first create with a key in the project files the work item and records the key in the same transaction — `201` and header `X-Pf-Idempotency: created`; a later one with the key writes nothing and answers the earlier work item — `200`, `X-Pf-Idempotency: replayed`; a create without a key carries no header (a client that sent a key and finds no header is talking to an AIHub that ignores keys); `open_max` (a schedule's create only — another source `CORE-400`): after the replay check and in the same transaction, a create that would file is refused `CORE-409 OPEN_LIMIT` (`extra` `{open, max}`) while the project holds `open_max` work items of the create's source that are not done, canceled or failed  |
| GET | `/work-items` | key; rows filtered by the caller's readable project set, pushed into the SQL **before** the limit (`total` = returned count, admin and non-admin alike) | `limit` (default 500, max 1000), `project`, `status`, `assignee`, `priority`, `milestone`, `bundle`, `mine` (polyforge#286 dev.31: the caller's own work items — `reported` (reporter = the key's user), `assigned` (assignee = that user), `ran` (the current session's `session_machine` is a machine that user operates; cleared when the session ends) or `any` of the three, ANDed with the other filters and the readable set; any other value `CORE-400`; the answer echoes the value applied as `mine`, absent without one — an AIHub before it ignores the parameter and echoes nothing, so a client that asked refuses rather than show the unfiltered list), and `attr=<path>:<value>` (repeatable, all must hold: the attr at the dot path — `^[a-z0-9_]+(\.[a-z0-9_]+)*$`, else `CORE-400` — is that string, read with `json_extract`; workflow contract 1); `?project=<non-member>` stays empty. Pages (polyforge#286): ordered `created_at DESC, id DESC`, the answer `{items, total, next_cursor, mine?}` with `next_cursor` always present (`""` on the last page); `after=<next_cursor>` continues strictly after that row (a keyset on fields fixed at create, so a walk without a filter but `project` lists every row that existed at its start exactly once; every other filter reads a field an update changes and is applied per page, so a filtered walk can miss a row that leaves or enters the filter mid-walk, never listing one twice; a cursor not issued by `core.encodeListCursor` is `CORE-400`) |
| GET | `/work-items/summary` | as `GET /work-items` | polyforge#286: the same page — filters, gate, order, limit, `after`, `next_cursor` — each row cut to `api.WorkItemSummary` (`id slug seq project goal status priority parent_id reporter assignee bundle_name created_at updated_at closed_at` — `reporter` and `assignee` since dev.31, `assignee` `null` when none — and `session_fingerprint`/`session_machine`/`session_started_at` (the latter two dev.31)/`landing_lock`/`waiting_on`/`waiting_for` when present; `waiting_on` is the work item's own value, absent when it waits on nothing) plus `content_facts {acceptance, analysis}` (`workflow.ContentFactsOf` of the omitted content) and `child_count` (how many work items name the row their parent, any status, a detached child not counted: one batch query per page); no content, attrs, labels, comments or repo inventory; `mine` and its echo as `GET /work-items`. A server before it reads `summary` as `{id}` (`CORE-404`). Reach: no step agent (no key; the daemon proxy refuses agents) |
| GET | `/work-items/{id}` | key + read | `include=events` (anything else `CORE-400`); a soft-deleted project's work item answers `CORE-410` (`reason: PROJECT_DELETED`) to an authorized reader and keeps the concealed `CORE-404` for an unauthorized non-member; the answer always carries two append-only lists: `comments`, the automatic records, and `thread`, what people write (`api.ThreadComment`); a work item synced to Jira also `jira` `{key, url, error}` (all empty: being filed; `error` is why it could not be filed or, with a `key`, why the last change, or after `评论：` a comment, did not go through), which no PATCH changes; lists carry neither `thread` nor `jira` |
| PATCH | `/work-items/{id}` | key + writer | `goal content labels priority milestone waiting_on clean_pause`, `assignee` (a user id or `null`) on a work item in preparation only (else `CORE-409 EXECUTION_STATE_REJECTED`; an unknown user `CORE-400`), `bundle_name` in the R2 window (a bound parent's bundle also refused `PARENT_BUNDLE_FROZEN` once a child was claimed), `parent_id` clear-only (`null` or `""`, re-parenting `IMMUTABLE`, a running child `CORE-409 CHILD_RUNNING`, event `wi_detached`), `lane_pin` in the same R2 window under the same gate (checked as at create; `null` unpins; a `bundle_name` change without one drops the old pin; a store without the registry refuses the field as unpatchable) (`patchableFields`; `attrs` only at create) Optional `lease_fence` `{kind, request_id, token}` (not a field, polyforge#246): the write lands only while that request still holds its lease on this work item — judged on the server clock inside the write's transaction (`core.LeaseManager.CheckFence`), before the `expected_updated_at` check; otherwise `CORE-409 LEASE_LOST` (`AUTH-403 LEASE_TOKEN_MISMATCH` for another token on the live request), nothing written. A step or task agent holds no key for it |
| PATCH | `/work-items/{id}/attrs` | signed machine + writer | workflow contract 1 (`core/attrs.go`): body `{key, value, if?, owner_message?}` writes the one top-level attrs key `key` (`^[a-z][a-z0-9_]{0,63}$`; the reserved `parked_seal` is `CORE-400`, so are `components` and `foundational` (`ANALYSIS_FACTS_RESERVED`, the analysis-facts route's only), `current_step` is the holding machine's only and `claim_for` is checked — §2.3) whole with the JSON `value` (`null` deletes it), on a work item of any status, terminal included. `if` maps attrs paths to JSON values, a compare-and-swap fence checked in the write's transaction (an absent path reads as `null`): any mismatch is `CORE-409` reason `ATTRS_IF_MISMATCH` and writes nothing. Every write appends `attrs_written` `{key, machine_id, value?, owner_message?}` (`value` for `current_step` only) (`owner_message` `{words, by, at}`, copied verbatim). aihub keeps no lane's rules on the record. Reach: the daemon's machine key only — a step reaches it solely as a pending `pf step hub attrs` write the daemon makes |
| POST | `/leases/{kind}/acquire`, `/leases/{kind}/renew`, `/leases/{kind}/release` | signed machine + project writer; the `landing` kind also the ticket's current session | the generic lease base (polyforge#245): acquire body `{repo, branch, request_id, work_item, nonce?}` for the `landing` kind (the server normalizes `repo` through the ticket project's trusted repositories and the `repo_aliases` table, then appends `branch`) and `{key, request_id, work_item, nonce?}` for a kind that carries its own key; renew/release carry `{key, request_id, work_item, token?, nonce?}`. Acquire is also the poll (a new request queues, an existing one polls in its own transaction). One holder per `(kind, key)` under the server's 300 s clock, FIFO waiters, 60 s waiter liveness. Refusals: `CORE-400 LEASE_BAD_REQUEST` / `LEASE_UNKNOWN_KIND` / `LEASE_REPO_INVALID`, `AUTH-403 LEASE_REPO_NOT_DECLARED` / `LEASE_REPO_AMBIGUOUS` / `LEASE_TOKEN_MISMATCH` / `LEASE_TOKEN_REQUIRED` / `LEASE_SESSION_NOT_HELD`, `CORE-404 LEASE_NOT_QUEUED`, `CORE-409 LEASE_LOST` / `LEASE_REQUEST_CONFLICT`. Signed machine routes only; a step or task agent holds no machine key The `analysis` kind (polyforge#246): a ticket's analysis round — keyed by the ticket's canonical id whatever `key` the body names, no session required (the ticket is unclaimed), 300 s, no queue: a live holder refuses every other request at once `CORE-409 LEASE_HELD` with `extra` `{reason, machine_id, request_id, expires_at}` (shown only after the write check). The `env` kind: a shared environment's lease — the body names `project` (name or id, the caller's operator must write it; an inactive project is refused) and `key` (the environment's name) instead of a work item; the server keys the lease `<project id>/<name>` and records the holder as `project:<id>`; 300 s, no queue (`LEASE_HELD` as above), never looked up (the lookup refuses it `CORE-400`: its holder releases it, or it lapses) (shown only after the write check) |
| GET | `/leases/requests/{rid}?work_item=<id>` | signed machine + project writer; the ticket's current session unless the request id names an `analysis` lease | the grant or queue position one request id holds for this machine and ticket; never the plaintext token (a recovered daemon releases by request id). The replay bucket is the machine-wide manage lane: the unsigned query decides no bucket |
| POST | `/work-items/{id}/cancel` | reporter/maintainer/admin; a parked work item also its holder operator (writer/maintainer) | §2.1 |
| POST | `/work-items/{id}/wrap` | reporter/maintainer/admin | §2.1; work items with no bundle and parked ones only |
| POST | `/work-items/{id}/claim` | writer (concealed from callers without access, §3.2) | §3.2; an optional `lane_pin` is written inside the claim's transaction only on the work item's first claim and only while it has none (checked as at create — a bad one refuses the claim) |
| POST | `/work-items/{id}/session-verify` | read + secret | §3.3 |
| POST | `/work-items/{id}/session-attach`, `/session-end` | writer + secret | §3.3 |
| POST | `/work-items/{id}/force-end-session` | admin/maintainer | §2.1 |
| POST | `/work-items/{id}/resume-parked` | reporter/maintainer/admin, or the holder operator (writer/maintainer) | §2.1 |
| POST | `/work-items/{id}/transition` | writer on the project; leaving `needs_owner`: reporter, maintainer or admin; `approve`: maintainer or admin | §2.1 (the preparation door) |
| PUT | `/work-items/{id}/analysis-facts` | signed machine + writer, holding the analysis lease | `core/analysisfacts.go`: body `{components, foundational, nonce?}` (strict; `components` a list of `"<repo>:<component>"`, no space or colon in either part, deduplicated and sorted, at most 32 distinct; `foundational` a boolean; else `CORE-400`) writes both attrs keys, refused to every other write (`CORE-400 ANALYSIS_FACTS_RESERVED`). The signing machine must hold the work item's live analysis lease, else `CORE-409 ANALYSIS_LEASE_NOT_HELD`. `updated_at` stays; event `analysis_facts_written` `{components, foundational, machine_id}`. Answers the work item. Reach: no step agent (no AIHub key, no machine key) |
| POST | `/work-items/{id}/notes` | signed machine + project writer (active project); the signing machine must hold the work item's session | `server/notes.go`, `core/notes.go`: append a run note while the work item is `running`, `paused`, or `wrapping` (else `CORE-409 NOTE_SESSION_ENDED`; another machine `AUTH-403 SESSION_NOT_HELD`); strict body `{kind, title, body?, evidence?, step?, round?, spawn?, noted_at, dedup}` (`kind` in `decision`/`question`/`notice`/`out_of_scope`/`risk`; `title` one non-empty line ≤200 B; `body`/`evidence` ≤8 KiB; `step` ≤64 B; `dedup` 1–128 B; `noted_at` RFC 3339; secret scan `CORE-422`); idempotent on `(work_item_id, dedup)` (`201` created, `200` existing); cap 200 notes per work item (`CORE-409 NOTES_FULL`). Reach: signed machine key only (a step reaches it only via `pf step note` mediated by the station) |
| POST | `/work-items/{id}/notes/{nid}/mark` | signed machine + project writer (active project); the signing machine must hold the work item's session | `server/notes.go`, `core/notes.go`: mark a run note on that work item (`state` in `handled`/`follow_up`/`dropped`, optional `reason` ≤2 KiB with secret scan, optional `only_open`: leaves a non-open note unchanged); unknown or another work item's note `CORE-404`. Reach: signed machine key only (mediated by the station for a step) |
| GET | `/work-items/{id}/notes` | key + read | `server/notes.go`, `core/notes.go`: list one work item's run notes oldest first (`{notes, tickets, next_cursor?}`, up to 500). Reach: no direct step access (no AIHub key; the station's `/aihub` proxy refuses step and task agents), but a step reads its own work item's notes via station-mediated `pf step note list` |
| GET | `/notes` | key; narrowed to the caller's readable projects (`readableProjects`) | `server/notes.go`, `core/notes.go`: list run notes across readable projects oldest first (`?project&milestone&state&after`, `state` in `open`/`handled`/`follow_up`/`dropped` else `CORE-400`, up to 500 per page with `next_cursor`); answers `{notes, tickets, next_cursor?}`. Reach: no step agent |
| GET | `/notes/{nid}` | key + read on the note's work item (unreadable concealed as `CORE-404`) | `server/notes.go`, `core/notes.go`: fetch one `api.RunNote` by id; unknown or unreadable `CORE-404`. Reach: no step agent |
| POST | `/work-items/{id}/followups` | signed machine + project writer (active project); the signing machine must hold the work item's session while wrapping | `server/followups.go`, `core/followups.go`: step-reported follow-up while the work item is `wrapping` (`CORE-409 NOT_WRAPPING` / `NOT_SESSION_MACHINE`); strict body `{title, body?, area?, severity?, note_id?, step?, recurs?, nonce?}` (`work_item` refused `CORE-400`); deduplicated per project by `FollowupFingerprint(title)` or linked to an existing project follow-up via `recurs`, cap 200 sources per work item (`CORE-429`); linking a new source work item to an existing follow-up whose claim work item is `done` reopens it to `unclaimed` (replaying the same source work item, even with `recurs`, does not reopen it); answers `{followup, created, linked}`. Reach: signed machine key only (a step reaches it only via `pf step followup` mediated by the station) |
| GET | `/followups` | key + project read | `server/followups.go`, `core/followups.go`: list one project's follow-ups (`?project` required, optional `state` in `unclaimed`/`claimed`/`dismissed`/`all`, `area`, `source` readable work item, `after`, `limit` 1..200); a claim whose work item is `canceled` or `failed` projects as `unclaimed`; answers `{followups, total, next?}`. Reach: no direct step access (no AIHub key; the station's `/aihub` proxy refuses step and task agents), but a step reads its project's follow-ups via station-mediated `pf step followup list` |
| POST | `/followups` | key + reporter of the work item, project maintainer, or admin (active project) | `server/followups.go`, `core/followups.go`: human-reported follow-up with required `work_item` in strict `FollowupAdd` body (`step` refused `CORE-400`); same deduplication, new-source reopening, and `{followup, created, linked}` answer as `POST /work-items/{id}/followups`. Reach: no step agent |
| POST | `/followups/{id}/claim` | key + project writer (active project; unreadable concealed as `CORE-404`) | `server/followups.go`, `core/followups.go`: bind an unclaimed follow-up to `{work_item}` in the same project (idempotent for the same work item; another claim `CORE-409 FOLLOWUP_CLAIMED`, dismissed `CORE-409 FOLLOWUP_DISMISSED`). Reach: no step agent |
| POST | `/followups/{id}/dismiss` | key + reporter of a reporting work item, project maintainer, or admin (active project; unreadable concealed as `CORE-404`) | `server/followups.go`, `core/followups.go`: dismiss an unclaimed follow-up with strict body `{reason}` (non-empty ≤1024 B; idempotent if already dismissed; claimed `CORE-409 FOLLOWUP_CLAIMED`). Reach: no step agent |
| PUT | `/work-items/{id}/run-summary` | signed machine + project writer; the signing machine must hold the work item's session | `server/runsummaries.go`, `core/runsummaries.go`: upsert the run summary while the work item is `running`, `paused`, or `wrapping` (`CORE-409 NOT_SESSION_MACHINE` / `CORE-409` otherwise); strict body `{summary, nonce?}` (`summary` a JSON object ≤ `RunSummaryMaxBytes` with `schema`, `written_at`, `work_item.id`, `capsule.{id,machine,session_ended_at}`, `lane.{source,name,version?,hash?}`, `outcome.status` in `done`/`parked`/`failed`); keyed by `(work_item_id, session_fingerprint, outcome)`; answers `{id, work_item_id, capsule_id, outcome, written_at, created}`. Reach: signed machine key only (no step agent) |
| GET | `/run-summaries` | key; narrowed to the caller's readable projects (`readableProjects`) or one readable `?project` | `server/runsummaries.go`, `core/runsummaries.go`: list run summaries newest `session_ended_at DESC, id DESC` (`?lane` required matching `WorkflowNameRe`, optional `project`, RFC 3339 `since`/`until`, `after` cursor, `limit` 1..200); answers `{items, next_cursor}`. Reach: no step agent |
| POST, GET | `/work-items/{id}/dependencies` | add: writer; list: read | add / list edges; an unreadable blocker is `CORE-404` |
| DELETE | `/work-items/{id}/dependencies/{blocking}/{kind}` | writer | physical delete |
| POST | `/work-items/{id}/comments` | key + writer | append one automatic record (`{body, reply_to}`): what the workflow and a ticket butler write, telling nobody; append-only — no edit and no delete route; `reply_to` must name a comment on the SAME work item, else `CORE-404` and nothing is written |
| POST | `/work-items/{id}/thread` | key + writer | write one comment (`{body, reply_to?, ai_drafted?}` → 201 `api.ThreadComment`); no edit and no delete route; `reply_to` must name a comment of the SAME thread, else `CORE-404`; blank `CORE-400`; secret-shaped `CORE-422`. In the same transaction the executor and the author replied to get a direct message (humans who can read the work item, never the writer). Leaves `updated_at` alone. Reach: a step agent cannot reach it (`/aihub/*` answers only the host's login and the butler) |
| GET | `/projects/{project}/ready-queue` | key + read | §2.2; `?view=items` (polyforge#295) answers the executable segment alone, slimmed, the view echoed; another value `CORE-400`. Reach: no step agent (no key; the station's `/aihub` proxy refuses step and task agents) |
| POST | `/machines/heartbeat` | key + machine signature; the operator's Bearer | §4.3; body adds `public_key`, `launcher`, `role`, `force`, `capability` and (polyforge#286 dev.31) the optional `live` summary; answer adds `operator_id`, `machine_face_version`, negotiated `role`, `multi_machine`, `superseded`, `superseded_by`, `interactive_refused` (#57) and `telemetry_version` (`1`: this AIHub keeps the live summary, §4.3) |
| GET | `/slack` | key | `server/slack.go`: `{connected, workspace?, online, reason?, bound}` — this AIHub's Slack workspace connection, socket online state, and whether the caller has bound a Slack account; tokens are never answered. Reach, here and in the Slack rows below: no step or task agent (no AIHub key; the station's `/aihub` proxy refuses step and task agents) |
| PUT | `/slack` | admin | `server/slack.go`: connect a Slack workspace (`{bot_token, app_token}`: verifies `bot_token` synchronously against Slack, else `CORE-400 SLACK_TOKEN`; `app_token` is not verified synchronously — an invalid app token still returns `200`, persists, and surfaces its Socket Mode failure later via `GET /slack` `reason`), persisted to `slack.json` (0600, outside snapshots); switching workspaces clears all bindings, changing bots forgets DM channel ids, and restarts the Socket Mode loop; answers `{ok:true}` |
| DELETE | `/slack` | admin | `server/slack.go`: disconnect Slack — removes `slack.json`, stops the Socket Mode loop, and clears all Slack bindings; answers `{ok:true}` |
| POST | `/slack/bind` | key | `server/slack.go`: mint a one-time 6-digit binding code (`{code}`, valid 10 minutes) for the caller to send via the Slack slash command to bind their Slack user id |
| DELETE | `/slack/bind` | key | `server/slack.go`: unbind the caller's own Slack account; answers `{ok:true}` |
| GET | `/work-items/{id}/jira` | key + read | what the work item's Jira issue holds now, read with the caller's own Jira login and GETs alone: `{key, url, status, title, body, assignee, priority, updated_at, comments: [{author, created_at, text}]}`, the last 50 comments, oldest first; `CORE-409` reason `JIRA` while there is no issue, the caller has not connected Jira or its login expired, or Jira refuses or is not reached. Reach: a step or task agent cannot reach it (`/aihub/*` answers only the host's login and the butler) |
| GET | `/jira` | key | `{connected, url?, client_id?, name?, broken?}`: this AIHub's Jira app, and the caller's own name in Jira (absent: not connected; `broken`: Atlassian answered 403 to renewing the login; any other refusal leaves it alone). The Client Secret and the logins are never answered. Reach, here and in the rows below that take a key: no step or task agent |
| PUT, DELETE | `/jira` | admin | register the app, body `{url, client_id, client_secret}` (another `client_id` breaks everybody's login; what they miss is written once they connect again); take it away with everybody's login. Issues filed stay linked |
| POST, DELETE | `/jira/link` | key | `{url}`, the address where the caller grants access, good once and for 10 minutes; drop the caller's own login |
| GET | `/jira/callback` | none: the one-time `state` of `/jira/link` | Atlassian sends the browser here; answers a page that says who was connected to whom, or why not. Reach: whoever holds a live `state` |
| GET | `/jira/projects`, `/jira/projects/{cloud}/{id}` | key | with the caller's own login: the Jira projects of every site granted when they connected; one project's issue types (`types`, no sub-tasks) and its statuses of the category Done (`done`). Errors as `/work-items/{id}/jira` |
| GET / PUT, DELETE | `/projects/{id}/jira` | key + read / maintainer or admin | the Jira project new work items go to, `{cloud_id, site_url, jira_id, jira_key, jira_name, type_id, type_name, done_id, done_name}` (`jira_id` empty: not synced; `done_id` empty: AIHub picks a status of the category Done); DELETE stops the sync |
| GET | `/t/{project}/{seq}` (not under `/api/v1`) | none | a work item's address for a browser: a page with its number and where to search for it, the same whether it exists or not. Reach: anyone who reaches the AIHub |
| GET | `/fleet/live` | key; jobs filtered by the caller's readable project set (`readableProjects`, the work-item list's) | polyforge#286 dev.31, the fleet's live view (`server/fleet.go`): the machines whose last heartbeat `live` summary the in-memory table keeps (§4.3), in id order, each `{machine_id, received_at, as_of, age_seconds, stale, jobs}`; a job (the station's row plus the work item's `project` and `slug`) is listed only when its work item is on this AIHub and readable, then narrowed by `project` (name or id), `mine` (as `GET /work-items`, `ran` = the machine that reported the job is one the caller operates; echoed as `mine`; another value `CORE-400`) and `machine` (one id). `admin_view: true` only for a global admin's unscoped key: every kept machine, idle ones too (only those with a matching job under `project`/`mine`), with `operator_id`, `slots`, `drain` and `capabilities` (the capability ids the machine's checks found, polyforge#352); every other key — a member's, a project-scoped one, an admin's scoped one — sees only the machines running a job it may read and of each nothing but its id and the summary's age. Answer `{as_of, mine?, stale_after_seconds: 120, drop_after_seconds, admin_view, machines}`. Reach: no step agent (no key; the station's `/aihub` proxy refuses step and task agents) |
| GET | `/machines` | key; an admin's lists every machine, anyone else's only the ones they operate, `count` with them; `live_wi_ids` holds the work items of projects the key can read | §4.3; rows also project `public_key`, `launcher`, `role`, `operator_id` (never `user_id`) |
| DELETE | `/machines/{id}` | admin, unscoped key | takes a lost machine off `GET /machines` (`core/admin.go` `RemoveMachine`): the row stays with `mode` `removed`, so its key, operator, role, sessions and letters are untouched, and its next heartbeat lists it again (one that reports `mode` `removed` itself is `CORE-400`). An unknown machine `CORE-404`; one that is not stale `CORE-409 MACHINE_ONLINE`; one that is the `session_machine` of a running, paused or wrapping work item `CORE-409 MACHINE_HOLDS_WORK`, `extra.held_slugs` naming each, separated by spaces; removing it twice is no error. Reach: a step agent cannot reach it (it holds no key; the station's `/aihub` proxy refuses step/task agents) |
| POST | `/machines/{id}/rekey` | admin | rebind `public_key` (no key history) |
| PUT | `/machines/{id}/primary` | key (the machine's operator) | names the caller's primary machine (`users.primary_machine_id`), the one machine that claims the work items the caller executes; answers `/me`'s body. Another operator's machine `AUTH-403`, an unknown one `CORE-404`. Reach: a step agent cannot reach it (it holds no key; the daemon proxy refuses step/task agents) |
| GET | `/machines/inbox?faces=queries,messages&wait=25s` | signed machine | the machine's one long-poll: `{queries, messages, undelivered?}`. `queries`: the queries relayed to it. `messages` (with `faces=messages`): the letters for its open sessions and the butlers of the tickets it runs, not yet reported stored, oldest first, at most 50; `undelivered`: the letters its own open agents sent that were given up, until reported told, at most 50 (a closed session's wait until it opens again). `from_start` marks a letter of the side that opened the round. A letter comes again in every answer until its receipt arrives (`POST /machines/messages/received`); one whose side has no agent to take it reaches no machine. Something new answers at once, but a machine gets at most 71 answers for letters alone in any 600 s: past that they ride the next answer a query or the idle deadline (≤25 s) brings. So the inbox lane never fills: 416 queries + 25 idle polls + 71 letters = 512 (`server/machineinbox.go`). Reach: no step agent |
| PUT | `/machines/agents` | signed machine | the agent directory's write (`core/agents.go` `ReportAgents`): body `{agents: [{id, projects, name?, auto_name?, public?, harness?, model?, last_active_at, started_at?, starter?, agent?, project?}]}` is every open session of the signing machine — one it registered before and leaves out is closed, one on another machine of the same operator moves here, one on another person's machine is refused by itself (answer `{refused: [id]}`). `projects` are names or ids, unknown ones dropped; `auto_name`, the session's first words, before them the name of the agent it was opened with, stands in for a missing `name`, to teammates too when the session is public, and is not kept when secret-shaped; a blank id or a `last_active_at` that is not RFC 3339 refuses the whole report, `CORE-400`. Optional `started_at` (RFC 3339) and `starter` (`user`, `timer` or `agent:<id>`) must be set together and insert once per `agent_id` into `agent_starts` (`deploy/sql/v0.3.24`) with optional `agent` name and resolved `project_id` (older AIHubs ignore these fields). Reach: no step agent |
| POST | `/machines/messages/received` | signed machine | body `{receipts: [{id, outcome, agent}]}`, what the machine did with its inbox letters: `stored` (`agent` = the letter's `to_agent`; delivered only while that agent still acts for its side on this machine), `agent_gone` (that session of this machine is closed in the directory; a letter it stored before and the session never read, reported with it, counts as not delivered again while the session still acts for its side; a `butler:` address is `CORE-400`) or `sender_told` (`agent` = `from_agent`, of an `undelivered` letter). A receipt overtaken by events changes nothing and is no error; a malformed one refuses them all, `CORE-400`. Answers `{ok:true}`. Reach: no step agent |
| POST | `/queries/{qid}/answer` | signed machine | only the addressed holder may answer |
| POST | `/work-items/{id}/progress-query`, `/artifact-query` | signed machine + read | the read gate conceals callers without access (the missing-work-item `CORE-404`); then resolve the fresh holder; the relay budget admits at most 416 relayed queries per holder and 320 per member per holder in any 605 s (the replay TTL plus the answer deadline), else `CORE-429` before the holder is reached; relay the answer (5 s deadline); in-memory only |
| POST | `/messages` | key; a `conversation_id` address: member only (an admin too — else `AUTH-403`, unknown `CORE-404`) | send to exactly one address — `to` (a human user: the pair's direct conversation, created by its first message) or `conversation_id` (a conversation the sender is a member of: a group's one address) — text ≤16384 bytes, optional `about_wi`/`reply_to` (same conversation) and `ai_drafted` (an AI drafted the text; read back on the message); both or neither `CORE-400`; secret scan before any write; the membership check and the insert share one transaction. `images: [{mime, data}]` (`data` base64) go with the text, which stays required: ≤4, each ≤2 MB and ≤4 MB together (`CORE-413`, `extra.reason` `IMAGE_COUNT`/`IMAGE_SIZE`/`IMAGE_TOTAL`), PNG, JPEG, GIF or WebP by their first bytes and as `mime` says (`CORE-400`, `IMAGE_TYPE`); this body alone may take 8 MB. Files first, then the rows; a refused or failed send leaves neither (`core/messaging_images.go`). Every read of a message names them, `images: [{id, mime, size, deleted?}]`, without their bytes; a letter has none. The heartbeat's `machine_face_version` 3 says an AIHub takes images |
| POST | `/messages/ack` | key | max-advance the caller's own member read cursor (member-only; an admin cannot ack for someone else); a round of agent letters keeps no read cursor, `CORE-400` |
| GET | `/messages/{id}` | key + member (an admin also of a direct conversation; a group's: members only, admins included; a letter: its round's two people only) | one message; a group's from before the caller joined it is `CORE-404`, as one that does not exist |
| GET | `/messages/{id}/images/{image}` | as `GET /messages/{id}` | one image's bytes, with its `Content-Type` and `Content-Length`; one its sender deleted is `CORE-404` with `extra.reason` `IMAGE_DELETED`, one the message has not, or whose file is missing, plain `CORE-404`. Reach: no step agent |
| DELETE | `/messages/{id}/images/{image}` | key + the message's sender, while it may read the message | deletes the image for good: the row keeps when, the file goes, the message and its text stay; anyone else, an admin included, `AUTH-403`; again is `{ok:true}` and removes the file again. Reach: no step agent |
| GET | `/conversations` | key | conversations the caller may see (its own; an admin also every direct conversation, never a group it is not in); each row carries `kind` (`direct`/`group`), `member_names` (display names for exactly that conversation's `members`) and, on a group only, `name` and `created_by`; `slack` (`on`/`off`) says whether Slack reminds the caller, absent without a bound account; `last_seq` and unread count only what the caller may see (in a group, the messages since it joined), unread only other members' messages above the caller's `read_seq`. A round of agent letters is never listed here (`GET /agent-conversations`) |
| POST | `/conversations` | key | create a group (polyforge#288): body `{name, members}` — the caller is its creator and a member; a one-line name ≤128 bytes (blank/multi-line `CORE-400`, longer `CORE-413`, secret-shaped `CORE-422`), ≥1 member besides the creator (`CORE-400`), ≤64 in all (`CORE-413`), every member an existing human user (`CORE-404`); answers the conversation row. Like every messaging route, no step agent reaches the group routes (this one, `GET` and `DELETE /conversations/{id}`, `POST /conversations/{id}/members`, `DELETE /conversations/{id}/members/{user}` and `/leave`): a step holds no aihub key, the daemon's data-plane proxy refuses agent callers and the CLI refuses `pf msg` inside a step |
| GET | `/conversations/{id}` | key + member (an admin also of a direct conversation; a group: members only, admins included; a round of agent letters: its two people only) | one conversation row (the list's shape, the caller's unread); non-member `AUTH-403`, unknown `CORE-404` |
| DELETE | `/conversations/{id}` | key + the group's creator | delete a group for good: its messages, member rows and row in one transaction, then its images' files; unknown `CORE-404`, non-member (an admin included) or another member `AUTH-403`, a direct conversation `CORE-400`; answers `{ok:true}` |
| GET | `/conversations/{id}/messages` | key + member (an admin also of a direct conversation; a group: members only, admins included; a round of agent letters: its two people only) | permanent history, a group's from the caller's joining on; `after`/`before` seq cursor, default 50/max 200. A letter's row adds `from_agent`, `from_agent_name` (absent when the reader may see none), `sender_name`, `from_start`, `delivered_at?` and `undelivered_at?` |
| POST | `/conversations/{id}/members` | key + the group's creator, still a member | body `{members}`: add human users (an existing member is skipped; ≤64 in all, `CORE-413`); a newcomer's `delivered_seq` and `read_seq` start at the group's newest seq: it sees the messages after it, not the earlier ones, with nothing unread, and one that left or was removed joins anew; non-member (an admin included) or another member `AUTH-403`, a direct conversation `CORE-400`, unknown `CORE-404`, then a member that is no human user `CORE-404`; answers the row |
| DELETE | `/conversations/{id}/members/{user}` | key + the group's creator, still a member | takes one member out, as leaving does (the messages stay); non-member (an admin included) or another member `AUTH-403`, a direct conversation `CORE-400`, unknown conversation or a user who is not in the group `CORE-404`; answers `{ok:true}` |
| POST | `/conversations/{id}/leave` | key + member (an admin included) | the caller's member row is deleted (it reads and writes the group no more; the messages stay); the creator may leave too, after which nobody adds or deletes; non-member `AUTH-403`, a direct conversation `CORE-400`, unknown `CORE-404`; answers `{ok:true}` |
| PUT | `/conversations/{id}/slack` | key + member (an admin included) | body `{on}`: the caller's own Slack reminders of a group, on for a new member; turned on again, they start with the next message; non-member `AUTH-403`, a direct conversation `CORE-400`, unknown `CORE-404`; answers `{ok:true}`. Reach: no step agent |
| GET | `/agents?project&machine&not_machine&q&wi&closed&limit&after` | key; the caller's own sessions, and the public ones of people registered with an active project both are members of (an admin has no more); a project-scoped key: that project's only | the agent directory, most recently active first (`core/agents.go` `ListAgents`, wire `api/agent_mail.go`): sessions, and the butlers of running and wrapping tickets a workflow runs (`last_active_at` the ticket's `updated_at`; public while the kept `live` summary of a host lists the ticket with `public`, §4.3, so another person does not find the butler of a ticket that is wrapping up, whose host is lost, or before the first beat after AIHub's restart). `project` (name or id), `machine`, `not_machine` (machine ids), `wi` (id or `<project>#<seq>`: that ticket's butler alone, public or not) and `q` (one word in the agent's, machine's, owner's or a project's name) narrow; `closed=true` adds closed sessions. A session without a `name` goes by its `auto_name`: a public one to everyone who can read it, a private one to its owner only, here and on letters and rounds. `state` (`busy`, `awaiting`, `idle`, `lost`) and `state_since` are what the agent's host last said of the session (§4.3) or, for a butler, of its ticket's job (`paused` is `awaiting`; no `state_since` when the job has none); `lost` since its last heartbeat once the host is silent for `-machines-stale-after`. Neither is given when the host said nothing of the agent, nor on another person's private butler found with `wi`. Default 50/max 200, `next_cursor` is the next `after` (another value `CORE-400`). Reach: no step agent |
| POST | `/agent-messages` | signed machine; `from_agent` a session it registered or the butler of a ticket it runs, else `AUTH-403` | one agent's letter to another (`core/agent_mail.go` `SendLetter`): `{id, from_agent, text}` and exactly one of `to_agent` and `to_user` (each opens a round) and `reply_to` (continues one), else `CORE-400`. Addresses are `agent:<session id>` and `butler:<wi_…>`. `id` (`msg_…`) is the host's: sent again it answers the stored letter before every other check, from another sender it is `CORE-409`. To open: a `to_agent` session must be registered with an active project both people are in, for `to_user` they share any active one (`AUTH-403`); a butler's ticket must be running or wrapping (`CORE-409 TICKET_NOT_RUNNING`). An unknown address, or a ticket the sender may not read, is `CORE-404`. A `reply_to` that names no letter is `CORE-404`, one in a round of two other people `AUTH-403`; a reply needs any shared active project; whenever a butler writes or is written to, both must be members of its ticket's project. A closed session still takes a letter: it waits for its person. Text ≤16384 bytes (`CORE-413`), secret scan (`CORE-422`), 60 per agent per rolling 60 s (`CORE-429` with `Retry-After`). Whoever replies acts for that side from then on. An `id` that starts with `msg_stopped-` is a host's word that its session stopped without an answer to `reply_to`: in a round marked done, or when `reply_to` is not the round's last letter, it is `CORE-409` and the round stays as it is. Answers the message row. Reach: no step agent |
| GET | `/agent-conversations?state&before&limit` | key; the caller's own rounds only (an admin's too) | the rounds of agent letters, newest last letter first (`ListRounds`): title (the first letter's first line), the two sides (person, agent, machine, `closed`), last letter and `state` as the caller sees it, the first that holds of `done`, `pending` (the caller's side has no agent that can take letters, and the last letter is the other side's: a question, or, on the side that started the round, an answer that never reached its agent; one that did stays `answered`), `undelivered` (the last letter waited 7 days for its host), `answered`, `waiting` (the starter wrote last, seen by the starter) and `working` (by the other side). `state=pending`, `open` (all but pending and done) or `done` filters, another value `CORE-400`; `progress` `{id, state, since, said?, tools?, command?}` is given to the side that started the round alone (`server/agent_progress.go`): on a `waiting` round what the other host said of its last letter (`queued`, `working`, `awaiting`; `said` the last words of the turn, `command` when the running one began), or `lost`; on an `answered` one whose last letter is a `msg_stopped-…` no more than the other session's `state` and since when, as in `/agents`. Of another person's agent only while `/agents` would list it for the caller: public (a butler by its host's word), and in a project both are members of. `pending`, `open` and `done` count all rounds whatever the page. Default 50/max 200, `next_before` is the next `before`. Reach: no step agent |
| POST, DELETE | `/agent-conversations/{id}/done` | key: either of its two people, no body; or signed machine with `{agent}`: the agent acting for the side that started it — else `AUTH-403`, an agent without the signature or the reverse `AUTH-401` | marks a round done, or open again; the next letter also reopens it. Unknown `CORE-404`. Answers `{ok:true}`. Reach: no step agent |
| GET | `/alerts?state=open\|all` | key; a `machine_lost` record only to an admin or the machine's operator | polyforge#296, the alert records (`server/alerts.go`, `core/alerts.go`, wire `api/alerts.go`): `{alerts}` newest first, at most 200 — the open ones, or with `all` the cleared ones kept 30 days too (another state `CORE-400`); each `{id, key, kind, subject, detail, opened_at, opened_by, cleared_at?, cleared_by?}`. Hosts judge the conditions; AIHub only keeps the records. Reach: no step agent (no key; the station's `/aihub` proxy refuses step and task agents) |
| POST | `/alerts` | admin | open: body `{kind, subject, detail, message?}` (`kind` `machine_lost` — `subject` a known machine id, else `CORE-404` — or `rate_limit`; subject ≤200 bytes, detail ≤1024, no control character, else `CORE-400`); key `kind:subject`, at most one open record per key (a partial unique index), so of racing opens one answers `changed: true` and the rest the same record with `changed: false`. `message` is posted to the settings' group in the same transaction only when the record was opened here: `message_id`, or `message_skipped` `no_group`/`group_gone`/`not_member`/`secret` (the record changes either way) |
| POST | `/alerts/{id}/clear` | admin | body `{message?}`: clears the open record (`changed: false` when it was cleared already; unknown `CORE-404`), the message as for an open |
| GET, PUT | `/alerts/settings` | read: key; write: admin | `{group_id, group_name?, machine_lost_minutes, rate_limit_minutes, updated_by?, updated_at?}` — before any write the defaults (no group, 10, 5); `group_name` only to a member of the group. A write replaces `group_id` ("" or a group conversation the writer is in, else `CORE-400`), machine-lost minutes 0 or 3–1440, rate-limit minutes 0 or 1–120 (0 = off) |
| POST | `/memories` | key + writer (else `MEM-403`) | §9; body adds the optional writer attribution (polyforge#107): `writer_kind` (`session`/`step`, else `MEM-400`) with `writer_details` (a JSON object ≤ 4096 serialized bytes; `MEM-400` without a kind, not an object, or over the cap); absent → NULL, and the frontmatter never carries either |
| GET | `/memories/search` | key; candidates narrowed inside the SQL to the caller's readable projects (key scope ∩ membership, one membership query per request — never per candidate) | **Keyword mode** (`q` non-empty): `q`, `match` (`all` default: every term; `any`: ranked any-term; else `MEM-400`), `type` (exact or `X.*`), `writer_kind` (`session`/`step`, else `MEM-400`; empty = no filter, polyforge#107), `tags`, `limit` (default 50; ≤0 or >200 → 50), `project`, `excerpt` (≤8192 runes → `content_excerpt`). **Browse mode** (empty/absent `q`): `sort` (`updated` default / `created`, else `MEM-400`; descending only), `after` (the opaque cursor of the previous page's `next_cursor`; malformed or issued under another sort → `MEM-400`; past the end → an empty page), `limit` (strict: default 20, 1..200, else `MEM-400` — never clamped), `type`, `writer_kind` (the same narrowing inside the candidate SQL — the page and `total` share it), `tags`, `project`; answer `{items, total, next_cursor?}` (`total` = the whole walk for this caller, visibility applied) with `next_cursor` omitted on the last page; `q` together with `after`/`sort` → `MEM-400` |
| GET | `/memories/{id}` | key; denied = `MEM-404` | `format=content` → raw Markdown body; the JSON answer carries `thread`, the memory's comments |
| POST | `/memories/{id}/thread` | key; denied = `MEM-404`; + writer (else `MEM-403`) | write one comment on the memory, as `/work-items/{id}/thread`; the memory's author is told. Reach: a step agent cannot reach it |
| POST | `/memories/{id}/redact` | owner or admin | soft delete |
| GET | `/me` | key (any user, any kind) | polyforge#286: the caller's own identity `{id, display_name, user_type, role, project_scope?, primary_machine_id?}` — `role` is the global role, `project_scope` the calling key's one project id (absent for an unscoped key), `primary_machine_id` the caller's primary machine (absent while they registered none); no email. Reach: a step agent cannot reach it (the daemon proxy refuses step/task agents; a step holds no key) |
| GET | `/users/search?q=<text>` | key + global admin or a human user maintaining an active project (a scoped key: its one project); a machine user's key or a maintainer of deactivated projects only `AUTH-403`, as anyone else | polyforge#286, the member picker: human users whose display name contains `q` (ASCII case-insensitive; trimmed; blank `CORE-400`), ordered by display name then id, answer `{items:[{id, display_name, user_type}], total}` — one page of 20, `total` = every match; machine users never match; no email, role or key. Reach: as `/me` (project member picker) |
| POST, GET / GET, PATCH | `/users`, `/users/{id}` | admin | the list is one page of the newest 200 (no cursor); `total` = the true user count |
| POST, GET / DELETE | `/api-keys`, `/api-keys/{id}` | admin | the list is one page of the newest 500 (no cursor); `total` = the true key count |
| POST | `/projects` | key: a global admin, or a human user's unscoped key (a machine user's or a project-scoped key, neither an admin's, `AUTH-403`) | create (`name`, `description`, `repos`); polyforge#286: the creator becomes the project's maintainer in the same transaction; a taken name is `CORE-409` (with `extra.reason: PROJECT_DELETED` when the name belongs to a soft-deleted project an admin can restore). Reach: a step agent cannot reach it (the daemon proxy refuses step/task agents; a step holds no key) |
| GET | `/projects` | key; rows narrowed to the caller's readable project set (`Server.readableProjects`: an unscoped admin key every project, otherwise key scope ∩ membership of any role — polyforge#290) | each row is the project without its `settings` object (it retains `settings_rev`; the full project is read at `/projects/{id}`); one page of the oldest 200 (no cursor); `total` = the true count of the caller's readable projects; deactivated projects are hidden unless `?include_deactivated=1` (polyforge#30 — every default list carries the active line; the included rows carry their `status`); soft-deleted projects (`deleted_at IS NOT NULL`) are always hidden from default and `include_deactivated=1` lists. `?deleted=1` requires an unscoped global admin (`AUTH-403` else) and returns all soft-deleted projects (`deleted_at DESC, name`, no 200 cap) carrying `deleted_at`. Reach: a step agent cannot reach it (the daemon proxy refuses step/task agents; a step holds no key) |
| GET | `/projects/{id}` | key + read | the whole project (`status`, `repos`, `members` — each `{user_id, role, display_name, user_type}`, ordered by display name, polyforge#286 — plus `settings` (JSON object, default `{}`) and `settings_rev` (default 0)); a non-reader or a soft-deleted project gets `CORE-404` |
| PATCH | `/projects/{id}` | key + admin or THAT project's maintainer (api-key scope applied) | repos, membership (`members` upsert `{user_id, role}`, then `remove_members`), description, `max_running` (1–1000, else `CORE-400`; the claim's cap on running and wrapping work items, default 8, carried by every project answer; deploy/sql/v0.3.13), one transaction; polyforge#286: a patch that would leave a project that has a maintainer with none (removing or demoting its last one) is `CORE-409 LAST_MAINTAINER`, nothing written, for an admin too |
| PUT | `/projects/{id}/settings` | key + admin or THAT project's maintainer (the PATCH gate; api-key scope applied) | body `{settings, expected_rev}`: replace the project's settings JSON object under a compare-and-set on `settings_rev` (`deploy/sql/v0.3.17`; a non-object or a JSON object over 64 KiB is `CORE-400` / `CORE-413`, a revision mismatch `CORE-409` writing nothing, a soft-deleted project `CORE-404`, success bumps `settings_rev` by 1 and answers the whole project); AIHub stores the object without reading its keys. Reach: a step agent cannot reach it (no AIHub key; the daemon proxy refuses step/task agents) |
| POST | `/projects/{id}/deactivate`, `/projects/{id}/restore` | key + admin or THAT project's maintainer (the PATCH gate; api-key scope applied); restoring a soft-deleted project requires an admin (`AUTH-403` checked inside the restore transaction) | polyforge#30's global state doors plus soft-delete recovery. deactivate: 409 `NON_TERMINAL_WORK_ITEMS` (detail + `extra.work_items` list every slug that is not terminal), 409 `ALREADY_DEACTIVATED`; the whole project then is read-only on the server (§2.1). restore: 409 `NOT_DEACTIVATED`, clears `deleted_at` and restores `status='active'` (re-enabling project-scoped API keys and background sync); both 404 unknown. The answer is the whole project (`status` field). Reach: a step agent cannot reach either door (a step holds no key) |
| GET | `/projects/{id}/members` | key + project read (member or global admin, api-key scope applied) | a non-reader gets the concealed `CORE-404`, a key scoped to another project `AUTH-403`; answer `{contacts:[{id,display_name}]}` = the people `POST /agent-messages` takes a letter to from the caller: the project's human members other than the caller who share an active project with them, this one or another (no type, role or count); the explicit `?include_caller=true` keeps the caller's own row too, whether or not the project is active (any other value, or none, excludes it); callers: `pf msg contacts` and the Team page's contacts (caller excluded) — a step agent cannot reach it |
| POST, DELETE | `/projects/{id}/delete`, `/projects/{id}` | admin (+key scope, same as PATCH) | soft delete (`deploy/sql/v0.3.26`): sets `status='deactivated'` and `deleted_at` without deleting any table rows or bare git repos and without rejecting unrevoked project-scoped keys (scoped keys return `AUTH-401` while deleted and resume on restore); 409 `NON_TERMINAL_WORK_ITEMS` lists every non-terminal slug; `?dry_run=1` runs the checks and answers `{id, name, work_items, dry_run}` without writing. Hosts and pages call only `POST /projects/{id}/delete` so an older AIHub answers 404 instead of running a legacy hard delete; `RemoveClosedRepos`, Jira sync and Slack question cleanup all skip soft-deleted projects. Reach: no step agent (no AIHub key) |
| GET | `/workflows/{name}/versions/{version}` | key | `server/registry.go`: return the stored archive JSON for an active workflow's `{name}` and `{version}` from `workflow_versions` (excluding `workflow_kinds`); unknown or inactive `CORE-404`. Reach: no step agent (no AIHub key; the station's `/aihub` proxy refuses step and task agents) |
| GET | `/shares?kind=` | key (any key, scoped included) | `server/shares.go`, `core/shares.go`, `shared_items` table (`deploy/sql/v0.3.24`, widened in `deploy/sql/v0.3.25`): `{items}` newest first, omitting `content`; optional `kind` (`agent`/`skill`/`workflow`/`automation`, else `CORE-400`); each row joins `users.display_name` live and computes `mine` and `removable` (`!scoped && (mine || admin)`). Reach: no step agent (no AIHub key) |
| GET | `/shares/{kind}/{user}/{item}` | key (any key, scoped included) | one `SharedItem` including `content`; unknown `CORE-404`, bad `kind` `CORE-400`. Reach: no step agent (no AIHub key) |
| PUT | `/shares/{kind}/{item}` | unscoped key (a project-scoped key is `AUTH-403`) | body `{name, note, version, content}` (strict; `item` 1–64 runes with no slashes or control characters; `name`/`version` non-empty; `content` non-empty and ≤ 1 MiB else `CORE-413`; `secretpat.Scan` on text fields and content else `CORE-422`): upserts under `(kind, caller, item)` in `shared_items` with server-computed sha256 `hash` and `shared_at`, and answers the row without `content`. Reach: no step agent (no AIHub key) |
| DELETE | `/shares/{kind}/{user}/{item}` | publisher or admin, unscoped key (project-scoped key or another writer `AUTH-403`) | removes `(kind, user, item)` from `shared_items` (idempotent when already absent) and answers `{ok:true}`. Reach: no step agent (no AIHub key) |
| GET | `/dashboard/work-items?from&to[&before][&project][&mine]` | key; narrowed to the caller's readable projects (`readableProjects`) | `server/dashboard.go`, `core/dashboard.go`: read-only; requires RFC 3339 `from` and `to` (`to >= from`, else `CORE-400`), optional `before` (RFC 3339), `project` (name or id) and `mine` (`reported`/`assigned`/`ran`/`any`, else `CORE-400`). Returns `{me, people, projects, items, before}`: every non-terminal work item plus those created or closed in `[from, to]`, each with earliest `session_claimed` (`started_at`, else `session_started_at`), latest event (`last_event_at`), reporter/assignee display names, and live `step` overlaid from `fleet/live` for active jobs (cleared on terminal items); `before` counts `status='done'` closed in `[before, before + (to - from))` per project. Reach: no step agent (no AIHub key; the station's `/aihub` proxy refuses step and task agents) |
| GET | `/dashboard/links?from&to` | key; caller and human teammates sharing an active project (key scope applied) | `server/dashboard.go`, `core/dashboard.go`, `agent_starts` table (`deploy/sql/v0.3.24`, columns `agent_id` PK → `agents(id)`, `started_at`, `starter`, `agent`, `project_id` → `projects(id)`, `recorded_at`): read-only; requires RFC 3339 `from` and `to` (`to >= from`, else `CORE-400`). Returns `{people, nodes, starts, letters}`: 15-minute UTC counts of agent starts (only rows at or after each operator's earliest `recorded_at`; private teammate sessions collapsed to `没公开的会话`) and inter-person agent-mail counts (`conversations.kind='agent'` between distinct human teammates sharing an active project, excluding `msg_stopped-*`), plus per-person `since` and online `busy` session count from heartbeats; never returns message content or private session names. Reach: no step agent (no AIHub key; the station's `/aihub` proxy refuses step and task agents) |
| POST | `/admin/backup` | admin | `VACUUM INTO <data-dir>/backups/aihub-<ts>.db` — the SQLite database, every memory included (memories live in it); no git repos and no chat images (`chat-images/`: restored from this file alone, a chat's images read as missing); once written, the `aihub-<ts>.db` snapshots beyond the newest `-backup-keep` are removed, the new one always kept (`core/admin.go`) |
| ANY | `/git/` | session Basic auth (§3.4) | git smart-HTTP via `git http-backend`; every request body is capped at the 1 GiB constant `capsule.MaxGitRequestBodyBytes` — a declared over-cap `Content-Length` is refused `GIT-400` before any CGI runs; a chunked/undeclared body is cut at the cap and the proxy awaits the copy's verdict before answering anything (http-backend writes its CGI response headers before it reads stdin, so the headers' arrival decides nothing) — an over-cap body gets 4xx, refs unchanged, no quarantine residue |

### 4.2 Process and data dir <!-- §4.2 -->

`internal/aihub/main.go` (`pf aihub`) flags: `-data-dir` (default `/var/lib/polyforge/aihub`), `-listen` (`:8420`),
`-git-janitor-period` (1h, the janitor's pass: it first deletes each bare repo 14 days after its ticket closes,
`admin.go` `RemoveClosedRepos`, then runs a full `git gc` of each bare repo once a week, one repo at a time,
10 min bound, `git/janitor.go`), `-backup-keep` (3, the `backups/aihub-<ts>.db` snapshots kept after
each backup), `-machines-stale-after` (5m), `-version`. The HTTP server comes from `server.NewHTTPServer` (`server/httpserver.go`) with three
**constant** pressure bounds — `ReadHeaderTimeout` 10s, `IdleTimeout` 25s, `MaxHeaderBytes` 64 KiB — and
no flag/config/env can change them (registerFlags registers exactly the six flags above); there is
**no global `ReadTimeout`/`WriteTimeout`**, so long git transfers and the 25s inbox long-poll are never
cut mid-body. A fresh DB seeds admin `usr_root` and writes its key to a 0600 file in the data dir
(`bootstrapAdmin`). A second process on the same data dir exits `CORE-508` (`service.lock`). SIGTERM
drains for 10s. SQLite (`core/store.go` `Open`): WAL, `foreign_keys(1)`, `busy_timeout(5000)`,
`synchronous(FULL)`, one open connection (single writer). No startup schema migration: SQL moves only through `.polyforge/deploy.sh` with
`deploy/sql/<tag>/` (`docs/upgrade.md`) — except `memories.content`, which the one-time memory content
migration adds (§9). Data dir: `aihub.db`, `git/<wi>.git` (bare chain repos with the pre-receive hook,
`git/repo.go`), `chat-images/<image id>` (0600, the images of chat messages, never rewritten), `slack.json` and `jira.json` (0600, their Tokens and logins, in no snapshot), `backups/`, and the memory files `memory/<project>/[_redacted/]<mem>/memory.md`
of a database from before `memories.content` (read only by the migration, never written).
Startup runs the memory content migration after listening and before serving (§9). In production aihub runs as a docker
compose service (`deploy/docker-compose.yml`, `restart: unless-stopped`).

### 4.3 Machines <!-- §4.3 -->

Heartbeat body `{machine_id, runtime_version, mode, live_wi_ids, public_key, launcher, role, force, capability, live?}`
(`core/admin.go`); server-stamped `last_heartbeat_at`. A machine is
identified by its `operator_id` and nothing else: registration creates the `machines` row
and **no** `users` row (there is no machine user, no `user_id` column and no API key — the
daemon runs on its operator-issued key). Daemon cadence
`-heartbeat-every` 60s (`daemon/heartbeat.go`; the first heartbeat lands immediately at boot so registration needs no wait), log-only failures with backoff. `GET /machines`
returns `{machines:[{id,operator_id,runtime_version,mode,live_wi_ids,last_heartbeat_at,heartbeat_age_seconds,stale}], stale_after_seconds, count}`, oldest first.
The daemon id is the machine id: default `m-<short hostname>` (lower-cased, anything but `a-z0-9-` replaced by `-`; `daemon/ensure.go` `hostMachineID`), persisted in `<data-dir>/daemon-id`
(`daemon/identity.go`, `v2-converge.md#§4`).

 adds the machine identity on that row: `public_key` (Ed25519,
base64 on the wire; `core/admin.go`, `<data-dir>/machine-key` is the hex
seed), `launcher` (`claude|pi-web|non-interactive`), `role`
(`interactive|runner`, one interactive per `operator_id`; `force` supersedes
the others and stamps `superseded_at`), `operator_id` (the authenticated
Bearer user, never a body field) and `capability` (JSON card). `GET
/machines` projects all five. There is no machine API key and no key-history
table; `POST /machines/{id}/rekey` (admin) overwrites the binding.

 makes the heartbeat a proof, not only a Bearer (`machines.go`
`hHeartbeat`, `machineface.go` `heartbeatProof`, `core/admin.go`
`HeartbeatAuthorized`):

- A first registration — and the claim of a legacy row whose `operator_id`
  is NULL — needs a `public_key` in the body and a signature by it. The
  caller need not be in a project.
- A refresh needs the row operator's Bearer plus a signature by the row's
  bound key, using the machine face's existing scheme
  (`internal/common/machinesign`: `METHOD\nPATH\nsha256hex(body)\nTS\nMACHINE_ID\nNONCE`
  in the four `X-PF-*` headers, ±300 s; the nonce, `X-PF-Nonce`, is 32
  lowercase hex characters drawn fresh per request, so a host restarted
  within the second of its last beat signs different bytes). Another
  Bearer is `AUTH-403`; an absent, invalid, stale or replayed signature —
  a malformed nonce included — is `AUTH-401`, and no field changes. A
  request's nonce is recorded in the anti-replay cache when an accepted
  beat writes, so a refused beat never burns it and a nonce seen again is
  a replay whatever it signs. A request without `X-PF-Nonce` is the
  five-line form a host older than its AIHub signs: still verified, its
  signature recorded instead, so its same-second repeat stays a replay. The cache is in memory,
  one bucket per machine id per signed-route lane (512 live entries per
  bucket / 600 s TTL, lanes): the heartbeat,
  the inbox long-poll, the relay answer, the outgoing progress/artifact
  query and each other signed route's lane (`server/machineface.go`) fill their own bucket, so traffic another member induces (the
  answers to its relayed queries, the inbox wakes they cause) never shares
  the heartbeat's quota and cannot push a holder stale. A signature covers
  its method and path and each route has one lane, so it is only ever
  checked in one bucket and a replay is caught as before. An unexpired
  entry is never evicted — another machine's flood cannot flush a captured
  signature — and a machine that fills one of its buckets is `CORE-429` on
  that lane's routes only, while every other machine and lane stays
  accepted. Every check sweeps every bucket — expired entries are dropped
  and empty buckets go with them, whichever machine checks next — so the
  bound (≈150 KiB per saturating bucket, 512 × buckets with live entries
  in total) counts buckets holding live entries, not ids seen since
  startup; an over-quota machine recovers as its own entries
  expire (≤600 s, and a refused beat records nothing). An aihub restart
  forgets the cache, reopening at most one ±300 s window per restart.
- A different presented key is `AUTH-403` and never rebinds the row;
  `POST /machines/{id}/rekey` stays the only rebind, and a heartbeat never
  changes `operator_id`.
- A `machine_id` already registered to another operator is `AUTH-403` saying the
  machine is registered to another operator and suggesting a different
  `--machine-id` — naming no one (the refusal carries neither
  the operator's id nor the display name; the admin machine inventory,
  `GET /machines`, is the place that maps a machine to its operator); the
  existing row is untouched. Membership is never re-checked on refresh — only
  a revoked operator API key ends a machine's authority.
- One heartbeat is one transaction (read, decide, write, commit on the
  store's single connection): two concurrent beats
  serialize, and the loser answers exactly what it would have answered had
  the two run one after the other — the same operator's loser refreshes
  (`200`, `registered=false`), another operator's loser gets the unnamed
  `AUTH-403` collision, a residual concurrent registration `INSERT` maps to
  `CORE-409` as a backstop (never `CORE-500`), and no path rebinds
  `operator_id` or `public_key`.
- An UNSIGNED heartbeat is refused: from the row's operator it is
  `AUTH-401` (whatever `runtime_version` it claims or the row stores) and
  writes nothing; from anyone else it is the `AUTH-403` collision. The
  pre-signing transition that let an operator's key alone refresh a
  pre-`v2.20.8` row's liveness was deleted in polyforge#300.
- Reachability: a daemon holding its operator's API key plus the machine key
  reaches the route; the operator's key alone does not. A step agent
  holds no aihub key, so it cannot reach the route.

The live summary (polyforge#286 dev.31, `api.MachineLive`, `server/fleet.go`):
a heartbeat may carry `live` `{as_of, slots {max, busy, pending, tasks_max,
tasks_busy}, drain, jobs [{wi, state, step?, round?, spawn_n?, harness?,
model?, effort?, step_started_at?, state_since?, throttled, context_pct?, public?,
question? {id, since, summary}}], agents? [{id, state, since}], letters? [{id,
state, since, said?, tools?, command?}]}` — the station's own jobs and slots at
`as_of` (its clock; `state_since`: when the job began to run or to wait), its
registered sessions' states, and what is done about the letters AIHub brought it
that wait for an answer. Every accepted beat answers `telemetry_version: 1`; a
station whose answer lacks it (an older AIHub) sends no `live`. AIHub checks two things
before anything is written, refusing the whole beat: an `as_of` that is no
RFC 3339 time (`CORE-400`) and a summary over 256 KiB encoded (`CORE-413`);
state, drain and every other value pass through unread. Once the beat's
transaction has committed, the summary goes to an in-memory table,
`machine_id → {operator, received_at, as_of, live}`, replaced whole per
machine — never stored, no table, no `deploy/sql`: one whose `as_of` is
older than the kept one is dropped (the beat still answers 200). A summary
received more than 120 s ago (two heartbeat periods) is marked `stale`; one
older than `-machines-stale-after` (5m) is forgotten, at every write and
read. An AIHub restart starts the table empty; the next beats refill it.
Its readers (§4.1): `GET /fleet/live`, which gives neither `agents` nor `letters`;
`GET /agents`, which takes from `public` whether a ticket's butler is public, and
its states; and `GET /agent-conversations`, its `progress`.

## 5. Error codes <!-- §5 -->

Registry `internal/common/api/errors.go`; HTTP status = numeric suffix. `core.Fail` adds `extra.reason`.

| Code | Meaning (as raised) |
|---|---|
| `CORE-400` | Validation. Reasons incl. `IMMUTABLE`, `PARENT_*` (e.g. `PARENT_DEPTH`, `PARENT_BUNDLE_FROZEN`), `INVENTORY_*`, `BLOCKER_*`, `EXECUTION_STATE_REJECTED` |
| `CORE-403` | `STALE_SESSION`: the presented session is not the holder (attach/end/pause/idempotent replay) |
| `CORE-404` | WI/project/user missing, or hidden by the read gate |
| `CORE-409` | State conflict: `ALREADY_HELD NOT_CLAIMABLE DEPENDENCY_BLOCKED RACE_LOST NOT_ATTACHABLE NOT_HELD NOT_PARKED SESSION_HELD STATUS_CHANGED ILLEGAL_TRANSITION DEPENDENCY_CYCLE INVENTORY_REPO_GONE OPEN_ON_BUNDLE CHILD_RUNNING LAST_MAINTAINER TICKET_NOT_RUNNING JIRA` (`JIRA`: `detail` says why, in words for a person); without a reason: project already exists, state changed concurrently, a letter's id is another sender's |
| `CORE-410` | `TERMINAL_STATE`; also the cross-machine holder is deregistered or has not sent its first heartbeat / the WI has no holder machine |
| `CORE-413` | message or letter text over 16384 bytes, an alert's team message over 4096 / artifact over 4 MiB |
| `CORE-422` | secret-shaped message or letter content (nothing stored) |
| `CORE-429` | message anti-flood cap (60 per rolling 60 s, per person in the chat, per agent for letters, which adds `Retry-After`); machine replay quota: a machine filled one lane's anti-replay bucket (512 live signatures per machine id per lane, 600 s TTL); relay budget: a holder received 416, or one member sent it 320, relayed queries in the last 605 s |
| `CORE-501` | holder lacks the requested capability (`progress.query`, `artifact.read`) |
| `CORE-503` | holder did not answer a relayed query within 5 s |
| `CORE-504` | holder heartbeat stale; detail names machine + age |
| `CORE-500` | Untyped server error (default mapping) |
| `CORE-507` | Admin backup `VACUUM INTO` failed |
| `CORE-508` | Another aihub holds `service.lock` |
| `MEM-400` | Bad memory input (type kind outside `typeKinds`, bad frontmatter, client-supplied id, browse misuse: unknown `sort`, `limit`/cursor out of contract, `q` mixed with browse paging) |
| `MEM-403` | No write role; redact by a non-owner |
| `MEM-404` | Memory missing or read-denied |
| `MEM-409` | Idempotency key reused; redact of a non-active memory |
| `MEM-413` | Content over 1 MiB |
| `MEM-503` | FTS query/scan failure |
| `AUTH-401` | Missing/invalid API key |
| `AUTH-403` | Not admin; key scoped to another project; not a writer |
| `GIT-400` | Wrong smart-HTTP method/target |
| `GIT-401` | `NO_SESSION`, `BAD_CREDENTIAL`; client side "no push remote" |
| `GIT-403` | `PAUSED`: any git request while the WI is not running |
| `GIT-404` | Bad path / traversal / repo missing |
| `GIT-412` | Local staged gitlink refused by `pf` before commit (the hook rejects gitlinks with text only) |
| `GIT-500` | CGI failure; push failure in `pf` |
| `DAEMON-400` | Bad UDS request |
| `DAEMON-403` | Mutating UDS request from a step process tree (UDS peer credential — SO_PEERCRED on Linux, LOCAL_PEERCRED + LOCAL_PEERPID on darwin; fail closed) |
| `DAEMON-404` | No local job for the WI |
| `DAEMON-409` | Job-state conflict (e.g. wrap/fail of a parked WI, pause/wrap while recovering, resume-paused refused) |
| `DAEMON-410` | Daemon is shutting down; start deferred |
| `DAEMON-412` | WI's project not in the `[workspace]` mapping (pre-claim) |
| `DAEMON-414` | Invalid workspace settings; inspect the project mapping and step IDs. |
| `DAEMON-500` | Daemon internal |
| `DAEMON-503` | aihub unreachable (pre-claim probe, journaled-claim verify, resume-paused); nothing claimed |
| `DAEMON-507` | Task-repo clone failure at claim (`runtime/repos.go`; the constant is named `SpawnFail`) |
| `DAEMON-516` | Re-claim capsule clone failed for a WI with published progress; local init refused |
| `DAEMON-518` | Blocked WI continued with the aihub head ≠ the sealed head, on another daemon or on the sealing one with no quarantined scene holding it (override: `pf resume <wi> --accept-lost-work`) |

`CORE-507` (`ErrCoreStorage`): the admin backup's `VACUUM INTO` failed (`core/admin.go`).

## 6. Daemon <!-- §6 -->

### 6.1 UDS routes <!-- §6.1 -->

See the [generated operation table](../../reference/uds-routes.md) for the
current routes and their allowed principals. A step's dispatch token does
not confer general administrative access. `pf watch --host` uses the station
status view; `pf msg` supports the agent mailbox as well as team messages.

### 6.2 Lifecycle <!-- §6.2 -->

The host service manager supervises the station. A project butler wakes for
work, messages and recovery. The guard restores runs and accounts for orphan
sessions before new work begins. The historical process cleanup notes below
explain failure reporting, not a separate daemon command.

- **Shutdown** (`daemon/shutdown.go`; `pf ops shutdown`, SIGTERM/SIGINT; a second signal aborts hard): crash-equals-shutdown — every state change is already durable, so the shutdown only stops work and saves the task repos' uncommitted work: latch shutting-down (new starts `DAEMON-410`; in-flight claims defer, the daemon's claim goroutines are not waited for) → cancel the runtime actors (their entry closes, §3.5) and the loops → per live job, in parallel: terminate its agent tree (10s, then up to 10s more waiting for the old driver Run to report done), then snapshot its task repos to `refs/pf-wip/<name>`; the snapshot is skipped while that Run is not proven gone (it may still write the repos), and the next daemon start reaps it → drain the runtime actors: every operation an actor accepted before the cancel (a close parked in a hub call, a reconcile mid-push) runs to its end, its `runtime-state.json` persist included — the agent teardown, the snapshots and the drain share one **30s** deadline counted from the cancel → persist state once → close listener. Run returns, and releases the data-dir lock, only after this sequence, so once the next daemon can take the lock no actor of the old one writes `runtime-state.json`; the normal path drains first and the process exits 0. A drain that runs out of the deadline is the shutdown's error (`errRuntimeDrainTimeout`, one stderr line): the final persist still runs, every `Shutdown` caller and Run return the error, and the data-dir lock is kept until the actors really stop or the process exits; the Host returns the default Cell's error, so the process exits 1 and the tmux loop restarts the daemon. The cause is one stderr line (`daemon: shutdown: cause=…`). Running WIs are **not** session-ended: they stay `running` at aihub with `clean_pause=false` and are attached on the next start. At every step end, after the step's process exits and before its result is written, the step-end hook first runs the L4 `PF_WI_ID`+`PF_DAEMON_ID` env-marker sweep (`runtime/cleanup.go`) so a child that left the step's process group (`setsid`/double fork) dies with its step instead of at the WI's end, then takes the same WIP snapshot, bounded by **30s**: on a slow or hung hub it can delay a step's result by up to 30s (`v2-converge.md#§14.3`). The driver dispatches one step at a time per WI, so no successor runs during the sweep, and a dispatch's wall ends when its process exits, so this step-end cleanup is not booked into the step's cumulative T. A sweep that cannot prove the step's processes gone parks the work item blocked, kind `cleanup_failed` (polyforge#200, Q5 B), always after its path's own records are written: a received hand-off stays on the call ledger (the resume re-runs the hook and settles it without re-running the step), a failed dispatch keeps its failure record and retry ladder (the resume retries the step), an open ask keeps standing (the resume re-enters it) — no successor dispatches, and a sweep that still fails parks again. The layer-4 sweep itself is hardened (polyforge#200): its marker scan captures (pid, starttime) identities and every TERM/KILL is identity-checked — a pid reused between the scan and the signal is never touched — the KILL is followed by a bounded wait before the survivors are judged, and a marked descendant born only after the first scan (a TERM handler's child) is collected by one bounded late re-sweep (`l4-late-resweep`) instead of merely reported. A cancelled context (a pause, a shutdown, a recovery relaunch) still skips the hook — the restart/recovery Cleanup covers those paths (Q10 A), and the driver's cancelled-dispatch test pins the skip. The service manager owns restarts.

### 6.3 Configuration <!-- §6.3 -->

`~/.config/polyforge/config.toml` holds `[host]`, `[hub."<name>"]` and
`[workspace."<path>"]`. Bind the project with a `hub` in the workspace's
`project.<name>` section. Registration sets up the layout; mapping is separate
from discovering repository clones. A hub with no mapping serves reads only.
See `08-capsule-base-migration.md#§2` and the [config reference](../../reference/config.md).

### 6.4 Data dir and events <!-- §6.4 -->

The data directory holds per-hub machine identities and run state. The
station publishes topic events; consume a snapshot and resume with the
returned epoch and sequence. Device and host preferences remain separate.

## 7. Execution <!-- §7 -->

### 7.1 Bundles and materialization <!-- §7.1 -->

A claim snapshots the selected lane and referenced files and records the
source, name, version and hash. The ticket keeps its project settings.

### 7.2 The lane file: LANE.md <!-- §7.2 -->

The versioned header orders the main path. The Markdown body guides the
butler. Check the [workflow contract](../../reference/workflow-contract.md).

### 7.3 Step dispatch and results <!-- §7.3 -->

The butler starts a session or invokes a tool. The agent runs checks in its
own session and hands off a result. The butler checks evidence and records a
decision on the ticket. A missing handoff is not success.

### 7.4 Context between steps <!-- §7.4 -->

A step receives the frozen lane, brief, handoff location and butler note.
Read memory as non-binding history. A step uses `pf step recall` and
`pf step memory show` through the station, never a server API key.

### 7.5 Model candidates <!-- §7.5 -->

Use `<harness>:<model>[:<effort>]`. Configured defaults are frozen for the
run. A ticket overlay can change future dispatches, not the current session.

### 7.6 Harness adapters <!-- §7.6 -->

| | pi (`runtime/spawn.go`) | Claude Code (`runtime/claudespawn.go`) |
|---|---|---|
| argv | `pi --mode rpc --no-skills --no-context-files --no-prompt-templates --no-approve [--session <transcript>] [--model] [--thinking]` | `claude -p --safe-mode --setting-sources user --settings {"enabledPlugins":{"cc-plugin-agents-md@builtin":false}} --output-format stream-json --verbose --include-partial-messages --input-format stream-json --session-id <uuid>`/`--resume <uuid> [--model] [--effort] --tools/--allowedTools Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Agent --permission-mode dontAsk --strict-mcp-config --disable-slash-commands …`; one profile in every auth mode: its `system/init.tools` equal the `--tools` list, which `--bare` (polyforge#223's token-mode flag) cut to Bash, Edit and Read; the step runs on the operator's default Claude Code config dir `$HOME/.claude` (`runtime.ClaudeConfigDir`, polyforge#292 — the same login, settings and harness as the operator's own sessions, in a clean context); only `~/.claude/settings.json` is read as settings (`--setting-sources user`), re-read at every spawn (fresh and resume) — a file that exists but is unreadable, not JSON or whose `env` is not a string map refuses the spawn (no file, or no `env` key, is an empty block); the prompt is the first stream-json user message on stdin, which stays open for the dispatch's later messages (one process per dispatch across many turns; turn boundaries are the stream's `result` records; the daemon's teardown closes stdin and terminates) |
| env | `PF_WI_ID`, `PF_DAEMON_ID`, `PF_DAEMON_SOCKET` (the daemon's own socket, so a step's `pf` reaches it), `PI_CODING_AGENT_DIR=<harness-root>/step-agent`, `PI_CODING_AGENT_SESSION_DIR=<harness-root>/step-agent-sessions/<dashified-capsule-dir>` (the capsule's own dir — pi writes sessions flat into it, and the live-transcript locator scans exactly it); all other `PF_*` stripped | the same `PF_*` markers and socket; no `CLAUDE_CONFIG_DIR` (claude resolves `~/.claude` from the inherited `HOME`), `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1` (a step's sub-agents start none of their own; its background tasks are on, a claude task's off with `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`), `CLAUDE_CODE_ENABLE_TASKS=false` (TodoWrite exists only with Claude Code's Tasks family off), `CLAUDE_CODE_HARBOR_KITE=0` (no cross-session messaging inbox: no socket, no `CLAUDE_CODE_MESSAGING_*` in the Bash env; a claude task and a summarize dispatch carry it too), `DISABLE_AUTOUPDATER=1`, …; no credential injected; every inherited `ANTHROPIC_*`, `CLAUDECODE`, `CLAUDE_CODE_*`, `CLAUDE_CONFIG_DIR` stripped (the credential is the `~/.claude/settings.json` `env` block or the operator's OAuth login; that `env` block is the only endpoint source), and so is an inherited copy of any other name the adapter sets (e.g. `DISABLE_AUTOUPDATER`), so each adapter name appears once with the adapter's value |
| transcript | live file located in the session store, copied verbatim to `session/session-<token>.jsonl` at commit boundaries (`runtime/pitranscript.go`) | `~/.claude/projects/<dashed cwd>/<uuid>.jsonl`; resume only if it exists |
| subagents | the subagent extension's children run `--no-session`; the driver records each child's conversation from the step's stdout (`tool_execution_update`/`_end` of `subagent`) into `session/<transcript stem>/subagents/<tool call id>-<i>.jsonl` + `.meta.json`, live; a child is finished only at the call's `tool_execution_end` (a chain step also once the next starts) and its `isError` is its own (`driver/subagentrec.go`; a child conversation past the 4 MiB stdout record bound stops being recorded — a reader then takes the ended call's ok/error) | `~/.claude/projects/<dashed cwd>/<uuid>/subagents/agent-<id>.jsonl` + `.meta.json`, copied at the same syncs as the main session beside the session's first capsule transcript (`runtime/subagents.go`) |

Provider errors (pi, `supervise/pi.go`): a `message_end`/`turn_end` whose message has `stopReason=="error"` is an error signal; an `agent_end` whose last assistant message ended in error and `willRetry=false` ends the turn as failed (rule ① / D7 classification in `v2-converge.md#§2.3`); `willRetry=true` means pi retries itself and the turn is not judged.

`<harness-root>` = `[daemon] harness_root`, default the data dir. The pi step-agent dir is daemon-owned: `auth.json` and `models.json` come from the configured credential source, while `agents/worker.md`, `extensions/subagent/` and `extensions/guard/` are compiled-in resources; operator agents and extensions never replace them. The embedded extension is refreshed by content comparison and atomic replacement, and extra files are pruned only at startup. A configured operator dir without `auth.json` refuses start (`runtime/stepagentdir.go`; rationale `v2-converge.md#§2.7`).

### 7.7 Supervision bounds <!-- §7.7 -->

Rules and causes: `v2-converge.md#§2.3`, bounds `v2-converge.md#§2.4` (code `internal/polyforge/supervise`,
`driver/supervision.go`). Defaults: X silence 10m token-level / 30m message-level; Y tool 30m; T step
90m cumulative (`[daemon] step_timeout`); N driver stall 10m (`[daemon] stall_window`); model-error
grace 1m; per-step failure bound 3 (`DefaultMaxStepFailures`). Timeouts relax (double) and persist in
`execution.json`. The 10s → 5 min backoff is the **push** loop's (§8), not a step bound.

## 8. Capsule and git chain <!-- §8 -->

- Layout: `v2-converge.md#§E` (E.5), constants `internal/common/capsule/capsule.go`; `pending-results/` and `sync/` are defined in `driver/spawn.go` and `runtime/materialize.go`. `.gitignore`: `/repos/`, `/artifacts/release-*/`, `/artifacts/downloads/` (raw downloads), `/sync/` — written at every claim, rewritten at every recovery. A file over `capsule.MaxBlobBytes` never enters the chain: the commit guard leaves it out and lists it in `artifacts/oversize.json` (`gitops/oversize.go`). The capsule's git-dir is external (`<data-dir>/git/<wi>.git`, a `gitdir:` pointer file in the capsule): it is outside the capsule tree, but a step's own `git commit` in the capsule root still reaches it and is published as-is.
- Lifecycle and retention: a claim materializes the capsule at `capsules/<name>` and it stays there through every state, terminal ones included. Only its task clones go: once aihub has recorded the work item `done`, the station deletes `repos/` without anything waiting for it, unless a clone holds unpushed work (below), and a start finishes a deletion that was cut short; `pf run show` then lists no head for them and `pf run check` judges evidence by its presence. The records — ledger, handoffs, evidence, `artifacts/`, `session/` — stay, and a failed or canceled work item keeps its clones. Only a re-claim, a supersede or a claim-close that finds a scene at the path renames it aside (`capsules/<name>.quarantined.<ts>`) together with its external git dir (`<wi>.git.quarantined.<ts>`), all-or-nothing, so the bytes survive. The only polyforge path that deletes or slims the rest of a capsule scene is `pf doctor --prune-capsules` (the `capsule retention` row), which acts on a terminal work item's entries past the 14-day retention: a `done` work item's capsule, live or set aside, is slimmed to `artifacts/` + `capsule.json` (everything else in it, its `.git` pointer included, is removed), a `failed` or `canceled` one's set-aside scene and external git dirs are removed, and a live capsule of a work item that is not `done` is never touched. `pf doctor --prune-repos`, which the station runs once a day, takes only `repos/`, past the same 14 days, from the capsules of `done`, `failed` and `canceled` work items alike, live or set aside. Both refuse a capsule whose `repos/*` task clones hold unpushed work, `--prune-capsules` keeping the work item's git dirs too: uncommitted changes, in the clone or in a worktree linked to it, or commits neither the clone's own nor the mapped workspace's `.repo/<name>` clone's remote-tracking refs carry (read-only, no fetch — a missing object or an unreadable view keeps it; a commit only a tag names does not count, and dot names under `repos/` are deletions cut short). Beside it, `pf doctor --prune-rebuildables` (the `rebuildable artifacts` row, polyforge#127) removes only the rebuildable build products a repository declares (`.polyforge/capsule-gc.conf`, read from the mapped workspace's `.repo/<name>` clone's committed default branch — never a working tree) out of the `repos/*` task clones of a terminal work item's capsules: probe-passing, all-ignored directories only, anchored to their clones, with `artifacts/`, `capsule.json`, the git dirs, the local commits and the git status never touched — never a scene, and nothing at all while the daemon is down. Manual removal outside polyforge must first archive each task repo's unpushed branches (`git bundle create --branches --not --remotes`) and its `refs/pf-wip/*` snapshots: a bare `rm` loses exactly what no remote carries.
- Chain rules (FF-only, no ref deletion, blob ≤16 MiB, no gitlinks), push fencing, push retry schedule, re-claim = clone + task-repo restore, `DAEMON-516/518`: `v2-converge.md#§14.1`. Carrier refs `refs/pf-task/<name>`: `v2-converge.md#§14.2`. Uncommitted-work snapshots `refs/pf-wip/<name>`: `v2-converge.md#§14.3`. The pre-receive hook (`git/hook.go`) is **fail-closed**: `set -u -o pipefail` and an explicit error check on every pipeline/command — a failing check (blob pipeline `rev-list`/`cat-file`, gitlink `rev-list`/`ls-tree`) rejects the push instead of reading an empty result as clean; the proxy caps every smart-HTTP request body at the 1 GiB constant `capsule.MaxGitRequestBodyBytes` (≥10× the carrier blob limit; declared over-cap → `GIT-400` before CGI; chunked over-cap → cut at the cap, the proxy awaits the copy's verdict before answering — http-backend's response headers precede its stdin read, so the verdict cannot be polled off them — the CGI rejects the truncated pack and cleans up itself, proxy answers 4xx, refs unchanged, no residue).
- Local invariants (`internal/polyforge/gitops/gitops.go`): one per-WI git mutex shared by runtime and observe; the chain push is bounded by its caller's context (on its end the push's git process group is killed and the lock released); `index.lock` older than 10m removed at acquisition; local gitlink precheck (`GIT-412`) before the commit and over every commit about to be pushed (an agent's own commit included); a commit a step made on the chain branch is pushed as an ordinary fast-forward commit; an amended already-pushed commit is non-fast-forward and needs a human.
- Push loop (`observe/observe.go`, `observe/monitor.go`): event-triggered on each `execution.json` commit; a failed Version is retried with exponential backoff (10s doubling to 5 min; one `push_failed` per attempt, one `push_backpressure` when the delay reaches its cap); a new Version is pushed at once (only a success resets the delay); 60s per push.

## 9. Memory and recall <!-- §9 -->

Detail: `06-memory-search.md#§1`. Summary (`internal/aihub/memory`): a memory is one `memories` row whose
`content` column holds the document (frontmatter + body; `content_sha`/`content_len` describe it) plus an
FTS5 trigram row (`memory_fts`). Create = one transaction (row + FTS); redact = one transaction (status +
FTS removal; the document stays, never served); no memory file is written or read while serving.
On start, `MigrateContent` fills `content` from the
former memory files for rows that lack it (file bytes verbatim; a file differing from `content_sha` wins;
a missing file leaves the row unserved and is retried next start; the files are not deleted). Search needs `q`;
`match=all` (default) ANDs every token (≥3 runes as FTS phrases, shorter ones as substrings);
`match=any` ORs up to 32 filtered terms (words, plus 3-rune shingles of CJK runs) ranked by bm25 and
examines at most max(100, 10×limit) candidates (rules in `06-memory-search.md#§5.1`); filters, limit
and the in-SQL project narrowing are the same in both modes (single entry `Store.SearchMode`). The
caller's readable project set (key scope ∩ membership, `Server.readableProjects` — one membership
query per request, nil = no narrowing for an unscoped admin, an empty set = nothing readable) is
pushed into the candidate SQL (`projects []string`, IN-narrowed), so unreadable matches cost no
per-candidate membership lookup; the private/admin **visibility tiers** stay in the application
layer (`memVisible`/`memAllowed`).
Both modes order by bm25 weighted by per-type freshness: `rank × (1 + 0.5 × exp(-age_days/stability))`,
except that a `doc.module-map`'s revisions (same `<repo>/<module>` title key) rank at their newest revision's place, newest first
(`06-memory-search.md#§5.1`);
age from `updated_at`, stability rule.*/doc.design/doc.decision none, other doc.* (review, audit) 180d,
experience.* 90d, fact.*/methodology.* 180d, else 90d
(`memory/freshness.go`). A memory written without a title gets one derived from its body's first line
(row only, at create time). Every read face also serves the attribution (polyforge#107):
`owner_display_name` joined live from the users table (an admin rename shows on the next read, no snapshot),
`writer_kind` (`session`/`step`; null on rows written before v0.2.3 or without a writer) and `writer_details`
(the stored detail object, or null); `POST /memories` accepts the optional `writer_kind`/`writer_details`
(`MEM-400` outside the enum, for details without a kind, not a JSON object, or over 4096 serialized bytes),
`writer_kind=` narrows both search modes (the browse `total` counts only the matching entries). The window SQL that adds the two columns — and
backfills the `pf-step-memory:`-keyed rows as step writes — is `deploy/sql/v0.2.3/` (docs/upgrade.md). CLI (`cli/verbs_aihub.go`): `pf recall --project P <query> [--any]` (project must
be mapped; `--any` = `match=any`), `pf remember --project P --type T <content|-|@file>`, `pf memory show <id>`. At claim the
daemon writes `runtime-state/recalled-memories.json` (query = goal + labels, `match=any`, project-scoped, top 10,
1200-rune excerpts; empty list + notice on error or no hits; never fails the claim — `runtime/recall.go`,
`daemon/memface.go`). Deploy aihub before daemons: an older aihub ignores `match` and ANDs, which
leaves the snapshot empty. An AIHub database snapshot contains memories,
not the task repositories (§4.1).

**Browse mode.** The same search route also browses: an empty or absent `q` answers a page of the caller's readable active memories instead of `MEM-400` — descending `updated_at` (default) or `created_at` via `sort` (a keyset walk: the answer carries an opaque `next_cursor` whenever more entries remain, `after` continues strictly after the last returned entry so a write between pages duplicates and skips nothing, a malformed or sort-mismatched cursor is `MEM-400`, past the end is an empty page; `limit` is strict 1..200, default 20). The same filters and read gates as keyword search apply (`type` exact/`X.*`/`*`, `tags` all, `status='active'`, the readable-project narrowing inside the SQL — no per-candidate membership query — plus the visibility tiers), and a non-empty `q` carrying `after`/`sort` is `MEM-400`, so the keyword path is unchanged and cursor-free. A step or task agent holds no AIHub key, and the memory proxies forward no browse parameter.

## 10. Install, release, deploy <!-- §10 -->

Install hosts and manage devices from the Mac app as described in
[Getting started](../../getting-started.md). A built-in AIHub belongs to
the host Bundle. Release the shared AIHub first. See the [release reference](../../reference/release.md).

## 11. CLI verbs and the routing skill <!-- §11 -->

Use `pf help` or `pf help <verb>` for actual commands. The routing skill
under `skills/polyforge/` maps user intent to a command or host page.
The `followup.md` fragment covers the follow-up ledger. The `owner_review` shared
fragment describes the human-only owner-review gate before merge. The
project butler owns orchestration, not a chat agent. For contribution rules
see [docs/contributing.md](../../contributing.md).

## 12. History <!-- §12 -->

Archived (`archive/`, 2026-10-16): `00-architecture`, `02-aihub-core`, `03-execution-capsule`,
`04-local-runtime`, `05-sync-revision-recovery`, `07-deployment-pilot`, `v1-architecture-spec`,
`v1-spec-full`, `v1.5-session-model`, `v1.5-api-contract`, `v1.5-change-coverage-rules` (its rules now
live in [docs/contributing.md](../../contributing.md)). They describe the v0/v1 design (WI Agent, owner
generations, Revision/CAS sync, interactive/batch/drain modes, `pf upgrade`, …). Live mechanisms they
held were moved here or into `v2-converge.md` §14 / Appendix E. Lessons: `v0-lessons-ledger.md`.
