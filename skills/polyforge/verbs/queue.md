# queue — list work items / show the ready queue

Data-plane verb: the `pf` CLI talks HTTP direct to AIHub. The daemon is not
involved.

## Triggers

- EN: what's ready today / what can I claim / show the queue / what's in the
  backlog / list work items / filter by status, lane or attr / every
  project I can read (not just this workspace's) / my tickets (filed by me,
  assigned to me, running on my machine)
- 中文: 今天有什么活 / 就绪队列 / 有什么可干的 / 列一下所有票 / 按状态、车道或 attr 筛 /
  我能看到的所有项目的票（不限本工作空间映射）/ 只看我的票（我提的、指派给我的、在我机器上跑的）

## Command

```
pf queue [--project P] [--status S] [--source W] [--bundle L] [--attr <path>=<value>]... [--mine M] [--limit N] [--summary]
pf queue --project P [--status S] [--source W] [--bundle L] [--attr <path>=<value>]... [--mine M] [--limit N] [--summary] --after <cursor>
pf queue --readable [--status S] [--source W] [--bundle L] [--attr <path>=<value>]... [--mine M] [--limit N] [--summary] [--after <cursor>]
pf queue --ready [--project P]
```

`--project` is OPTIONAL (polyforge#113): without it the verb covers ALL
mapped projects — one merged presentation over the `[workspace]` mapping
of the Cell the invocation routes to (cli.toml for the default Cell,
`cli-<profile>.toml` for a named one), each row's PROJECT column naming
its project; `--json`
emits one merged items array. With `--project P` the value is passed to
aihub UNVALIDATED (mapped or not — the mapping governs placement, not
knowledge; exactly one query). Without `--project` on an unbound Cell (no
mapping at all, polyforge#286) the verb fails loudly saying the Cell is
unbound and asking for `--project` — it never silently lists nothing. In a
shared directory — one several Cells map, each with its own projects
(polyforge#291), and no `--profile` / `PF_PROFILE` naming one — the form
without `--project` (`--ready` too) covers every Cell mapping it, while
`--project P` picks the Cell that maps P (a P none of them maps is
refused, below). The
plain form is the list filter (`status`:
draft|needs_owner|ready|running|paused|parked|wrapping|done|canceled|failed;
an old word — `queued`, `blocked`, `wrapped` — is refused `CORE-400`);
`--ready` switches to the ready queue — the claimable-now projection
(`ready`, a lane bound, no unfinished blocker), ordered priority-first.

The ten statuses: `draft` (being written, not handed over), `needs_owner`
(waits for the maintainer — an unconfirmed analysis, a gate), `ready`
(claimable), `running`, `paused`, `parked` (the run stopped and waits for
a person), `wrapping` (finished, the wrap-up still holds the session),
then the terminal `done`, `canceled` and `failed`.

`--source W` filters by who filed the work item (`?source=`, list mode
only): `human`, `ai`, `butler`, or for rows filed before the butler
`schedule` (every scheduled one) or `schedule:<name>`; a row's `source`
field says the same.

`--readable` (polyforge#286 dev.30) reads every project the routed Cell's
AIHub key may read, in ONE query that names no project: AIHub narrows the
list to the key (an admin key every project, a member's key its projects,
a project-scoped key that one project; deactivated projects included). The
`[workspace]` mapping does not choose the rows — use it when the asker
wants everything they can see, not just this workspace's projects. It is
refused beside `--project` or `--ready`; it takes `--status`, `--bundle`,
`--attr`, `--limit`, `--summary` and `--after`; its output is the
`--project` form's (`--json`: the server's page, with `next_cursor`). In a
shared directory it does not span Cells: it needs `--profile`.

`--bundle L` and `--attr <path>=<value>` (repeatable) are aihub's own list
filters passed straight through: `--bundle L` is sent as `?bundle=L` (the
lane's work items only), each `--attr` is split at its first `=` and sent
as `?attr=<path>:<value>` with the rest of the value verbatim (`--attr
x.y=a:b=c` sends `attr=x.y:a:b=c`); every `--attr` must hold (the attr at
the dot path is that string). The CLI adds no default and treats no lane
or path specially; aihub checks the path. They filter the list mode only
(with `--project`, `--status`, `--limit`; without `--project` every mapped
project's query carries them) and are refused with `--ready`. Example:
`pf --json queue --project P --bundle <lane> --attr x.y=z`.
`pf file create --attr` writes a dotted key as the nested path it names
(verbs/file.md), so the same path filters the ticket back — one shape,
write and read.

`--mine any|reported|assigned|ran` (polyforge#286 dev.31) is aihub's own
filter by the key's user, sent as `?mine=` in every list form (with
`--project`, `--readable`, and on each mapped project's query): `reported`
= filed by them, `assigned` = assigned to them (a claim assigns the
claiming machine's operator), `ran` = its session is on a machine they
operate (running, paused or wrapping only), `any` = one of the three. The value is
required (`--mine` alone is a flag error) and is refused with `--ready`.
aihub echoes the value in its answer (`"mine"`); an AIHub that predates
the filter ignores it and answers every work item, so an answer without
the echo fails the verb (exit 1, nothing shown) instead of passing the
whole list off as the user's. Use `--mine any` for "my tickets"; pick
`reported` / `assigned` / `ran` only when the asker narrows it that way.

`--summary` (polyforge#286) reads aihub's summary list (`GET
/api/v1/work-items/summary`) instead of the full one: the same rows,
filters, order and limit, each without its ticket body — no `content`,
`attrs`, `labels` or `comments`. A row keeps `id`, `slug`, `seq`,
`project`, `goal`, `status`, `priority`, `parent_id`, `reporter`,
`assignee` (`null` when none), `bundle_name`, `created_at`, `updated_at`,
`closed_at`, and when present `session_fingerprint`, `session_machine`,
`session_started_at`, `landing_lock` and `waiting_for` (`reporter`,
`assignee` and the two session fields from a dev.31 AIHub on), plus
`content_facts` `{acceptance, analysis, analysis_unconfirmed}` — what the
omitted content carries, which the marks below read in its place, so the
table is the plain one — and `child_count`, the number of work items
naming the row their parent (any status; a row with children is an
epic). It filters the list mode only and is refused with
`--ready`. polyforge's 292 work items are 5.3 MB as the full list and
about 200 KB as summary rows (about 42 KB gzip-compressed on the wire);
read a ticket's body with `pf file show`.

**Pages (polyforge#286).** A list answer is one page: newest first by
`created_at`, then `id`, at most `--limit` rows (omitted: the server's
500), with `next_cursor` — the value the next page's `--after` takes, `""`
on the last page. `--after <cursor>` continues that walk; it needs
`--project` (a cursor continues one project's list — the merged form runs
one query per project and does not page) or `--readable` (one query, one
list) and is refused with `--ready`; it
combines with `--status`, `--bundle`, `--attr`, `--limit` and `--summary`
(keep them the same on every page). Without `--status`, `--bundle` or
`--attr`, every work item that existed when the walk began is listed
exactly once, whatever changes status or is edited meanwhile — the order is
the creation stamp, which nothing moves; one created during the walk sorts
before the cursor and leads the next walk's first page. With one of those
filters each page applies it as it is read, so the walk is not complete: a
work item that leaves the filter (a status change, an edit) before the walk
reaches it, or enters it after the walk passed its place, is not listed —
none is listed twice. Walk without the filter when every row must appear.
An AIHub that predates paging answers no `next_cursor`: `pf queue --after`
then fails instead of showing the first page again.

## Success

`--json`: with `--project P` or `--readable`, the server body raw —
`{items, total, next_cursor}`, `total` the page's row count, `next_cursor`
`""` on the last page (no `next_cursor` from an AIHub that predates
paging); without either, one merged document (`items`, `total`). With
`--summary` the items are summary rows — `--project P` / `--readable` the
server's raw page; the merged document's rows carry the marks below beside
`content_facts`. The human table ends with `more work items: --after
<cursor>` when a next page exists (`--project` / `--readable` only). Human mode: `N work item(s)` + a table
(SLUG, PROJECT, STATUS, SESSION, PRIORITY, BUNDLE, GOAL). When a row in preparation waits for an
unfinished blocker, a WAITING-FOR column (before GOAL) names it (`polyforge#164
(running)`; a failed or canceled blocker keeps it waiting until the edge
is removed — `verbs/file.md`, Dependencies).

In a shared directory without `--project` the list spans Cells: the
header reads `N work item(s) across Cells alpha, beta`, the table gains a
leading CELL column, and every `--json` item carries `cell`; a Cell's read
failure fails the verb naming it (`queue: Cell <name>: …`).

A ticket waiting for the server landing lock (polyforge#245 epic 3/3)
shows a LANDING column (before WAITING-FOR and GOAL): `等待合入锁 #N` with
its 1-based `position` among the live waiters of each lock key, `#1,#3` for
several keys in the projection's order. The column appears only when some
row waits. A cached snapshot older than the 15 s window is `stale` and
keeps its last position marked `（陈旧）`; no readable snapshot is
`unavailable` and shows no position. The raw field is `landing_lock`
({state, observed_at, as_of, age_ms, keys:[{repo, branch, position,
since}]}); it carries only this ticket's queue entries — never the holder,
a token, a machine id or another ticket. An old reader that has no such
field keeps its old shape. A bundle-bound parent waits
for its children the same way: an entry with `via: "child"` renders as
`polyforge#165 (child, running)` — the shape is `<slug> (child, <status>)`
— and is released by the child's `done`, or by detaching it (`pf file edit
<child> --parent ""`, `verbs/file.md`, Parents and children), never by `pf
file dep rm`. Waiting rows never appear under `--ready`.

An execution ticket in preparation (`draft`, `needs_owner` or `ready`,
with a bundle) whose content lists no
acceptance criterion (under `## Acceptance` or `## 验收` — the check `pf
submit` applies), when its lane requires acceptance (the lane's
`workflow.yaml` key `acceptance`, default `required`; a lane declaring
`acceptance: none` is never marked, and while the daemon does not answer
every lane counts as requiring it), has the STATUS cell `<status> (需要交互：缺验收)`
(for example `ready (需要交互：缺验收)`): the
daemon's auto-pull skips it, so it stays unclaimed until its acceptance is
settled with the owner and written in (`pf file edit <id> --content
@file`), then it is submitted (`verbs/submit.md`). The merged `--json`
document carries `"acceptance_missing": true` on such an item (absent on
every other); the `--project` `--json` body is the server's and does not.

The same lane gate marks the missing **pre-submit analysis** (polyforge#27):
an execution ticket in preparation whose content carries no `## 分析` (or `##
Analysis`) section with content — 「免分析」 with its date counts as content —
has the STATUS cell `<status> (需要交互：未分析)`, and a ticket missing both
shows both marks (`ready (需要交互：缺验收) (需要交互：未分析)`); the daemon's
auto-pull skips it the same way. The merged `--json` document carries
`"analysis_missing": true` on such an item (absent on every other). The way
out is `verbs/submit.md`'s analysis check: the analysis task the daemon
schedules at `pf file create` (or, when none was scheduled, a read-only
errand in the session's own sub-agent whose report the session writes into
the ticket's `## 分析` section), or the owner's dated 「免分析」.

An analysis the daemon's analysis task wrote stays unconfirmed while it
runs and while the ticket waits on the owner's answers (the daemon's
decision sent it there; its questions are in a comment): such a ticket has
the STATUS cell `needs_owner (需要交互：分析待确认)`, the merged `--json` document
carries `"analysis_unconfirmed": true` on it (absent on every other), and
the daemon's auto-pull skips it. The way out is the owner reading the draft
and the questions, then running `pf file analysis confirm`
(`pf file analysis confirm <id>`: every recommendation accepted) or
`pf file analysis answer <id> --content <answers>`.

A row whose dependency blocker (a `waiting_for` entry without `via`) is
parked for a person has the STATUS cell `<status> (前置被搁置)` and, in the
merged `--json` document, `"blocker_parked": true`: it waits until someone
resumes the blocker; tell the owner which one, nothing to do on the row.

A parent that waits for a child (a `via: "child"` entry) which
failed or was canceled has the STATUS cell `<status> (需要交互：子票失败)`:
only a `done` child releases, so it would wait forever. The mark is read
off `waiting_for` alone, whatever the lane, and shows beside the other marks
(`ready (需要交互：缺验收) (需要交互：子票失败)`). The merged `--json` document
carries `"child_failed": true` on such an item (absent on every other; the
`--project` `--json` body is the server's and does not). The way out is the
owner's call: detach the failed child with `pf file edit <child> --parent
""` (and, when its work is still needed, file a new child under the
parent).

### Presenting a queue result

The CLI's terminal table truncates the GOAL column (60 runes), so read the
rows with `pf --json queue --summary --limit N` (global `--json` flag
BEFORE the verb): summary rows carry everything the presentation below
needs — slug, status, priority, lane, the full GOAL and the
needs-interaction marks — without each ticket's body, so the read stays
small (polyforge's list is 5.3 MB in full, about 200 KB as summary rows).
`--limit N` bounds each query; with `--project P` a non-empty
`next_cursor` means more rows — read on with `--after <next_cursor>` (same
flags) while the requested scope needs them; the merged form (no
`--project`) does not page, so its `--limit` must cover the scope (a
`--status` filter narrows it) or go project by project. A ticket's full
body (content, attrs, comments) is a deep read: `pf file show <id>` for
that one ticket, only when the asker names it or the answer needs it —
never the full list to reach one body. Build the default presentation from
the full GOAL data, but do not paste the GOAL in full.

A request for the list itself — "有哪些票 / what work items are there /
list work items / show the queue / 哪些在排队" — defaults to a compact
five-column table: `SLUG | STATUS | PRIORITY | LANE | SUMMARY` (a Chinese
answer may render the headers 状态 / 优先级 / 车道 / 一句话内容). SUMMARY is
a compressed one-line summary of the item's full GOAL; LANE is the item's
bundle (the lane table in `verbs/file.md`). A row with
`acceptance_missing: true` (set only when its lane requires acceptance) is presented with STATUS 「需要交互：缺验收」
(needs interaction: no acceptance), never as a plain `ready`; a row with
`analysis_missing: true` likewise with STATUS 「需要交互：未分析」
(needs interaction: no analysis), a row with `analysis_unconfirmed: true`
with STATUS 「需要交互：分析待确认」 (needs interaction: analysis awaiting
confirmation), a row with `child_failed: true` with
STATUS 「需要交互：子票失败」 (needs interaction: a child failed), and a row
carrying several marks presents them all.

The complete per-row list remains mandatory: present every row of the
requested scope (the status filter asked for, or all rows). Classification,
analysis and sorted or grouped summaries are layered after the table and
must not replace it; a grouped statistic with no per-row table the asker
can check does not satisfy this default.

Full GOAL text itself is not part of the default. It is a deep read: expand
a particular item when the asker names it and asks for it (`pf file show
<id>` for its body too), or give the raw `pf --json queue` output when the
asker asks for it.

A non-list request keeps the verb's own shape and is not bound by that
default: "现在能领什么" is the `--ready` view, "X 啥情况" is `watch`.

Past this default, how to order or group the rows remains an ordinary
judgment call, not a rule of this skill; the five default columns are
fixed, not a judgment call.

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| `AUTH-401` | api key missing or invalid | Credential rejected — check the Cell's `api_key` (`pf [--profile NAME] config set api_key`). |
| `CORE-400` | Bad filter value | A filter flag is malformed (an `--attr` path aihub refuses included) — read `detail` and fix the flag. |
| `CORE-404` | Unknown project, `--ready` only | No such project (or no access to it) — that is aihub's own answer for `--ready --project`; the list mode answers an unknown or unreadable project with an empty list instead. Read-only queries are never locally rejected (outside a shared directory, `DAEMON-400` below). |
| (no code) `queue: --project is required — this Cell is unbound (no [workspace] mapping is configured in <file>) …` | No `--project` and the routed Cell maps no workspace (unbound) — local refusal, exit 1, nothing sent | Pass `--project P` (any project; AIHub decides whether you may read it), or bind a workspace to the routed Cell — `pf [--profile NAME] config set '[workspace."<path>"]' projects=...` (the error names its file). |
| (no code) `queue: --attr "…" is not <path>=<value>` | An `--attr` with no `=` or an empty path | Nothing was sent — write it as `<path>=<value>`. |
| (no code) `queue: --bundle/--attr cannot be combined with --ready` | A filter with `--ready` | They filter the list mode only — drop `--ready` or the filter. |
| (no code) `queue: --summary cannot be combined with --ready` | `--summary` with `--ready` | Nothing was sent — `--summary` summarizes the list mode only; drop one of them. |
| `CORE-404` `queue --summary: this AIHub has no work-item summary list …` | `--summary` against an AIHub that predates it (it reads `summary` as a work-item reference) | The AIHub needs upgrading; until then run the verb without `--summary`. Nothing fell back to the full list. |
| (no code) `queue: --after needs --project` / `queue: --after cannot be combined with --ready` | `--after` without `--project` or `--readable`, or with `--ready` | Nothing was sent — a cursor continues one project's list or the `--readable` list; add the flag of the page it came from, or drop `--ready`. |
| (no code) `queue: --readable cannot be combined with --project` / `… with --ready` | `--readable` beside `--project` or `--ready` | Nothing was sent — `--readable` is every readable project in one list; drop one of the two. |
| (no code) `queue: --mine must be any, reported, assigned or ran (got "…")` / `queue: --mine cannot be combined with --ready` | A `--mine` value outside the four (an empty one included), or `--mine` with `--ready` | Nothing was sent — pass one of the four values (`any` for "my tickets"), or drop `--ready`. |
| (no code) `queue --mine: this AIHub does not filter the list by owner …` | `--mine` against an AIHub that predates the filter: its answer does not echo `mine` | Nothing was shown — the AIHub ignored the filter and answered every work item. The AIHub needs upgrading; until then list without `--mine` and say the rows are not narrowed to the user. |
| `CORE-400` `invalid cursor: pass the next_cursor of a previous page` | An `--after` value the AIHub did not issue | Pass a previous page's `next_cursor` verbatim, or drop `--after` to start from the newest. |
| (no code) `queue --after: this AIHub does not page the work-item list …` | `--after` against an AIHub that predates paging | The AIHub needs upgrading; the first page was not shown as the next one. |
| (no code) `queue: project P: ...` | A per-project fetch failed in merged mode | The verb fails naming the failing project — fake coverage is worse than none; retry or scope with `--project`. |
| `DAEMON-400` `the working directory … is a workspace of N Cells …` | In a shared directory (one directory several Cells map, each with its own projects), `--project P` names a project none of those Cells maps (`project "P" picks none of them`), or `--readable` names no Cell — local refusal, exit 1, nothing sent | Nothing was sent. Name a project the message lists, or drop `--project` to list every Cell there; `--readable` needs `--profile NAME`. If the owner did not say which project or Cell, ask — never pick a `--profile` yourself. |
| `CORE-403` `PROJECT_DEACTIVATED` (merged mode only) | A mapped project is deactivated | The default merged view skips deactivated projects entirely (polyforge#30); an explicit `--project P` still reads one (its reads keep answering). This code in merged mode means the skip's status read raced a deactivation — re-run the verb. |

`DAEMON-503` naming the Cell means that Cell's AIHub is not reachable (the
daemon forwards every business call; other Cells keep serving) — check the
Cell's `server` and whether AIHub is running. `DAEMON-410` means the
station itself is down: tell the owner to start it (the workstation
launcher runs it).

Transport: like every data-plane verb this one goes through the local daemon
to the resolved Cell's AIHub connection (`--profile NAME` / `PF_PROFILE` /
the cwd's mapped Cell / `default`); `--server`, `--api-key`, `PF_SERVER` and
`PF_API_KEY` are refused, and with the station down it fails with
`DAEMON-410` (tell the owner to start the station — the workstation
launcher runs it).
