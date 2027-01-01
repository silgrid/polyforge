# help — what this host can do, and how to use it (`pf help`)

Read-only contract: the help commands print reference output and stop — they
dispatch no verb, perform no wi-lifecycle action and edit no file. `pf help` and
`pf help <topic>` are static: no network, no config and no running host, so they
work in a workflow step or a task too. `pf help here` reads this host's station.

## Three layers

- `pf help` — what you can do on this host, one line per thing with the help
  command to run, then the verb registry (data-plane / execution-plane /
  workflows / diagnostics / process), the extensions topic and the global flags.
- `pf help <topic or command>` — one command's usage line, summary and flags, or
  the complete page for a topic (`agents`, `pages`, `visual`, `onboard`, `help`,
  `workflow-format`, `checks-format`, `agent-format`). A command that has a
  page ends with a `Full usage: pf help <command> --full` line; `--full` prints
  that complete page. Aliases resolve to their command (`workflows` is
  `workflow`). Commands with no page (`run`, `step`, `aihub`) have
  only their flags, and `--full` says there is no such page. An unknown name
  exits 2; a missing page exits 1. `pf <verb> --help` and `-h` are the same as
  `pf help <verb>`.
- `pf help here` — what this host has now: the projects bound in this workspace,
  the saved agents (marked `[callable]` when 「会话可以自己派它」 is on), the
  installed Harnesses and the workflow lanes with their one-line description.
  The agent list is this host's setting; which agents this session may start is
  rule 7 of the host's session rules. It reads only the local station's existing
  reads (`/profiles`, `/agent/templates`, `/status?harnesses=1`), not AIHub, and
  shows no keys, addresses or other hosts. In a workflow step a section the
  station refuses says a workflow step has no permission to read it, and the
  rest are still given; one section that fails names only its reason. When the
  station is not running it says so and exits 1. `--json` carries the same
  sections and reasons as the text.

`pf help extensions` lists every user extension point and where it is documented
(`docs/extending.md`).

Format topics (`pf help <topic>`) give the shapes this host reads, with no host
running: `workflow-format` (lane files, trial data, `AGENT.md`, scripts),
`checks-format` (`.polyforge/verify-scope.conf` and `.polyforge/release-dev.md`),
`agent-format` (agent drafts and settings).

Delivery has no verb (`verbs/ship.md`). Use `pf workflow` to list,
inspect or validate a lane (`verbs/workflow.md`). Use the Workflows page
to create, copy or edit a lane (including built-ins), switch versions, discard unsaved copies or delete a custom lane. The newcomer mainline is the
Polyforge Mac app: it brings a local host with its built-in AIHub, adds a
Linux remote host with its wizard, binds a workspace to an AIHub project and
sets up and upgrades hosts. Daily use — filing, submitting, watching,
answering, memory — is what the fragments beside this one describe.
