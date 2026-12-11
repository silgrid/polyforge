# resume — reopen native host admissions

`pf resume --host` is for the host operator or host operation, on the
local station socket. It takes no work item or `--profile`. It is
idempotent and `pf --json resume --host` answers `{"paused":false}`.
Reopen only when the operation may accept work again. A subsequent native
startup still pauses if the host-operation file exists; the operation
owns that file and its cleanup. Step and task tokens are refused.

For a paused or parked **work item**, use `pf answer <id> --text "…"`,
not this verb. It does not change any work-item pause.
