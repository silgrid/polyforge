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
lanes), and the address of the documents it names, which are in the Polyforge
source repository and not on this host. The formats this host reads are
`pf help workflow-format`, `pf help checks-format` and `pf help agent-format`;
writing a lane is `skills/lane-authoring/SKILL.md`, a repository's checks are
`skills/project-onboarding/SKILL.md`; for the rest never state a shape from
memory. The topic needs no
config and touches no face (aihub, daemon), so it answers anywhere,
including inside a workflow step.
