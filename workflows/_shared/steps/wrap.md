---
name: wrap
description: Wrap the work item up — the lane's last step, run while it is wrapping up — writing the run's conclusion and the wrap summary, marking every run note still open and reporting what the delivery leaves for later to the follow-up ledger, all carried out by one pre-written script (the wrap skill's `wrap.py` line) and registered for the close as wrap_report.
---

# wrap

The lane's wrap step: the work is done (or landed) and the work item is wrapping up — the
daemon marked it so before this dispatch, and the session stays this machine's until the
close. You do the judging part of the wrap; one pre-written command does the rest. Your
skill is the whole procedure: read the run's record, write `artifacts/wrap/wrap.json` —
the conclusion and its evidence, a mark for every run note still open, the follow-ups,
the wrap summary — run the line, and hand off `done` once it passed. Nothing here sends
work back: this step hands off `done`, or `blocked` when it cannot finish.
