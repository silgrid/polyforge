# remember — store a project memory

Data-plane verb: every call goes through the running daemon's /aihub
proxy to the routed Cell's AIHub (the memory
write face). It is the write counterpart of
`recall` (retrieval): `pf remember` files a lesson, fact or note into
the project memory so a later `recall` finds it.

Every memory write is stamped with its writer (polyforge#107/#119):
the request goes through the daemon's data-plane proxy, and the daemon
— the one place that can tell a session from a step — stamps
`writer_kind` `session` with the routed Cell's machine and profile,
overriding any writer fields the request body carried (a caller cannot
self-report a writer). A body that is not a complete JSON object is
refused `DAEMON-400` and never forwarded.

## Triggers

- EN: remember this / save this lesson / note it down / keep this for
  next time / store it in the project memory
- 中文: 记下来 / 存个经验 / 写入项目记忆 / 下次别再踩这个坑

## Command

```
pf remember --project P --type T [--title S] [--visibility V] [--tags a,b] [--work-item ID] [--related id,...] [--idempotency-key K] <content | - (stdin) | @file>
```

`--type` is required and has the form `kind.name` (e.g. `experience.debug`,
`fact.note`). The aihub server owns the type namespace: the kind (before
the first dot) must be one of `experience|fact|doc|rule|methodology`; any
other type (an invented one like `project-learnings`) is refused with
`MEM-400` naming the valid kinds, and nothing is stored. Pick the closest
existing kind; never invent a top-level type. Without
`--title` aihub derives one from the content's first line (markdown
markers stripped, cut to 80 characters). The content
is the positional text; `-` reads it from stdin, `@file` from a file.
`--project` is REQUIRED (polyforge#113 — no default project exists). On a
bound Cell it must be a project of the `[workspace]` mapping of the Cell
the invocation routes to — cli.toml for the default Cell,
`cli-<profile>.toml` for a named one (polyforge#17; owner ruling
2026-10-16, superseding the 2026-10-13 C15 ruling): an unmapped project
is refused locally, naming that Cell's mapped projects, and nothing is
sent. On an unbound Cell (no mapping at all, polyforge#286, owner ruling
2026-12-01) any `--project` is sent, and without one the refusal says the
Cell is unbound. aihub then gates memory by project membership on its own: a search
answers only memories of projects the caller can read; `project=` naming an
unknown project or one the caller cannot read answers the same non-leaking
`CORE-404`; reading a memory needs read access to its project (else `MEM-404`);
writing needs the writer (or maintainer) role (else `MEM-403`); admins pass. `--visibility` defaults
to `project` (`admin|private|project|team|public`); `--work-item`
optionally attributes the memory to a work item (id or `<project>#<seq>`
slug; an unknown one is a typed CORE-404). The work item must belong to
`--project` — a memory belongs to one project; another project's work
item is refused with CORE-400.

`--related id,...` stores the ids of related memories (the `related`
field of the memory's metadata). Every element must be a memory id
(`mem_…`, no blank element, no whitespace — `"mem_a ,mem_b"` is
refused) — checked locally, because aihub
stores related ids as given without checking that they exist.

`--idempotency-key K` makes the write safe to retry (a script re-running
after a crash):

| The key | Answer |
|---|---|
| new | the memory is stored as usual |
| already used by you in this project, memory still active | the ORIGINAL memory — same id, same output as a fresh store; this call's content, tags and other fields are ignored and nothing is written |
| held by another author or another project | `MEM-409` (`IDEMPOTENCY_KEY_REUSED`), nothing written |
| already used by you in this project, memory since redacted | `MEM-404` naming the redacted id, nothing written — writing again needs a new key |

## Shared documents go here, not into files (polyforge#177)

A design, review, decision sheet or audit meant for others is a memory
(or, for a design, its work item's content while the work item is open —
`pf file edit <wi> --content @f`), never a file in the workspace root or
`.polyforge/`:

| Content | `--type` |
|---|---|
| a design of a closed (or no) work item | `doc.design` (with `--work-item` when it belongs to one) |
| a review report | `doc.review` |
| a decision sheet | `doc.decision` |
| an audit | `doc.audit` |
| a module map (one repository module's structure, revisioned) | `doc.module-map` |
| a lesson / a fact | `experience.*` / `fact.*` |

A `doc.module-map` follows a convention the server enforces on create
(a non-conforming one is refused with `MEM-400` naming every missing
piece): the title is `<repo>/<module> rev<N>` (N a decimal ≥ 1), the
tags include `<repo>` and `<module>`, and the body carries a line
`baseline @<commit> <YYYY-MM-DD>` (the commit and date the map describes).
Each revision is a new memory — the older ones stay readable, and recall
ranks the module's newest revision (latest update) before them; naming
the replaced memory in a `supersedes` line is for human readers, the
server never reads it. Drafts live in `scratch/`; the stored memory is
the authoritative map.

Pass the body as `@file` (≤1 MiB). A memory cannot be edited — store a
new one (or redact it: `pf memory redact <id>`, `verbs/memory.md`). Local disposable output belongs in the workspace's
`scratch/` categories (`raw/` for raw data, `sessions/` for the rest;
`SKILL.md` names the retention of each).

## The wrap summary a workflow writes (daemon-mediated)

Only one step of a workflow writes a memory — the lane's wrap step (in a
lane without one, its last step): the work item's ONE
`experience.wrap` summary (title `<wi slug>: <what was done>`; body
≤ 2 KB: 做了什么、关键决定、遗留, guided by the workspace path's memory
policy — cli.toml `[memory_policy."<path>".<entry>]`, `verbs/init.md`; an out-of-policy lesson worth
keeping carries a "建议新增条目：…" line and the `policy-proposal` tag). A
step agent holds no aihub credential path: inside a step (`PF_WI_ID` and
`PF_DAEMON_ID` set) `pf remember` is refused (DAEMON-403): the step stores
it with `pf step remember --type experience.wrap --title <t> <content>`,
one call to the daemon. The daemon accepts type
`experience.wrap` only, requires `--title`, refuses a body over 2 KB or a
credential value (the CLI checks the same first), attributes the memory
to the step's own work item and project, and stores it with an
idempotency key of the work item and step — a retry, a restart or another
machine's re-claim returns the same memory.
It prints `stored <id>`, or a clear error (aihub down: DAEMON-503); the
prompt tells the agent a failure never fails the step. Filter these
memories with `pf recall --project P --any '<words>' --type
experience.wrap` or `--tags policy-proposal`.

## Success

`--json`: the server body raw. Human mode: `stored <id> (type T,
visibility V)`.

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| `AUTH-401` | api key missing or invalid | Credential rejected — check the Cell's `api_key` (`pf [--profile NAME] config set api_key`). |
| `MEM-400` | Blank content, missing `--type`, a type whose kind is not one of the server's kinds, or an invalid visibility | Give real content, a `kind.name` type with a kind the error names, and a valid visibility — read `detail` for the exact field. |
| `CORE-404` | Unknown project (the server's project lookup) | The project does not exist — check `--project` (there is no default project; on a bound Cell it must also be listed in a `[workspace]` section of the routed Cell's mapping file). |
| `MEM-403` | You lack the writer (or maintainer) role on the project | Ask a project maintainer for the writer role; nothing was saved. |
| `MEM-413` | Content (or the whole authority document) exceeds 1 MiB | Split the memory or trim the content. |
| `MEM-409` `IDEMPOTENCY_KEY_REUSED` | `--idempotency-key` names a key another author or project already used | Nothing was saved. Use a key of your own (scripts derive it from what they write). |
| `MEM-404` | `--idempotency-key` names your key whose memory was redacted | Nothing was saved. Pass a new key to store it again. |
| `DAEMON-400` `the working directory … is a workspace of N Cells …` | In a shared directory (one directory several Cells map, each with its own projects), `--project` names a project none of those Cells maps (`project "x" picks none of them`) — local refusal, exit 1, nothing sent | Nothing was saved. Name a project the message lists; if the owner did not say which project or Cell, ask — never pick a `--profile` yourself. |

A local `pf: remember: ...` line (exit 1, no typed code) means a local
refusal before any wire call — missing `--type`, missing content, a
`--related` element that is not a `mem_…` id or carries whitespace, a
missing `--project` (on an unbound Cell: `remember: --project is required
— this Cell is unbound …`), or, on a bound Cell, a `--project` that is not
listed under a `[workspace."<path>"]` section of the routed Cell's
mapping file (cli.toml for the default Cell, `cli-<profile>.toml` for a
named one; the message names that Cell's mapped projects; `pf doctor`
checks the mapping).

Transport: like every data-plane verb this one goes through the local daemon
to the resolved Cell's AIHub connection (`--profile NAME` / `PF_PROFILE` /
the cwd's mapped Cell / `default`); `--server`, `--api-key`, `PF_SERVER` and
`PF_API_KEY` are refused, and with the station down it fails with
`DAEMON-410` (tell the owner to start the station — the host's service
manager runs it).

Reach: a human session only. Inside a workflow step `pf remember` is
refused `DAEMON-403` (the step's one write is `pf step remember`, above);
inside a task agent it is refused `DAEMON-403` before any request
(`--related` and `--idempotency-key` included); the daemon's /aihub proxy
refuses an agent process on its own.
