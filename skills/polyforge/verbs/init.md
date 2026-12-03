# init — machine install (pointer) and workspace initialization

Two levels, never mixed:

- **The Polyforge Mac app** is the newcomer mainline — `docs/getting-started.md`:
  the app's local host with its built-in AIHub, Linux remote hosts added by
  the app's wizard. A host the app runs is set up from the app, not from this
  fragment; a machine with no app — one that joins an existing team from a
  shell — takes the `tools/install.sh` path below.
- **Machine install** is `tools/install.sh`. This fragment is a POINTER,
  not a parallel procedure: the docs' install page (`docs/install.md`,
  "Install (team machines — read this first)") carries the one-liner and
  the credential prerequisites, the script itself owns every step. The one thing the
  script defers to the operator is reproduced below (adding the workspace's
  projects with `pf config`).
- **Workspace init** is the agent-driven flow that maps a workspace's
  projects on this machine (and gives it a cli.toml memory policy block,
  plus optionally `.polyforge.yaml` model candidates) — this fragment's core, and the part a polyforge
  session performs with the operator.

## Machine install — the pointer

Install and upgrade are the same command, `tools/install.sh`: the
`docs/install.md` page ("Install (team machines — read this first)")
carries the one-liner, the prerequisites and what an upgrade does
(busy-job refusal, `PF_INSTALL_FORCE=1`); this fragment does not repeat
them. The one step
the script leaves to the operator: add the workspace mapping with
`pf config set '[workspace."<path>"]' projects=a,b,c` (the installer writes
only the flat connection keys through `pf config` and never fabricates a
mapping; until a Cell has a real one every Cell is unbound — `pf daemon
ensure` starts the daemon all the same, it serves reads and executes no
work item, and it takes the mapping without a restart) — then run
`pf doctor`.
`tools/install.sh` itself never learns about workspaces.

## Workspace init — the flow this fragment owns

Triggers: the first polyforge session in a workspace with no mapping; or
the user saying "init workspace".

1. **Scan** the workspace directories: enumerate the project directories
   the operator actually works in, not a registry's opinion.
2. **Selective server sync**: ask the OPERATOR which of the found
   projects to register on the aihub server. Only operator-named projects
   are synced — a full sync is never forced. Projects that already exist
   on the server are just named; nothing is re-registered behind the
   operator's back.
3. **Land the cli.toml `[workspace."<this-root>"]` section** with the
   `projects` list through `pf config`:
   `pf config set '[workspace."<this-root>"]' projects=a,b,c`. Nothing
   rewrites cli.toml behind the operator's back — the agent proposes the
   command and the operator runs it. `pf config` is the one supported
   writer (byte-preserving, crash-atomic, validated by the same check the
   daemon and `pf doctor` use); the running daemon takes the mapping at
   the next claim, no restart needed.
4. **Optionally write `.polyforge.yaml`** at the workspace root to pin
   model candidates per project. The "Model candidates" subsection of
   docs/extending.md (release checkout:
   `~/.local/share/polyforge/release/current/docs/extending.md`)
   routes to the one authority for its closed schema, the
   `<harness>:<model>[:<effort>]` candidate syntax and the precedence —
   docs/reference/config.md's `steps:` section — read it before writing. The
   shape:

   ```yaml
   steps:
     polyforge:                               # one entry per project of this workspace
       default: { models: ["pi:prov/model-a"] }  # optional: steps without a list of their own
       review: { models: ["claude:claude-opus-5-5:high", "pi:prov/model-a"] }  # optional: per step id
   ```

   An edit takes effect on the NEXT claim — no daemon restart is
   involved. An invalid file refuses the claim (DAEMON-414) before it is
   made: the work item stays queued, so fix the file and resubmit.

   The memory policy is no part of this file: it is the cli.toml
   `[memory_policy."<this-root>".<default|project>]` family,
   which guides the work item's `experience.wrap` summary the workflow's
   last step writes (`record`: worth remembering; `skip`: never in it).
   `pf init` (step 5) writes the default block when the path has none;
   tune it per project with `pf config set` (`--workspace <this-root>` or
   `--cwd <dir>` selects the path):

   ```toml
   [memory_policy."/path/to/workspace".default]   # every project of this path; an undeclared list is the built-in one
   record = ["踩坑和根因（现象→原因→解法）", "所有者的裁决和约定"]
   skip = ["临时状态", "密钥和凭据的值"]

   [memory_policy."/path/to/workspace".polyforge] # optional: appended to default's lists
   record = ["daemon 上线前后的环境差异"]
   ```

   Lists are unique non-empty quoted strings (an array may span lines;
   a comma inside quotes is data); `record` and `skip` are the only keys.
   A path without a block means the built-in default (never a refusal);
   a malformed block refuses the cli.toml load with the file and line
   named. A `.polyforge.yaml` that still carries a `memory_policy:` (or
   `summarize:`) section is refused whole — `pf config migrate` moves it.

5. **Lay out the workspace**: `pf init <workspace-root>` (default: the
   current directory) creates `scratch/` with its fixed categories —
   `raw/` (raw data, kept 3 days), `tasks/` (background tasks, kept 14
   days) and `sessions/` (sessions, kept 14 days), polyforge#121 — and
   writes the runtime-artifact convention (polyforge#177) into the
   workspace notes file as a layout
   section inside the `polyforge:managed` block — appended to an
   existing block, or a new block on top. The notes file is `AGENTS.md`
   when it exists, else `CLAUDE.md`; a workspace with neither gets
   `AGENTS.md`. When both exist as separate files and `CLAUDE.md` also
   carries a `polyforge:managed` block, `pf init` refuses (non-zero exit,
   neither file written): relay that the operator removes the block from
   `CLAUDE.md` by hand, then re-run. A `CLAUDE.md` without a block (an
   `@AGENTS.md` import) is left alone; two names linked to one file are
   one file. The output names the file chosen (`--json`: `notes_file` =
   created / inserted / updated / unchanged, `notes_path` = the name). Re-running it is safe: it only rewrites its own
   section, never the human part. The convention: shared content goes to
   aihub (a design → its work item's content while open, else a
   `doc.design` memory; reviews / decisions / audits → `doc.review` /
   `doc.decision` / `doc.audit` memories; experience → `experience.*` /
   `fact.*`); locally only `.repo/`, `capsules/`, `.polyforge/`
   (polyforge-generated only, plus `.polyforge/workflows/<lane>/`, the
   workspace's own workflow lanes) and `scratch/` (disposable output in
   the fixed categories above; `pf doctor` reports every entry outside
   them and every batch past its category's retention). For a workspace the routed Cell maps, it
   also writes the default `[memory_policy."<root>".default]` block (with
   its comment) into that Cell's own file — cli.toml for the default
   Cell, `cli-<profile>.toml` for a named one — once — byte-preserving and
   atomic, through the same validator `pf config` uses; a re-run, or a
   path that already declares any entry, leaves that file byte-identical
   (`--json`: `memory_policy` = inserted / unchanged / unmapped). Without
   `--profile`, `PF_PROFILE`, `--host` or `--config` the block goes into
   EVERY Cell file whose mapping carries the directory (one directory may
   be a workspace of several Cells; each file idempotent on its own): one
   human line per Cell file, `--json` adds
   `cells: [{profile, path, memory_policy}]` and `memory_policy` reads
   inserted when any Cell got its block, else unchanged. An
   unmapped workspace writes nothing to that file and the output hints to
   map it first (step 3). `pf init` never writes `.polyforge.yaml`.

## Verify

```
pf doctor           # machine face: config + [workspace] mapping + workspace layout + connectivity + supervision + harness layout
pf config list      # the cli.toml memory policy per workspace path (and the summarize lane)
cat <workspace>/.polyforge.yaml   # the model pins the daemon reads
```

and, for each repository the workspace maps, whether its light verification
gets a narrowed selection (the workflow's scoped-gates readiness check; the
doctor verb's fragment, "Scoped-gates readiness", says what it reads and
its exit codes):

```
python3 "${POLYFORGE_DATA_DIR:-$HOME/.local/share/polyforge}/release/current/workflows/_shared/scripts/scope_ready.py" --repo <workspace>/.repo/<repo>
```

The daemon-side check is a claim: the next submitted WI in this workspace
dispatches under the yaml's model candidates for its project.

## Non-goals

- No machine-setup steps here: binary, config skeleton and skills all
  come from `tools/install.sh` (the pointer above is the whole machine
  story).
- No workflow execution: this fragment is setup only — running work items
  routes to the submit verb's fragment.
- No daemon-placement change: placement keeps reading the cli.toml
  mapping; the yaml carries model candidates only.
