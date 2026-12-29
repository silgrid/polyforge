# memory — show one stored memory (metadata + body), comment on it, or redact it

Data-plane verb. `show` is the read-the-body
companion of `recall` (search returns metadata per hit; this verb fetches
one memory's full body by id); `comment` writes a comment
below it; `redact` soft-deletes one memory by id.

## Triggers

- EN: show me that memory / open the full note / read the body of that
  memory / what does that memory say / show the whole stored note
- 中文: 看看记忆正文 / 打开那条记忆 / 读一下那条经验的完整内容
- comment — EN: comment on that memory / reply to the comment under it;
  中文: 在那条记忆下面评论 / 回复记忆的评论
- redact — EN: delete that memory / redact that note / take that memory
  back; 中文: 删掉那条记忆 / 撤销那条记忆

## Command

```
pf memory show <id> [--max-bytes N]
pf memory comment <id> --body TEXT [--reply-to COMMENT]
pf memory redact <id>
```

The memory id is the only positional argument of each. There is NO `--project`
flag: ids are globally unique and visibility is enforced server-side — an
id that does not exist or is invisible to the caller answers 404 as the
typed CLI error. `show`: `--max-bytes N` caps the human-mode body at N bytes
(default 262144 = 256 KiB; `0` = unlimited). It makes two requests:
metadata from the default JSON face (`GET /api/v1/memories/{id}`) and the
body from `?format=content` (the bare body, no front-matter) — the default JSON response carries NO
content, only `?format=content` returns the body.

## Success

Human mode: a metadata header (id, type, title, author, writer,
visibility, updated, content_len), a blank line, then the body. `author:`
is the writer's display name; `writer:` is the stamped writer kind
with its valued details — e.g. `writer: step (attempt=1, model=pi:glm-5.3,
step=build, work_item=wi_9)` or `writer: session (cell=default,
machine=m-e2e)` — a detail whose value is null or empty is not listed
at all, and `-` when the row carries none. The same header serves `pf step memory show` and a task agent's
`pf memory show` (the three faces share it). When the body exceeds the cap
it ends with exactly:

```
[truncated: showed 262144 of <total> bytes — use --max-bytes 0 for the full body]
```

(the shown count is the effective cap; `<total>` is the full body length
in bytes). Re-run with `--max-bytes 0` for the rest.
The memory's comments, when it has any, come last: a `comments: N` line, then
each one's id, server time, author, `reply_to` and body.

`--json`: the server's metadata JSON verbatim (the comments are its `thread`) plus ONE CLI-added
top-level `"content"` string field carrying the FULL body — never
truncated regardless of `--max-bytes`:

```json
{"id":"mem_1","type":"experience.debug","title":"...","visibility":"project","content_len":36123,"updated_at":"...","content":"the full markdown body"}
```

## Failure branches

| Code | When | What to tell the user |
|---|---|---|
| `MEM-404` | Unknown or invisible memory id | No such memory (or it is not visible to you) — the id comes from a `recall` hit (`items[].id`). |

## Comment

`pf memory comment <id> --body TEXT [--reply-to COMMENT]` writes one comment
below a memory you can see, as a project writer, marked AI-drafted; `--body`
takes the text, `-` (stdin) or `@file`. The memory's author and the author of the
comment it replies to get a team message with the text. There is no edit and no
delete; redacting the memory hides its comments, and a new version of it starts
without them. It prints the stored comment (`--json`: the server's record).

| Code | When | What to tell the user |
|---|---|---|
| `MEM-404` | Unknown or invisible memory id | No such memory (or it is not visible to you); nothing was written. |
| `CORE-404` | `--reply-to` names no comment on this memory | Reply only to one `pf memory show` lists below it. |
| `MEM-403` | You may only read the project | Only a project writer comments; nothing was written. |
| `CORE-422` | The text looks like it carries a secret | Nothing was written or sent — take the secret out and comment again. |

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

Only a human session comments or redacts: a task agent has `pf memory show` alone, a step
`pf step memory show`.

## Notes

- `pf recall` is unchanged: search still returns metadata per hit; take
  the hit's id and run `pf memory show <id>` when the body is needed.
- The byte cap is a human-mode presentation bound only: `--json` always
  carries the full body in `content`.
- A memory cannot be edited; to replace one, `pf remember` the new
  version and redact the old one.
