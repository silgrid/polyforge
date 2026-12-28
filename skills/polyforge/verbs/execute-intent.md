# execute-intent — owner-directed code work routes into the lifecycle

An execution intent: the owner directs code work on a project repo — change
it, upgrade a library, fix a bug, add a capability. The session agent never
performs that work. Its whole action is routing it into the polyforge
lifecycle: an execution ticket (`pf file create --bundle <lane>`) → `pf
submit` → the station claims it, clones the repos into its capsule and starts
its ticket butler, which directs the lane's steps; you observe (`pf watch`) and answer its parks
with the owner's own words.

## Triggers

- EN: upgrade X / bump the dependency / fix the bug in X / change X in the
  repo / make it do Y / refactor X / add Z
- 中文: 升级 X 库 / 升级一下依赖 / 修一下这个 bug / 改一下仓里的 X / 让它支持 X / 重构一下 X

NOT this fragment: a change whose outcome is still open
(「我觉得 X 有点问题，想改一下」) → `skills/ticket-talk/SKILL.md` first; one
already spelled out (「把 X 的超时改成 30 秒」) stays here. Machine
setup or upgrading Polyforge itself → the Polyforge app and the host's own
page; cutting a release /
deploying a version → the release route (`verbs/file.md`, `file release`);
"run it / submit it" of an existing work item → `verbs/submit.md`.

## The routing action

1. Pick the lane with the owner. The filing proposal fills two mandatory
   slots before `pf file create` — `Lane + reason` and `Acceptance carrier`.
   Answer both; do not file on prose alone. A lane runs the verification
   its steps declare; a work item chooses no tier.
   - **Lane + reason** — the chosen `--bundle` and one line why; the owner may
     veto or re-route. Apply the filing skill's `Size and risk` section first:
     when the project carries lanes of its own or you cannot tell which lane
     fits, compare them there and recommend one. Never choose a lane whose step table carries no step for the acceptance criteria.
     Shipped lanes: `develop` — **the default** for
     development work (build → review → sync → verify → publish → merge: one build session
     plans against the ticket's `## Acceptance`, writes each unit's test red before
     its implementation and sends finished units to review; review blocks only on its five classes;
     a ticket without `## Acceptance` stops at build for the owner's list); `integrate`
     and `release` are in the lane table (`verbs/file.md`), and `epic` is bound
     only after the owner confirms splitting the work into children.
     Every delivery lane can merge unattended, so
     work of these kinds, which must never merge unattended, is filed `develop`
     with the content line `confirm_plan: true` (build stops for the owner after
     its plan):
     - release or deploy work;
     - schema or data migration;
     - credentials and the permission surface;
     - removing features or weakening guarantees the ticket does not name;
     - security-related changes;
     - large cross-repo changes.

     Nothing enforces this list: the line in the content is what stops the
     build. To decide at merge time instead, the owner sets human merge
     (`workflows.<lane>.step.merge.by = "human"`). A project may carry its own
     bundles — when unsure which fits, recommend one and ask the owner.
   - **Acceptance carrier** — every acceptance criterion is written
     `<criterion> — carried by <step id>`, its proof — the command that
     shows it holds, the directory that command runs in and the result to
     expect — riding before
     the carrier (the slot's shape in `verbs/file.md`), the step id taken
     from the chosen
     lane's step table (the `steps:` list of its `LANE.md`; the lane
     table in `verbs/file.md` names the lanes). When no step carries a
     criterion, either the ticket moves to a lane whose step table does, or
     the owner agrees to go without that check and the `content` says so.
2. **Deepening check** — for an execution ticket, deepen the ask before
   filing it: a prompt becomes a question a top practitioner would answer.
   Deeper, not bigger — sharpen the existing ask, add no scope. Put the four
   results in the filing proposal and land them in the ticket `content`:
   - **expert gap** — what a top practitioner would do here that the owner
     did not ask for; it must be backed by the raw material of the next point,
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
     consistent" statement. This point and the one before it land in the `content`
     acceptance.
   An execution ticket's deepening is present when its `content` carries the
   two sections **gap and oracle** — the gap rides the background, the oracle
   the acceptance. A pure registry / design / tracking
   ticket (no bundle) is a **light ticket** and is exempt.
3. `pf file create --project P [--bundle <lane>] --goal "<one line>"` — `--bundle`
   selects the lane; omit it and a passed plan review binds the project's default workflow
   (`develop` when unset); a ticket without a workflow does not run until then
   (a claim without a lane is refused `CORE-409`). Never submit a pure design, decision
   or tracking ticket. Background goes in `--content`, the clone scope in `--repo`,
   dependencies in `--after` (full shape: `verbs/file.md`); the deepening
   results from step 2 land in `--content`.
4. Talk the ticket through with the owner and have its
   plan reviewed (`skills/ticket-talk/SKILL.md`): your own read-only sub-agent
   looks for holes, and `pf file review <id>` records the conclusion
   (`verbs/submit.md` owns its checks and the `## 分析` format). The ticket then
   waits in `needs_owner` until the owner says 「可以跑」.
5. `pf submit <id>` (`verbs/submit.md`) — run its placement precheck first:
   resolve the target workspace in Settings › Workspaces (the mapping in
   `config.toml`) and the repo set from the ticket's `repo_inventory` (else the
   project's repos); ask the owner to confirm before submitting when the
   target workspace differs from the session cwd or a repo clone is
   missing under `<workspace>/.repo/<name>` ("this ticket will land in
   X": machine + workspace), and submit only after the owner agrees.
   Then watch and answer its parks (`verbs/answer.md`); the publish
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
choice: 「不走工作流」, 「你直接改」, 「在会话里做这张票」. It skips the workflow, never the
ticket: skip the routing action above and follow `verbs/submit.md`, "Working a
ticket in this session" — ticket, `pf submit <id> --session`, the work, `pf wrap
<id>`. Without the owner's words and that claim the rule above stands.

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
