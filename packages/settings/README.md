# Host configuration service

`configFile(path?)` opens the internal settings interface for one `config.toml`.
The default is `~/.config/polyforge/config.toml`, under `XDG_CONFIG_HOME`
instead of `~/.config` when that variable is absolute. `withEnv` scopes these
paths per invocation. Use an explicit temporary path in fixtures. This interface has no CLI, network listener or step-agent entry point.
The station environment, individual settings files, repository configuration and
environments are separate resources.

`read()` returns a `ConfigDocument`. `read('host')`, `read({hub: name})` and
`read({workspace: path})` return `{value, cas}`. An absent host has value `{}`;
an absent named section has value `undefined`. No read or mutation result
contains `api_key`. Keep the revision with the displayed values until save.

`routing()` returns the public document with only the hub binding for each
project. It and section reads validate all bindings but omit unrelated project
policies so an invalid policy doesn't block admission in another workspace.
`read()` and writes validate the entire document. Workspace keys beginning
with `~/` refer to the same section and revision as their absolute path.

Only internal connection assembly uses `runtime()`: one validated document
including the connection keys. Never expose this to a page, socket, log or
agent. `resolveHost(doc.host)` applies host resource limits, path expansion
and defaults without writing them back. `durationMs` converts duration strings
for timers. `workspacePlan(doc, name)` selects active mappings for one hub.

```ts
const file = configFile(path);
const { cas } = file.read('host');
await file.update('host', { max_jobs: 3, stall_window: '15m' }, { cas });
```

`update(section, patch, {cas})` replaces the supplied fields, leaves omitted
fields alone and unsets fields set to `null`. A `null` patch removes a named
section. The check covers the raw bytes of **the entire section including its
subtables**, not one field and not the whole file. Other sections may have
changed. A writer rereads under the file lock, validates the resulting document
and atomically commits with mode `0600`. On `ConfigConflict` refresh the view
before editing again. Removal of a hub also removes its project mappings.

The supported TOML subset uses table headers, dotted names, quoted strings,
booleans, decimal numbers, arrays and inline tables. Within an edited section
formatting and comments are not retained. Unrelated sections stay byte-for-byte
intact. `src/model/config-file.ts` defines the typed field sets and validation.

```toml
[host]
default_models = ["pi:demo"]

[hub.demo]
server = "https://hub.invalid"

[workspace."/demo"]
name = "Example"

[workspace."/demo".project.library]
hub = "demo"
```

`hubs(file)` and `workspaces(file)` are the section services. The caller owns
live checks such as verifying a replacement key, checking in-flight work and
resolving the selected directory. Project mappings use the **workspace**
revision. Project settings (default workflow, steps, memory policy, butler) are
this host's own: one file for each project, `projects/<hub>/<project>.json`
beside `config.toml`, its keys checked through `@polyforge/contract`.
`src/project-settings.ts` is the only reader and writer of these files. Per-ticket
overrides are not persisted here.

`@polyforge/ui/settings` exports the controlled detail editors. Pass the section
snapshot and bind mutations to the selected hub or workspace through the client.
Refresh the snapshot after a successful save. An omitted handler disables that
edit. List selection, add/remove dialogs and live status remain in the containing
page.
