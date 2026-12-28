# fleet — the fleet as AIHub sees it, and its alerts

Data-plane verb.
`pf watch --host` shows THIS host; `pf fleet` shows every host that reports to
that AIHub. Only `pf fleet alerts config` with a flag changes anything
(the team-wide alert settings).

## Triggers

- EN: what is running across the team / which machines are busy / what is
  every host doing / who is waiting for an answer / which jobs are
  rate-limited / which models are running now / is machine X busy
- 中文: 全队现在在跑什么 / 哪些机器在忙 / 各台主机在干什么 / 谁在等答复 /
  哪些在限流 / 现在都在用什么模型 / X 那台机器忙不忙
- Alerts — EN: any alerts / is a machine down / which model is
  rate-limiting / send alerts to group X / change the alert threshold /
  turn off rate-limit alerts
- 告警 — 中文: 有没有告警 / 哪台主机失联了 / 哪个模型在限流 / 告警发到 X 群 /
  改告警阈值 / 关掉限流告警

## Command

```
pf fleet live [--project P] [--mine any|reported|assigned|ran] [--machine M] [--json]
```

One read of AIHub's live view: every job running on a host that sends a
live summary with its heartbeat — the work item, its project, the machine,
the state (`claiming`, `running`, `recovering`, `sealing`, `paused`), the
step and round, harness and model, how long the step's dispatch has run and
`throttled` (waiting out a rate-limit backoff). A host reports within about
10 s of a change and at least every 60 s; a summary older than 120 s is
marked stale, one older than 5 minutes is gone; after an AIHub restart the
view refills within a minute.

- AIHub lists only work items the key may read. An AIHub admin's unscoped
  key also gets every reporting machine with its operator, slots
  (busy/max), pending submits, tasks and drain (`upgrade` while the host is
  paused with `pf pause --host`, `connection` during a key rotation;
  `admin_view: true`); any
  other key sees only the machines running a job it may see.
- `--project` (name or id) and `--machine` narrow the view. `--mine`
  keeps work items the caller filed (`reported`), that are assigned to
  them (`assigned`), that run on a machine they operate (`ran`), or any of
  them (`any`); another value is refused locally, nothing sent.
- `--json` prints AIHub's answer as is (`{as_of, mine?, admin_view,
  machines: [{machine_id, age_seconds, stale, slots?, drain?, jobs: […]}]}`).

## Alerts

```
pf fleet alerts [--all] [--json]
pf fleet alerts config [--group G] [--machine-lost-minutes N] [--rate-limit-minutes N] [--json]
```

- `pf fleet alerts` lists the open alert records (`--all`: the cleared
  ones of the last 30 days too): `主机失联` (a machine silent for the
  machine-lost minutes, default 10, while it held a work item; clears at
  its next heartbeat) and `模型限流` (a harness/model with a job in a
  rate-limit backoff at every look for the rate-limit minutes, default 5;
  clears after 10 minutes without one). A machine-lost record shows only
  to AIHub admins and that machine's operator.
- **No host looks for new records at present**: none opens or clears by itself.
  An empty list therefore does not show that every machine is up; say so.
- `pf fleet alerts config` shows the settings; any flag writes them (an
  AIHub admin only), keeping what is not given: `--group` by conversation
  id (`conv_…`) or by the exact name of a group the caller is in (a name none or
  several of them have sends nothing; `""` stops the messages), machine-lost
  3–1440 minutes, rate-limit 1–120, `0` turns a kind off. Confirm the change with the owner before writing it.

`AUTH-403` on `alerts config` with a flag: only an AIHub admin writes the
settings.

## Not this verb

- This host's jobs: `pf watch --host` (`verbs/watch.md`). Change capacity
  in Settings. `pf queue --ready` shows ready work.
- One work item's details or one step's progress: `pf watch <wi> --once`
  (`verbs/watch.md`).
- The work-item list by status: `pf queue` (`verbs/queue.md`).
