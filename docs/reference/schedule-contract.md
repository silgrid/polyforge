# Schedule contract — reference (contract 1)

A **schedule** is a timed job a host runs on its own clock: on each fire
it runs a deterministic check, and when the check says so it acts through
the data plane (file a work item, submit one, comment, send a message). It
never calls a model. Like a lane it is a directory with one definition
file, judged by one loader, kept in the AIHub workflow registry beside the
lanes ([commands](commands.md#pf-workflows-publishcloneinstalluninstalldeletemarket--the-aihub-workflow-registry)).

| Where | What |
|---|---|
| `<workspace>/.polyforge/schedules/<name>/` | a workspace's own schedule (a draft until this host confirms it) |
| `workflows/_schedules/<name>/` (the host Bundle) | a built-in schedule |
| the AIHub workflow registry, kind `schedule` | a published schedule: versions every key of the AIHub sees, per-project installs |

The directory's layout: `schedule.yaml`, an optional `README.md`, and
`scripts/<file>.py` or `scripts/<file>.sh` (the check's own scripts). The
JSON Schema of `schedule.yaml` is `workflows/_schema/schedule-1.schema.json`
(generated from the loader's key sets; an editor's aid). `pf workflows
validate <dir>` judges a schedule; every defect prints with its `SCH-*`
code, file:line and YAML path, all of them at once.

## schedule.yaml

```yaml
contract: 1
name: sweep                  # == the directory name, ^[a-z][a-z0-9-]{0,39}$
description: files a sweep when enough follow-ups wait
scope: project               # project (default) | global (built-in only)
trigger:
  every: 30m                 # or: cron: "0 3 * * 1-5"  (UTC)
lock: true                   # optional: run under the schedule's AIHub lease
check:
  run: scripts/count.py      # one line; exit 0 fires, 1 skips, else a check error
  timeout: 60s               # at most 10m (default 60s)
action:
  - file:
      goal: "Sweep {{check.count}} follow-ups"
      bundle: develop
      priority: normal
  - comment:
      wi: "{{filed}}"
      body: "filed by {{schedule}} at {{fire}}"
limits:
  per_run: 1                 # work items one run may file (1-20, default 1)
  per_day: 24                # runs that fire per UTC day on one host (default 24)
  open: 1                    # no file while this many it filed are open (0 = no bound)
idempotency_key: "sweep-{{check.batch}}"
params:
  threshold: "50"
```

| Key | Value |
|---|---|
| `contract` | `1`, required (`SCH-100` missing, `SCH-101` another) |
| `name` | required, the lane name rule, equal to the directory name (`SCH-120`) |
| `description` | required, non-empty (`SCH-121`) |
| `scope` | `project` (default): the host runs it once per project it serves that has it (installed, or the workspace's own); `global`: once per host — the built-in schedules only |
| `trigger` | exactly one of `every` (`<n>s|m|h`, 30 s to 24 h; a built-in one may go down to 1 s) and `cron` (five fields — minute, hour, day of month, month, day of week — with `*`, values, ranges, lists and `/steps`, evaluated in **UTC**; when both day fields are restricted a day matching either fires) (`SCH-130`) |
| `lock` | `true`: the run holds the schedule's AIHub lease (one per project, or one global); a host that finds it held skips the run. Default `false`: every host runs it on its own |
| `check` | `{run, timeout}`, required unless `run` (`SCH-140`). The command runs on the host in the project's workspace, with no step token; a path under `scripts/` names the schedule's own file. Exit `0` fires, `1` skips, anything else (a timeout included) is a check error; stdout must be one JSON object, read by the placeholders |
| `action` | 1 to 10 entries, each exactly one of `file`, `submit`, `comment`, `msg` (`SCH-150`); required with `check` |
| `limits` | `{per_run, per_day, open}`, each bounded (`SCH-112`) |
| `idempotency_key` | a template, required when an action files: two runs — two hosts, a retry after a crash — that render the same key file one work item |
| `params` | `<name>: <one-line string>` (≤ 256 bytes), read as `{{params.<name>}}`; a project overrides a declared one in its workspace yaml, `schedules.<project>.<name>.params` ([config.md](config.md)), read at every run |
| `run` | `{builtin: <handler>, opt_in}`: a built-in schedule's station handler instead of `check` and `action`; `opt_in: true` keeps it off on every host until that host's `pf ops schedules enable <name>`; a schedule of yours declaring `run` is `SCH-140` |

### Actions

| Action | Keys |
|---|---|
| `file` | `goal` (required), `content`, `bundle` (a lane name), `ready` (`true` files it ready, which needs `bundle`; otherwise it is a draft the preparation analyses), `priority` (`low|normal|high|urgent`), `labels` (≤ 20), `relations` (`[{kind, from}]`, kind `blocks|supersedes|related|fixes|follows_up`, written in the same transaction) |
| `submit` | `wi` (required) |
| `comment` | `wi`, `body` (required) |
| `msg` | `to` (a user or a group), `body` (required) |

The host executes the actions in its own process with its own AIHub
credential; a work item a schedule files carries the source
`schedule:<name>`, stamped by the host, never taken from the check.

### Placeholders

Action values, relation ends and the idempotency key are templates: a
`{{path}}` is `check.<path>` (the check's JSON; array items by index),
`params.<name>`, `project`, `schedule`, `fire` (the fire slot, RFC 3339)
or `filed` (the id the run's previous `file` action created). A path that
names anything else, a parameter that is not declared, `filed` before any
`file`, or a stray `{{` / `}}` is `SCH-160`. At run time a path that does
not resolve to a string, number or boolean fails the run — nothing is
half-written.

## Running a schedule

- A host runs a built-in schedule unless it switched it off (an opt-in one
  only once it switched it on), and any other
  schedule only once its operator **confirmed this exact content** — its
  content hash — on this host: by installing it here (`pf workflows install
  … --yes`, after the review that prints the check command, every action
  and every script with its sha256), or with `pf ops schedules enable`. A
  changed file is a new hash and needs a new confirmation. The record
  stays on the host (`<data-dir>/schedule-confirmations.json`), never in
  AIHub.
- Every host runs each Cell's schedule clock (ticking every second): an
  interval fires one interval after the schedule entered the host's
  catalog and then every interval after its last start, a cron at each
  matching UTC minute; a run still going skips the next fire. A run: the
  `per_day` count (this host's runs that fired today, UTC) → the lock
  (`lock: true`: the AIHub lease kind `schedule`, keyed by the project and
  the name, 120 s, renewed every 30 s while the run lasts, released after
  it; held elsewhere: `lock_busy`) → the check (under `/bin/sh` in its own
  process group, cwd the project's workspace, its environment only `PATH
  HOME LANG LC_ALL TMPDIR USER TZ` plus `PF_SCHEDULE`, `PF_SCHEDULE_PROJECT`,
  `PF_SCHEDULE_FIRE` and `PF_PARAM_<NAME>` — no AIHub key, no step token; killed
  whole past its timeout; stdout at most 1 MiB) → every placeholder
  rendered → `per_run` → the actions. A file action sends
  `idempotency_key` = `schedule:<name>:<rendered key>` (`#<n>` appended
  for the run's n-th further file) and, with `limits.open` set, `open_max`:
  the AIHub replays the key first — a rerun on another host or after a
  crash always finds its work item — and only a create that would file is
  refused at the bound (`CORE-409 OPEN_LIMIT`, the run `limit_reached`),
  counted in the create's own transaction over the work items of the
  schedule's source that are not done, canceled or failed. The bound is
  judged at each create: when a run files several work items and a later
  one meets the bound, the ones already filed stay (the record lists them
  under `filed`) and the run is `limit_reached` — nothing is undone. Each run is recorded on the host
  (`<data-dir>/schedules/runs.jsonl`): `fired`, `skipped`, `lock_busy`,
  `limit_reached`, `check_error` or `action_error`, with its detail.
- A built-in schedule's handler gets its name, project and params (no
  check, no actions, no run record); one that declares `lock: true` runs
  its handler only while it holds the same lease (held elsewhere: the
  fire is skipped). `landing-batches` (the built-in
  `integrate-trigger`, opt-in): per project, the default branch and the children
  branch of every open epic each make a line; a line with an unfinished
  batch on `params.lane` waits; otherwise `params.counter` (a script under
  the Bundle's workflows dir, `count`) counts the landings after the line's
  newest done batch over the host's bare copies of the project's repos
  (`<data-dir>/landing-cache/<project>/`), and at `params.landings` (one
  while an open version ticket records `frozen_at`; one when nothing
  covered the branch yet) files the batch `ready` on the lane with attrs
  `<params.attr>: {branch (an epic's only), trigger: {landings, frozen,
  heads}}` under the key `<name>:<branch>:after:<previous batch | none>`.
- `stall-watch` (project, `lock: true`, every 60 s): the project's
  `running` and `wrapping` work items whose holding machine has been
  silent for `params.offline_after` (default `10m`) go back to `ready` through `POST
  /work-items/{id}/force-end-session` with `holder_offline:
  {expect_machine, session_fingerprint}`; any host then claims them and
  continues from the capsule chain. Silence is read from `GET
  /fleet/live` (any project member may read it): a listed holder is
  silent for its summary's age; one no longer listed for
  `drop_after_seconds` plus the time since the host first missed it — a
  clock kept in memory, so a restart acts later, never sooner. The AIHub admits a project writer on
  that evidence only when the session and machine are still the ones
  named (`CORE-409 SESSION_CHANGED`) and its own record of that machine's
  last heartbeat is at least its machines staleness threshold old
  (default 5 minutes; `CORE-409 HOLDER_NOT_OFFLINE`). Left alone: a
  `paused` work item, the host's own, and one a session claimed
  (`current_step.step` is `session`).
- `stall-local` (global, every 60 s): every project's `parked` work
  items whose capsule on this host says the step had no usable model
  (`blocked_reason` opens `no usable model: `) and whose
  `parked_seal`, when set, names this machine. Each such park waits one
  rung of `params.backoff` (default `5m,10m,20m,40m,60m`; the last rung
  repeats, the count is unbounded); at the end of the wait, a fresh job
  of the AIHub live view rate-limited on the step's model (the
  rate-limit alert's predicate) moves it to the next rung, otherwise the
  host resumes it as `pf resume` does — `POST
  /work-items/{id}/resume-parked` `{to: ready, note: "自动续跑：模型不可用，第 <n> 次"}`
  with its operator's key, then its own claim. The count and the next
  time live in `<data-dir>/schedules/model-wait.json` (a restart keeps
  both); an entry goes once its work item was not seen parked for a day.
  The same run then ends this host's stuck jobs: a running job whose step
  showed no sign of work — the latest of its execution record's, session
  and log files' modification times, the step's start, the harness's last
  real work and the AIHub's `current_step.since` — for longer than its
  limit has its agent tree killed (10 s bound), its task repos'
  uncommitted work pushed as WIP (60 s bound; skipped when the tree
  outlived the kill), and its own session ended through `POST
  /work-items/{id}/force-end-session` (its operator holds the machine), the
  reason naming the step, the idle minutes and the limit; the host's
  session check then quarantines the capsule and drops the job, and the
  work item is `ready` for any host. The limit is the longest of the last
  30 accepted runs of the same lane and step in the host's workspace, or
  with fewer than 5 of them 3 × the step's `wall_minutes` and at least
  120 minutes, clamped to [`params.stuck_floor`, `params.stuck_ceiling`]
  (default `30m`, `6h`). Left alone: a job in a retry backoff (a rate
  limit included), queued for a heavy-run slot or the landing lock, one
  with no live agent, and one a session claimed. A failed force-end is
  retried alone at the next run. Killing the tree looks to the engine
  like the agent dying, so it may relaunch the step before the force-end
  lands; that relaunch is refused at its first push and ended by the
  session check.
- `rehearsal` (the built-in `l3-rehearsal`, opt-in, `lock: true`): per
  project, each repo's `.polyforge/rehearsal.json` on its default branch
  (read through `<data-dir>/rehearsal-cache/<project>/`), only on a host
  that has every capability it requires; it computes the environment
  fingerprint in the workspace's clone and files a rehearsal `ready` on
  `params.lane` with attrs `<params.attr>: {trigger, env_fingerprint,
  repo, head}` under the key `<name>:<repo>:<head>:<fingerprint 16>` when
  the rule of [Release rehearsal](workflow-contract.md#release-rehearsal)
  says so — one per run.
- `followup-sweep` (project, `lock: true`, every 6 h): once the project's
  follow-up ledger holds `params.threshold` (default `50`) unclaimed
  items, it files one sweep ticket — a draft with no lane, its body the
  unclaimed items by area — whose create claims them
  (`claims_followups`, at most 500; the rest wait for the next ticket)
  in its own transaction, with `open_max: 1` (an open sweep ticket holds
  the next one off: `CORE-409 OPEN_LIMIT`) and the key `<name>:<hash of
  the claimed ids>`. Its preparation splits the work into tickets by
  area; a ticket a step files is an AI's, so each waits for a maintainer's
  consent.
- `parent-wrap` (project, `lock: true`, every 10 min): a `ready` work item
  with no lane and at least one child, every child done or canceled,
  closes `done` through `POST /work-items/{id}/wrap`, its note one line
  per child (slug, goal, end status, the first line of its
  `wrap_report` conclusion; at most 8 KiB). A failed child, or a wrap the
  host's operator is refused (`AUTH-403`: not the reporter, a maintainer
  or an admin), leaves it to a person and is logged once.
- The states of a definition: draft (a workspace directory) → published (a
  registry version) → installed (a project's install, confirmed on a host)
  → switched off (`pf ops schedules disable`, or uninstalled).

## The built-in schedules

The schedules the host Bundle carries (`workflows/_schedules/`), generated
from their `schedule.yaml` files (`go run ./tools/doclists` rewrites the
block; a test fails when it is stale). What each handler does is above, in
Running a schedule, and below for `pull-ready`.

<!-- generated by tools/doclists: schedules (do not edit by hand) -->
| Schedule | Handler | Scope | Every | Lock | Opt-in |
| --- | --- | --- | --- | --- | --- |
| `alerts-scan` | `alerts-scan` | global | 60s | no | no |
| `branch-sweep` | `branch-sweep` | global | 30m | no | no |
| `followup-sweep` | `followup-sweep` | project | 6h | yes | no |
| `integrate-trigger` | `landing-batches` | project | 60s | no | yes |
| `l3-rehearsal` | `rehearsal` | project | 10m | yes | yes |
| `parent-wrap` | `parent-wrap` | project | 10m | yes | no |
| `prep-cascade` | `prep-cascade` | global | 60s | no | no |
| `pull-ready` | `pull-ready` | global | 5s | no | no |
| `release-gate` | `release-gate` | global | 10m | no | no |
| `release-ticket` | `release-ticket` | global | 10m | no | no |
| `stall-local` | `stall-local` | global | 60s | no | no |
| `stall-watch` | `stall-watch` | project | 60s | yes | no |
<!-- end generated -->

## The built-in pull-ready

`pull-ready` (every 5 s; `pf ops auto` switches it) is the host's claim of
ready work items, as many as its free slots take:

- **Order**: the AIHub's ready order — the most waited-on first (the
  unfinished work items waiting on it through `blocks` edges, directly or
  not), then priority, then age — across every project the Cell serves.
- **Who first**: a work item's claimant is the user its `claim_for`
  names, else its reporter. A host whose operator is the claimant claims
  at once; any other host only once it has seen the work item ready for
  the schedule's `reporter_grace_minutes` (10 by default; the clock is the
  host's memory, a restart starts it again). There is no head start when
  the claimant operates no host that is up (no machine of theirs with a
  fresh heartbeat in the AIHub's machine list, read once a minute; a list
  that cannot be read counts as none), nor when this host's operator is
  not known yet (no heartbeat answered).
- **Capabilities**: a work item's `required_capabilities` attrs key lists
  capability ids; a repository declares them in
  `.polyforge/capabilities.json`:

  ```json
  {"format": "pf-capabilities/1",
   "capabilities": [{"id": "gui", "label": "a display", "check": "test -n \"$DISPLAY\""}]}
  ```

  Each host runs each check in its clone of the repository (`.repo/<name>/`
  of the mapped workspace; `/bin/sh`, 30 s at most, the same environment
  allowlist as a schedule's check) every 10 minutes, and has the
  capability when it exits 0. A host claims a work item only when it has
  every capability it lists; one no repository declares keeps every host
  off it (the host's log says so once). The capabilities a host has ride
  its heartbeat's live summary (`capabilities`), so the fleet view shows
  which hosts can run such work.

## Error codes

| Code | Meaning |
|---|---|
| `SCH-100` | `contract` missing |
| `SCH-101` | `contract` is not the schedule contract this pf implements |
| `SCH-110` | schedule.yaml missing, unparsable or not one mapping, or a duplicate key |
| `SCH-111` | unknown key (at any level) |
| `SCH-112` | a value of the wrong type or outside its range |
| `SCH-113` | a required key is missing |
| `SCH-120` | `name` malformed or not the directory name |
| `SCH-121` | `description` missing or empty |
| `SCH-130` | `trigger` is not exactly one of every / cron, or its value is malformed or out of range |
| `SCH-140` | `check` and `run` misdeclared |
| `SCH-150` | an action is not exactly one of file / submit / comment / msg, or misses what it needs |
| `SCH-160` | a placeholder names nothing the run provides, or a stray brace |
