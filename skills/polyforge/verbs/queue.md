# queue — list work items / show the ready queue

Data-plane verb.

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

`--project` is optional: without it the verb covers ALL mapped projects — one
merged presentation over the routed Cell's `[workspace]` mapping, each row's
PROJECT column naming its project; `--json` emits one merged items array. With
`--project P` one query is sent, whether P is mapped or not. The plain form is
the list filter by `--status`; `--ready` switches to the ready queue — the
claimable-now projection (`ready`, a lane bound, no unfinished blocker), ordered
priority-first.

The ten statuses: `draft` (being written, not handed over), `needs_owner`
(waits for the maintainer — a reviewed plan to confirm, a gate), `ready`
(claimable), `running`, `paused` (by its owner, or while its question to the
owner waits), `parked` (the run stopped, gave its claim up and waits for a
person), `wrapping` (finished, the wrap-up still holds the session),
then the terminal `done`, `canceled` and `failed`. Any other word is refused
`CORE-400`; a move the statuses do not allow is refused `CORE-409
ILLEGAL_TRANSITION`, naming the way out.

`--source W` filters by who filed the work item (list mode only): `human` (the
page), `ai` (`pf file create`, whoever ran it, or a workflow step) or
`butler`, and `schedule` or `schedule:<name>` for rows a schedule filed; a
row's `source` field says the same.

`--readable` reads every project the routed Cell's AIHub key may read, in ONE
query that names no project: AIHub narrows the list to the key (an admin key
every project, a member's key its projects, a project-scoped key that one
project; deactivated projects included). The `[workspace]` mapping does not
choose the rows — use it when the asker wants everything they can see, not
just this workspace's projects. It is refused beside `--project` or `--ready`;
it takes `--status`, `--bundle`, `--attr`, `--limit`, `--summary` and
`--after`; its output is the `--project` form's (`--json`: the server's page,
with `next_cursor`).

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

`--mine any|reported|assigned|ran` is aihub's own filter by the key's user, in
every list form (with `--project`, `--readable`, and on each mapped project's
query): `reported` = filed by them, `assigned` = assigned to them (a claim
assigns the claiming machine's operator), `ran` = its session is on a machine
they operate (running, paused or wrapping only), `any` = one of the three. The
value is required (`--mine` alone is a flag error) and is refused with
`--ready`. aihub echoes the value in its answer (`"mine"`). Use `--mine any`
for "my tickets"; pick `reported` / `assigned` / `ran` only when the asker
narrows it that way.

`--summary` reads aihub's summary list instead of the full one: the same rows,
filters, order and limit, each without its ticket body — no `content`,
`attrs`, `labels`, `comments` or `repo_inventory`. A row keeps `id`, `slug`,
`seq`, `project`, `goal`, `status`, `priority`, `parent_id`, `reporter`,
`assignee` (`null` when none), `bundle_name`, `created_at`, `updated_at`,
`closed_at`, and when present `session_fingerprint`, `session_machine`,
`session_started_at`, `landing_lock`, `waiting_for` and `waiting_on`, plus
`content_facts` `{acceptance, analysis}` — what the omitted content carries,
which the marks below read in its place, so the table is the plain one — and
`child_count`, the number of work items naming the row their parent (any
status; a row with children is an epic). It is refused with `--ready`; read a
ticket's body with `pf file show`.

**Pages.** A list answer is one page: newest first by `created_at`, then `id`,
at most `--limit` rows (omitted: 500; at most 1000), with `next_cursor` — the
value the next page's `--after` takes, `""` on the last page. `--after
<cursor>` continues that walk; it needs `--project` (a cursor continues one
project's list — the merged form runs one query per project and does not page)
or `--readable` (one query, one list) and is refused with `--ready`; it
combines with `--status`, `--bundle`, `--attr`, `--limit` and `--summary`
(keep them the same on every page). Without `--status`, `--bundle` or
`--attr`, every work item that existed when the walk began is listed exactly
once, whatever changes status or is edited meanwhile — the order is the
creation stamp, which nothing moves; one created during the walk sorts before
the cursor and leads the next walk's first page. With one of those filters
each page applies it as it is read, so the walk is not complete: a work item
that leaves the filter (a status change, an edit) before the walk reaches it,
or enters it after the walk passed its place, is not listed — none is listed
twice. Walk without the filter when every row must appear.

## Success

`--json`: with `--project P` or `--readable`, the server body raw —
`{items, total, next_cursor}`, `total` the page's row count, `next_cursor`
`""` on the last page; without either, one merged document (`items`, `total`). With
`--summary` the items are summary rows — `--project P` / `--readable` the
server's raw page; the merged document's rows carry the marks below beside
`content_facts`. The human table ends with `more work items: --after
<cursor>` when a next page exists (`--project` / `--readable` only). Human mode: `N work item(s)` + a table
(SLUG, PROJECT, STATUS, SESSION, PRIORITY, BUNDLE, GOAL). When a row in preparation waits for an
unfinished blocker, a WAITING-FOR column (before GOAL) names it (`demo#7
(running)`; a failed or canceled blocker moves a ready row to
`needs_owner` — `verbs/file.md`, Dependencies).

In a directory several Cells map, the list without `--project` spans them: the
header reads `N work item(s) across Cells alpha, beta`.

A ticket waiting for the server landing lock shows a LANDING column (before
WAITING-FOR and GOAL): `等待合入锁 #N` with its 1-based `position` among the live
waiters of each lock key, `#1,#3` for several keys in the projection's order.
The column appears only when some row waits. A cached snapshot older than the
15 s window is `stale` and keeps its last position marked `（陈旧）`; no readable
snapshot is `unavailable` (`锁状态不可用`) and shows no position. The raw field is
`landing_lock` ({state, observed_at, as_of, age_ms, keys:[{repo, branch,
position, since}]}, `state` one of `waiting`, `none`, `stale` and
`unavailable`); it carries only this ticket's queue entries — never the holder
or another ticket. A bundle-bound parent waits for its children the same way:
an entry with `via: "child"` renders as `demo#8 (child, running)` — the shape
is `<slug> (child, <status>)` — and is released by the child's `done`, or by
detaching it (`pf file edit <child> --parent ""`, `verbs/file.md`, Parents and
children), never by `pf file dep rm`. Waiting rows never appear under
`--ready`.

An execution ticket in preparation (`draft`, `needs_owner` or `ready`,
with a bundle) whose content lists no
acceptance criterion (under `## Acceptance` or `## 验收` — the check `pf
submit` applies), when its lane requires acceptance (the lane's
`LANE.md` key `acceptance`, default `required`; a lane declaring
`acceptance: none` is never marked, and while the daemon does not answer
every lane counts as requiring it), has the STATUS cell `<status> (需要交互：缺验收)`
(for example `ready (需要交互：缺验收)`): the
host leaves it unclaimed until its acceptance is
settled with the owner and written in (`pf file edit <id> --content
@file`), then it is submitted (`verbs/submit.md`). The merged `--json`
document carries `"acceptance_missing": true` on such an item (absent on
every other); the `--project` `--json` body is the server's and does not.

The same lane gate marks a missing **`## 分析` section**: an execution
ticket in preparation whose content carries no `## 分析` (or `## Analysis`)
section with content has the STATUS cell `<status> (需要交互：未分析)`, and a
ticket missing both shows both marks (`ready (需要交互：缺验收) (需要交互：未分析)`);
the host leaves it unclaimed the same way. The merged `--json` document
carries `"analysis_missing": true` on such an item (absent on every other).
The way out is `verbs/submit.md`'s plan review: the session writes the
section and hands the review in with `pf file review <id>`.

A `draft` with neither mark waits for its plan review; a `needs_owner` one has
been reviewed and waits for the owner's 「可以跑」, then `pf submit <id>`.

A ticket whose workflow is `session` is never marked 「未分析」 and gets no
analysis or plan review, a `draft` included: when the owner says to start it,
`pf submit <id> --session`.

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
rows with `pf --json queue --summary --limit N`: summary rows carry
everything the presentation below needs — slug, status, priority, lane, the full GOAL and the
needs-interaction marks — without each ticket's body, so the read stays
small.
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
(needs interaction: no analysis), a row with `child_failed: true` with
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
| `CORE-400` | Bad filter value | A filter flag is malformed (an `--attr` path aihub refuses included) — read `detail` and fix the flag. |
| `CORE-404` | Unknown project, `--ready` only | No such project (or no access to it) — that is aihub's own answer for `--ready --project`; the list mode answers an unknown or unreadable project with an empty list instead. |
| (no code) `queue: --attr "…" is not <path>=<value>` | An `--attr` with no `=` or an empty path | Nothing was sent — write it as `<path>=<value>`. |
| (no code) `queue: --bundle/--attr cannot be combined with --ready` | A filter with `--ready` | They filter the list mode only — drop `--ready` or the filter. |
| (no code) `queue: --summary cannot be combined with --ready` | `--summary` with `--ready` | Nothing was sent — `--summary` summarizes the list mode only; drop one of them. |
| (no code) `queue: --after needs --project` / `queue: --after cannot be combined with --ready` | `--after` without `--project` or `--readable`, or with `--ready` | Nothing was sent — a cursor continues one project's list or the `--readable` list; add the flag of the page it came from, or drop `--ready`. |
| (no code) `queue: --readable cannot be combined with --project` / `… with --ready` | `--readable` beside `--project` or `--ready` | Nothing was sent — `--readable` is every readable project in one list; drop one of the two. |
| (no code) `queue: --mine must be any, reported, assigned or ran (got "…")` / `queue: --mine cannot be combined with --ready` | A `--mine` value outside the four (an empty one included), or `--mine` with `--ready` | Nothing was sent — pass one of the four values (`any` for "my tickets"), or drop `--ready`. |
| `CORE-400` `invalid cursor: pass the next_cursor of a previous page` | An `--after` value the AIHub did not issue | Pass a previous page's `next_cursor` verbatim, or drop `--after` to start from the newest. |
| (no code) `queue: project P: ...` | A per-project fetch failed in merged mode | The verb fails naming the failing project — fake coverage is worse than none; retry or scope with `--project`. |
| `CORE-403` `PROJECT_DEACTIVATED` (merged mode only) | A mapped project is deactivated | The default merged view skips deactivated projects entirely; an explicit `--project P` still reads one (its reads keep answering). This code in merged mode means the skip's status read raced a deactivation — re-run the verb. |
