# resume — continue work or reopen host admissions

Use `pf resume <id>` to return a paused workflow work item to its ticket butler.
For a paused session claim (`pf submit <id> --session`, where work is done by hand in a session with no lane), `pf resume <id>` clears `clean_pause` and reattaches the held session (`outcome: session_attached`) without starting a lane so you can continue and close it with `pf wrap <id>` (`verbs/wrap.md`).
Use `pf answer <id> --text "…"` to relay instructions or a decision to a ticket butler instead.
Confirm the item and show its new state with `pf watch <id> --once`.

`pf resume --host` is for the host operator or host operation, on the
local station socket. It takes no work item or `--profile`. It is
idempotent and `pf --json resume --host` answers `{"paused":false}`.
Reopen only when the operation may accept work again. A subsequent native
startup still pauses if the host-operation file exists; the operation
owns that file and its cleanup. Step and task tokens are refused.
