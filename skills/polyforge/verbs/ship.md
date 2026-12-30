# Delivery — the workflow's publish and merge tools

The chat session does not push or merge. Inspect the ticket and the
frozen `LANE.md`. Develop verifies the synchronized head; `epic` and
`integrate` run their own steps. The butler checks evidence before publish
and merge, repeating sync and verification if the target moves.

1. Publish pushes the verified branch (fast-forward only) and opens or
   updates its PR. Tell the owner where to inspect it.
2. Automatic merge lands the verified head. The tool itself waits for the target
   branch's required checks (one 90-second budget across repositories), reports a
   failed or timed-out check by name without merging, and stops waiting when the
   call is aborted; do not watch all PR checks separately. With
   `workflows.<lane>.step.merge.by = "human"`,
   the tool returns `waiting` until a person merges. Use **Create a merge
   commit**, not **Rebase and merge** or **Squash and merge**. The verified
   head must be the second parent on the target. Both confirmed routes
   enter the next integration batch.
3. With `workflows.<lane>.step.merge.skip = true`, go from publish to wrap. Report `published`,
   not `landed`. The open PR does not enter an integration batch.
4. A sync, publish or merge whose remote stops answering fails by itself, mostly
   after about a minute. The error names the repository, the command and how long it
   waited; once the network is back, call the tool again.

**The owner-review gate.** Before merging, check that the work item declared
no owner-review artifact or the owner answered 过目通过. When the plan or a build step's summary declared
an owner-review artifact (an `owner-review: <path(s)> — <description>`
line: a screenshot matrix, a proof set, a demo), publish first parks the work
item for the **human-only** owner review before any merge: the park shows the
PR links and each declared artifact. The human resumes it in free text, for
example:

```
pf answer <id> --text "过目通过"
pf answer <id> --text "不通过: <what to change>"
```

Only a human resumes this park — never answer it on the user's behalf or on
your own. 过目通过 is not a merge decision: it releases publish, and
the merge still needs every other condition above (不通过 rewinds to the
build step). A work item that declared no owner-review artifact never parks
for it.

## Triggers

- EN: ship it / deliver / push the branch / open the PR / merge it
- 中文: 推上去 / 交付 / 开 PR / 合进去

## Routing

These requests have no verb of their own. Tell the user delivery happens
in the work item's own `publish` and `merge` steps, and point at `pf watch
<id> --once` to see where it is (or whether the owner-review question is
waiting for them). If the work item is not running yet, that is
`verbs/submit.md`; if it is waiting on the question, the human answers it via
`verbs/answer.md`.
