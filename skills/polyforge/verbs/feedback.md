# feedback — report a problem or a suggestion to the harness maintainers

Not a data-plane verb: the report becomes a **public GitHub issue** on the
harness repository, which the user submits with their own GitHub account.
pf only shapes and checks it and prints a prefilled link; nothing is sent
by pf. The user always sees what goes into the issue first.

## Triggers

- EN: report this / send feedback / this is broken, tell the maintainers /
  file a bug with the harness / I have a suggestion for the harness / where
  are my reports
- 中文: 反馈一下 / 这个不对，报给维护者 / 提个 bug / 给维护者提个建议 /
  我的反馈在哪 / 修了没有

A change to the user's own project is not feedback: it is an execution
ticket (`verbs/execute-intent.md`).

## Procedure

1. **Collect.** Run
   ```
   pf feedback preview [--wi <wi>] [--step <step>] [--log <file>]... [--error-code <code>] [--kind bug|suggestion] --json
   ```
   `--wi` when the problem is about one work item (its state, steps and
   recent events), `--error-code` when an error code was shown, `--log` for
   a log file the user points at (its last 200 lines). The draft carries
   versions and the system by default — never the conversation or code.
   Add `--include chat` (the step agent's conversation, needs `--wi`) or
   `--include code` (`git diff HEAD` of the current directory) **only when
   the user asks for it**.
2. **Write the two texts with the user.** From the user's own words fill
   `summary` (what happened; its first line is the issue title) and
   `expected` (what they expected). Do not add guesses as facts.
3. **Show it.** Show the user every item (label and content, shortened
   when long) and both texts, and ask which items to drop. Delete each
   item they drop (or set its `keep` to false). Say plainly that the issue
   will be **public**, and point out anything that looks private (paths,
   names, hosts) even if the scan would not catch it.
4. **Make the link only on a clear yes.** Write the reviewed draft to a file
   and run
   ```
   pf feedback issue --from <file>
   ```
   Give the user the printed link to open in their browser, check and
   submit on GitHub. A screenshot can be pasted on that page.

## Results

- A link, then `This will be published on GitHub, publicly`: hand the link
  over as is.
- `The report did not fit in the link`: the link carries the head of the
  body; the rest is printed below that line. Give it to the user to paste
  at the end of the issue (the body marks the place).
- `CORE-422 … holds something shaped like a secret`: no link was made.
  Show the user the named item; remove or edit it with them, then run
  issue again.
- `CORE-400 … over the 65536-character bound`: too long for a GitHub issue;
  drop an item with the user.

## Status

The user's reports are their own GitHub issues there; `pf feedback --help`
prints the link to that list. pf keeps no record of them.

## Boundaries

- Refused inside a workflow step and a task agent: a session agent prepares
  feedback only for the user, in the user's session.
- Never open, submit or post the issue for the user; never use another
  account or token to file it.
