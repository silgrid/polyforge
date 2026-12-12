# recall — search (or browse) project memories

Data-plane verb: every call goes through the running daemon's /aihub
proxy to the routed Cell's AIHub (memory
retrieval). Write paths (creating or updating
memories) are not part of this verb — retrieval only.

## Triggers

- EN: how did we handle X before / any past experience with X / did we hit
  this before / search the project memory / any notes on X
- 中文: 之前怎么处理过 X / 有没有相关经验 / 查一下记忆 / 项目记忆里搜搜

## Command

```
pf recall --project P <query> [--any] [--type T] [--tags a,b] [--limit N] [--writer-kind session|step]
pf recall --project P [--after CURSOR] [--sort updated|created] [--type T] [--tags a,b] [--limit N] [--writer-kind session|step]
```

The query is the positional argument (or `--q`); `--project` is REQUIRED
(polyforge#113 — no default project exists). On a bound Cell it must be
a project of the `[workspace]` mapping of the Cell the invocation routes
to — cli.toml for the default Cell, `cli-<profile>.toml` for a named one
(polyforge#17; owner ruling 2026-10-16, superseding the 2026-10-13 C15
"not mapping-restricted" ruling): an unmapped project is refused locally,
naming that Cell's mapped projects, and nothing is sent. On an unbound
Cell (no mapping at all, polyforge#286, owner ruling 2026-12-01) any
`--project` is sent, and without one the refusal says the Cell is
unbound. aihub then gates memory by project membership on its own: a search
answers only memories of projects the caller can read; `project=` naming an
unknown project or one the caller cannot read answers the same non-leaking
`CORE-404`; reading a memory needs read access to its project (else `MEM-404`);
writing needs the writer (or maintainer) role (else `MEM-403`); admins pass. The routing flow derives
the value from the WI under discussion. `--type` is exact
(`experience.debug`), a prefix (`experience.*` — every type under
`experience.`) or `*` (all, same as omitting it); any other `*` placement
is refused locally. `--tags` is comma-separated and an entry must contain
all of them. `--limit` caps results: default 20, `1..200` (anything else
is refused locally, nothing sent). By default a memory must contain EVERY
query word, so keep queries short (2–4 distinctive words); `--any` switches
to the ranked any-term match (a memory sharing any of the query's words,
best overlap first), for a long or descriptive query. In both modes a
fresher memory ranks ahead of a comparable older one (`rule.*`,
`doc.design` and `doc.decision` never age; reviews and audits do); a
clearly better old match still ranks first — except among the revisions
of one module map (`doc.module-map`, title `<repo>/<module> rev<N>`),
where the newest revision always ranks first and the older ones follow
it, still returned and readable. In `--any` mode
stopwords and words under 3 characters are ignored, as are non-CJK words
over 40 characters (hashes, base64). Chinese/Japanese/Korean text has no word
boundaries, so it is matched by overlapping 3-character pieces ("重试阶梯" →
重试阶, 试阶梯). At most 32 terms are used, shared between words and CJK
pieces so neither crowds the other out. Against an aihub too old to know
`--any`, the flag is silently ignored and the search falls back to the
every-word match.

`--writer-kind session|step` filters by the daemon-stamped writer
(polyforge#107/#119): `session` — a human session's `pf remember`,
stamped by the daemon that relayed it with its machine and Cell — or
`step` — a step agent's `pf step remember`, stamped with its work item,
step, attempt and model. The value is validated locally (anything but
`session` or `step` refuses with no request sent) and rides the search
URL in both modes, keyword and browse alike. A row written before the
writer columns existed carries no kind and never matches a filter.
Step and task agents get no filter: `pf step recall` has no such flag,
and a task's `pf recall --writer-kind` is refused locally before any
daemon request.

The answer is proven before anything is shown: with `--writer-kind` set,
every returned row's writer kind must equal the requested one — a row of
another kind, or of none, answers a loud error naming it, so a server
older than the filter (one that silently ignores it) never shows its
unfiltered rows as if they were filtered. The check's provable boundary:
an empty page and a page whose every row matches are accepted — a silent
filter that happens to return only matching rows cannot be detected,
and no probing request is made to try.

## Inside a workflow step

A step agent holds no aihub credential path. Inside a step (`PF_WI_ID` and
`PF_DAEMON_ID` set) `pf recall` and `pf memory show` are refused
(DAEMON-403): the step searches with `pf step recall <query>` (and reads a
body with `pf step memory show <id>`), one call to the local daemon, which
searches with its own credential, scoped to the step's own work item's
project — the call names no project, and no `[workspace]` mapping is
needed.
Inside a task agent (`PF_TASK_ID`) `pf recall` and `pf memory show` go to
the daemon the same way (`GET /task/memories/...`, `--project` that of the
task's). Step and task agents search only: browse mode — an
empty query, `--after` or `--sort` — is refused locally before any daemon
request, and the daemon's memory proxy itself refuses an empty query and never
forwards a cursor or sort.

## Success

`--json`: the server body raw (`{items:[...]}`; each hit carries a 120-rune
`content_excerpt`). Human mode: `N hit(s)` + a table of ID, TYPE, AUTHOR
(the writer's display name; the stable owner id when the server predates
the display-name join), WRITER (the stamped writer kind, `-` on a row
written before the writer columns existed), SUMMARY
(the title, else the excerpt's first line), UPDATED, TAGS.

Browse mode: `--json` is the server body raw, `{items, total, next_cursor?}`.
Human mode prints the same table, then `N of TOTAL` and, when more entries
remain, `next: <cursor>` (the value for `--after`).

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| `AUTH-401` | api key missing or invalid | Credential rejected — check the Cell's `api_key` (`pf [--profile NAME] config set api_key`). |
| `MEM-400` | Browse: an unknown `--sort`, a malformed or other-sort cursor; a query mixed with `--after`/`--sort` | Drop `--after`/`--sort` for a search, or drop the query to browse; pass `next_cursor` unchanged with the same `--sort`. |
| (no code) `recall: a query is required inside a workflow step or task …` | Browse attempted by a step or task agent — local refusal, nothing sent | Give search words: browse is the human direct-aihub path. |
| `CORE-404` | Unknown project, or one you cannot read (same answer, by design) | The project does not exist or you are not a member — check `--project`, or ask a maintainer for membership. |
| (no code) `recall: --project is required — this Cell is unbound …` | No `--project` and the routed Cell maps no workspace — local refusal, exit 1, nothing sent | Pass `--project P` (any project; aihub decides whether you may read it). |
| (no code) `recall: … mapped here: …` | `--project` is not in the `[workspace]` mapping of the bound Cell the invocation routes to — local refusal, exit 1, nothing sent | Use one of the listed projects (they are the routed Cell's), or add the project to a `[workspace."<path>"]` section of that Cell's file — cli.toml for the default Cell, `cli-<profile>.toml` for a named one (`pf doctor` checks the mapping). |
| `DAEMON-400` `the working directory … is a workspace of N Cells …` | In a shared directory (one directory several Cells map, each with its own projects), `--project` names a project none of those Cells maps (`project "x" picks none of them`) — local refusal, exit 1, nothing sent | Nothing was sent. Name a project the message lists; if the owner did not say which project or Cell, ask — never pick a `--profile` yourself. |

Zero hits are **not** an error: the table simply says `0 hit(s)`. Try
different wording or drop a tag filter before concluding nothing is stored.

Transport: like every data-plane verb this one goes through the local daemon
to the resolved Cell's AIHub connection (`--profile NAME` / `PF_PROFILE` /
the cwd's mapped Cell / `default`); `--server`, `--api-key`, `PF_SERVER` and
`PF_API_KEY` are refused, and with the station down it fails with
`DAEMON-410` (tell the owner to start the station — the host's service
manager runs it).
