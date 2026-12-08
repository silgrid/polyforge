# feedback — report a problem or a suggestion to the harness maintainers

Not a data-plane verb: the report goes to the harness maintainers'
feedback intake, not to the routed Cell's AIHub, signed by this
install's own feedback key (no account, no API key). The user always sees
what leaves before it is sent.

## Triggers

- EN: report this / send feedback / this is broken, tell the maintainers /
  file a bug with the harness / I have a suggestion for the harness / did
  my report get fixed / what happened to my feedback
- 中文: 反馈一下 / 这个不对，报给维护者 / 提个 bug / 给维护者提个建议 /
  我的反馈怎么样了 / 修了没有

A change to the user's own project is not feedback: it is an execution
ticket (`verbs/execute-intent.md`).

## Procedure

1. **Collect.** Run
   ```
   pf feedback preview [--wi <wi>] [--step <step>] [--log <file>]... [--error-code <code>] [--kind bug|suggestion] --json
   ```
   `--wi` when the problem is about one work item (its state, steps and
   recent events), `--error-code` when an error code was shown (repeats
   of the same code and version merge into one report), `--log` for a
   log file the user points at (its last 200 lines). The draft carries
   versions and the system by default — never the conversation or code.
   Add `--include chat` (the step agent's conversation, needs `--wi`) or
   `--include code` (`git diff HEAD` of the current directory) **only when
   the user asks for it**.
2. **Write the two texts with the user.** From the user's own words fill
   `summary` (what happened) and `expected` (what they expected). Do not
   add guesses as facts.
3. **Show it.** Show the user every item (label and content, shortened
   when long) and both texts, and ask which items to drop. Delete each
   item they drop (or set its `keep` to false). Mention anything that
   looks private (paths, names, hosts) even if the scan would not catch
   it.
4. **Send only on a clear yes.** Write the reviewed draft to a file and run
   ```
   pf feedback send --from <file> [--screenshot <png|jpg>]
   ```
   Never send without the user's go-ahead on the shown draft.

## Results

- `sent: filed as <slug>` / `added to the earlier report <slug>`: done; tell
  the user the reference.
- `kept in the outbox (…)`: the intake was not reachable, closed, or no
  intake is configured; the report is safe locally and the station resends
  it (5, 10, 20, 40, then every 60 minutes). Nothing to retry by hand.
- `CORE-422 … holds something shaped like a secret`: nothing was stored.
  Show the user the named item; remove or edit it with them, then send
  again.
- `refused by the intake`: final (bad input, too large); the report is
  kept aside under `feedback/rejected`. Tell the user the reason.

## Status

```
pf feedback list [--json]
```

Every report of this install: `queued` (with the last error), `rejected`,
and the sent ones with the state the intake reports — `received`,
`fixing`, `fixed` (with the release when known) or `wontfix` (with its
reason).

## Boundaries

- Refused inside a workflow step and a task agent: a session agent sends
  feedback only for the user, in the user's session.
- The intake is `--endpoint`, else `PF_FEEDBACK_ENDPOINT`, else the one the
  build carries; do not invent an endpoint.
