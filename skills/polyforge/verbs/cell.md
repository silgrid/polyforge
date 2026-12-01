# cell — the Host's Cells (owner-only, not routable)

Machine verb, **owner-only and not routable**: the routing agent never runs
`pf cell` on its own initiative and never from inside a workflow step or
task (every `pf cell` verb is refused there with `DAEMON-403`, and the
daemon's `/profiles` lifecycle routes refuse an agent caller too). On an
explicit owner request, show the command for the owner to run.

One daemon (the Host) serves one Cell per AIHub profile: `default` (from
`cli.toml`) plus one `cli-<profile>.toml` per named Cell. A Cell's file is
its truth; the Host applies a change without a restart.

## Command

```
pf cell list                                      # the Host's Cells, their state (serving/degraded/invalid/removed) and reasons
printf '%s\n' "$KEY" | pf cell add <profile> --server <url> [--model-source shared-default|<dir>] [--workspace <path> --projects a,b]
pf cell update <profile>                          # re-apply its file after `pf --profile <profile> config set …` or a hand edit
pf cell repair <profile>                          # the same: retry an invalid Cell after fixing its file
printf '%s\n' "$KEY" | pf cell rotate-key <profile>   # replace its api key: verified by the Host first, then written and applied
pf cell remove <profile>                          # refused while it holds work; default cannot be removed; its state dir is kept
pf cell cleanup <profile>                         # impact only: what a permanent cleanup would delete (exit 1, nothing changed)
pf cell cleanup <profile> --confirm <profile>     # delete a removed Cell's state dir and its Host decision-feed entries for good
```

- The api key is read from stdin only (`--api-key` is refused: a credential
  never rides argv).
- `rotate-key` asks the Host to verify the new key against the Cell's AIHub
  identity (one heartbeat with it) before anything is written: a refused key
  leaves the file's old key in place. A verified key is written to the
  Cell's file (`cli.toml` for `default`) and applied like `update`: a
  same-identity rotation drains (`pending-drain`, new submits refused until
  the Cell is idle), then switches by itself. `--json` answers
  `{profile, path, hub_user, status, detail?, outcomes}`, never the key.
- A profile name matches `[a-z0-9][a-z0-9-]{0,31}`; `default` is reserved;
  a name is never renamed — another name is another Cell.
- An existing profile never changes its AIHub or user in place: a different
  server (or a credential of another user) needs a new profile name. A
  removed Cell restored under the same name must point at the same AIHub,
  else the restore is refused with the new-profile route.
- A Cell with no `[model] source` loads and serves the data plane, with its
  execution plane disabled (the reason shows on `pf cell list`).
- A Cell with no `[workspace."<path>"]` section is unbound (polyforge#286):
  its reads are served, it executes no work item (`execution disabled: no
  workspace configured …` on `pf cell list`). `pf [--profile <p>] config
  unset '[workspace."<path>"]'` may remove its last section — the execution
  plane closes at once, refused while the Cell holds work — and the next
  section opens it with no restart. Within one Cell a project maps to one
  workspace: moving it is two writes, unmap it from the old one, then map
  it to the new one.
  `[model] source` declares pi's credentials only: a Cell has no Claude
  credential of its own — every Cell's claude steps run on the operator's
  `~/.claude` (polyforge#292).
- Two Cells may map the same workspace directory when the projects they
  map there are disjoint; one project mapped there by both
  (`workspace <dir> maps project(s) <p> in both Cells …`), or a workspace
  strictly inside another Cell's (`workspace <a> overlaps <b>`), is a
  conflict — a named Cell conflicting with `default` is the invalid one.
  A write that would add such a conflict — `pf cell add --workspace`, or
  `pf [--profile <p>] config set|unset '[workspace."<path>"]'` in any
  Cell's file — is refused `DAEMON-409` before anything is written; the
  owner picks disjoint projects or another directory.

## Failure branches

| Answer | Meaning | Next |
| --- | --- | --- |
| `DAEMON-403` | called from a step or task | never run it from an agent |
| `DAEMON-409 … holds work` | the Cell still holds jobs, queued submits or tasks | finish, wrap or cancel them first |
| `DAEMON-409 … create a new profile` | the file points the profile at another AIHub | use a new profile name |
| `DAEMON-409 verify-key: …` | `rotate-key`: the Hub did not verify the key, or it belongs to another Hub user | check the key; another user's key needs a new profile (`pf cell add`) |
| `DAEMON-410 … cannot be verified` | `rotate-key` with the daemon down: nothing was written | `pf daemon ensure`, then retry |
| `DAEMON-404 unknown profile` | `rotate-key` names a Cell no file configures, or one with no live runtime | `pf cell list`; repair or add the Cell first |
| `DAEMON-409 … would conflict with another Cell — Cell <other>: …; nothing was written` | `cell add --workspace` (or a `config set` of a `[workspace]` section) would put a project another Cell maps in that directory, or a workspace strictly inside another Cell's | map disjoint projects there or another directory; no file was written |
| `DAEMON-409 … was not changed` | the file is invalid or conflicts with a serving Cell (the same AIHub; a project another Cell maps in the same directory; a workspace strictly inside another Cell's — the same directory with disjoint projects is allowed) | fix the file (the registry kept serving), then `pf cell repair <profile>` |
| `DAEMON-409 … conflicts with a serving Cell — Cell <other>: …` | a reload, add or repair whose mapping conflicts with what another Cell runs now (its file may say otherwise: a hand edit not yet reloaded) | map disjoint projects there or another directory, or reload the other Cell first; nothing was applied (an add leaves the Cell invalid) |
| `DAEMON-409 … still configured` | cleanup of a Cell that is not removed | `pf cell remove <profile>` first |
| `DAEMON-409 refusing the mapping change: it removes this Cell's last workspace while the Cell holds work (…)` | a `config unset` (or a reload) would leave the Cell unbound while it holds a job of any state, a queued or claiming submit or a running task | finish, wrap or cancel the listed work first, or keep a workspace mapped; nothing was written |
| (no code) `project "<p>" is already mapped to workspace <dir> in this Cell` | a `config set` of a `[workspace]` section adds a project another section of the same Cell maps | unmap it from `<dir>` first, then map it here; nothing was written |
| `saved; no daemon answers` | the daemon is down | the Host applies the file at its next start (`pf daemon ensure`) |
