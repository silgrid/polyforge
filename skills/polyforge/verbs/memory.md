# memory — show one stored memory (metadata + body), or redact one

Data-plane verb: every call goes through the running daemon's /aihub
proxy to the routed Cell's AIHub (the per-id
memory faces). `show` is the read-the-body
companion of `recall` (search returns metadata per hit; this verb fetches
one memory's full body by id); `redact` soft-deletes one memory by id.

## Triggers

- EN: show me that memory / open the full note / read the body of that
  memory / what does that memory say / show the whole stored note
- 中文: 看看记忆正文 / 打开那条记忆 / 读一下那条经验的完整内容
- redact — EN: delete that memory / redact that note / take that memory
  back; 中文: 删掉那条记忆 / 撤销那条记忆

## Command

```
pf memory show <id> [--max-bytes N]
pf memory redact <id>
```

The memory id is the only positional argument. There is NO `--project`
flag: ids are globally unique and visibility is enforced server-side — an
id that does not exist or is invisible to the caller answers 404 as the
typed CLI error. `--max-bytes N` caps the human-mode body at N bytes
(default 262144 = 256 KiB; `0` = unlimited). The verb makes two requests:
metadata from the default JSON face (`GET /api/v1/memories/{id}`) and the
body from `?format=content` (the bare body, no front-matter) — the default JSON response carries NO
content, only `?format=content` returns the body.

## Success

Human mode: a metadata header (id, type, title, author, writer,
visibility, updated, content_len), a blank line, then the body. `author:`
is the writer's display name (the stable owner id when the server
predates the display-name join); `writer:` is the stamped writer kind
with its valued details — e.g. `writer: step (attempt=1, model=pi:glm-5.3,
step=build, work_item=wi_9)` or `writer: session (cell=default,
machine=m-e2e)` — a detail whose value is null or empty is not listed
at all, and `-` on a row written before the writer columns
existed. The same header serves `pf step memory show` and a task agent's
`pf memory show` (the three faces share it). When the body exceeds the cap
the output ends with exactly:

```
[truncated: showed 262144 of <total> bytes — use --max-bytes 0 for the full body]
```

(the shown count is the effective cap; `<total>` is the full body length
in bytes). Re-run with `--max-bytes 0` for the rest.

`--json`: the server's metadata JSON verbatim plus ONE CLI-added
top-level `"content"` string field carrying the FULL body — never
truncated regardless of `--max-bytes`:

```json
{"id":"mem_1","type":"experience.debug","title":"...","visibility":"project","content_len":36123,"updated_at":"...","content":"the full markdown body"}
```

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| `AUTH-401` | api key missing or invalid | Credential rejected — check the Cell's `api_key` (`pf [--profile NAME] config set api_key`). |
| `MEM-404` | Unknown or invisible memory id | No such memory (or it is not visible to you) — the id comes from a `recall` hit (`items[].id`). |
| `DAEMON-400` `the working directory … is a workspace of N Cells …` | `show <id>` (a memory id names no project) in a shared directory (one directory several Cells map, each with its own projects) without `--profile` — local refusal, exit 1, nothing sent | Nothing was sent. Pass `--profile` with the Cell the owner names; if the owner did not say which Cell, ask — never pick a `--profile` yourself. |

A local `pf: memory show: ...` line (exit 1, no typed code) means a local
refusal before any wire call — a missing id, an unknown action, or an
unknown flag (`memory show` deliberately has no `--project`).

## Redact

`pf memory redact <id>` soft-deletes one memory: one
`POST /api/v1/memories/{id}/redact`, no body, no flags. Only the memory's
author or an admin may redact it, and it cannot be undone — afterwards
`show` and `recall` never serve it again — so `show` the id and confirm
it with the owner first. An admin passes the
author check for any memory, so a script that must touch only its own
writes compares `owner_user_id` (`pf memory show --json`) itself.

Success: human mode prints `redacted <id>`; `--json` prints the server
body verbatim, `{"id":"mem_…","status":"redacted"}`.

| Code | When | What to tell the user |
|---|---|---|
| `MEM-404` | Unknown or invisible id, or a memory already redacted — the server answers all three alike | Nothing to redact (it may already be gone) — the id comes from a `recall` hit or a `remember` answer. |
| `MEM-409` `memory is redacted` | Two redacts of the same memory at once: the later one lost the race | It is redacted — treat it as done, exactly like a success. |
| `MEM-403` | You are neither the author nor an admin | Only its author (or an admin) can redact it; nothing changed. |
| `CORE-403` `PROJECT_DEACTIVATED` | The memory's project is deactivated (read-only) | Restore the project first (`pf projects restore <name>`). |
| `AUTH-401` | api key missing or invalid | Credential rejected — check the Cell's `api_key`. |
| `DAEMON-400` `the working directory … is a workspace of N Cells …` | Shared directory without `--profile` (a memory id names no project) — local refusal, exit 1, nothing sent | Pass `--profile` with the Cell the owner names; never pick one yourself. |

A local `pf: memory redact: expected exactly one memory id` (or a flag
parse error — the action takes no flags) is exit 1 with nothing sent.

Reach: a human session only. Inside a workflow step all of `pf memory` is
refused `DAEMON-403` (a step reads with `pf step memory show` and has no
redact); inside a task agent `pf memory show` works but `pf memory redact`
is refused `DAEMON-403` before any request; the daemon's /aihub proxy
refuses an agent process on its own.

## Notes

- `pf recall` is unchanged: search still returns metadata per hit; take
  the hit's id and run `pf memory show <id>` when the body is needed.
- The byte cap is a human-mode presentation bound only: `--json` always
  carries the full body in `content`.
- A memory cannot be edited; to replace one, `pf remember` the new
  version and redact the old one.

Transport: like every data-plane verb this one goes through the local daemon
to the resolved Cell's AIHub connection (`--profile NAME` / `PF_PROFILE` /
the cwd's mapped Cell / `default`); `--server`, `--api-key`, `PF_SERVER` and
`PF_API_KEY` are refused, and with the station down it fails with
`DAEMON-410` (tell the owner to start the station — the host's service
manager runs it).
