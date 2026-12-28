# fleet — the fleet as AIHub sees it

Data-plane verb.
`pf watch --host` shows THIS host; `pf fleet` shows every host that reports to
that AIHub. Read only.

## Triggers

- EN: what is running across the team / which machines are busy / what is
  every host doing / who is waiting for an answer / which jobs are
  rate-limited / which models are running now / is machine X busy
- 中文: 全队现在在跑什么 / 哪些机器在忙 / 各台主机在干什么 / 谁在等答复 /
  哪些在限流 / 现在都在用什么模型 / X 那台机器忙不忙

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

## Not this verb

- This host's jobs: `pf watch --host` (`verbs/watch.md`). Change capacity
  in Settings. `pf queue --ready` shows ready work.
- One work item's details or one step's progress: `pf watch <wi> --once`
  (`verbs/watch.md`).
- The work-item list by status: `pf queue` (`verbs/queue.md`).
