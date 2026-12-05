# fleet — the fleet as AIHub sees it (read only)

Data-plane verb: the call goes through the running daemon's /aihub proxy
to the routed Cell's AIHub (`GET /api/v1/fleet/live`). `pf ops` manages
THIS host; `pf fleet` shows every host that reports to that AIHub.
Nothing here changes anything.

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
the state (`claiming`, `running`, `needs_input`, `recovering`, `sealing`,
`paused`), the step and round, harness and model, how long the step's
dispatch has run, `throttled` (waiting out a rate-limit backoff) and, for
`needs_input`, the waiting question's summary. A host reports within about
10 s of a change and at least every 60 s; a summary older than 120 s is
marked stale, one older than 5 minutes is gone.

- AIHub lists only work items the key may read. An AIHub admin's unscoped
  key also gets every reporting machine with its operator, slots
  (busy/max), pending submits, tasks and drain (`admin_view: true`); any
  other key sees only the machines running a job it may see.
- `--project` (name or id) and `--machine` narrow the view. `--mine`
  keeps work items the caller filed (`reported`), that are assigned to
  them (`assigned`), that run on a machine they operate (`ran`), or any of
  them (`any`); another value is refused locally, nothing sent.
- `--json` prints AIHub's answer as is (`{as_of, mine?, admin_view,
  machines: [{machine_id, age_seconds, stale, slots?, drain?, jobs: […]}]}`).

## Refusals to relay word for word

- `CORE-404 … this AIHub has no live fleet view … the AIHub predates it —
  upgrade the AIHub`: the AIHub is older than the view. Say so; there is
  no other read to fall back to.
- `fleet live --mine: this AIHub does not filter by "mine" …`: an older
  AIHub would have answered everything unfiltered, so pf refused. Offer
  the same read without `--mine`.
- Inside a workflow step or a task agent the verb is refused `DAEMON-403`
  (agents hold no AIHub access).

A host whose version sends no summary is not listed — say "that machine's
version does not report a live summary", not "idle".

## Not this verb

- This machine's own jobs, its auto-pull switch or concurrency: `pf ops`
  (`verbs/ops.md`).
- One work item's details or one step's progress: `pf watch <wi> --once`
  (`verbs/watch.md`).
- The work-item list by status: `pf queue` (`verbs/queue.md`).
