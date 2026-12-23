# followup — the follow-up ledger and its lifecycle

Session procedure over one data-plane verb, `pf file followup` (direct to
AIHub). It is the one source of the follow-up rules; `verbs/watch.md` and
`verbs/wrap.md` only point here. Step agents never run it: inside a step
`pf file` is refused.

A follow-up is an item a delivered work item leaves for later (its PR body's
follow-up section, or its capsule's `artifacts/delivery.md`). The ledger keeps
every such item durable and searchable across work items; it is an AIHub
table, never a file in the workspace's `scratch/` (disposable, pruned by each
category's retention).

## Triggers

- EN: show all unclaimed follow-ups / any follow-ups left / what did that
  delivery leave behind / handle (claim) follow-up X / file a ticket for that
  follow-up / drop (dismiss) follow-up X, we won't fix it
- 中文: 全部未认领 follow-up / 有没有遗留 / 那张票留了什么尾巴 / 处理这条 /
  认领 X / 给这条建票 / 不修这个 / 这条不要了
- Implicit: a completed work item presented by `pf watch` or after a wrap
  (`verbs/watch.md`, `verbs/wrap.md`) runs Ingest, then Present.

## The ledger

One row per item of a project. Each row has:

- an id (`fu_…`), the item's text as its source states it (the title, one
  line of at most 200 bytes; longer text goes in the body), an area (the
  component or domain, when known) and a severity;
- a `state`: one of `unclaimed`, `claimed`, `dismissed`. A claimed row names
  the work item that took it (the back-link); a dismissed row keeps the
  owner's reason. A claim whose work item was canceled or failed reads as
  `unclaimed` again;
- its sources: every work item that reported the item. The number of
  sources is how often it was seen.
- `severity` is the source's own marker when the item carries one (e.g.
  `blocking`, `non-blocking`, `P1`); `unrated` when it carries none. Never
  invent a rating.
- `fp` is the dedupe fingerprint, a derived key and never a judgment. AIHub
  computes it from the title by these steps, in this order (the order is
  normative):
  1. Take the item text as the source states it.
  2. Drop a leading list marker (`-`, `*`, `+`, or a number followed by `.`
     or `)`).
  3. Lowercase the whole text.
  4. While the first word is an `f<N>` label (`f` and digits, trailing
     punctuation allowed, e.g. `f2:`) or a `<project>#<seq>` reference, drop
     that word. Lowercasing first means `F<N>` and `f<N>` are the same label.
  5. Drop every character that is not a letter, a digit or whitespace.
  6. Split on whitespace (collapsing runs of it).
  7. Join the first 8 words with `-`.
- Rows with the same `fp` are the same item: reporting it again from another
  work item adds a source, never a second row. An item reported again after
  the work item that claimed it finished goes back to `unclaimed`.
- A write failure (`AUTH-403` without the right role, `HTTP-404` from an
  AIHub that predates the ledger, AIHub down, any error): say so and ask the
  human what to do. Never fall back silently to a `scratch/` file, and never
  present the list as persisted when it is not.

## Ingest

A work item whose lane finished has already reported its items: its ticket
butler ran `pf run wrap`. Skip this section and go to Present with
`--source <project>#<seq>`; an empty list is the answer. Ingest is for work
closed by hand.

1. Read the delivered source: the work item's PR body (its follow-up section)
   or its capsule's `artifacts/delivery.md`. If the work item has no PR and no
   delivery note, or neither source is reachable, say so and ask the human
   where to read it; never assume the list is empty.
2. If the source carries no follow-up list, say "no follow-ups" and stop —
   nothing is written.
3. Report each item, with its severity:
   `pf file followup add <project>#<seq> --title '<item>' [--severity <marker>] [--area <area>]`.
   The answer says whether the item is new (`added`), already in the ledger
   from another delivery (`added this work item as a source`) or already
   reported by this one. Reporting the same delivery again changes nothing.
   When the owner judges an item the same as an existing row whose text
   differs, report it with `--recurs <fu_id>`.

## Present

1. List the project's unclaimed items:
   `pf file followup list --project P` (`--state all|claimed|dismissed` for
   the others) and follow `next: --after <id>` until no cursor remains.
2. Present each row: item, source work item(s), how often it was seen,
   severity, area, id. For a single delivery (a completed work item), present
   only that source's rows (`--source <project>#<seq>`).

Present only, and leave deciding, claiming, filing, routing or dismissing any
follow-up to the human. Never mark an item claimed or dismissed on your own.

## Claim

Only when the owner names the item ("handle X" / "处理这条") — never
automatically.

1. Check first that the item has no ticket yet: a row whose state is
   `claimed` names its claim; tell the owner the slug and file nothing. A
   session interrupted after filing and before claiming (the crash window
   between steps 2 and 3) leaves the row `unclaimed` with a ticket already
   filed: look for it (`pf queue --project P`, a goal naming this item) and
   ask the owner when unsure. When it exists, never a second ticket: skip
   step 2 and claim with that slug in step 3.
2. File the ticket the owner asked for through `verbs/file.md` (`pf file create
   --project P --goal G --bundle <lane>`; ask the lane if the owner named
   none). Nothing is written to the ledger before the ticket exists. When the
   item's completion standard can be settled from the wrap's evidence, write
   the ticket's `## Acceptance` at creation (`verbs/file.md`, "Acceptance at
   creation"), so it passes the submit-time acceptance check; it is submitted
   once the pre-submit analysis (`verbs/submit.md`) is in it too, after both
   the acceptance and the analysis checks pass. Otherwise file it without one.
3. Claim the row for it: `pf file followup claim <fu_id> --ticket <new slug>`
   (a project writer may). The slug is the back-link; tell the owner both. A
   row another work item claimed answers `FOLLOWUP_CLAIMED`, naming it.
4. A re-present no longer lists the item.

## Dismiss

Only when the owner names the item ("we won't fix X" / "不修这个").

1. Ask once for the reason if the owner gave none; if the owner declines,
   the reason is `no reason given`.
2. `pf file followup dismiss <fu_id> --reason '<the owner's reason, verbatim>'`
   (a reporter of one of its source work items, a project maintainer or an
   admin may).
3. A re-present no longer lists the item; the reason stays in the row.

## The iron law

Never auto-file, never auto-claim, never auto-dismiss. Claiming and
dismissing happen only on the owner's naming. A ledger row is not a
ticket: a row records what a delivery left behind; a ticket queues work,
and only the owner decides that a follow-up becomes work.

The one exception is the ticket butler: when it closes a ticket (`pf run wrap`,
before `--accept`) and enough items are unclaimed (10 by default), it files a
single cleanup ticket (attr `followup_cleanup=yes`) that claims them. The ticket
stays a draft with no lane and no automatic analysis; the owner or a session
fills it in and binds a lane when they want to handle it. Present its rows as
claimed by it. The project butler only checks the ledger once per acceptance and
asks the ticket butler to file a missing cleanup ticket; it files none itself.

A sweep ticket an earlier host filed (its source `schedule:followup-sweep`)
claims the items it names like any other ticket: present a row claimed by
it as claimed by it.

## The old memory ledger

Before the table, the ledger was `doc.track` memories titled
`follow-up ledger: <project>#<seq>`; the memories stay as they are, and
they are never the ledger again. Never write a new ledger memory.

## Worked example

Fixtures, not real data (project `demo`, ids `fu_FIXTURE*`):

- **Ingest.** Delivery `demo#41` (PR body follow-up section) lists 3 items:
  `F1 retry budget is not logged` (non-blocking), `F2 doc table misses the
  new flag` (no marker), `F3 flaky e2e on slow hosts` (blocking). Three
  `pf file followup add demo#41 …` calls answer `added`: rows
  `fu_FIXTURE1`–`fu_FIXTURE3`, each `unclaimed`, severities `non-blocking`,
  `unrated`, `blocking`, source `demo#41`.
- **Fingerprint.** By the ordered steps: `F1 retry budget is not logged` →
  `retry-budget-is-not-logged`; `F3 flaky e2e on slow hosts` →
  `flaky-e2e-on-slow-hosts`; `- demo#42 Retry budget, is NOT logged!` →
  `retry-budget-is-not-logged`; `1. f2: doc table misses the new --flag (see
  the generated table)` → `doc-table-misses-the-new-flag-see-the`.
- **Present** shows 3 items, each with source `demo#41`.
- **Claim.** The owner says "handle F3". The session files `demo#43`, then
  `pf file followup claim fu_FIXTURE3 --ticket demo#43`: the row is
  `claimed` by `demo#43`. Present now shows 2 items (F1, F2).
- **Dismiss.** The owner says "drop F2, the table is generated". The session
  runs `pf file followup dismiss fu_FIXTURE2 --reason 'the table is
  generated'`. Present now shows 1 item (F1).
- **Re-ingest.** Delivery `demo#41` is ingested again: every add answers
  `already reported by this work item`; nothing changes, F3 stays `claimed`
  and F2 `dismissed`.
- **Recurrence.** Delivery `demo#42` lists `retry budget is not logged`
  again. Its `fp` matches F1's, so the add answers `added this work item as
  a source`: `fu_FIXTURE1` now has sources `demo#41` and `demo#42` and was
  seen 2 times; present still shows F1 once, never a second row.
