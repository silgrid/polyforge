# ops — host status, exclusive commands and forced session recovery

## Triggers

- EN: what runs on this host, run the whole gate alone, end a stuck holder's session
- 中文：主机在跑什么、独占机器跑全套门禁、强制接管卡住的会话

## Command

For host activity use `pf watch --host` or `pf ops status`. Change host limits in Settings.
Do not force-end a session without explicit authorization.

```
pf ops status                                        # this host's jobs, and which test commands run or wait for their turn
pf ops exclusive -- <command> [args]...              # run a whole gate alone: waits for the running test commands, later ones wait for it; exits as the command does
pf ops end-session <wi> --reason <text>              # force-end a stuck holder's session
```

A whole test gate a session runs by hand goes through `pf ops exclusive`:
run beside the tickets' tests it fails or slows down for no fault of the
change. It may wait minutes before the command starts, so run it in the
background; `pf ops status` says whom it waits for. Do not use it for
ordinary tests: every ticket's tests on the host stand still meanwhile. The
turn ends with the command, or at once if `pf` is killed; an interrupt reaches the
command. A station restart forgets the turn, and the command runs on unprotected.
A step uses `pf step run --exclusive` instead. `pf --json ops status` lists the
commands under `test_gate: {held, waiting}`.

## Recovery

`end-session` asks AIHub through the station to fence the old holder.
It requires the caller's own authority (admin or project maintainer, or
the current operator of the machine holding the session as a project
writer — checked server-side), ends the running, paused or wrapping session without the holder's
secret, and returns the work item to `ready`; the old holder is fenced (its
secret no longer matches). Before resubmitting, inspect `pf queue`:
需要交互：缺验收 means no acceptance criterion, 需要交互：未分析 means no
`## 分析` section, and `needs_owner` calls for the owner's decision.
Use `pf submit <wi>` on the intended host when ready. The butler resumes
from the recovered capsule. Nothing returns a silent host's work item by
itself: a person runs `pf ops end-session` for it. Failures: `AUTH-403`
(not admin/maintainer nor the holding machine's operator), `CORE-409` (`NOT_HELD`: not running/paused, nothing to
end), `CORE-410` (terminal).

## Success

Report the affected work item and outcome. After ending a session, verify the
new status with `pf file show <wi>` before attempting another submission.
