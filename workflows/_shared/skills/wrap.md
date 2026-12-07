---
name: wrap
description: Wrap the work item up while it is wrapping — read the run's record (the hand-off document, the run notes, the delivery's leftovers), write artifacts/wrap/wrap.json (conclusion and evidence, a mark per open run note, the follow-ups, the wrap summary) and let one pre-written script carry it out (note marks, the follow-up ledger, the summary memory, the wrap_report registration); done once the script passed, blocked when it cannot.
commands: [wrap.py]
---
# wrap

The run is over: what was to be done is done (a delivery lane's change has landed). This
step turns the run's record into what stays after it — the conclusion written back to the
work item, every run note's state, the items left for later in the project's follow-up
ledger, and the work item's one wrap summary. You judge; the script writes. You never run
`pf step note mark`, `pf step followup`, `pf step remember` or `pf step hub wrap-attrs`
yourself.

The line, run exactly as written (no argument added or removed, no Bash timeout):

`"$PF_PYTHON" "$PF_SHARED_DIR/scripts/wrap.py" --json --out artifacts/wrap/result.json`

## 开工前读什么、核对什么 — before you start: what you read and check

1. **The run's record.** `artifacts/handoff.md`: every step's section — what it did, what it
   decided and why, what it found and left — and the daemon's event sections (rewinds).
2. **The run notes.** `pf step note list`: every note the steps recorded, with its id, kind
   and state. Each note still `open` needs your mark.
3. **What the delivery leaves for later.** The leftovers the steps named (their hand-off
   sections' open questions and known gaps), the delivery's own list when there is one (a
   PR body's follow-up section, `artifacts/delivery.md`), the review's non-blocking
   findings (`artifacts/review.json`, when the lane has a review).
4. **The ledger as it stands.** `pf step followup list` (the project's items; `--mine` for
   those this work item already reported — a wrap run again after an interruption finds
   its earlier reports there and adds only what is missing, never the same item reworded).
5. **The areas.** The component or area names the project declares for its repositories
   (`"$PF_PYTHON" "$PF_SHARED_DIR/scripts/components.py" --repo repos/<name> --json`); an
   item's `area` is one of them, or empty when none fits.
6. **An earlier wrap of this work item.** `artifacts/wrap/wrap.json` and
   `artifacts/wrap/result.json` from a dispatch before this one (a retry, a restart, another
   machine's re-claim): start from that record — keep what it says, complete what it lacks —
   rather than writing a different one.

## Procedure

1. **Write `artifacts/wrap/wrap.json`** (schema `pf-wrap/1`):
   - `conclusion`: what the run came to — the outcome, the result of each gate, what landed
     where — and `evidence`: the capsule paths and the commands with exit codes it rests on.
   - `marks`: one per run note still open — `{note, as, reason}` with `as` one of
     `handled` (the run dealt with it: say where), `pending` (a choice or a doubt a person
     should confirm: it stays open for them), `follow-up` (left for later: it needs a
     follow-up below citing it as `note`), `dropped` (nothing to do: say why).
   - `followups`: one per item left for later — `{title, body, area, severity, note,
     recurs}`: the title one line as the item states it, the severity only when the source
     rates it (never invented), `note` the run note it came from, `recurs` an existing
     ledger item you judge the same (same kind of problem, other words). An item seen a
     second time files a work item to encode it as a check (a test, a lint, a gate): report
     it, do not write the check here.
   - `summary`: `{title, body}` — the title `<the work item's slug, else id>: <what was done,
     one line>`; the body at most 2 KB under the step header's Memory rules: 做了什么,
     关键决定 (and why), 遗留, and the lessons that fit a `record` entry.
2. **Run the line.**
3. **Route on the exit code.**
   - **0** — passed: every mark, follow-up and the summary went through, and the report
     `artifacts/wrap/report.json` is registered for the close (`wrap_report`). The result's
     `problems` names a follow-up or the summary the daemon could not take: say so in your
     body. Hand off `done`.
   - **1** — a hit in the record (`hits`): nothing was written. Fix `wrap.json` and run the
     line again.
   - **2** — the record could not be read, or the daemon would not take a write it needs.
     Run the line again at once, at most twice more; still 2: hand off `blocked`, the
     result's `hits` in the body and what the machine needs as `--reason`.

## 交接要写什么 — what your hand-off carries

- **Status.** `done` on exit 0; `blocked` on exit 2 after the retries. No other status: the
  work item is wrapping up.
- **结论**: the conclusion as written, the marks by kind, the follow-ups reported (and any
  work item filed to encode one as a check), the summary's memory id.
- **发现的问题和风险**: the result's `problems`.
- **Evidence**: `artifacts/wrap/wrap.json`, `artifacts/wrap/result.json`,
  `artifacts/wrap/report.json`.

## Never

Mark a note, report a follow-up, write a memory or register an attr yourself; edit
`artifacts/wrap/result.json` or `artifacts/wrap/report.json`; invent a severity, an area or
a recurrence; hand off `fail`, `rewind` or `cancel`; ask the owner — what needs a person
is a `pending` mark; pass a Bash timeout; run a command in the background and poll it.
