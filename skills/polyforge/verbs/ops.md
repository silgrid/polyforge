# ops — host status, exclusive commands, environments and forced session recovery

## Triggers

- EN: what runs on this host, run the whole gate alone, list environments, set a variable, end a stuck holder's session
- 中文：主机在跑什么、独占机器跑全套门禁、列环境、设置变量、强制接管卡住的会话

## Command

For host activity use `pf watch --host` or `pf ops status`. Change host limits in Settings.
Do not deploy or force-end a session without explicit authorization.

```
pf ops status                                        # this host's jobs, and which test commands run or wait for their turn
pf ops exclusive -- <command> [args]...              # run a whole gate alone: waits for the running test commands, later ones wait for it; exits as the command does
pf ops end-session <wi> --reason <text>              # force-end a stuck holder's session
pf ops envs [list] [--project <p>]                   # the environments the project's repositories declare; each variable and credential set or MISSING on this host
pf ops envs show <env>                               # one environment: its commands, its values (set or missing, never shown), the last deploy here
pf ops envs set <env> NAME=VALUE                     # this host's value of a variable (NAME= removes it)
pf ops envs credential set <env> NAME                # this host's value of a credential, from stdin only
pf ops envs deploy <env> [--commit <c>] [--wi <wi>]  # deploy a personal environment on this host now; prints ok / failed / timeout and the redacted output tail; exit 1 unless ok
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

**Environments.** A repository declares them in `.polyforge/envs/<name>.json` on
its default branch; `--project` names the project when the Cell maps several.
`list` also shows a refused declaration's reasons and an address-shaped literal's
warning, `show` the commands and the last run's log path. A deploy takes the
default branch's head unless `--commit` names a sha or a branch, runs once per
environment at a time, and with `--wi` appends its outcome to the work item
(attrs `env_deploy`). One cut by a station stop reads `interrupted` and is not
run again.

A credential's value is the owner's to type: never put one on a command line,
in a file you write, or in the conversation — tell the owner to run `pf ops
envs credential set <env> <NAME>` themselves (it prompts without echo; an
empty value removes it; `NAME=VALUE` is refused). A deploy refused for missing
values names them; ask the owner for those values (variables) or to set them
(credentials). Only a `personal` environment deploys by hand: a `shared` one
deploys only from a workflow step that runs `pf step env deploy` (no built-in
lane has one), a `production` one from neither.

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

Report the affected project, work item or environment and outcome. Show
only set/missing status for secrets. After ending a session, verify the
new status with `pf file show <wi>` before attempting another submission.

## Failure branches

- `DAEMON-404`: no matching declaration; check the project and environment.
- `DAEMON-409`: missing values, unsuitable kind or operation already active.
  Report the refusal and wait for the owner. Never silently retry a deploy.
