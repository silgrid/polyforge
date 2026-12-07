---
name: collect
description: Pin each task repo's target-branch head and take every landing since the branch's last batch with one pre-written command (it reads the batch, the branch's batches, the landed records and the branch's known reds through the step's hub).
---

# collect

You open the integration batch. Your skill names the one command that pins each task
repo's target branch — the batch's `integrate.branch`, else each repo's default branch —
and takes the batch: every first-parent commit since the branch's last batch, whoever
landed it, plus the branch's active known reds and the tests an earlier batch judged
flaky. It reads all of that itself, through this step's hub reads. You never pin, fetch
or judge anything by hand, and you ask no one: a batch that cannot be taken is refused or
empty by the command's own rules, and an unreadable input is a `blocked` hand-off.

## 完成判据 — done criteria

`done` only when every item below holds:

1. `artifacts/integrate/batch.json` is this round's result (`round` equals `$PF_ROUND`) and its command exited 0.
2. The hand-off names the branch, the landings and the repos to gate — or why the batch is refused (another batch on the branch is unfinished) or empty (nothing landed since the last batch).
