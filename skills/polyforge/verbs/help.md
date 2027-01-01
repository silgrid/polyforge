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
- `pf help here` — this host's live capability map, computed on the fly from the
  station's `GET /host/here` (no AIHub call): bound projects (in this workspace,
  or across all enabled workspaces when outside a workspace; a workflow step or
  task agent sees only its own AIHub's projects), installed Harnesses, agents
  (source: 内置 / 自定义 / AIHub, and status: 可派, 值守), skills (with source),
  workflows (name and source; edited built-ins stay 内置, unsaved drafts are
  omitted, no internal id), actions (registered business actions with label,
  scope and exclusive mark), automations (source and 启用 / 停用), and topics
  (emitters and listeners, including topics with only listeners). Each overview
  item fits on one line (long text is truncated); when a kind has more than 10
  items, the overview shows the first 10 and `pf help here <kind>` prints all of
  them. The agent list is this host's setting; which agents this session may
  start is rule 7 of the host's session rules. `pf help here <kind> <name-or-id>`
  shows one item's details (`kind` is `agent`, `skill`, `workflow`, `automation`
  or `topic`): models (with model and effort kept distinct), access, timers,
  listening topics and dispatch command (omitted for liaison); skill slug, when,
  source and read-only flag; workflow params, steps (including inputs, owes and
  declared actions), done requirements and start
  commands (`pf submit <wi>` for a ready bound ticket, or `pf workflow start`
  when allowed; a broken workflow shows its masked error and no start commands);
  automation schedule, status, topics and last run; topic emitters, listeners,
  latest live event's top-level `data` keys or non-object type (never title or
  values; trials excluded) and emit command. Returned values pass through the
  host's secret masker; no prompts, openings, timer or listener text, skill
  bodies, scripts, run logs, keys or other hosts are shown.
  An unknown kind exits 2; an unknown name lists similar or same-kind names and
  exits 1; a duplicate name lists ids to disambiguate and exits 1. Readable to
  local users, sessions, workflow steps, task agents and ticket butlers. One
  section that fails reports only its reason without hiding the rest. When the
  station is not running it says so and exits 1. `--json` prints the structured
  report (or the matched item) as JSON.

`pf help extensions` lists every user extension point and where it is documented
(`docs/extending.md`).

Format topics (`pf help <topic>`) give the shapes this host reads, with no host
running: `workflow-format` (lane files, trial data, `AGENT.md`, scripts),
`checks-format` (`.polyforge/verify-scope.conf`),
`agent-format` (agent drafts and settings).

Delivery has no verb (`verbs/ship.md`). Use `pf workflow` to list,
inspect or validate a lane (`verbs/workflow.md`). Use the Workflows page
to create, copy or edit a lane (including built-ins), switch versions, discard unsaved copies or delete a custom lane. The newcomer mainline is the
Polyforge Mac app: it brings a local host with its built-in AIHub, adds a
Linux remote host with its wizard, binds a workspace to an AIHub project and
sets up and upgrades hosts. Daily use — filing, submitting, watching,
answering, memory — is what the fragments beside this one describe.
