# cancel — abandon a non-active work item

Data-plane verb: the `pf` CLI talks HTTP direct to AIHub. Cancel only ends a
work item with **no active execution** (`draft`, `needs_owner`, `ready`,
`paused` or `parked`); it never interrupts a `running` or `wrapping` one
(pause it with `pause`, or end its session with `pf ops end-session`,
first). This is also the "abandon" of a **parked** work item (the
counterpart of `answer` = continue): the owner moves on a parked workflow
are exactly `pf answer` (another round, with your words) and this verb;
one parked on another host whose work is done closes as done with
`pf wrap` instead.
Allowed to the task's reporter, a project maintainer or an admin; on a
**parked** work item also to the current operator of the machine that last
held it, as a project writer or maintainer (never on one in preparation,
paused or running). The same door ends a running work item whose step's
agent delivered `intent: cancel` on the owner's words (see answer): the daemon
cancels it once its session has ended parked.

## Triggers

- EN: cancel it / drop it / don't want it anymore / scrap this ticket /
  abandon it / give up on the parked one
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
| `CORE-409` `ILLEGAL_TRANSITION` | The work item is `running` or `wrapping` (an active execution) | It is being executed — pause it on the machine that runs it (a `wrapping` one cannot be paused: let it finish, or an admin or maintainer ends its session with `pf ops end-session`), then cancel. |
| `AUTH-403` | The caller is not the reporter, a project maintainer or an admin (nor, on a parked work item, the holding machine's current operator — the detail names that machine when one is recorded) | Ask the task owner, a maintainer or the named machine's operator. |
| `AUTH-401` | api key missing or invalid | Credential rejected — check the Cell's `api_key` in Settings › AIHub. |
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
`DAEMON-410` (tell the owner to start the station — open the Polyforge app and
connect to this host).
