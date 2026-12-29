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

Use the workflow step settings (`workflows.<lane>.step.<id>`) in this host's
[project settings](reference/config.md#project-settings) for model choices.
`pf submit --models` selects candidates at submission. `pf override` changes
an individual work item, not the project's step settings.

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
parsers/translators, task implementations, environment and
permission rules, settings and UI wiring, installation and login support,
not just a new id. A login is one `AccountProvider`
(`packages/session/src/harness/account/`), its row in `providers.ts` and
`account` in the facts: the provider names the product, reads the accounts,
starts a sign-in that reports a link, a device code or the wish for a pasted
text, and signs out where the harness can; `ways` (the one list in the facts)
lets the user pick how to sign in, the first by default; `command-sign-in.ts` serves a login
that is a command; `several` lets it keep further accounts, one of them in use.
Its optional `quota` (`packages/session/src/harness/quota/`)
says how one account's quota is read, as time windows, balances or both, the
default interval of the host's own queries and a note to show beside it;
without it the page says that the harness cannot be asked. When it is queried,
what is kept and what a new login drops are the same for every harness. The
routes and the account block of the Harness page need no change. Native
protocol details stay in the adapters. The generic ACP adapter
(`packages/session/src/adapters/acp.ts`) is assembled only through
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
This host's project settings own `memory_policy`, not the lane header; an absent
policy uses the built-in default.

### Workspace mapping

Register the directory, choose its AIHub and map the projects in Settings.
The workspace section of `config.toml` records the mapping. A checkout by
itself does not register a workspace.

### Daemon knobs

The station owns host concurrency and timeout defaults. Use the host
settings; there is no separate workflow daemon to configure or launch.

### Harness installations and Step rules

Configure Pi, Claude Code, Antigravity and Codex installations and their global
instructions on the host, not in a lane brief. Check availability with
`pf doctor`.
Work-item steps read the workspace `AGENTS.md`; Pi steps do so directly,
Claude Code steps receive it once in the step brief while keeping their
isolation flags, and Antigravity steps receive the mapped rules once in the
step brief too while its ACP system-prompt append carries the general step
instruction. Codex steps receive them once in the step brief as well.
Repository rules remain in each repository's `AGENTS.md`.
The Antigravity installer (`packages/host/src/agy-install.ts`) is injected into
`createHarnesses` for the command `agy` and id `antigravity`: it reads the
official flat per-platform manifest (`linux_amd64.json`/`darwin_arm64.json`,
mapped from the internal `linux-x64`/`darwin-arm64` keys; controlled fixture
shapes stay compatible), unpacks the `antigravity` root binary, requires release
1.6.1 or newer, checks SHA512, atomically switches the managed directory and
`~/.local/bin/agy`, preserves the previous version on failure and never replaces
an external binary. It does not use Node, npm or the npm registry. The Harness
page and `GET`/`POST /api/harnesses` include it, with paired-device agy
install/update refused. Managed agy commands, sessions, steps and tasks
carry `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and `AGY_CLI_DISABLE_AUTO_UPDATE=1`
without changing the daemon allow-list or Pi/Claude environments. Sessions, the
butler and steps run on the Antigravity account in use, picked by the host's
owner on the Harness page. The shared HOME means agy global
instructions (`~/.gemini/AGENTS.md`, editable in Settings) and skills
(`~/.agents/skills`, linked at start) are visible to steps too.

The Antigravity access policy and registration
(`packages/session/src/access/antigravity.ts`,
`packages/session/src/harness/antigravity.ts`) back the public
`antigravity:<model>` candidate (model IDs keep strength suffixes; no separate
effort) with default mode `default` and the step-instructions system-prompt
append. The policy refuses `network: off` at admission and start (a default
Step declaration is `network: off`; explicit `network: open` is allowed when
permissions can be met), evaluates real tool arguments and paths with
`matchCommand` for deny/confirm, sends only interactive requests that need
approval to a human, and refuses approvals on unattended surfaces. The internal
task path (`packages/session/src/parse/agy-task.ts`, `packages/session/src/task/dispatch.ts`)
keeps the real `event`/`init`/`step_update`/`result` stream and
`denied_actions` visibility, but `task:false` keeps one-shot tasks unavailable;
real permission and tool-restriction behavior remain a device check.

Codex is an npm harness like Pi and Claude Code (`@openai/codex`). Its minimum version, in
`minimumHarnessVersions` (`packages/host/src/harnesses.ts`), is the one the adapter was tried on, and only 0.x
releases are offered; raise it, or let another major through, only after `codex.native.test.ts` passed on that
version. That test runs a real Codex against a local synthetic model. No gate runs it, since a Codex takes 417 MB:
run it before each development release on the newest Codex (`.polyforge/release-dev.md`).

### Custom workflow bundles

Clone or create a lane in the Workflows page, or write `LANE.md` and its
briefs in `<custom_dir>/<lane>/` (`pf workflows list` prints `custom_dir`). Check the [format and worked
example](reference/workflow-contract.md) before filing an item with
`pf file create --bundle <name>`. The lane belongs to this
host: every project on it can pick it.
