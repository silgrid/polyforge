# execute-intent — owner-directed code work routes into the lifecycle

An execution intent: the owner directs code work on a project repo — change
it, upgrade a library, fix a bug, add a capability. The session agent never
performs that work. Its whole action is routing it into the polyforge
lifecycle: an execution ticket (`pf file create --bundle <lane>`) → `pf
submit` → the station claims it and clones the repos into its capsule.
The project butler directs the lane's steps; you observe (`pf watch`) and answer its parks
with the owner's own words.

## Triggers

- EN: upgrade X / bump the dependency / fix the bug in X / change X in the
  repo / make it do Y / refactor X / add Z
- 中文: 升级 X 库 / 升级一下依赖 / 修一下这个 bug / 改一下仓里的 X / 让它支持 X / 重构一下 X

NOT this fragment: machine setup or upgrading polyforge itself →
`docs/install.md`; cutting a release / deploying a version → the
release route (`verbs/file.md`, `file release`); "run it / submit
it" of an existing work item → `verbs/submit.md`.

## The routing action

1. Pick the lane with the owner. The filing proposal fills two mandatory
   slots before `pf file create` — `Lane + reason` and `Acceptance carrier`.
   Answer both; do not file on prose alone. A lane runs the verification
   its steps declare; a work item chooses no tier.
   - **Lane + reason** — the chosen `--bundle` and one line why; the owner may
     veto or re-route. Apply the filing skill's `Down-lane check` first — judge
     `expected diff size` and `lane risk surface`; with `develop` the default, a
     small, low-risk pure text ticket whose every touched repository declares
     `micro_path=` covering its paths may go to `micro`, but it
     never down-lanes onto a lane whose step table carries no step for the
     acceptance criteria. Shipped lanes: `develop` — **the default** for
     development work (build → review → verification → publish: one build session
     plans against the ticket's `## Acceptance`, writes each unit's test red before
     its implementation and reviews itself; review blocks only on its five classes;
     a ticket without `## Acceptance` stops at build for the owner's list) — and
     `micro` (a pure text change — docs or locale message text, no code,
     config, generated file, test or behavior change — inside the paths every
     touched repository declares with `micro_path=` in its own
     `.polyforge/verify-scope.conf`: fix → review → sync → evidence → publish
     → merge, no verification step, the ticket body as its spec; never for a repository without that
     declaration nor for work on the "never unattended" list, and a criterion
     only a full bar, an e2e scenario or a verification step carries makes the
     ticket ineligible for it).
     `release` is the separate release lane — see the lane table in
     `verbs/file.md`. Every delivery lane can merge unattended, so
     work on `docs/concepts.md`'s "never unattended" list is filed `develop` with
     the content line `confirm_plan: true` (build stops for the owner after its
     plan; the butler requires the owner's reply before proceeding). A project may carry its own
     bundles — when unsure which fits, file with `--suggest-lane` (no
     `--bundle`): the analysis suggests the lane and the owner confirms it.
   - **Acceptance carrier** — every acceptance criterion is written
     `<criterion> — carried by <step id>`, its proof — the command that
     shows it holds and the directory that command runs in — riding before
     the carrier (the slot's shape in `verbs/file.md`), the step id taken
     from the chosen
     lane's step table (the `steps:` list of its `LANE.md`; the lane
     table in `verbs/file.md` names the lanes). A criterion that names no
     step either drops to the evidence that graph actually runs, recorded as
     an explicit waiver proposed to the owner, or the ticket moves to a lane
     whose step table carries it.
2. **Deepening check** — for an execution ticket, deepen the ask before
   filing it: a prompt becomes a question a top practitioner would answer.
   Deeper, not bigger — sharpen the existing ask, add no scope. Put the four
   results in the filing proposal and land them in the ticket `content`:
   - **expert gap** — what a top practitioner would do here that the owner
     did not ask for; it must be backed by the point-② executable references,
     otherwise it is expert theater. Lands in the `content` background.
   - **raw material** — the rawest starting material (log paths, commit ids,
     command output, source files), never a paraphrase or a second-hand
     summary. Lands in the `content` repro pointers.
     Any read of `<workspace>/.repo/<repo>` that feeds this proposal is preceded by
     the session clone sync: SKILL.md session rule 8.
   - **methods and tools** — the deterministic methods and tools verification
     will use.
   - **external oracle** (外部神谕) — what fact *other than the executor or the
     requester* shows the result is right; it must map to a `falsifiable`
     `verification` check and be carried by a step of the chosen lane's step table
     (the `Acceptance carrier` slot), never a self-certifying "it looks
     consistent" statement. Points ③ and ④ land in the `content` acceptance.
   An execution ticket's deepening is present when its `content` carries the
   two sections **gap and oracle** — the gap rides the background, the oracle
   the acceptance. A pure registry / design / tracking
   ticket (no bundle) is a **light ticket** and is exempt.
3. `pf file create --project P [--bundle <lane>] --goal "<one line>"` — `--bundle`
   selects the lane; omit it (or pass `--suggest-lane`, which binds the lane at
   `pf file analysis confirm`) and the project's default workflow (`develop` when unset)
   is bound at `pf submit`; a ticket without a workflow does not run until then
   (a claim without a lane is refused `CORE-409`). Never submit a pure design, decision
   or tracking ticket. Background goes in `--content`, the clone scope in `--repo`,
   dependencies in `--after` (full shape: `verbs/file.md`); the deepening
   results from step 2 land in `--content`.
4. `pf submit <id>` (`verbs/submit.md`) — run its placement precheck first:
   resolve the target workspace in Settings › Workspaces (the mapping in
   `config.toml`) and the repo set from the ticket's `repo_inventory` (else the
   project's repos); ask the owner to confirm before submitting when the
   target workspace differs from the session cwd or a repo clone is
   missing under `<workspace>/.repo/<name>` ("this ticket will land in
   X": machine + workspace), and submit only after the owner agrees.
   Before that submit, the ticket needs its pre-submit analysis — on
   `pf file create` the daemon schedules an analysis task that writes the
   ticket's `## 分析` section itself, and the daemon decides the ticket when
   it finishes (ready, or waiting on the owner's
   `pf file analysis confirm <id>` / `pf file analysis answer <id>`); when the create said 未安排分析, a
   read-only errand in the session's own sub-agent whose report the session writes in; or
   the owner's dated 「免分析」 — and the acceptance and analysis checks of
   `verbs/submit.md` (the analysis check there owns the 9-item report
   format, the boundary against grilling and the pre-submit confirmation
   rule). Then watch and answer its parks (`verbs/answer.md`); the publish
   step's owner-review park is human-only (`verbs/ship.md`), and so are a
   develop build's parks (after the plan: the owner resumes it in free text
   that the build reads).

## The discipline: routing, not executing

Before any `git branch` / `git commit` / `git push` / `gh pr create`, and
before any Edit/Write under `.repo/`, ask: **which execution ticket does
this change hang on?** No answer → file one first (with a bundle) and route
the work through it. Write operations happen only inside the daemon's
claimed work-item worktree (the capsule) — a session that hand-executes
bypasses every gate: no root-cause, no verification, no review, no delivery
record (2026-10-20: a session hand-upgraded a library end-to-end — branch,
tests, commit, push, PR — with no ticket until after the PR; the daemon had
correctly refused the bundle-less ticket, and nothing loaded told the
session not to).

The one way the hands-on work happens in the session is the owner's own
choice: when the owner says to work a ticket in the session, it is claimed
first with `pf submit <id> --session` (`verbs/submit.md`), the work is done in
the session's own working copy (never under `.repo/`), the landing commit
names the ticket and `pf wrap <id>` closes it. Without that claim the rule
above stands.

The other exceptions are delivery mechanics, not execution: merging a
ship-produced PR and resolving its conflicts in the workspace clone stays on
session rule 6's named-WI path (ruling 2, 2026-10-10); execution work never
takes that path.

## Failure branches

Routing failures are the verbs' own: create (`verbs/file.md`) and submit
(`verbs/submit.md`). A refusal — a bundle-less ticket refused, a project
not in the mapping, the daemon down — is never a reason to hand-execute
instead: fix the routing (bind the bundle, add the mapping, have the owner
start the station) or ask the owner.
