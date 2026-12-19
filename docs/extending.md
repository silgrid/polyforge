# Extending — the extension points

Use [Settings](reference/config.md) for host and workspace preferences.
Change the repository's own rules in the repository. To change the way
work flows between agents, edit a [workflow bundle](bundles.md).

### Per-repo rules

Put local constraints in the task repository's `AGENTS.md` (or `CLAUDE.md`).
Read them before making a change. Keep those rules out of shared workflows;
for example, [this repository's rules](../AGENTS.md) describe its gates and
coupled documentation obligations.

### Area notes

A repository may keep a short note for each area in `docs/agents/`, naming
its owner, invariants and pitfalls. This is a convention. Tell contributors
where to look in the repository's own rules.

### Model candidates

Use the project's step settings for model choices. `pf submit --models`
selects candidates at submission. `pf override` changes an individual
work item, not the workspace defaults.

### Harness facts and lookup

Harness ids, display names, commands, effort levels, supported uses and
static capabilities are declared once in `harnessFacts`
(`packages/contract/src/candidate.ts`). Runtime lookup is
`resolveHarness` in `packages/session/src/harness/registry.ts`: an unknown
id, an unsupported use or a missing adapter is refused instead of falling
back to another harness. Task admission checks the `task` use and usage
facts before starting a task process, and butler selection only chooses a
harness whose facts allow `butler`. The build registers the closed set `pi` and
`claude`; adding another harness needs its facts, adapters, protocol
parsers/translators, task and draft implementations, environment and
permission rules, settings and UI wiring, installation and login support,
not just a new id. Native protocol details stay in the adapters. The generic
ACP adapter (`packages/session/src/adapters/acp.ts`) is assembled only through
explicit test injection; it is not a registered candidate, and its
`session/new` / `session/resume` id mapping and initialize capability
negotiation do not expose a product harness option. Its updates decode into
the common session events, tool calls, permission options and usage/context
folds; vendor permission rules are supplied by the registering layer, not by
the generic adapter. The adapter is continuable for a test-injected supervised
Step through the existing response boundary, keeping one runtime and one step
budget; task execution does not reuse the ACP session decoder and refuses
ACP-family task protocols explicitly. Its Step launch uses the step
environment allow-list and an injected access-policy port (unsupported
permission or network points are refused by default); requested models and
standard resume capability objects are validated on start and resume, and a
session with history but no mapping fails rather than opening a new session.
Fork and rollback are not supported by it.

### Host default chain

Select defaults in Settings when the project has no more specific list.
See the [configuration reference](reference/config.md) for candidate syntax
and precedence.

### Memory policy

Choose what a project records at wrap and what its step agents recall.
The workspace and project settings own this policy, not the lane header.

### Workspace mapping

Register the directory, choose its AIHub and map the projects in Settings.
The workspace section of `config.toml` records the mapping. A checkout by
itself does not register a workspace.

### Daemon knobs

The station owns host concurrency and timeout defaults. Use the host
settings; there is no separate workflow daemon to configure or launch.

### Harness installations and Step rules

Configure Pi and Claude Code installations and their global instructions on
the host, not in a lane brief. Check availability with `pf doctor`.
Work-item steps read the workspace `AGENTS.md`; Pi steps do so directly,
and Claude Code steps receive it once in the step brief while keeping their
isolation flags. Repository rules remain in each repository's `AGENTS.md`.
The internal Antigravity installer (`packages/host/src/agy-install.ts`) is
injected into `createHarnesses` by explicit tests for the command `agy` and
id `antigravity`: it reads the official flat per-platform manifest
(`version`/`url`/`sha512`, with the controlled package-keyed shape kept
compatible), unpacks the `antigravity` root binary, requires release 1.5.31 or
newer, checks SHA512, atomically switches the managed directory and
`~/.local/bin/agy`, preserves the previous version on failure and never
replaces an external binary. It does not use Node, npm or the npm
registry and has no public candidate, settings, doctor, page or reach entry
until that option is enabled. The internal account path
(`packages/session/src/agy-account.ts`) keeps owner-scoped status, login and
logout over the simulated CLI: only the official URL is shown, the code goes to
stdin, and credential files or tokens are neither read nor copied. Managed agy
commands, sessions, steps and tasks carry the explicit
`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and `AGY_CLI_DISABLE_AUTO_UPDATE=1`
switches without changing the daemon allow-list or Pi/Claude environments. The
shared HOME means agy global instructions and skills (internal path helpers
`~/.gemini/AGENTS.md` and `~/.agents/skills`, pending device verification) are
also visible to steps; no host HOME is written before that verification.

The internal Antigravity access policy and registration (`packages/session/src/access/antigravity.ts`,
`packages/session/src/harness/antigravity.ts`) are injected for controlled tests without adding
`antigravity` to the public candidate list. The policy refuses `network: off` at admission and
start (a default Step declaration is `network: off`; explicit open is isolated to tests), evaluates
real tool arguments and paths with `matchCommand` for deny/confirm, sends only interactive
requests that need approval to a human, and refuses approvals on unattended surfaces. The internal
task path (`packages/session/src/parse/agy-task.ts`, `packages/session/src/task/dispatch.ts`)
sends one JSON-line user input with EOF and parses the real `event`/`init`/`step_update`/`result`
stream (keeping the controlled `type` shape compatible) with separate token and context folds;
non-empty `result.denied_actions` stays visible as an error (no body cannot succeed, a partial body
keeps its report and usage), while empty denied_actions with SUCCESS remains successful. ACP usage
also accepts `cachedReadTokens`/`cachedWriteTokens`, and model config updates preserve selected
strength model ids. Task and draft stay off in the facts because tool restriction
enforcement is not yet verified, and draft chat skips the harness with a manual-edit hint.

### Custom workflow bundles

Copy or install a lane in the Workflows page, or write `LANE.md` and its
briefs in `.polyforge/workflows/<lane>/`. Check the [format and worked
example](reference/workflow-contract.md) before filing an item with
`pf file create --bundle <name>`. The editable copy belongs to this
workspace; publication is a separate choice.
