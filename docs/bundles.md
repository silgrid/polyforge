# Bundles — authoring a workflow bundle

A workflow bundle is a directory, not a program. Write the decisions for
the project butler in `LANE.md`. Write the work for each session in a
brief such as `steps/check.md`. A tool step needs no agent unless you want
a session to handle a case such as a sync conflict.

## Start with a copy

Open **Workflows** in the workspace. Pick a factory lane and copy it under
a new name, install a published version from AIHub, or start empty. For a
small example, save the three files in [A user lane, end to
end](reference/workflow-contract.md#a-user-lane-end-to-end). They make a
working `notes` lane with two independent sessions. In Claude or Pi you
can also ask the agent to use the [lane-authoring skill](../skills/lane-authoring/SKILL.md).

The editor writes `.polyforge/workflows/<lane>/` under the workspace.
The name in the header must match the directory. A local lane shadows a
factory lane of the same name; the Bundle's factory files stay read-only.
A factory brief under `_shared/steps/` is relative to the factory root;
when copied, its file travels with the lane and is relative to the copy.
Keep every brief you reference in the files you save.

The common handbook is separate. A local `_butler/handbook.md` under the
same workflows directory overrides the factory handbook. Put project
workflow decisions in the lane, not the handbook: changing **when to
publish** in one lane should not change any other lane.

## Turn a repeated task into a lane

Suppose a team wants every note checked against its goal before posting.
Start with `notes` and make the draft a file that can be inspected later:

1. Add `owes: [{file: artifacts/note.md}]` to `draft` in the YAML header.
   In `steps/draft.md`, tell the agent to write that file before handoff.
2. In `steps/check.md`, have a fresh reader compare the file with the
   ticket. Require a `verdict` field in its handoff by adding
   `owes: [{handoff: verdict}]` to `check`. Ask for a header with a line
   `verdict: accept` or `verdict: redo` between two `---` lines.
3. In the body, say when the butler may post the note. Require a current
   file and an accepting verdict. Say how to describe omissions to the
   drafter, and what to ask the owner on a second rejection. Keep
   `back: [draft]` on `check` and `max_rework: 1` on the lane.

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
commands. See the [step interface](reference/workflow-contract.md#the-step-interface)
for the three handoff statuses and evidence checks.

## Checking a custom lane

Save in the editor or run from the workspace:

```sh
pf workflows validate .polyforge/workflows/notes
pf --json workflows show .polyforge/workflows/notes
```

Validation reads the header and checks the brief references. Try spelling
`draft` as `drafft` in `back`: that target is absent, so validation fails.
It will **not** object to an impractical order, a vague brief or a missing
human checkpoint. Read the [six body sections](reference/workflow-contract.md#body)
as a reviewer would: if the command fails, is there enough information to
choose a next step without guessing? Try the lane with a disposable item
and inspect its handoffs, evidence, decisions and final artifact.

## Parameters and preparation

- `params:` — use string defaults. Precedence is lane default < project < work item.
  The effective value reaches the step as `PF_PARAM_<NAME>`; the text of a
  brief is not a template. Keep model choices in Settings, not in the lane.
- `acceptance: required` is the default. Include acceptance criteria and an
  analysis before submission. Missing analysis is shown as 需要交互：未分析;
  `--allow-no-analysis` is for an explicit owner exception. With
  `acceptance: none` neither check runs. Keep any owner-review gate explicit
  in the body. For stale analysis on an item in preparation or parked,
  use `pf file analysis redo`; it archives the previous report in `## 历次分析`.

## Delivery conventions

- In `develop`, review can request a bounded fix or a return to build.
  The server landing lease protects sync through merge. It belongs to the
  tools, not a `landing_lock` header setting. If the target moves, sync
  again and verify the resulting heads before merging.
- `develop` merges automatically by default. For a human merge use
  `step.merge.by = "human"` in the project's settings. Wait for a verified
  merge commit; both routes feed the next integration batch. For a
  publish-only result set `step.merge.skip = true` instead: go directly
  from publish to wrap and record `published`, not a landing. The choice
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

## Sharing and restoring

Publish when another workspace should be able to install this version.
AIHub records versions and project installations. Installing writes files,
not a subscription: edits are yours, with no upstream merge. Copy changes
you want to keep before reinstalling or resetting. Reset deletes the local
copy; a factory lane underneath becomes visible again. New claims use the
result. Editing the workspace cannot change a running item's snapshot or
substitute a different version on recovery.
