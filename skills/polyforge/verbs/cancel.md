# cancel — abandon a non-active work item

Data-plane verb: the `pf` CLI talks HTTP direct to AIHub. Cancel only ends a
work item with **no active execution** (queued, paused or blocked); it never interrupts a running
one (that is `pause` or `wrap --fail`). This is also the "abandon" of a
**blocked** work item (the counterpart of `resume` = continue): the two
owner moves on a parked workflow are exactly `pf resume` and this verb —
`pf wrap --fail` on a blocked work item is refused (`DAEMON-409`, naming
those two moves) and changes nothing. Allowed to the task's reporter, a project
maintainer or an admin; on a **blocked** work item also to the current operator
of the machine that last held it, as a project writer or maintainer (never on a
queued, paused or running one). The same door ends a running work item whose step's
agent delivered `intent: cancel` on the owner's words (see answer): the daemon
cancels it once its session has ended blocked.

## Triggers

- EN: cancel it / drop it / don't want it anymore / scrap this ticket /
  abandon it / give up on the blocked one
- 中文: 不要了 / 取消这个票 / 作废 / 删掉这个任务 / 放弃

## Command

```
pf cancel <id>
```

The argument is the work item id (`wi_` + random chars) or its slug.

## Success

`cancelled <slug> (status canceled)`; `--json`: the server record raw.

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| `CORE-404` | Unknown or invisible id | No such work item — check the id. |
| `CORE-409` | The work item is running (an active execution) | It is being executed — use `pause`/`wrap` on the machine that runs it, not cancel. |
| `AUTH-403` | The caller is not the reporter, a project maintainer or an admin (nor, on a blocked work item, the holding machine's current operator — the detail names that machine when one is recorded) | Ask the task owner, a maintainer or the named machine's operator. |
| `AUTH-401` | api key missing or invalid | Credential rejected — check the Cell's `api_key` (`pf [--profile NAME] config set api_key`). |
| `DAEMON-400` `the working directory … is a workspace of N Cells …` | In a shared directory (one directory several Cells map, each with its own projects), the argument is a `wi_…` id (it names no project) or a slug whose project picks none of those Cells — local refusal, exit 1, nothing sent | Nothing was canceled. Name the work item as `<project>#<seq>`; `--profile` only when the owner names the Cell — if the owner did not say which project or Cell, ask, never pick one yourself. |

Canceling a **paused** work item needs nothing from the machine that paused
it: its daemon notices the cancel at its next session check (within ~30s) and
drops its local paused record by itself — no restart, no `pf ops
end-session`.

A canceled work item is terminal; only a brand-new work item can carry the
work forward.

Transport: like every data-plane verb this one goes through the local daemon
to the resolved Cell's AIHub connection (`--profile NAME` / `PF_PROFILE` /
the cwd's mapped Cell / `default`); `--server`, `--api-key`, `PF_SERVER` and
`PF_API_KEY` are refused, and with the station down it fails with
`DAEMON-410` (tell the owner to start the station — the workstation
launcher runs it).
