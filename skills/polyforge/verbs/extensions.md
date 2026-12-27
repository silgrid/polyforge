# extensions — how do I customize / extend / configure polyforge

Read-only contract: this fragment points the user at where polyforge's
extension points are documented and stops — it dispatches no verb,
performs no wi-lifecycle action and edits no file.

For `config.toml` changes, direct the owner to Settings on the intended
host: AIHub for connections and this host's project settings, Workspaces for
bindings.
Never ask the owner to paste the file or a key into the conversation.

Run `pf help extensions` and relay the output: one line per extension
point (per-repo `AGENTS.md`, `docs/agents/` area notes, the
`config.toml` sections for host, hubs and workspaces, custom workflow
bundles), each naming the docs/extending.md subsection that owns it.
docs/extending.md is the
extension-point index — each config-shape subsection routes to the
one authority for its shape (docs/reference/config.md; custom bundles:
docs/bundles.md) — read the named subsection before proposing or
writing any file; never restate a shape from memory. The topic needs no
config and touches no face (aihub, daemon), so it answers anywhere,
including inside a workflow step.
