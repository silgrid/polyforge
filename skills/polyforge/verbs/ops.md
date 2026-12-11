# ops — daemon operations: status, pull, max jobs, the upgrade drain, environments; end-session recovery

Execution-plane verb: routed to the local daemon (status / ops-config /
drain routes) — the station's engine, which the workstation launcher keeps
running. The daemon is one Host serving one or more Cells (one
per AIHub profile): `status` and `max` address the Host aggregate
— the Host ceiling, every Cell's jobs and a block per Cell — unless an
explicit `pf --profile <name> ops …` targets one Cell (`PF_PROFILE` and
the cwd never change their scope); `drain --upgrade [--force]` is Host-level — the upgrade
refusal of new work covers every Cell and takes no `--profile`. Each Cell has its own machine id and heartbeat:
the aggregate's `cells[]` rows carry `machine_id` and `heartbeat`. `max`
is the Host ceiling over the SUM of every Cell's running jobs and one-off
jobs (a Cell's optional `cell_max_concurrent_jobs` lowers its own share;
Cells with
queued work start round-robin; one-off tasks take no job slot — polyforge#74);
the aggregate also reports
`background_model_calls: {bound, running}` — every Cell's one-off tasks
share the task lane's one Host bound `[daemon] max_concurrent_tasks`
(default 2). Machine-local operations only: what this daemon is
managing. The daemon pulls nothing by itself — no switch, no timer:
`pf ops pull` pulls the routed Cell's ready queue once (the butler runs
it every few seconds); without it only an explicit `pf submit` starts
work. ONE number: `max` (concurrent jobs). Starting, stopping and
restarting the station is not an ops action: the workstation launcher
runs it.

## Triggers

- EN: daemon status / what's this machine running / how many jobs / pull
  ready work now / raise the concurrency / pre-upgrade check / the daemon
  is down
- 中文: 升级前自检 / daemon 挂了 / 守护进程状态 / 本机在跑什么 / 现在领一次票 /
  调大并发
- EN (recovery): take over a stuck work item / its daemon is dead / the
  machine holding it is gone / force-end the session
- 中文 (恢复): 接管卡住的 WI / 持有它的机器挂了 / 强制结束会话
- EN (environments): which environments can I deploy / deploy my dev
  environment / set the deploy target / set the deploy token
- 中文 (环境): 有哪些环境 / 部署我的个人环境 / 设置部署地址 / 设置部署凭据

## Command

On a native host use [`pf pause --host`](pause.md) and
[`pf resume --host`](resume.md) for maintenance. The upgrade drain below
is for launcher-managed Kiri.

```
pf ops status                                        # local jobs + auto/max + queue counters (never reads aihub); auto: on = a pull arrived in the last minute
pf ops pull [--project <p>]                          # pull the routed Cell's ready queue once now: one line per work item enqueued or left to another host
pf ops max [N]                                       # bare: show; N >= 1: the cap until the station restarts or a pf config set changes [daemon] max_concurrent_jobs (last action wins)
pf ops drain --upgrade [--force]                      # the Host-level upgrade drain (polyforge#160): from here on new submits, automatic claims and one-off tasks are refused (DAEMON-409) while running work goes on; an idle Host (settled pauses at most) answers and it is safe to upgrade, a busy one refuses (409, the drain stays set) until --force; the refusal ends with the station restart
pf ops end-session <wi> --reason <text>              # force-end a stuck holder's session (aihub-direct)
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

The daemon is the station's engine: the workstation launcher starts the
station, restarts it when it exits and stops it — no `pf` verb and no
session starts, stops or supervises it. An execution-plane verb answered
`dial unix …` (or `DAEMON-410` naming an unreachable daemon) means the
station is not answering: nothing is executing here. Tell the owner (the
station needs starting — the workstation launcher runs it), run
`pf doctor` for the cause, and stop — never route around it.

The daemon's other production knobs are not ops verbs: they live in the
`[daemon]` table of `cli.toml` (`step_timeout`, `stall_window`,
`harness_root`, `operator_agent_dir`, `max_concurrent_jobs`,
`max_concurrent_bars` — how many heavy runs run at once, by default one per
16 CPUs —, `bar_load_threshold` — the load at which a further heavy run
queues —, the
failure-classification lists `transient_error_patterns` /
`model_error_patterns` and the slow-model bounds
`slow_model_median_latency` / `slow_model_p90_latency`, polyforge#51), which
the daemon reads itself. Change one with `pf
config set <key> <value>` (the one supported writer). The running daemon applies the live
keys (`step_timeout`, `stall_window`, `max_concurrent_jobs`,
`max_concurrent_tasks`, `cell_max_concurrent_jobs`, `max_concurrent_bars`,
`agent_language`, `transient_error_patterns`, `model_error_patterns`,
`slow_model_median_latency`, `slow_model_p90_latency`) without a restart,
takes the `[workspace]`
mapping at the next claim, and reports the restart-only keys (`harness_root`, `operator_agent_dir`, and the flat
`server`/`api_key`/`daemon_socket`) as pending until the station restarts
(the workstation launcher runs it). Job cap: `pf ops max
N` changes the cap at once; a `pf config set` that **changes**
`max_concurrent_jobs` also overrides a temporary `pf ops max` (last
action wins), while an unrelated change leaves it in force; every start
takes the table's `max_concurrent_jobs` (else the host's default: CPUs − 2,
at most one per 2.5 GiB of memory). Bare `pf ops max` shows
the cap in force. A Cell's `cell_max_concurrent_jobs` is applied at once,
clamped to the Host ceiling (unset = the Host ceiling); a
Host-wide `pf ops max` never lifts a Cell above it.

A pull's entries (`origin=auto`) wait in the queue like an explicit
submit's and replay after a restart the same way. To stop pulling, stop
whatever runs `pf ops pull` (the butler); there is no `pf ops auto` any
more, and the station has no `--auto` launch flag. The butler (`PF_ACTOR=butler`) is refused `pf ops drain`
— a person's act.

On a lane that requires acceptance (its `workflow.yaml` key `acceptance`,
default `required`; a lane that cannot be read counts as requiring it), a
pull claims only ready execution tickets whose content lists an acceptance
criterion (under `## Acceptance` or `## 验收`) and carries a pre-submit
analysis section with content (under `## 分析` or `## Analysis` — 「免分析」
with its date counts; the checks `pf submit` applies, polyforge#27); a lane
declaring `acceptance: none` is pulled without either. Others stay unclaimed,
and `pf queue` marks them
需要交互：缺验收 (settle the acceptance with the owner and write it in:
`pf file edit <id> --content @file`) or
需要交互：未分析 (the pre-submit analysis — the daemon's analysis task, or
a read-only errand in the session's own sub-agent whose report the session
writes into the ticket's `## 分析` section — or the owner's dated 免分析). A ticket whose analysis
the analysis task wrote is skipped too while it runs or waits on the
owner's answers — `pf queue` marks it 需要交互：分析待确认
(`pf file analysis confirm <id>` or `pf file analysis answer <id>`).
Or submit by hand
(`verbs/submit.md`).

To see what is ready before pulling (or to submit by hand), use
`pf queue --ready`.

`end-session` is the one `ops` action that does not touch the local daemon:
it calls aihub with the CALLER's own key (admin or project maintainer, or
the current operator of the machine holding the session as a project
writer — checked server-side), ends the running, paused or wrapping session without the holder's
secret, and returns the work item to `ready`; the old holder is fenced (its
secret no longer matches). Then any daemon claims it with a plain
`pf submit <wi>` — progress is restored from the aihub capsule revision chain
and the driver continues from the recorded current step; the pre-submit
analysis check does not re-apply to such a ticket (its history shows it
already ran, polyforge#47). Nothing returns a silent host's work item by
itself: a person (or the butler) runs `pf ops end-session` for it. Failures: `AUTH-403`
(not admin/maintainer nor the holding machine's operator), `CORE-409` (`NOT_HELD`: not running/paused, nothing to
end), `CORE-410` (terminal).

## Success

- `drain --upgrade`: the daemon's one-line answer — either `the upgrade drain is set and the Host is idle: … upgrade now` (nothing holds work: proceed with the upgrade; new work is refused from now on until the daemon restarts) or, with `--force` over in-flight work, the same naming the busy Cells it accepted. `--json` re-emits the POST /ops/drain answer.
- `status`: `daemon: <id>  auto: on|off  max: N`,
  the queue counters (`pending / running`), one line naming the
  mapped workspace SET (`workspaces: <path>, <path>` — sorted; every
  `[workspace]` section the daemon routes capsules into, polyforge#113;
  per-WI capsules live at `<workspace>/capsules/<project>-<seq>`), and a
  jobs table (WORK
  ITEM — the slug, e.g. `polyforge#140`, or the id for a job claimed before
  slugs were recorded —, STATUS, SESSION, SPAWN, AGENT PID, QUESTION, STEP-AGE, LAST-WORK;
  plus ORIGIN when some job has one — the ORIGIN cell is `chat` for an
  interactive submit, `auto` for a pulled claim, and `-` when the job has
  no origin; plus RETRY while some job waits a retry backoff before its
  step's next dispatch — `retry in 3m: upstream_transient`, the death cause
  that owes it; the driver paces consecutive model_error /
  upstream_transient / ended_without_result deaths on one candidate 1m, 3m,
  then 9m before re-running it, a switch goes at once). This is
  bookkeeping about what this machine manages — not workflow execution
  progress (`pf watch` is the progress verb) — with two deliberately
  progress-shaped exceptions: STEP-AGE is mm:ss since the current dispatch
  began, and LAST-WORK is mm:ss since its harness last did real work (`-`
  when there is none). UI noise never refreshes LAST-WORK, so a job that is
  chattering but wedged reads as stale, not fresh. The daemon's own
  supervisor owns the stuck verdict (its silence/tool/step bounds; a
  workflow step can only stretch the step bound via `budget.wall_minutes`)
  and acts on it; a long LAST-WORK here is an observation to read in that
  light, not a rule to apply.
  A work item whose capsule directory is missing at restart
  (`capsule_missing`) or whose project is no longer mapped
  (`project_unmapped`) is not listed here: the daemon sets it `parked` at
  the hub (reason note names the cause; the event shows in `pf watch`).
  The owner's moves: fix the cause if any and `pf answer <id>`, or give up
  with `pf cancel <id>` (`pf wrap` is refused on a parked WI).
- `pull`: `enqueued <wi>` per work item taken, `held <wi>: <reason>` per
  work item left to another host (its executor's primary host, a taken
  component, a missing capability), `nothing to pull` when neither;
  `--json` is `{"enqueued":[…],"held":[{"work_item","reason"}]}`.
- `max` bare: `max: N`; a change answers with the effective
  `{"auto":..,"max":..}`.

## Failure branches

- `drain` (no `--upgrade`), `--force` without `--upgrade`, a stray argument or `--profile`: refused locally, exit 1, naming the shape (`pf ops drain --upgrade [--force]`).
- `drain --upgrade` while any Cell holds work (a job other than a settled pause — a paused job stops counting as work once `pf ops status --json` shows it `pause_settled`, i.e. its `pf pause` finished —, queued submits, in-flight admissions, held one-off tasks): `DAEMON-409` naming the busy Cell(s) — the drain IS set (new work is refused from now on); wait for the work to end and re-run, or re-run with `--force` to accept the in-flight sessions (they are interrupted by the shutdown that follows and resume after the restart). A paused job whose `pf pause` reported `session-end(paused) failed` never becomes `pause_settled` in the running daemon (a repeated `pf pause` changes nothing; the restart's reconcile replays the pause): tell the user to restart the station (the workstation launcher runs it) and drain again, or drain with `--force`. The refusal of new work ends only with the station restart; an upgrade called off is unwound by restarting the station.
| Code | When | What to tell the user |
|---|---|---|
| `DAEMON-410` (`SHUTTING_DOWN`) | Any external submit while the station is stopping | Wait until the station is back (the workstation launcher restarts it), then retry once. |
| `DAEMON-400` | Malformed ops-config request (`max < 1`, empty body, an `auto` key — there is no auto switch) — the CLI's own argument validation usually catches this first with a usage error; or `pf ops pull --project` naming a project the Cell does not map | Fix the invocation; read the detail. |
| `dial unix …` | The station is not answering on this machine | Nothing is executing here: tell the owner to start the station (the workstation launcher runs it), run `pf doctor` for the cause, and stop. Check `--socket` / `PF_DAEMON_SOCKET` if you expect it elsewhere. |

Each pull claims and runs what the ready queue holds for this host; the
daemon never polls the queue by itself.
