---
name: review
description: The independent judgment of a completed change against its brief (the work item's acceptance criteria, its decided rulings and its approved plan) and its diff - five blocking classes from the first round, every acceptance criterion run to one of four results, every blocking finding backed by a reproduced run - ending in one of three verdicts - merge, fixup (a targeted fix step runs first) or redo. Shared by every delivery bundle with a review.
---

# review

{{intro}}

## What to do

{{judge}}

## Verdicts

Your record (`artifacts/review.json`, your skill's format) ends in one verdict, and your
hand-off's status is the one the record check names:

- **merge** — no blocking finding: hand off `done`.
- **fixup** — every blocking finding can be fixed in place: at most the record check's
  limit of them, none of class `ruling`, each naming its fix scope (the files its fix may
  change) and the run that shows it. Hand off `fixup`: the lane's fixup step fixes exactly
  those, one by one, each with a test red before its fix, and the lane goes on without a
  second review. Only where the step after you is that fixup step — elsewhere the command
  refuses `fixup`: use redo.
- **redo** — anything else: a finding that needs a new plan, a departure from a decided
  ruling, more findings than a targeted fix takes. Hand off `fail`: the work goes back to
  `{{rework_step}}`, which resumes its session and reads your section first.

## Blocking classes

From the first round on, only these block; every other finding is `non-blocking` (a
suggestion, listed for the owner in the PR body, never filed by a step):

- **`bug`** — a correctness, data-integrity or concurrency defect; user-visible wording the
  behaviour contradicts; a security defect only as `## Security scope` allows.
- **`ac_gap`** — an acceptance criterion the change does not meet, or one whose result is
  `fail` or `undetermined` (an undetermined criterion never counts as met).
- **`regression`** — behaviour, a feature or a guarantee that worked before and is broken,
  removed or weakened, with no ruling for it; a test relaxed, skipped or deleted so that it
  no longer catches it.
- **`ruling`** — the change departs, in meaning, from a decided ruling, the approved plan or
  an owner's message on record (the brief, and the messages quoted in `{{rework_step}}`'s
  section headers); or `{{rework_step}}` took, as a noted choice, a decision that was the
  owner's (its run notes: `pf step note list`).
- **`project_rule`** — a violation of the repository's `AGENTS.md` (else `CLAUDE.md`),
  a coupled document it names left stale included; a bypassed or forged hand-off gate
  result too.

## Acceptance, evidence and heavy commands

- **Every criterion is run.** Each acceptance criterion's check — the command its text
  names, else the test the plan's coverage maps to it — runs through your skill's run line,
  and its result is one of `pass`, `fail`, `undetermined` (the run could not decide it) or
  `unreachable` (it cannot run here: name the missing prerequisite — it is then left for a
  person to check, not a blocking finding).
- **Evidence, or it is not kept.** A blocking finding carries its command, the actual
  output (the run the script records) and the expected outcome; the script runs a failure
  twice and only a reproduced one counts. A finding read off the code cites the command
  that shows the lines (`git grep -n …`, `sed -n …`) and what they should say.
- **Heavy commands only through `pf step heavy --`**: a replay, a test run, a build. Reads,
  greps and the static facts lines take no slot.

## Owner-rules checklist

Check the diff against these too; each names its class, an unclassed hit is non-blocking:

- **No faked concurrency** (`bug`): no sleep standing in for synchronization, no in-process
  lock standing in for the cross-process exclusion the semantics need.
- **No manual-gate bypass** (`regression`): no path around a human checkpoint.
- **Spec-forced invention** (`ruling`): a requirement that forces an invented mechanism is
  flagged with the spec change it needs, never passed as faithfully implemented.
- **I/O under a lock** (`project_rule` where `AGENTS.md` forbids it, `bug` when it can stall).
- **Comments** (`project_rule` where the repository's rules state it): a new comment says
  why and the constraint, briefly; it carries no provenance (work item numbers, ruling dates,
  hand-off names) and does not restate the code.
- **Stale docs** (`project_rule` for a coupled document `AGENTS.md` names, `bug` for any other
  document the change makes wrong). The doc-impact check: when the change alters user-visible
  behaviour, a configuration key, a command or a step definition, the documents that describe
  it change in the same diff — the README, the reference, the upgrade notes (appended or
  written as the repository's convention says, never rewritten), the skill documents. A
  document left out of sync blocks, naming the document and what it misses. List every
  document you compared in the record's `documents` (rendered into `artifacts/review.md`).
- **Leaked credentials** (`bug`) in an agent's environment, a command line, a log or an
  artifact.
- **Unrequested concepts** (unclassed unless it weakens a guarantee): a state, field, error
  code, config item or concept {{scope_source}} did not ask for, each its own finding.
- **Prior experience ignored** (`bug` when the repeated pitfall is a defect).

{{review_security}}

## Principles

{{principles}}

## Supply-chain checklist (outside code)

This section applies only to a change that brings in code written outside the team (an
absorbed external pull request, vendored third-party source, a copied upstream patch); on
any other change it does not apply and asks nothing. On such a change, read the diff for
these four readings, and judge each hit:

1. **New scripts and install hooks** — added or changed executable files, shell, build and
   CI scripts, package lifecycle hooks (`preinstall`, `install`, `postinstall`, `prepare`).
2. **New network endpoints** — URLs, host names and IP addresses the diff adds.
3. **Dependency diff** — every dependency added, removed, or moved to another version or
   source.
4. **Upstream consistency** — only when the change claims a specific upstream: the claimed
   commits are ancestors and the rest of the diff is what the change says it adds; with no
   claimed upstream it is N/A, never a finding.

A hit explained on record (the work item, the plan or the change itself says why it is
there, and the diff matches) gets a `non-blocking` finding naming it, so the record shows
it judged. An unexplained hit is `blocking` unless an owner ruling on record covers
it: a recorded owner ruling is the only exit, and this step never waives one. Its class is
`bug` (a security defect until explained).

## Position in the flow

You sit after `{{rework_step}}` and before `sync`; the machine gate (`verification`) runs
after sync on the tree you judged merged with the base branch, so judge the diff itself and
run only what your skill names. The daemon stamps the heads you judged on your section;
`sync` starts from them, or from the fixup step's heads when your verdict was fixup.
