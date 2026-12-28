# wrap — close a work item as terminal

Execution-plane verb: routed to the local daemon (the wrap route). `wrap`
is a terminal outcome: the session moves to `wrapping` and then `done`,
the capsule is sealed read-only and pushed, and no re-claim happens
automatically. A lane's own run is closed by its ticket butler with `pf run
decide --done`, which is checked first; this verb is the owner's close, skips
that check, and the decision it records says 「owner wrap，未检查」.

It registers the close-out first (the summary, the follow-ups, the wrap
report) and closes the run after. An error therefore means the run is not
closed: fix the cause and run it again, nothing is registered twice. The one
exception is AIHub refusing its own close: the run is closed on this host then,
and its card says 「关票失败：…」 with the reason. An AIHub that cannot be
reached is no error: the command succeeds, and the host tells AIHub again every
5 seconds until it answers, with 「推送失败：…」 or 「关票失败：…」 on the card
meanwhile. A step that is only awake to talk to another is stopped by the wrap; a
step or tool the run is on still refuses it. When nobody
wrote a wrap summary it registers 「所有者直接关票，没有写收尾摘要。」 and
closes all the same.

Before wrapping a work item whose close restates a repo's state, sync that clone first:
SKILL.md session rule 8.

**A session claim** (`pf submit <id> --session`, `verbs/submit.md`: the
work was done by hand in this session, no lane ran) closes the same way:
`pf wrap <id>` moves it through `wrapping` — where its open run notes get
their marks — to `done`, and answers `wrapped <slug>: the session claim
closed …`. It has no capsule to seal. A ticket whose workflow is `session`
closes only this way: claim it first, or `pf cancel` it. A paused one is refused until `pf
resume <id>` (`DAEMON-409`), and it takes no `--fail`.

**A work item with no bundle** (a design, decision or tracking ticket
that never runs a workflow) has no daemon job. When the daemon is not
running or has no local job for it, the CLI reads it at AIHub; if it is `parked`, or has no bundle and is
`draft`, `needs_owner` or `ready`, AIHub records the verdict:
`done`, `closed_at` set, and a `work_item_closed` event with the actor and
`--note`. The same people as `pf cancel` may do this
(the reporter, a project maintainer or an admin). Use `wrap` for "it is
done"; `pf cancel` records *canceled* (abandoned). A work item with a
bundle is closed this way only when it is parked (below), and an unbound parent only once all its
children are terminal; a bundle-bound parent is an execution ticket like
any other: it waits for its children to merge, runs its own workflow
and is closed by its daemon (`verbs/file.md`, Parents and children).
An unbound parent that is `ready` and whose children all finished with
none failed is closed by AIHub as its last child closes (or its last open
or failed child is detached, or as it moves into ready), its note one line
per child; wrap it yourself when a failed child leaves it to a person.

**A ticket parked on another host whose work is done** closes the same way,
workflow or not: this host has no run of it, so AIHub records `done`. Nobody
checks that the work is done — the owner's words say so, and the ticket cannot
be opened again. The tickets that wait for it go on; `pf cancel` would send
them back to 「等你确认」. One parked on this host is answered or canceled.

**Done, only the owner's check is left** (a check on a real device, say): do
not leave the ticket in the queue as if nobody had started it, and do not wrap
it before the check. Mark the `ready` ticket:

```
pf file edit <id> --bundle '' --waiting-on owner
```

It has no workflow then, so nothing starts it again, and the queue shows it
under 「等你核对」. When the owner says the check passed, they press
「核对通过，关票」 on its card or page, or you run `pf wrap <id> --note
"所有者核对通过"`; both close it as `done` and clear the mark. When the check
fails, `pf file edit <id> --waiting-on ''` clears the mark, and the ticket
goes on from the session. A parent whose children all finished is closed by
AIHub all the same, without waiting for a check.

**One close.** The human path is this verb; the workflow's own end is its ticket
butler's `--done`. The operations on one work item run one after another on the
daemon, so it is closed once: wrapping one this host has already closed
succeeds and closes nothing again.

## Triggers

- EN: wrap it up / we're done / call it finished / mark it done / close this
  ticket / close it out / end it
- 中文: 收尾 / 完事了 / 结束 / 判完成 / 关掉这张票 / 标记完成 / 收工 /
  结束这个任务

## Command

```
pf wrap <id>                              # close with reason=wrap → done
pf wrap <id> --note "shipped in v2.16"    # closed at AIHub (no bundle, or parked on another host): the note is recorded
```

`--note` is kept only when AIHub closes the work item; on a
daemon wrap the CLI says on stderr that it was not recorded.

No other outcome exists on this verb: there is no failed verdict for a
person to give (`failed` is a run's own verdict). A work item parked on this host is
continued with `pf answer <id> --text "<words>"` or abandoned with
`pf cancel <id>`; a daemon wrap of one is refused (`DAEMON-409`).

## Success

Closed at AIHub: `<slug> closed at aihub: status done`; `--json` prints AIHub's work item record.

Human mode: `wrap requested for <slug>`;
`--json` prints the daemon's raw answer instead (`status` is `done`). The
work item is terminal then and disappears from the local jobs list.

After a wrap is presented as complete, read the work item's delivered
follow-ups: run the Ingest and Present steps in `verbs/followup.md` (the PR
body's follow-up section or the capsule's `artifacts/wrap.md`; with no PR
and no wrap summary, or neither reachable, say so and ask — never assume the
list is empty).

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| `DAEMON-404` | No local run, and AIHub does not close it either: it has a bundle and is not parked. One this host is still claiming has no run yet | It is not running here — check `pf watch <id> --once`; if it runs elsewhere, wrap it there. |
| `DAEMON-409` `票停着等你，先答复它再关` | The run waits for its owner (a question, a pause, a park); nothing was registered | `pf answer <id> --text "<words>"` first, then wrap; or `pf cancel <id>` to abandon it. |
| `DAEMON-409` `票已退回草稿，不能关成完成；不做了就取消它` | The run went back to draft for a new plan; nothing was registered | Settle the new plan and submit it again, or `pf cancel <id>`; an answer is refused too. |
| `DAEMON-409` `票已失败，不能关成完成` | The run failed; nothing was registered | It is already ended as failed; new work needs a new ticket. |
| `DAEMON-500` `Cannot wrap while a step or tool is running` | The step or tool the run is on has not ended; nothing was registered | Wrap again once it has ended (`pf watch <id> --once`). |
| `DAEMON-409` `… is paused: resume it first …` | A session claim that is paused | `pf resume <id>`, then wrap. |
| `DAEMON-409` `… its claim's answer was lost and is not confirmed yet …` | A session claim AIHub has not confirmed | Run `pf submit <id> --session` again, then wrap. |
| `DAEMON-409` `… AIHub no longer holds this session claim …` | A session claim that was ended elsewhere; this host dropped it | Nothing to wrap here; read the work item with `pf file show <id>`. |
| `CORE-*` passthrough (e.g. `CORE-403`, `CORE-409`) | AIHub refused the registration, or the close itself (the card then says 「关票失败：…」) | The typed Core verdict arrives verbatim — typically the session is no longer this daemon's to end; act per its detail. |
| `DAEMON-500` (other) | The registration failed: `artifacts/wrap/wrap.json` cannot be read as it is, or AIHub did not answer; the run is not closed | Fix what the detail names and run it again. |
| `dial unix …` | The station is not answering | Nothing is executing here — tell the owner to start the station (open the Polyforge app and connect to this host) (or check `--socket`). A work item with no bundle needs no daemon. |
| `AUTH-403` | A close at AIHub, and you are not the work item's reporter, a project maintainer or an admin | Ask one of them to wrap it. |
| `CORE-409` `OPEN_CHILDREN` | A close at AIHub of a parent with child tickets not yet terminal | Wrap or cancel the children first, then wrap the parent. |
| `CORE-409` / `CORE-410` | A work item changed between the read and the close at AIHub: a bundle was bound to it, a parked one was claimed, or it became terminal | Check `pf file show <id>`: an execution ticket that is not parked is wrapped by its daemon; if terminal, there is nothing to do. |
| `DAEMON-400` `the working directory … is a workspace of N Cells …` | In a shared directory (one directory several Cells map, each with its own projects), the argument is a `wi_…` id (it names no project) or a slug whose project picks none of those Cells — local refusal, exit 1, nothing sent | Nothing was wrapped. Name the work item as `<project>#<seq>`; `--profile` only when the owner names the Cell — if the owner did not say which project or Cell, ask, never pick one yourself. |

A wrap is permanent for this work item: the CLI refuses any later submit
of it up front (`terminal (done)`), and only a brand-new work item can
carry the work forward. Delivery is not a wrap concern (`verbs/ship.md`).
