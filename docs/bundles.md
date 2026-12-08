# Bundles — authoring a workflow bundle

The bundle-authoring chapter: what a workflow bundle is, the format of
its files, and a worked custom-bundle example whose every file
is the real format — the acceptance test
(`internal/common/workflow/docs_example_test.go`) runs this page's
example through the Go lane loader (`internal/common/workflow`), so the
documented example cannot drift from the actual format. What a bundle IS (the concept) is
defined on the [concepts page](concepts.md); the model-candidate
format is the [config reference](reference/config.md)'s
(`steps:` section) — one authority.

## The layout

A bundle is a directory under the workflows dir of the daemon (the
station's execution engine):

    workflows/
      _shared/               # not a bundle: the shared material
        principles.md       # the engineering principles every step renders
        <name>.md           # shared fragments: blocks several step files
                            # repeat, included by {{<name>}} (no vars entry)
        step-header.md      # the header every step prompt carries: read
                            # handoff.md first, end with pf step handoff
        handoff.md          # the hand-off body's seven-section template
        steps/<id>.md        # shared step definitions
        skills/<name>.md     # shared skills
      _schema/               # not a bundle: the lane file's and the schedule
        workflow-2.schema.json  # file's JSON Schemas
        schedule-1.schema.json
      _schedules/            # not a bundle: the built-in schedules the
        <name>/schedule.yaml # station runs (docs/reference/schedule-contract.md)
      _authoring/            # not a bundle: the authoring skill the host
        SKILL.md            # page's Workflows view gives its AI session
      _official.json         # not a bundle: the official lane set, written
                             # when the Bundle is packed (below)
      develop/               # a lane (the repository's workflows/ only: a
                             # host Bundle ships no lane directory)
        workflow.yaml        # the lane: the steps, their order, budgets, candidates
        README.md            # the lane's narrative (the daemon never reads it)
        fragments/<name>.md  # long vars, read through vars_files
        steps/<id>.md        # one step definition per step id
      ...

polyforge#228 adds no bundle-format change (`none`): the daemon-owned step
agent (the builtin `worker` definition and the embedded subagent extension)
is runtime state under the harness root, not bundle content, and no fragment,
step key or `workflow.yaml` field was added — the pi worker reuses the
existing format and the subagent tool's existing output protocol.

A work item runs the bundle it was filed with (`pf file create --bundle
<name>`). A step with no file of its own in the bundle falls back to the
shared `workflows/_shared/steps/<id>.md` beside the bundles (the
bundle's own file always wins; the lane loader in `packages/pf-core`
applies the rule). The daemon loads the bundles
from the workflows dir the station names — the host Bundle's
`workflows/`, its copy of this repository's `workflows/`. A bundle added
there by hand is part of no release; ship a bundle by adding it under
`workflows/` here and releasing.

A workspace may also keep bundles of its own — user lanes — under
`<workspace>/.polyforge/workflows/<name>/`, in the same format: every work
item of a project that workspace maps resolves its bundle among the
installed bundles plus that workspace's own (a user lane never takes an
installed bundle's name, falls back on the
installed `_shared/` — a
workspace has none of its own — and is snapshotted into the claimed
capsule like any lane). The rules are the [workflow contract
reference](reference/workflow-contract.md#user-lanes)'s.

The shipped bundles: `develop` (the default delivery lane: `build` →
`review` (merge, fixup or redo) → `fixup` (only after a fixup verdict: a
one-round targeted fix, test first, inside the scope review declared) → `sync` (`sync.py` merges the default branch into the branch; the
sync agent resolves a real conflict in place) → `verification` (`verify.py --tier auto`,
light for every ticket; the lane's one waivable gate) → `publish`, which opens the
PR → `merge` (`merge.py` merges it into the default branch under the
server landing lease the lane's `landing_lock` interval holds across sync →
merge, `pf step lock-check` before each real merge; a project may skip it, `steps.<project>.merge.skip:
true`, and its work items then end after `publish`, done with `published`
with the PRs awaiting a human review; a project may also declare the
merge done by a person, `steps.<project>.merge.by: human`, and its work
items wait at the merge step for the person's GitHub merge — the lane
takes the landing and wraps them `landed`, into the integration batch)
— the four mechanical steps agent steps on shared
skills;
[concepts](concepts.md#landed-awaiting-the-full-gate)), `integrate` (the integration
lane: one work item per batch over one target branch — `collect` → `repair`
→ `review` → `land` → `full-gate` → `close`, six agent steps, none of which
asks anyone (the middle two `rewind_only`: the batch's own repair of a red
fixable by tests or documentation alone, and its review — they run only
after the gate's FAIL hands the batch back), gating every landing since the
branch's last batch and handing a red it does not repair over as urgent fix
tickets with known reds; filed by a person with `pf file create --bundle
integrate` and `pf submit`, one unfinished batch per branch;
[concepts](concepts.md#the-integration-lane)),
`rehearse` (the release rehearsal lane: one work item per rehearsal of a
project's newest default-branch commit — `rehearse` → `settle` → `close`,
three agent steps, none of which asks anyone: the repository's declared
release procedure, stopped before anything is published, run at the pinned
head; a red handed over like an integration batch's, as urgent fix tickets
with known reds of source `l3`; one unfinished rehearsal per project;
[workflow contract](reference/workflow-contract.md#release-rehearsal)),
`micro` and `release` (the project-agnostic release flow). The develop,
micro, epic, integrate and release bundles end with the shared `wrap` step
(the `wrap` key; the work item is wrapping up while it runs): the run's
conclusion, a mark for every run note still open, the follow-ups reported
to the project's ledger and the wrap summary, carried out by `wrap.py` (the
[workflow contract](reference/workflow-contract.md#the-wrap-step)). The four delivery
lanes `develop` superseded were removed
(`workflows/_archive/README.md`).
`micro` is the pure-text lane: `fix` → `review` → `sync` → `evidence` →
`publish` → `merge`, no grill, plan or verification step, the ticket body as
its spec — every step an agent step, the four
mechanical ones on the same shared skills as develop's or its own:
`evidence` re-runs fix's evidence plan (`run.py --isolation host --plan-from
artifacts/fix/evidence.json`, the repository's fast phase and declared
micro checks, on the host; the lane's one `waivable`
gate) and `merge` runs `merge.py`. A
repository opts in by declaring `micro_path=` lines (and optional
`micro_check=` commands) in its own `.polyforge/verify-scope.conf`
([config reference](reference/config.md#polyforgeverify-scopeconf--the-verification-bar));
the workflow's `facts.py micro-bounds` judges every changed path against the declaration at
the diff base (`AGENTS.md`/`CLAUDE.md` never in bounds) — `fix` runs it
before completing and `review` runs it again — and a diff that leaves it,
or touches an undeclared repository, is not micro's: `fix` narrows the change
when every acceptance criterion still holds (a noted choice), else parks the
work item for the owner to re-plan it on `develop`.
Their own `README.md` files carry each lane's narrative. Every step of
every lane is an agent step (the daemon runs no step
itself); develop's verification runs `verify.py --tier auto --unit-runs artifacts/build/units.json --analysis artifacts/build/change-analysis.json` through its skill (the build's recorded unit runs ride along; every ticket runs the light tier, an integration batch's fix ticket too). The change analysis's listed tests run beside the plan, add-only, under its supplement cap. The line's `--reuse artifacts/build/scoped-close` reuses a command the build close ran green over the same head and working tree in an equal environment (`scripts/env-fingerprint`), and a check the repository registers with `release_check=` runs on the host when the change touches its paths — red, never skipped, where its prerequisite is missing. develop's `build` and `review`
follow skills too: build records each unit's red-then-green run in
`artifacts/build/units.json` and pushes its branch after each verified unit
(every commit signed with the model's line, `PF_COMMIT_TRAILER` — the push
refuses an unsigned one; its close running the `build` replay, `plan-conformance` and `carries` facts
first, in the hand-off gate's one `facts.py handoff` line, the scoped selection
`fast_checks.py --close-scoped` before them — in the repository's declared verification image when its
HEAD carries `.polyforge/Dockerfile.verify`, the host close otherwise,
the result recording which isolation ran — a green record the change
analysis's `selected`; a
`pre_existing` record, every red its baseline triage proved pre-existing,
hands off `done` citing its result file and merges the same `selected`), and review runs the workflow's `facts.py` (the units' red runs
replayed at their test commits, or at the change's base for a unit declared
`pre_existing_red`), each heavy line under `pf step heavy`.

## workflow.yaml — the lane

The steps, their order, their budgets and their candidates are declared
in the lane's `workflow.yaml`, one YAML mapping — its `steps` array is the
ONLY execution order; the lane's `README.md` is narrative the daemon
never reads. A lane's `workflow.yaml` may open with the line
`# yaml-language-server: $schema=../_schema/workflow-2.schema.json`, so
an editor completes and checks its keys against the JSON Schema the
release generates from the contract registry (`workflows/_schema/`;
a user lane points at the installed release's copy); the loader stays
the judge. The normative contract — every key, the rules the loader judges,
the `WFC-*` error codes, the step interface and how a contract version is
deployed — is the [workflow contract
reference](reference/workflow-contract.md); this chapter walks through the
keys. The daemon reads a lane through one strict loader: an unknown or
removed key at any level is refused, and `pf workflows validate
<lane-dir>` prints every defect a lane has, each with its code, file:line
and YAML path, before a claim ever meets it. The keys:

- `contract: 2` — the workflow contract version the lane targets; a
  contract 1 lane still loads through an adapter (`pf workflows check`
  warns `WFL-101` with what it rewrote), an older one is refused
  (`WFC-102`), a newer one too (`WFC-101`) — a lane that is still a
  `workflow.md` (the lane file of the earlier releases) among them, with
  its rewrite: the frontmatter becomes `workflow.yaml`, the body
  `README.md` — and each key removed before contract 1 — `inputs`,
  `verifies`, `outputs`, `verdicts`, `effects`, `handoff`, `attrs`,
  `on_fail.charge` — is `WFC-111` naming its rewrite; the removed
  `integration` marker is an unknown key, `WFC-111`.
- `name`, `description` — the lane's identity: `name` is the lane's
  directory name.
- `max_rewinds:` — ONE total rewind budget across every gate→target edge
  (`max_rewinds: 2`); required when a step declares `on_fail`, refused when
  none does. Every automatic FAIL counts toward it; a FAIL the gate hands
  off citing the owner's message (`--per-owner`) counts toward nothing.
  `0` parks the work item on its first gate FAIL. With the budget spent a
  gate still hands off its FAIL: the FAIL still sends the work back to the gate's target, and the work item parks in the same step (`blocked` in the capsule, parked at the AIHub, its slot freed) until a person resumes it for one more round, sends it back to planning, or cancels it.
- `uncounted_rewinds:` — the lane's declared class of FAILs charged to no
  budget (`{reason_contains, max}`, develop declares merge's
  default-branch-moved FAIL): a gate FAIL whose one-line hand-off reason
  carries `reason_contains` rewinds spending neither `max_rewinds` nor the
  owner's tally — it counts on its own toward `max` (the default 2), a
  tally `pf watch` shows apart, and past it the same FAIL parks the work
  item exactly like a spent `max_rewinds`. Allowed only when a step
  declares `on_fail`.
- `fits:` — the machine-checkable part of what the lane fits, each key
  optional: `conf_paths` (a `.polyforge/verify-scope.conf` key: every path
  the analysis expects lies inside the paths each touched repository
  declares under it — `micro` declares `conf_paths: micro_path`), `paths`
  (globs of the lane's own, repository-relative) and `max_files` (≥ 1).
  The station checks the analysis's expected paths (`涉及路径：` lines)
  and file count against it: a work item bound to a lane it does not fit
  waits on a person. The analysis that suggests a lane for a ticket filed
  with `pf file create --suggest-lane` reads it beside each lane's
  `description`, which stays the reading of everything else the lane is
  for. A malformed value is `WFC-112`.
- `exclusive:` — `true` holds the lane to one unfinished work item per
  project (no shipped lane declares it): the daemon forwards a
  create on the lane to aihub exclusive, and aihub refuses it `CORE-409`
  `OPEN_ON_BUNDLE`, naming the open work item, while another of the project
  on the lane is not done, failed or canceled. Default `false`; a user
  lane may declare it too.
- `acceptance:` — whether a work item on the lane must list an acceptance
  criterion (`## Acceptance` or `## 验收`) before it runs. `required` is the
  default (not declaring it is the same): `pf submit` refuses an item
  without one (unless `--allow-no-acceptance`), the daemon's auto claim
  skips it, `pf queue` marks it as needing interaction, and `pf file
  create` prints which step carries the criteria. The same lanes carry the
  pre-submit analysis check: `pf submit` also refuses an item whose content
  carries no `## 分析` / `## Analysis` section (unless
  `--allow-no-analysis`), the auto claim skips it, and `pf queue` marks it
  需要交互：未分析; `pf file create` of such an item asks the daemon to
  schedule its analysis task, which the daemon decides when it finishes
  (ready, an independent plan review first, or waiting on the owner's
  `pf file analysis confirm` / `pf file analysis answer`); the auto claim
  skips an item still waiting (`needs_owner`). An item in preparation or
  parked has its analysis re-scheduled with `pf file analysis redo <id>`
  when it was written before the current format or against a stale base: the
  old section moves verbatim to `## 历次分析` and the new draft is decided
  the same way. `none` is a lane with no criterion to list: none of
  this applies — neither check runs. The shipped `integrate` and
  `release` declare `none`; `develop` and `micro` do not. A user lane may
  declare it too; any other value is `WFC-112`.
- `children_branch:` — the branch-name template a sub-ticket of a work
  item on the lane is checked out on: it must carry `{seq}` (the parent's
  seq — polyforge#1 → `epic/1`, one branch for every sub-ticket of the
  one parent) and may carry `{project}` (the parent's project name); the
  rest is literal and the substituted name must be a legal git branch
  ref — anything else is `WFC-112`. The sub-ticket's first claim fixes
  the branch into `runtime-state/target-branch.json` and checks its task
  repos out on it, creating it on each origin from the default branch
  tip with a create-only, non-forced push when the remote does not carry
  it; a claim that cannot read the parent, or the parent's lane, is
  refused. The fixed branch is the sub-ticket's steps' base: their sync
  merges `origin/<target>` (the default branch by nobody), the review
  facts, the change analysis, the verification and the scope engine's
  default base all measure the change from `merge-base HEAD
  origin/<target>`, the PRs target the branch, and the landing its merge
  registers is `state: landed_on_target` (the epic branch's own batch line
  counts its landings). The shipped epic lane declares it (its own work
  items check the branch of their own seq out and merge into the default
  branch) — and that lane is where an owner-confirmed split lands a
  ticket: its first sub-ticket filed `--parent` holds the original out
  of the ready queue, `pf file edit --bundle epic` moves it once held,
  and the decomposition's sub-tickets are filed check-first, one per
  unit (the filing procedure is the routing skill's file verb's, never
  this doc's to restate); a parent whose lane declares none leaves the
  sub-ticket
  untouched — a parent bound to no lane (a registry ticket used as the
  parent) declares nothing the same way: no target-branch file is
  written and the claim keeps the default branch.
- `defaults:` — `model_candidates`, the workflow-level fallback chain
  (the format and the whole precedence chain: the
  [config reference](reference/config.md)), the chain's lowest level:
  the host default chain (the Host `cli.toml`'s `[step_tiers]` `default`
  row) outranks it and the workspace yaml outranks that, so a lane ships
  placeholders and the machine or the workspace names the real models.
  There is no capability tier (polyforge#316): an older lane's
  `defaults.tiers` and a step's `model_tier` are accepted and never read
  (`pf workflows check` warns `WFL-172`). The chain's per-ticket overlay
  is `pf override <id> --step <s> --models …`; a models overlay is
  accepted on a step that already ran or is running too and governs its
  next dispatch (the finished round or live dispatch is unchanged); a step
  the lane will not dispatch again refuses it (polyforge#270).
  `defaults.access` is the lane's layer under every step's own `access`
  (below): a step takes each key it does not declare from it.
- `steps:` — one entry per step, in order. Each entry:
  - `id` — the step id (the step definition file's name).
  - `gate: true` — the step can FAIL the run: it ends its dispatch with
    `pf step handoff --status done` (pass) or `fail` — or, on a gate whose
    next step declares `fixup_only`, `fixup` (a pass with a targeted fix
    owed: that step runs first; any other pass records it skipped). `on_fail: { target:
    <earlier step> }` names the rewind target. Every step starts from a
    clean context, except a rewind's target, which resumes its own
    previous session when it can. The delivery lanes order their gates
    review → verification (the judgment first, then the machine bar on the
    merged tree), and the merge rule needs both coverages — the review of
    the final diff (the end commits stamped on review's `handoff.md`
    section) and the verification of the final tree (the `heads` of
    verification's result file). micro has no verification step: its
    verified head is the `heads` of its `evidence` step's result file
    (`artifacts/run/result.json`). On both shipped lanes `publish` checks
    that result file (or the owner's waiver) first and pushes the head it
    names, and `merge`'s `merge.py` merges only a PR whose head is that
    verified head. A work item that declares an `owner-review:` artifact
    makes publish park the work item before merging, showing the declared
    material; 「过目通过」 lets the merge proceed and 「不通过: …」 rewinds
    to the build step.
  - `waivable: true` — a gate whose FAIL the owner may waive: its agent
    hands off `--status waive` citing the owner's message.
  - `wrap: true` — the lane's wrap step: its last step, run while the work
    item wraps up (no gate, never skipped, one per lane); it hands off
    `done` or `blocked` only.
  - `skippable: true` — a step a project may switch off with
    `steps.<project>.<step-id>.skip: true` in its workspace yaml (the
    [config reference](reference/config.md)): fixed when a work item is
    first claimed, the step is then never dispatched (its execution status
    `skipped`), and the wrap attrs of skipped steps at the lane's end pass
    to the last step that runs (the lane's wrap step aside). A step not declaring it runs on every round
    of the work item — a `rewind_only` declaration alone can hold a step's
    first round back; the shipped lanes declare it on develop's and epic's
    `merge` (micro's `merge` runs whatever the switch says).
  - `fast_check_proof:` — `{result, command}`: the step's `done` needs a
    `pf-step-result/1` result at `result` (verdict `pass`, `heads` carrying
    the repo at HEAD) for every task repo the round changed; a repo left at
    its round's start and a fast-forward need none. The daemon reads the
    file and quotes `command` in a refusal, so no repository's command is
    in the daemon; a `done` the gate would refuse is accepted when it cites
    the owner's release with `--per-owner`, the stamp recording it
    ([reference](reference/workflow-contract.md#step-keys)).
  - `facts_proof:` — `{result, command}`: the step's `done` needs the
    mechanical facts summary `facts.py handoff` writes (a
    `pf-step-result/1` result at `result`, verdict `pass`, `heads` carrying
    the repo at HEAD) for every task repo the round changed; a
    deterministic hit — a unit's commits or red-state replay, an undeclared
    write, an existing test changed outside the plan's write set, an e2e
    suite without `carries:`, a listed test that does not exist — refuses
    the `done` and returns each hit one line beside the result file
    ([reference](reference/workflow-contract.md#step-keys)).
  - `skill:` — the skill the step follows: `<lane>/skills/<name>.md`, else
    `_shared/skills/<name>.md`, rendered after the step definition; a skill
    names the workflow scripts it runs (`commands:`, by file name), each line
    run as written, and says what the step reads and checks before it acts
    and what its hand-off carries.
  - `hub:` — `{verbs, attrs}`: the `pf step hub` verbs the step may call
    (`get`, `list`, `file`, `wrap-attrs`, `batch`) and the top-level attrs
    keys it may write with `pf step hub attrs`: the aihub reads it makes
    and the writes it leaves pending for the daemon. A step with no `hub:`
    reaches aihub only for memories.
  - `access:` — what the step's tools may touch, three optional keys:
    `files` (`any`, the default; `workspace`: write inside the capsule
    only; `read-only`: leave the task repositories under `repos/`
    untouched, `artifacts/` stays writable), `network` (`off`, the default;
    `open` offers the step its harness's web tools) and `deny` (actions
    refused with a reason: a built-in class — `push`, `destructive`,
    `install` — or `cmd:<glob>`). Each key comes from the step's own map,
    else `defaults.access`; a `deny` list replaces the lane's whole. For
    example a review step that only judges: `access: { files: read-only,
    deny: [push] }`. `autonomy`, `confirm` and `enforce` are a session's
    keys and `WFC-112` in a lane (a step runs unattended — list the action
    in `deny` instead). Every value is soft: a shell command goes around
    `files` and `network`, so the key keeps an honest step from an
    accident, it does not enclose it; write generic action classes and
    command globs, never a project's names
    ([reference](reference/workflow-contract.md#access-keys)).
  - `resources:`, `budget.tool_minutes` — the heavy-run admission and
    merge lock a dispatch takes and the step's own tool window: the
    [reference](reference/workflow-contract.md#step-keys). A step that
    runs only some heavy commands wraps each in `pf step heavy --`
    instead of taking the admission for its whole dispatch.
  - `record_proof:` — the step's one record check (a `pf-step-result/1`
    at every task repo's HEAD whose `details.status` names the status
    handed off), needed before its `done`, `fixup` and `fail`.
  - `model_candidates` — the step-level override of the chain.
  - `vars:` — the map the step definition's `{{placeholders}}` render
    with: one lane-specific fact per var, so one shared step text
    carries each bundle's own facts.
  - `vars_files:` — a var whose text is long lives in a file of the
    lane: `vars_files: { judge: fragments/review-judge.md }` reads the
    file (relative to the lane directory, inside it) as the var's value,
    exactly as if it were written in `vars`. A var is declared in one of
    the two, never both (`WFC-112`).
  - `params:` — the step's parameters: each name
    (`^[a-z][a-z0-9_]{0,63}$`) to its lane default, one line of at most
    256 bytes (empty is legal). The difference from `vars`: a var is fixed
    text of the lane, the same for every project and work item; a param's
    value is taken at every dispatch — lane default < project < work item
    (the project's `steps.<project>.<step-id>.params.<name>` in its
    workspace yaml, then the work item's `pf override <id> --step
    <step-id> --param <name>=<value>`; the [config
    reference](reference/config.md#stepsprojectstep-idparams--a-steps-parameter-values)).
    The step's scripts read the final value as `PF_PARAM_<NAME>` (the name
    upper-cased). A name both a var and a param hold, or a param shadowing
    a fragment, is a load error (`WFC-195`); a param no placeholder uses is
    allowed (a script reads it). Use a param for a value a project or a
    work item must be able to change (an image tag, a switch), a var for
    everything else.
  - `budget: { wall_minutes: N }` — the step's wall-budget estimate;
    the step-timeout bound T becomes `max(3 x wall_minutes, T)`.

A step learns what came before by reading `artifacts/handoff.md`, the
work item's one append-only hand-off document, from the top: every
earlier step's section (a daemon-stamped header over the body the step
handed off) and the daemon's rewind events. It ends with exactly one `pf
step handoff`, whose body follows the shared seven-section template
(`_shared/handoff.md`). The daemon renders the same step header into every
prompt (`_shared/step-header.md`), so a step definition never repeats it —
`pf step note` included, the run notes any step records on its own work
item without a `hub:` declaration.

## steps/&lt;id&gt;.md — the step definition

Frontmatter: `name` (the step id) and `description`; no other key. The
body is the step's prompt: what the step agent does, its hard rules, what
it reads first and what its hand-off carries. Two placeholder forms
render before the agent sees it — the loader renders every definition
when it loads the lane, so a placeholder that does not resolve is a load
error (`WFC-195`), never a dispatch failure:

- `{{<name>}}` with a `workflows/_shared/<name>.md` beside the bundles
  — a shared fragment: a block several step files repeat lives once in
  the fragment and every step file includes it (`{{principles}}`, the
  engineering principles every bundle shares, is one). No `vars` entry
  declares it; the loader renders the fragment's trimmed text, verbatim
  and never re-scanned. A declared var that shadows a fragment file is a
  load error. A fragment may also carry advisory text — develop's build
  renders `{{readability_checklist}}`, a checklist no gate reads (polyforge#236).
- `{{<name>}}` — any other placeholder renders with the workflow.yaml
  step entry's `vars` (and `vars_files`) or `params`. Rendering fails
  closed both ways: a placeholder with neither a var, a param nor a
  fragment file, and a var no placeholder uses, are both load errors — a
  typo cannot ship a half-rendered prompt.

A var and a fragment render once, when the lane loads; a placeholder
naming a param renders with the param's final value of the dispatch: the
load checks it with the lane default, and each dispatch renders the
definition again at its own final values — the step's prompt and the
capsule's `workflows/_rendered/<step-id>.md` its sub-agents read alike.

## The worked example: a custom `apidocs` bundle

A repeated flow — "regenerate this repo's API reference docs" — walk it
once on a delivery lane, then sediment it into its own small bundle.
Three steps: scan the surface, regenerate the reference, verify the
build. The `workflow.yaml` (its `steps` array is the execution order):

```
contract: 2
name: apidocs
description: Regenerate a repo's API reference docs from its code - scan the surface, regenerate the reference, verify the build. A small custom lane for a repeated docs flow.
max_rewinds: 2
defaults:
  model_candidates: [pi:prov/model-a, pi:prov/model-b]
steps:
  - id: scan
  - id: regen
  - id: verify
    gate: true
    on_fail: { target: regen }
    model_candidates: [pi:prov/model-b, claude:claude-opus-5-5]
    access: { files: read-only, deny: [push] }
    vars:
      checks_file: artifacts/verify-checks.md
```

Its `README.md` tells the flow for a reader: scan writes
artifacts/scan.md, which regen reads by that path; verify gates the build
and rewinds to regen on FAIL, its file tools leaving the task repositories
as regen left them (`access`); every step reads artifacts/handoff.md first
and ends with pf step handoff.

The step definitions, one file per step id — `steps/scan.md`:

```
---
name: scan
description: Scan the repo's API surface and write artifacts/scan.md - every public entry point the reference must cover, with file paths.
---

# scan

You run first in this lane. {{principles}}

Scan the repo worktree declared for this work item (repos/<name>/)
for its API surface: every public entry point the reference docs
must cover. Write the findings to artifacts/scan.md, one section per
area, each entry naming its file path and its exported shape.

Work only inside the capsule and commit nothing. Hand off done with
artifacts/scan.md as evidence; your conclusion names the areas found.
```

`steps/regen.md`:

```
---
name: regen
description: Regenerate the repo's reference docs from the scan's findings, one compilable commit per regenerated page.
---

# regen

Read artifacts/handoff.md, then the scan's findings (artifacts/scan.md).
Regenerate the reference docs the repo owns from the worktree's code,
keeping every page's existing shape, and commit each regenerated page as
one compilable unit whose message names this lane.

On a re-run, answer each point of verify's FAIL in your body's reply to
the previous round. Hand off done when the build is green; the daemon
stamps your commits on the section.
```

And the gate, `steps/verify.md` — the `vars` of its workflow.yaml entry
render into it:

```
---
name: verify
description: Gate the regenerated reference - run the repo's build and doc checks on the tree the regen step left.
---

# verify

You are the lane's gate. {{principles}}

Read artifacts/handoff.md and check that the tree is at the end commits
stamped on regen's last section. Run the repo's own build and doc checks
(the full bar its CI runs) on it, each in the foreground, and list each
command with its exit code in {{checks_file}}.

Hand off done with {{checks_file}} as evidence when every check passes;
otherwise hand off fail, naming each failing check: the run rewinds to
regen.
```

Check it with `pf workflows validate workflows/apidocs` (the daemon's own
loader: every defect at once). Ship it by adding `workflows/apidocs/`
under this repository's `workflows/` and releasing — the host Bundle of
that release carries it beside `_shared`, and only then does `pf file create --bundle apidocs` resolve
it. Nothing here installs or ships with a release by itself. To keep it
in one workspace instead, place the same files at
`<workspace>/.polyforge/workflows/apidocs/` (a user lane): the work items
of the projects that workspace maps resolve it at their next claim, and
`pf workflows validate` in the workspace judges it with the rest of its
lane set.

## Checking and simulating a custom lane

A custom lane — a user lane one workspace keeps by hand, or a draft in the
host page's Workflows view (an AI session that edits a draft only through
patches these checks pass; the session's instructions are the release's
`workflows/_authoring/SKILL.md`) that is published to AIHub — is judged by
three read-only verbs before it is published
([commands reference](reference/commands.md#pf-workflows-show--one-lane-as-the-loader-read-it)):

- `pf workflows show <lane> [--cwd <dir>]` prints the lane as the loader
  read it: every key, where each step's definition and skill resolved
  (the lane's own file or the shared tree's), every file with its sha256
  and the model chain each step resolves to on this machine.
- `pf workflows check <lane-dir>` is the authoring lint: rules stricter
  than the contract, with `WFL-*` codes outside it. It wants a
  `budget.wall_minutes` on every step, admits none of the epic keys
  (`epic`, `children_branch`, `resume_reset`), keeps the files to the
  authoring layout (`workflow.yaml`, `README.md`, `steps/*.md`,
  `skills/*.md`, `fragments/*.md`, `tests/*.yaml`, `scripts/*.py`), and
  reports the rewind bound, steps that resolve to no real model on this machine
  and merge-class steps with no protected stop before them. A custom lane
  may carry `scripts/*.py`: check lists every script with its sha256 and
  the steps that run it, beside the high-risk keys (`hub.verbs`,
  `hub.attrs`, `resources.locks`, `exclusive`, `landing_lock`,
  `human_mergeable`, `waivable`, `*_proof.command`), and a person reads
  every one in full before the lane is published.
- `pf workflows simulate <lane-dir> --scenario <file|dir>` runs test
  scenarios through the real execution driver over stub steps in a
  temporary capsule. No daemon, aihub or repository is involved, and no
  lane script, proof or command ever runs: a step's result is the
  scenario's word, done when it says nothing. `--auto` adds generated
  scenarios: all green, each gate failing once, the rewind budget spent,
  each skippable step skipped, each human-mergeable step done by a person.

A test scenario is a file `tests/<name>.yaml` of the lane — for the
`apidocs` example above:

```
name: verify-fails-once
work_item:
  goal: Regenerate the client library's API reference
  body: |
    ## Acceptance
    - AC1 every public entry point has a reference page — carried by regen
    - AC2 the docs build is green — carried by verify
script:
  verify:
    - fail: the docs build reports two broken links
expect:
  steps: [scan, regen, verify, regen, verify]
  final: completed
  rewinds: 1
```

`script` lists, per step, the outcome of each of its dispatches in order:
`done` (or `{done: <summary>}`), `{fixup: <reason>}` (a gate's pass that
runs the `fixup_only` step after it), `{fail: <reason>}` (a gate's),
or `{blocked: <reason>}`; past the list a step hands off done. A fail on a spent rewind budget rewinds once
more and stops the run `blocked`, as the work item would park. `project.steps.<step>` sets what a project's workspace yaml would:
`skip: true` on a skippable step, `by: human` on a human-mergeable one,
`params`. `expect` names what the run must come to — the steps started, in
order (`steps`), the final state (`final`: `completed`, `failed_gate`,
`cancelled` or `blocked`) and the number of rewinds — and a scenario whose expect does not hold fails. Check reads
the same files statically: each is a valid scenario of the lane, and on a
lane that requires acceptance each criterion of its work item names the
step that carries it.

The host page's Workflows view keeps each revision of a draft in a mirror
of a workspace (`<drafts>/<id>/rev/<n>/ws/.polyforge/workflows/<lane>/`), so
`pf workflows validate` judges the draft as a user lane, and publishing it
uploads the reviewed revision to AIHub as a public workflow's next version
(below) — the same judgment and review as `pf workflows publish`. The view
never writes a workspace: a user lane kept by hand stays as it is, and a
draft copied from it is how it moves to AIHub.

## Publishing and installing a workflow

A workspace's user lane runs only on the hosts that map that workspace.
To share a lane, publish it to AIHub's workflow registry: a published
workflow has a name unique across the AIHub (the lane name rule, never a
built-in lane's name) that everyone on the AIHub sees, versions that
never change once published, and an original publisher: only that user
adds versions; anyone else clones it into a workflow of their own. A
lane is installed once for the whole AIHub: every project of it may then
choose it. A host Bundle ships no lane: it carries the shared trees and
the official set naming the lanes its release made, and a host installs
those from a market (**Initializing a host's lanes**, below). Only a
development checkout's `workflows/` holds built-in lanes.

```
pf workflows publish .polyforge/workflows/apidocs --install    # the first version, apidocs@v1, installed at once
pf workflows publish .polyforge/workflows/apidocs --base v1    # the next one, reviewed against v1
pf workflows clone develop --as my-develop --out .polyforge/workflows
pf workflows clone apidocs@v1 --as my-apidocs --out .polyforge/workflows
pf workflows install apidocs                                   # or apidocs@v2: install, upgrade, move
pf workflows --installs                                        # the AIHub's installs, newer versions
```

- **Publish** judges the lane the way a claiming host will — the loader
  over the host's built-in shared tree (`_shared` never travels: a public
  lane's definitions, fragments and scripts fall back on the claiming
  host's Bundle), then `pf workflows check` — and prints the whole diff
  against the newest version and the review list before it uploads.
  The name is the lane's name. The first version may carry `--install`
  (an admin or a project maintainer): v1 is installed in the same step.
  A new version names the newest version it was reviewed against
  (`--base v<N>`); a stale one is refused, so two publishers never
  overwrite each other unseen.
- **Clone** derives a new workflow from a built-in lane of the host
  (a development checkout's) or a public version (a deleted workflow's too, to take
  over its maintenance): the files land as `<dir>/<new-name>/` with
  their `name` changed, and clone prints the `publish` that creates the
  new name with its derivation record (`--derived-from`). Nothing is
  written to AIHub until that publish.
- **Install** (an admin or a project maintainer) makes one version
  choosable by every project's new work items; a work item pins the
  version when it binds its lane and keeps it from its first claim on,
  so the host that claims it — any host — fetches exactly that version
  by its content hash. Installing a newer version is the upgrade: it
  re-pins the work items that were never claimed (`--no-repin` keeps
  them; a maintainer's re-pin reaches the projects it maintains), and
  nothing upgrades on its own. **Uninstall** takes the choice away;
  pinned work items keep running.
- **Delete** (the publisher or an admin) retires a workflow for good: no
  new install or pin, the name never reused, every version still
  readable so a pinned work item still runs.
- **The workflow market** (the host page's 工作流 › 工作流市场) lists every
  lane of the AIHubs a workspace maps, and those of a public AIHub's
  market (its admin opens it — `pf workflows market --open`, or the switch
  on that AIHub's tab here; the host's 设置 › AIHub names it, or turns
  it off). A lane of the public market is copied into your AIHub as a new
  workflow after the same review — its content hash and every script
  confirmed one by one — and installed for every project; the copy
  records where it came from (`market:<origin>/<name>@v<N>#<hash>`), so
  work items never depend on the public AIHub. The version a host takes
  is the one its own release names as official (below), else the newest
  whose `contract` this host reads; a lane none of whose versions runs
  here is listed with the reason (for example 最新 v5 需要契约 3，本主机支持
  1–2，请升级主机) and cannot be copied.
- **Official lanes.** A host Bundle carries `workflows/_official.json`,
  written when the Bundle is packed and covered by its signature:
  `{version: 1, release, lanes: [{name, kind: lane|schedule, hash,
  contract}], history: [{name, hash, release}]}` — every lane and schedule
  the release ships with its content hash (the hash its market archive
  carries, kept by a copy under its own name), and every official hash of
  the releases before. A copy or an install of a version whose hash the
  set names (this release's or an earlier one's) is official: the review
  is a summary marked 官方 with nothing to confirm item by item, and its
  looser access counts as confirmed on this host (the claim does not
  park). Any other version — a copy under another name, a newer version
  than the host's release, a third party's lane — keeps the full review.
  A host without the file (a development checkout) or with one it cannot
  read treats nothing as official.
- **Initializing a host's lanes.** A new host has no lane until the
  official ones are installed: `pf workflows market --init [--url
  <market>]`, the host page's 工作流 › 初始化车道 (also a step of 设置 ›
  入门, the fix of the health check's 可用的工作流 row, and the 建工单
  dialog's pointer when no lane is offered) copies every official lane
  the host's set names from the market — the public AIHub unless named —
  into the AIHub at the version the set names and installs it for every
  project. A lane the AIHub already installs is left as it is, one it
  carries at that version is installed, another lane of that name is
  reported and never overwritten. `pf doctor`'s `lanes available` row
  warns while a mapped project has no lane. Offline, a team mirrors the
  market: its admin initializes the team AIHub once and opens its market,
  and every other host names the team AIHub as its market (设置 › AIHub)
  or passes it as `--url`.
- **A built-in pin on an upgraded host.** A work item pinned to a built-in
  lane (`{source: builtin, name}`) runs, on a host whose Bundle no longer
  ships that lane, the project's install of that name whose content hash
  the host's official set names; with no such install the claim refuses it
  (`WFC-123`, naming the official lane to install) and it stays queued.

Clone and install judge the version on the host they run on and refuse
access looser than the default unless it is confirmed (`--yes`). The
commands' flags, documents and refusals are the [commands
reference](reference/commands.md#pf-workflows-publishcloneinstalluninstalldeletemarket--the-aihub-workflow-registry)'s.

## Sedimenting a flow into a bundle

When the same flow is walked repeatedly — the same kind of request,
again and again, on the same repo — read this chapter and propose
sedimenting the flow into a custom bundle of its own: name the steps,
their order and gates after the way the flow actually runs, reuse the
shared step definitions where one fits, and keep the bundle small (a
flow that needs a spec and an independent review is the default
lane — `develop` — not a custom bundle). Filing the repeated flow on its bundle
makes every later walk one submit away.