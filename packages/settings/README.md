# Host configuration service

`configFile(path?)` opens the internal settings interface for one `config.toml`.
The default is `~/.config/polyforge/config.toml`. Use an explicit temporary path in
fixtures. This interface has no CLI, network listener or step-agent entry point.
The station environment, individual settings files, repository configuration and
environments are separate resources.

`read()` returns a `ConfigDocument`. `read('host')`, `read({hub: name})` and
`read({workspace: path})` return `{value, cas}`. An absent host has value `{}`;
an absent named section has value `undefined`. No read or mutation result
contains `api_key`. Keep the revision with the displayed values until save.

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
task = { models = ["pi:task"] }
step.build = { params = { mode = "quick" } }
```

`hubs(file)` and `workspaces(file)` are the section services. The caller owns
live checks such as verifying a replacement key, checking in-flight work and
resolving the selected directory. Project changes use the **workspace** revision.
`stepSettings` and `taskModels` select step/task, project, then host candidates;
a configured empty list is distinct from no list. Per-ticket overrides are not
persisted here.

`@polyforge/ui/settings` exports the controlled detail editors. Pass the section
snapshot and bind mutations to the selected hub or workspace through the client.
Refresh the snapshot after a successful save. An omitted handler disables that
edit. List selection, add/remove dialogs and live status remain in the containing
page. `ProjectEditor` takes a project value with the enclosing workspace revision.
