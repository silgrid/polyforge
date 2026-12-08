---
name: merge
description: Merge the published PRs at the verified heads with one pre-written script and register the landing record it writes for the work item's wrap (pf step hub wrap-attrs integration); the same script deletes the landed ticket branch where the repository's .polyforge/branch-sweep.conf says delete=true; a PR that moved, the default branch gained commits after verification when the verified result records a base, closed or was refused is this gate's FAIL back to sync. In the human-merge mode (the capsule's frozen step modes name this step human) the script never merges — the step takes the person's landing by the human landing rules and parks the work item for that person (exit 3, never a FAIL back to sync) while the PRs are not landed.
commands: [merge.py]
---
# merge

One pre-written script reads what publish opened (`artifacts/publish.json`) and the
verified heads — the result file of the lane's verifying gate: develop's `verification`
(`artifacts/verify/result.json`), micro's `evidence` (`artifacts/run/result.json`) —
judges every PR before anything merges and merges each open one with
`gh pr merge --merge --match-head-commit <verified head>`; a PR already merged is taken
only by the landing rules (its branch side the verified head, or a merge commit on the
default branch containing it). On a pass it also writes the landing record the work item
closes with, and — where the base branch's `.polyforge/branch-sweep.conf` says
`delete=true` — deletes each landed ticket branch from the remote (only at the landed head;
a deletion that fails is in the result and never changes the exit code). You never merge
by hand, never delete a branch yourself, and you never write the landing record yourself.

**The human-merge mode** (polyforge#36): read `runtime-state/step-modes.json` — the step
modes the claim froze from `steps.<project>.merge.by: human`; when it names your step
(`PF_STEP`) `human`, the project declared this merge done by a person, and this step
never merges anything itself: the script asks the forge for nothing, the default branch's
freshness is never judged (the person's landing is the integrate lane's full gate to
judge), and a PR that is closed without merging, merged with content that does not match
the verified change, or still open is the script's exit 3 — the step parks the work item for
that person, never this gate's FAIL back to sync (and 不记 `landed`). The mode is the lane's to accept: only
a lane declaring the step `human_mergeable` ever sees it (micro never does), so a step
whose frozen modes name no mode runs the default of this skill unchanged.

| Lane | The line, run exactly as written (no argument added or removed, no Bash timeout) |
|---|---|
| develop | `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/merge.py" --publish artifacts/publish.json --verified artifacts/verify/result.json --landing-out artifacts/merge/landing.json --json --out artifacts/merge/result.json` |
| micro | `"$PF_PYTHON" "$PF_SHARED_DIR/scripts/merge.py" --publish artifacts/publish.json --verified artifacts/run/result.json --landing-out artifacts/merge/landing.json --json --out artifacts/merge/result.json` |

## 开工前读什么、核对什么 — before you start: what you read and check

1. **The step's mode.** Read `runtime-state/step-modes.json`: when it names your step
   `human`, the human-merge mode of this skill governs the whole dispatch (the exit-3 park,
   never a merge by this lane); a capsule whose modes name no mode for
   the step (micro's claims, every pre-#36 work item) runs the default.
2. **publish's hand-off against the verified heads.** Read publish's latest section and
   `artifacts/publish.json`. For every entry of `repos[]` without a `skipped_reason`: its
   `head` equals that repo's entry in the `heads` of the verified result file (waived or
   not, those are the heads the verifying gate ran over). A mismatch is this gate's FAIL:
   hand off `fail`, the body naming "publish hand-off mismatch: <repo>: published <sha> but
   verified <sha>" (the lane goes back to `sync`).
3. **The verified result file is the gate's line's.** Its `argv` is exactly the arguments
   of the line the verifying gate's skill writes out (develop's `verify`, micro's
   `evidence`: the words after the script's or command's own name, in order). A result
   written by any other line proves nothing: hand off `fail`, the body naming "verified
   result mismatch: argv <the result's argv>, the gate's line <its arguments>".
4. **A later round.** When a 回退 sent the lane back through `sync` after an earlier `merge`
   section, read that section: what the forge refused then.

## Procedure

1. **The human-merge mode waits for the person by parking.** When `runtime-state/step-modes.json`
   names your step `human`, the line of 3 never merges: it only reads whether the person
   landed the PRs. A message that woke you asking for a revision you carry out with
   `pf step handoff --status rewind --to build --per-owner <its at>` (the owner's word, so it
   spends no rewind of the lane's budget — the build redoes the change, publish re-opens the
   PRs); anything else, a resume without words included, continues at 2.
2. **Reuse or run.** An `artifacts/merge/result.json` whose `round` equals `$PF_ROUND` and
   whose `verdict` is `pass`, with `artifacts/merge/landing.json` beside it, is this round's:
   go to 4. Otherwise 3 (a run that refused merges nothing; a re-run takes what landed by
   the landing rules — in the human mode, by the human landing rules).
3. **Run your lane's line** (the table above).
4. **Route on the exit code.**
   - **0** — every published PR is landed, and the script wrote the landing record
     (`artifacts/merge/landing.json`: `{state: landed, repos: [{repo, pr, head,
     light_verified_head, merge_commit, accepted?}], merge_commits}` — `merge_commits`
     naming, per repo, the commit set the change landed as, each with its merge flag:
     every landing is a merge commit). Register it for the
     wrap, exactly this line: `pf step hub wrap-attrs integration @artifacts/merge/landing.json`
     — the work item closes with it as its `integration` attr, awaiting the integration
     lane's full gate; without it the work item never reaches that lane, so the step
     declares `wrap_attrs: [integration]` and `pf step handoff --status done` is refused
     until the line was accepted. Then hand off `done` (the lane's wrap step, after you,
     writes the wrap summary).
   - **3** (the human-merge mode only) — a PR is not landed and the person is waited for: it is
     closed without merging, merged by rebase or squash (refused by name: only a merge
     commit lands a change — the summary says to revert it and merge again with a merge
     commit), merged with content that does not match the verified change (the person
     added a commit to the branch or changed the content on the way), or still open. Hand
     off `blocked --park human-gate`: every repo's PR link and the head the lane verified
     (of `artifacts/publish.json` and the verified result file), and the result's `summary`
     verbatim. The message that wakes you routes as 1 says. Never hand off `fail` over an
     exit 3: 不记 `landed`, the lane stays on this step, and the summary is never the
     `uncounted_rewinds` substring's to match.
   - **1** — a PR moved (its head is not the verified one), the default branch gained commits after verification when the verified result includes `details.repos[].base` (develop verification; micro evidence has no base and does not run this check), closed, retargeted, merged
     elsewhere off the verified head, or the forge refused the merge: hand off `fail`, the
     result's `summary` as `--reason` (the one-line reason is what a lane's declared
     uncounted rewind class, `uncounted_rewinds`, matches, when it declares one) — the
     lane goes back to `sync`, which merges the base branch again. The check compares
     the current `origin/<base>` (the step header's base branch) with the verifying result's recorded base. The
     human-merge mode never exits 1.
   - **2** — not judged (a file unreadable, a head missing, gh or git unreachable, the
     deadline). Run 3 again at once, at most twice more; still 2: hand off
     `blocked`, the result's `summary` in the body and what the forge or the machine needs
     as `--reason`.

## 交接要写什么 — what your hand-off carries

- **Status.** `done` on exit 0 after the `wrap-attrs` line was accepted; `fail` on a
  hand-off or verified result mismatch or exit 1; `blocked` on exit 2 after the retries
  (`--park env`), or on exit 3 in the human-merge mode (`--park human-gate`).
- **回应上一轮** (a later round): what the forge refused in the earlier round, and whether
  it lands now.
- **结论**: each repo's PR and merge commit, or why the merge was refused; on a pass, each
  repo's `branch_deleted` (the head the ticket branch went at, from which it can be pushed
  back) or `branch_kept` of the result.
- **发现的问题和风险**: on a fail, the result's `summary` and each refused repo's `why` —
  what `sync` must merge again.
- **关键决定和理由**: any merge made elsewhere that the landing rule took (`accepted: true`):
  nobody verified that merge itself.
- **Evidence**: `artifacts/merge/result.json`, and on a pass `artifacts/merge/landing.json`.

## Never

In the human-merge mode, hand off `fail` over the script's exit 3 — the human mode never asks
the forge to merge and
never FAILs back to sync over an unlanded PR; run `gh pr merge`, `gh api`, `git merge`,
`git push` or any history change yourself; write
or edit `artifacts/merge/result.json` or `artifacts/merge/landing.json`; register any
`wrap-attrs` but the line above; run any merge line but your lane's; resolve a conflict
with the default branch here (that is
`sync`'s); update the PR branch; pass a Bash timeout; run a command in the background and
poll it, or give it a timeout or deadline of your own; wait on a question (nobody answers
it: park).
