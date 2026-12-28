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
to create, clone or edit a copy, discard unsaved copies or delete a custom lane. The newcomer mainline is the
Polyforge Mac app: it brings a local host with its built-in AIHub, adds a
Linux remote host with its wizard, binds a workspace to an AIHub project and
sets up and upgrades hosts. Daily use — filing, submitting, watching,
answering, memory — is what the fragments beside this one describe.
