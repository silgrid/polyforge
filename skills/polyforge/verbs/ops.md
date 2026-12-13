# ops — environments and forced session recovery

## Triggers

- EN: list environments, set a variable, end a stuck holder's session
- 中文：列环境、设置变量、强制接管卡住的会话

## Command

For host activity use `pf watch --host`. Change host limits in Settings.
Do not deploy or force-end a session without explicit authorization.

```
pf ops end-session <wi> --reason <text>              # force-end a stuck holder's session
pf ops envs [list] [--project <p>]                   # the environments the project's repositories declare; each variable and credential set or MISSING on this host
pf ops envs show <env>                               # one environment: its commands, its values (set or missing, never shown), the last deploy here
pf ops envs set <env> NAME=VALUE                     # this host's value of a variable (NAME= removes it)
pf ops envs credential set <env> NAME                # this host's value of a credential, from stdin only
pf ops envs deploy <env> [--commit <c>] [--wi <wi>]  # deploy a personal environment on this host now; prints ok / failed / timeout and the redacted output tail; exit 1 unless ok
```

A credential's value is the owner's to type: never put one on a command
line, in a file you write, or in the conversation — tell the owner to run
`pf ops envs credential set <env> <NAME>` themselves (it prompts without
echo). A deploy refused for missing values names them; ask the owner for
those values (variables) or to set them (credentials). Only a `personal`
environment deploys by hand: a `shared` one is the integrate lane's, a
`production` one the release lane's.

The daemon is the station's engine: the host's service manager starts the
station, restarts it when it exits and stops it — no `pf` verb and no
session starts, stops or supervises it. An execution-plane verb answered
`dial unix …` (or `DAEMON-410` naming an unreachable daemon) means the
station is not answering: nothing is executing here. Tell the owner (the
station needs starting — the host's service manager runs it), run
`pf doctor` for the cause, and stop — never route around it.

## Recovery

`end-session` asks AIHub through the station to fence the old holder.
It requires the caller's own authority (admin or project maintainer, or
the current operator of the machine holding the session as a project
writer — checked server-side), ends the running, paused or wrapping session without the holder's
secret, and returns the work item to `ready`; the old holder is fenced (its
secret no longer matches). Before resubmitting, inspect `pf queue`:
需要交互：缺验收 means no acceptance criterion, 需要交互：未分析 means no
pre-submit analysis section, and 分析待确认 calls for the owner's decision.
Use `pf submit <wi>` on the intended host when ready. The butler resumes
from the recovered capsule. Nothing returns a silent host's work item by
itself: a person (or the butler) runs `pf ops end-session` for it. Failures: `AUTH-403`
(not admin/maintainer nor the holding machine's operator), `CORE-409` (`NOT_HELD`: not running/paused, nothing to
end), `CORE-410` (terminal).

## Success

Report the affected project, work item or environment and outcome. Show
only set/missing status for secrets. After ending a session, verify the
new status with `pf file show <wi>` before attempting another submission.

## Failure branches

- `DAEMON-410`: station unavailable. Run `pf doctor`; do not bypass it.
- `DAEMON-404`: no matching declaration; check the project and environment.
- `DAEMON-409`: missing values, unsuitable kind or operation already active.
  Report the refusal and wait for the owner. Never silently retry a deploy.
