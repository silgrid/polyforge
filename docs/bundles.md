# Bundles — authoring a workflow bundle

A workflow bundle is a directory, not a program. `LANE.md` holds the steps,
their order, what each owes and the hard limits. How the agent that runs it
decides (what runs in parallel, how rework goes, when to ask) goes in
[`AGENT.md`](reference/workflow-contract.md#the-agent-that-runs-it-agentmd).
Write the work for each session in a brief such as `steps/check.md`. A tool
step needs no agent unless you want a session to handle a case such as a sync
conflict. A step that only has to be run, not judged, can be [your own
script](reference/workflow-contract.md#your-own-script): `run: scripts/collect.ts`.

## Write and edit

Open **Workflows**. A host has one set of workflows, shared by every
workspace and project: the built-in lanes of the host package and your own
lanes. Built-ins can be edited directly into local versions (the first save
creates a new version; later saves can overwrite the active version or add a
new one, and you can switch back to official at any time); you can also
duplicate one under a new name or start a new lane in an edit copy. For a small
example, save the three files in [A user lane, end to
end](reference/workflow-contract.md#a-user-lane-end-to-end). They make a
working `notes` lane with two independent sessions. In Claude or Pi you can
also ask the agent to use the [lane-authoring skill](../skills/lane-authoring/SKILL.md).

Your lanes are written under `<state>/engine/custom-workflows/<lane>/`, in the
[host's state directory](install.md); `pf workflow list` prints that directory as
`custom_dir`, the name used below. The name in the header must match the
directory. Edit copies live under `<custom_dir>/_drafts/<wf_id>/` with metadata in
`_drafts/<wf_id>.json`; the copy's `LANE.md` header names the lane, not the id.
The station manages `_drafts/`, `_butler/` and `_versions/` (`lanes.json` with ids, sources
and version history, and the immutable content library `content/`); do not edit
them by hand. `_shared/` is yours: a brief `_shared/…` a lane names but does not
carry is read there. A custom lane is an independent copy: a changed built-in
is not merged into it.

Any saved local version of a workflow can also be published to a shared team
AIHub and installed on other hosts from the shared AIHub tab. Publishing
uploads the version's `LANE.md`, step briefs, `AGENT.md` and `scripts/` (never
`trial.yaml` or per-project settings), and locks that version against
overwriting. A workflow installed from AIHub is managed like a built-in: its
installed copy is the official version (`AIHub <version>`), its name cannot be
changed in place, edits save as local versions, and upstream updates notify you
to inspect the diff and choose whether to adopt the new version or keep yours.

New, duplicated or renamed custom lanes cannot take a built-in's name; editing
a built-in keeps its name and writes its local version. A custom lane already there
with a built-in's name is treated as that built-in's local version, and a host
upgrade notifies you when the official built-in changes without overwriting your
version.

Copies are not claimed by work items, and per-file autosave writes only the copy. A save
waits while its workflow session is replying and writes directly,
either creating a new version (`YYYYMMDD.N`, host timezone) or overwriting the active
version when editing began (keeping its label and timestamp); version history,
switching versions, returning to official, comparison and starting from an older
version read the content library. A copy must carry every brief it names, `_shared/…` ones
included: a save looks only inside the copy, though `pf workflow validate`
also finds the ones in `<custom_dir>/_shared/`.

The common and ticket butler handbooks are separate. An edited
`_butler/common.md` or `_butler/ticket.md` under `<custom_dir>`
replaces its shipped counterpart for every project of the host. Put project workflow decisions in the lane,
not the handbooks: changing **when to publish** in one lane should not change
any other lane.

## Turn a repeated task into a lane

Suppose a team wants every note checked against its goal before posting.
Start with `notes` and make the draft a file that can be inspected later:

1. Add `owes: [{file: artifacts/note.md}]` to `draft` in the YAML header.
   In `steps/draft.md`, tell the agent to write that file before handoff.
2. In `steps/check.md`, have a fresh reader compare the file with the
   ticket. Require a `verdict` field in its handoff by adding
   `owes: [{handoff: verdict}]` to `check`. Ask for a header with a line
   `verdict: accept` or `verdict: redo` between two `---` lines. With no `metric` on `check`,
   any verdict value is accepted; a step with `metric: review` is held to `merge`, `fixup` or `redo`.
3. In the body, say when the butler may post the note. Require a current
   file and an accepting verdict. Say how to describe omissions to the
   drafter, and what to ask the owner on a second rejection. Keep
   `back: [draft]` on `check` and `max_rework: 1` on the lane.

Session steps in a ticket have fixed member addresses from the moment it opens;
each brief and the ticket butler's opening carry the address book, and a letter
from a same-ticket member or the ticket butler wakes a sleeping step. A woken
step is not formally dispatched (round 0): it may read, run checks, reply and
write its own `artifacts/`, but does not change the code under review or commit
and cannot hand off; only the step the butler dispatches can hand off. Say in
the lane body who writes to whom and when, and use `--resume` on a dispatch when
the formal round should continue the woken session. An exclusive action step
(`alone: true`, such as ticket `sync`, `publish` and `merge`) stops awake
members while it runs, while non-exclusive background actions and script steps
leave awake members running; `pf run stop` stops them only for that moment (later
mail wakes them again; pause or park the ticket to keep it stopped).

The page draws the workflow as a DAG: a step without `next` connects to the
next item in `steps`, `next: []` marks a terminal step, and non-empty `next`
entries (step IDs or `{to, when?}`) declare explicit forward branches and
reconvergences. Conditional steps reachable only through conditional branches
are shown as dashed branch nodes and excluded from main-path step counts.
Optional top-level `pipelines` entries (`{steps, concurrent?, progress, label?}`)
group two or more `session` steps that process units in parallel or pipelined
fashion and point to a capsule-relative `format: 1` JSON progress file
(`{"format": 1, "units": [...]}`) that `GET /api/polyforge/runs/{wi}` reads for
unit progress display. `back` draws return arrows outside the main graph.
`next`, `pipelines` and `back` advise the butler and drive diagram layout,
unit progress and validation; they do not constrain engine dispatch. The butler
chooses `--rework draft` and explains why. The guard counts that decision
and parks an item that would exceed its allowance. It never judges the
quality of the note.

For a check that runs a command, require a labelled evidence row instead
of a sentence saying it passed. For example, ask for `evidence:lint` and
have the session run `pf step run --label lint -- npm run lint` in the
project repo. Write the accepted exit and the response to failure into
the lane. A failing run has evidence too. For a whole verification tier,
ask for `plan-light` and have the agent run **each** command returned by
`pf step plan --tier light` with that label. Use `--heavy` on heavy
commands and `--exclusive` on those the plan marks exclusive. A script step
declares any `inputs` and non-exclusive `actions` in `LANE.md` and records real
command evidence through `record()` (returning `done` alone writes only a
`synthetic: true` step row, which satisfies `evidence:<step>` without counting
as merge commit verification). A Step's handoff is a formal record only and creates no private
message; ordinary mail to a Step opens after its brief is accepted, and a
formal owner answer precedes it only on resume, including direct recovery
of the interrupted Step on the same claim and session.
See the [step interface](reference/workflow-contract.md#the-step-interface)
for the three handoff statuses and evidence checks.

## Checking a custom lane

Save in the editor or run:

```sh
pf workflow validate <custom_dir>/notes
pf workflow trial <custom_dir>/notes
pf --json workflow show notes
```

To check an edit copy offline, pass its path under
`<custom_dir>/_drafts/<wf_id>`: validation reads the name from its
`LANE.md` header and prefers the copy's own `_shared/…`, falling
back to `<custom_dir>/_shared` when it is absent.
Validation reads the header and checks the brief references, `next` targets
and forward acyclicity, and `pipelines` (`session`-only steps, disjoint
segments, `concurrent` subsets and relative `progress` paths). Try spelling
`draft` as `drafft` in `back`: that target is absent, so validation fails.
It will **not** object to an impractical order, a vague brief or a missing
human checkpoint. Read the [six body sections](reference/workflow-contract.md#body)
as a reviewer would: if the command fails, is there enough information to
choose a next step without guessing?

### Trial run

A trial run walks the lane on paper in a few seconds: no session, no model,
no real repository or ticket. Lanes that require a ticket or whose `trial.yaml`
uses `code` use a throwaway Git repository and the merge, completion
and rework checks a real ticket meets; other lanes run the engine's completion
and rework checks without creating a Git repository.
It finds what a format check cannot: a file one of the
paths never delivers, or a verification that ran before the last sync. Press
**试跑** on the Workflows page or run `pf workflow trial`; the page draws each
path on the flow chart and says where it stopped and why.

It reads `trial.yaml` beside `LANE.md`. The agent that writes the lane writes
this file too, so you do not have to. When a lane has none, the page offers
to ask the agent for it. The file has four paths, `normal`, `rework`, `failed`
(a step fails) and `empty` (nothing to do), or one sentence saying why a path
does not apply; the format is in the
[workflow contract](reference/workflow-contract.md#trial-data). It is saved with
the lane but changes neither its version nor a running ticket.

A trial run does not check the prose, sync conflicts, queueing, whether publish
and PR checks pass, the wrap registration, steps a project skips, human merges,
permissions or time limits. Passing does not promise a smooth ticket, and
failing does not stop you from saving. For the rest, run the lane on a
disposable item and inspect its handoffs, evidence, decisions and final artifact.

## Workspace rules and Step access

A session step reads the workspace `AGENTS.md` (the project's workspace for a ticket, or the run's workspace for a standalone run), not
the capsule: Pi steps append it when their native loader does not already
read it, while Claude Code, Antigravity and Codex steps receive the mapped rules
once in the step brief (Antigravity's fixed system prompt only points at the
prompt instructions). Ticket steps running over repositories also read each
repository's `repos/<repo>/AGENTS.md` (else `CLAUDE.md`), while standalone
workflow steps have no repositories and receive only generic working principles
(`principles.md`) and `run-step.md`. Antigravity steps require an explicit `access.network: open`
with permissions the runtime can satisfy; the default `network: off` refuses
Antigravity before dispatch, and a model override refuses promoting Antigravity
to primary or adding/swapping in a new Antigravity candidate on such a step
(pre-existing Antigravity fallbacks may stay in non-primary slots while other
models are reordered). One-shot tasks skip candidates whose harness cannot
run tasks (Antigravity); shared model chains keep it for the uses it supports
and skip it for tasks. A Codex step takes either `network`; `off` turns off its web
search, not the network of its commands, as with Claude Code. An agent the step
[sends out](reference/workflow-contract.md#sending-out-agents) gets no more than the step has, so without
`network: open` it has no network either.

## Parameters and preparation

- `params:` — use string defaults. Precedence is lane default < project < work item.
  Project values are each host's own, in its project settings under
  `workflows.<lane>.step.<id>.params`.
  The effective value reaches the step as `PF_PARAM_<NAME>`; the text of a
  brief is not a template. Keep model choices in Settings, not in the lane.
- `acceptance: required` is the default. Include acceptance criteria and a
  `## 分析` section (a missing one is shown as 需要交互：未分析), and have the
  plan reviewed in the session (`pf file review`) before submission. With
  `acceptance: none` neither check runs and the ticket is ready once the lane
  is bound. Keep any owner-review gate explicit in the body.

## Delivery conventions

- In `develop`, the header declares `pipelines` over `[build, review]`
  (`concurrent: [build]`, `progress: artifacts/build/units.json`) and explicit
  `next` edges (`review → sync`, `verify → publish` / `diagnose → publish`) so
  `diagnose` is recognized as a conditional branch outside the 6-step main path.
  Build works through the execution table's units (in
  parallel worktrees when there is more than one), records unit progress in
  `artifacts/build/units.json` (`format: 1`, preserving all resume fields and
  mapping the six business statuses to `(step, state, note)`), puts ordinary
  acceptance commands into `artifacts/build/change-analysis.json` (`file` and
  `marker` optional, verified when given), and sends each unit to review as it
  finishes;
  review uses one session for the whole ticket with
  `fields: {verdict: {in: [merge, redo], pass: [merge]}}` and returns a
  rejection to build — there is no fixup step. After sync, `verify` runs as a
  script (`scripts/verify.ts`, calling the ticket `checks` action) that runs
  light checks up to 4 in parallel while serializing heavy, exclusive and
  same-group checks, reruns a failed check alone once (treating a second flake
  on the same ticket as red, ignoring rounds interrupted by a host restart),
  and writes `artifacts/verify/report.md`; `diagnose` is dispatched only when
  `verify` finishes with red checks. The server landing
  lease protects sync through merge. It belongs to the tools, not a
  `landing_lock` header setting. If the target moves, sync again and verify
  the resulting heads before merging. The merge tool waits for the target
  branch's required checks (90 seconds shared across repositories) and refuses
  a failed or timed-out one; non-required checks only appear in its result.
- `develop` merges automatically by default. For a human merge use
  `workflows.develop.step.merge.by = "human"` in the [project
  settings](reference/config.md#project-settings) of the host that runs the
  ticket. Wait for a verified merge commit; both routes feed the next integration batch. For a
  publish-only result set `workflows.develop.step.merge.skip = true` instead: go directly
  from publish to wrap and record `published`, not a landing. When the
  lane ends, the ticket butler writes the wrap report and follow-ups and
  runs `pf run wrap`; there is no closing session step. The choice
  is frozen at first claim, not written into the lane file. See the
  [merge policy](reference/workflow-contract.md#merge-policy).
- For an owner-confirmed split the routing skill's file verb unbinds the
  original ticket into a registration ticket and files one child per unit
  check-first; each child merges into the default branch on its own lane,
  and the parent closes once its children finish.
- A custom delivery lane should state its own evidence and owner requirements
  explicitly; `pf run landings` and `pf run known-red` are available to any
  lane that tracks landings or known failures.

## Recovery

Work items already claimed keep their pinned snapshot; an edit, a deletion or a
host upgrade does not change them. Pinned recovery reads the exact source,
name, version and content hash from the ticket's own snapshot, the host's content
library, the host package or, for a `registry` pin, the AIHub registry archive;
if the content is absent the claim fails instead of substituting another lane
of the same name. Deleting a custom lane keeps its old content in the library
for those pins; the page does not list it again.
