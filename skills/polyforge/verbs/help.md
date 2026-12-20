# help — the pf quick-reference

Read-only contract: this fragment prints reference output and stops — it
dispatches no verb, performs no wi-lifecycle action and edits no file.

Run `pf help` (the full verb registry, grouped data-plane / execution-plane
/ workflows / diagnostics / process) or `pf help <verb>` (one verb's usage
line) and relay the output. The verb → fragment index is the intent table
in `SKILL.md`; each fragment owns its verb's real command shape, success
rendering and error branches — read it before running the verb for the
first time in a session. `pf <verb> -help` prints only that verb's own
registered flags (empty for verbs whose flags live on sub-actions) and
exits 2.

Delivery has no verb (`verbs/ship.md`). Use `pf workflows` to list,
inspect or validate a lane (`verbs/workflow.md`). Use the Workflows page
to create, clone or edit a copy, install or update built-ins, discard unsaved copies or delete one. The newcomer mainline is the
Polyforge Mac app: `docs/getting-started.md` — the
app, its local host and built-in AIHub, a Linux remote host added by the
app's wizard, a workspace bound to an AIHub project, and what a work item
is (running one is the user guide's); a host's setup and upgrade are the
app's (`docs/install.md`). The daily-use guide is
`docs/user-guide.md` — the flow, the core concepts, memory and the
recovery moves.
