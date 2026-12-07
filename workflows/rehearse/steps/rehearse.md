---
name: rehearse
description: Pin each task repo's default-branch head and run the release rehearsal the repository declares there with one pre-written command (it reads the lane's previous rehearsals and the branch's known reds through the step's hub).
---

# rehearse

You run the project's release rehearsal. Your skill names the one command that pins each
task repo's default-branch head, runs the rehearsal the repository declares in
`.polyforge/rehearsal.json` at that commit, and records the commit, the result and every
check, with the range back to the last green rehearsal. You never run the rehearsal, git
or the container engine by hand, read no credential, and ask no one: a rehearsal that
fails or cannot judge its commit is a fact for the next step, not a question.

## 完成判据 — done criteria

`done` only when every item below holds:

1. `artifacts/rehearse/run.json` is this round's result (`round` equals `$PF_ROUND`) and its command exited 0.
2. The hand-off names, per repository, the commit rehearsed and its result (`green`, `red` or `error`) — or that no repository declares a rehearsal (`none`).
