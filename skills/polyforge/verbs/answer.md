# answer — relay the owner's words to a work item

## Triggers

- EN: answer a question, ask for rework, speak to a running step
- 中文：答复、补充要求、要求返工、明确放行

## Command

```
pf answer <id> --text "<owner's words>"
```

Only a person's session answers: a step and a ticket butler are refused
`DAEMON-403`. Read `pf watch <id> --once` first. If the intended question or ticket is
ambiguous, ask. Relay the owner's exact words, never an inferred approval.
The station records a formal owner answer for the active step and its
dispatch, or sends it to the ticket butler when no step is running. An
answer can wake work waiting for the owner, also when the ticket is parked
without a question: the answer then has a message ID of its own. A pending answer is reported as
pending for that dispatch and is not promised to another generation; an
ended dispatch reports that it was not delivered. Ordinary messages are not
answers and cannot authorize `--per-owner`. For a simple pause without a
question use `pf resume <id>`. The user can also say it in the session that runs
the ticket: while the ticket waits or is paused, his words there are the same formal answer. Whoever
comes second hears 「已经答过了」: do not send it again.

## Success

Report the ticket and delivery result. A message is not itself a decision
to accept a red check or a new merge policy, or to waive an item the completion
check found missing: only the owner's own words do. The butler records the basis
for its next decision on the ticket. Review the resulting state with
`pf watch <id> --once`. For owner-review, relay the artifact links and wait
for an explicit answer. To cancel, obtain consent and use `pf cancel`.

A ticket that stopped to ask its owner is still claimed (`paused`): it goes on
where it stopped, on the host that holds it.

A `parked` ticket is claimed again: the host keeps the words, puts the ticket in
line and answers without waiting for the start. Do not send the words again when
it has not started yet; the card shows the reason, and after 「没跑起来」 a retry
(or `pf submit <id>`) starts it with the words kept.

A ticket parked on another host is the exception: the first `pf answer` only
brings it here, and the words are not kept. Send them once more when it runs.

## Failure branches

If there is no live holder, inspect the work item's state and the machine
before retrying. A rejected answer is not permission to claim elsewhere.
On a lost-work warning, show the reason and consequences. Only after the
owner expressly accepts that loss repeat with `--accept-lost-work`. Do not
infer that consent from a normal reply.

A ticket parked on another host stays as it was when this host refuses it:
`DAEMON-400` (no acceptance or analysis) — complete its body and answer again;
`DAEMON-414` (its workflow is not on this host) — it can only be canceled or
filed again.

For an unavailable host, see `verbs/ops.md` and `verbs/doctor.md`.
