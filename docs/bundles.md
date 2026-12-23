# Bundles — authoring a workflow bundle

A workflow bundle is a directory, not a program. Write the decisions for
the project butler in `LANE.md`. Write the work for each session in a
brief such as `steps/check.md`. A tool step needs no agent unless you want
a session to handle a case such as a sync conflict.

## Install and edit locally

Open **Workflows** in the workspace. Installed workflows include the host's
built-in lanes and your own lanes; built-ins live in the same local set and
are read-only. Clone a built-in or start a new lane in an edit copy. For a small
example, save the three files in [A user lane, end to
end](reference/workflow-contract.md#a-user-lane-end-to-end). They make a
working `notes` lane with two independent sessions. In Claude or Pi you can
also ask the agent to use the [lane-authoring skill](../skills/lane-authoring/SKILL.md).

Your lanes are written under `.polyforge/workflows/<lane>/` in the workspace.
The name in the header must match the directory. Edit copies live under
`.polyforge/workflows/_drafts/<wf_id>/` with metadata in
`_drafts/<wf_id>.json`; the copy's `LANE.md` header names the lane, not the id.
The station manages the underscore entries under `.polyforge/workflows/`
(`_installed/manifest.json`, `_installed/lanes.json` with ids, sources and
version history, the immutable content library under `_installed/content/`,
and `_drafts/`); do not edit them by hand, and keep the three butler handbooks
`_butler/common.md`, `_butler/project.md` and `_butler/ticket.md` separate. `_installed/custom.json` is no longer read; old labels fall back to
the short hash. A changed built-in is installed explicitly: upgrading the host
preserves the installed content, your edits and your deletions until you
update, reinstall or delete that lane. There is no upstream merge for custom
lanes.

Edit a copy before saving: copies stay outside the installed set, are not
claimed by work items, and per-file autosave writes only the copy. A save
requires the user's confirmation, waits while its workflow session is replying,
and records a new version (`YYYYMMDD.N`, UTC) only when the content changed;
version history, comparison and starting from an older version read the
content library. Only an explicit save or install writes the installed lane. A
brief under `_shared/steps/` referenced by a built-in is materialized with that
lane when it is installed. Keep every brief you reference in the files you save.

The common and role handbooks are separate. A local `_butler/common.md`,
`_butler/project.md` or `_butler/ticket.md` under the same workflows directory
overrides its shipped counterpart. Put project workflow decisions in the lane,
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
the formal round should continue the woken session. A tool step stops awake
members while it runs, and `pf run stop` stops them only for that moment (later
mail wakes them again; pause or park the ticket to keep it stopped).

The page draws the main path in array order and a return arrow for `back`.
The arrow advises the butler; it does not cause the return. The butler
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
commands. A Step's handoff is a formal record only and creates no private
message; ordinary mail to a Step opens after its brief is accepted, and a
formal owner answer precedes it only on resume, including direct recovery
of the interrupted Step on the same claim and session.
See the [step interface](reference/workflow-contract.md#the-step-interface)
for the three handoff statuses and evidence checks.

## Checking a custom lane

Save in the editor or run from the workspace:

```sh
pf workflows validate .polyforge/workflows/notes
pf --json workflows show .polyforge/workflows/notes
```

To check an edit copy offline, pass its path under
`.polyforge/workflows/_drafts/<wf_id>`: validation reads the name from its
`LANE.md` header and prefers the copy's or lane's own `_shared/…`, falling
back to `.polyforge/workflows/_shared` when it is absent.
Validation reads the header and checks the brief references. Try spelling
`draft` as `drafft` in `back`: that target is absent, so validation fails.
It will **not** object to an impractical order, a vague brief or a missing
human checkpoint. Read the [six body sections](reference/workflow-contract.md#body)
as a reviewer would: if the command fails, is there enough information to
choose a next step without guessing? Try the lane with a disposable item
and inspect its handoffs, evidence, decisions and final artifact.

## Workspace rules and Step access

A session step reads the workspace `AGENTS.md` mapped to its project, not
the capsule: Pi steps append it when their native loader does not already
read it, while Claude Code and Antigravity steps receive the mapped rules
once in the step brief (Antigravity's fixed system prompt only points at the
prompt instructions). Repository-local `AGENTS.md` files are still read in
each repository. Antigravity steps require an explicit `access.network: open`
with permissions the runtime can satisfy; the default `network: off` refuses
Antigravity before dispatch, and a model override naming Antigravity is
refused for such a step. One-shot tasks skip candidates whose harness cannot
run tasks (Antigravity); shared model chains keep it for the uses it supports
and skip it for tasks.

## Parameters and preparation

- `params:` — use string defaults. Precedence is lane default < project < work item.
  Project values live in AIHub project settings under `workflows.<lane>.step.<id>.params`.
  The effective value reaches the step as `PF_PARAM_<NAME>`; the text of a
  brief is not a template. Keep model choices in Settings, not in the lane.
- `acceptance: required` is the default. Include acceptance criteria and an
  analysis before submission. Missing analysis is shown as 需要交互：未分析;
  `--allow-no-analysis` is for an explicit owner exception. With
  `acceptance: none` neither check runs. Keep any owner-review gate explicit
  in the body. For stale analysis on an item in preparation or parked,
  use `pf file analysis redo`; it archives the previous report in `## 历次分析`.

## Delivery conventions

- In `develop`, build works through the execution table's units (in
  parallel worktrees when there is more than one) and sends each unit to
  review as it finishes; review uses one session for the whole ticket and
  returns a rejection to build — there is no fixup step. The server landing
  lease protects sync through merge. It belongs to the tools, not a
  `landing_lock` header setting. If the target moves, sync again and verify
  the resulting heads before merging. The merge tool waits for the target
  branch's required checks (90 seconds shared across repositories) and refuses
  a failed or timed-out one; non-required checks only appear in its result.
- `develop` merges automatically by default. For a human merge use
  `workflows.develop.step.merge.by = "human"` in AIHub project settings. Wait for a verified
  merge commit; both routes feed the next integration batch. For a
  publish-only result set `workflows.develop.step.merge.skip = true` instead: go directly
  from publish to wrap and record `published`, not a landing. When the
  lane ends, the ticket butler writes the wrap report and follow-ups and
  runs `pf run wrap`; there is no closing session step. The choice
  is frozen at first claim, not written into the lane file. See the
  [merge policy](reference/workflow-contract.md#merge-policy).
- `branch: epic/{seq}` sets the target for children. For an owner-confirmed
  split the routing skill's file verb holds the original out of the ready queue,
  moves it with `pf file edit --bundle epic` and files the children
  check-first, one per unit. The fixed branch is the sub-ticket's steps' base:
  their sync and PR target that branch, not the default branch.
- The integration lane runs the full gate on a batch. Release uses that
  batch's pinned commits, never a moving branch. A custom delivery lane
  should state its own evidence and owner requirements just as explicitly.

## Sharing and recovery

Publishing stores a versioned archive in the AIHub registry when available.
A locally installed lane is an independent copy, not a subscription. Edits are
yours, with no upstream merge, and a same-name install does not overwrite an
existing installed lane. Built-in updates, reinstalls and deletions are explicit in the workspace:
deleting a built-in keeps its content in the library and a host upgrade does
not resurrect it. Work items already claimed keep their pinned snapshot.
Pinned recovery reads the exact source, name, version and content hash from
the local content library or the registry archive; if the content is absent
the claim fails instead of substituting a newer lane of the same name. Edit
copies never enter the installed set and are not eligible for a claim until
saved or installed explicitly; save versions stay in the local content library.
