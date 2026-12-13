# Architecture checks and mechanical moves

Run from the repository root after `npm ci`. Q runs both commands:

```
node tools/archlint/archlint.mjs
node --test tools/archlint/arch.test.mjs
```

Stage new files first: the input is the tracked tree, read from disk. The
module table is `.polyforge/arch.tsv`: module, path prefix, layer, allowed
imports. Above layer zero, the three foundations are implicit. Layer zero has
only its explicit edges. Even permitted peers cannot depend on each other in
both directions. A UI domain may use its domain model through the public
index; use the contract client for data. Desktop imports UI through exact
workspace exports where `./domain/path` targets the tracked
`./src/domain/path/index.ts` in that UI domain. Relative paths,
private modules and unlisted nested indexes are not public imports. Only apps assemble packages. Model,
store and service placement is by directory or file stem. Go production
imports under `internal` follow the same table, with existing common packages
classified by the map and server entry points treated as apps.

`--list` prints all violations with canonical destination paths, not line
numbers. `--report` prints module sizes, physical roots and import counts.
The ledger `.polyforge/arch-pending.tsv` is the exact outstanding set. Fix
new violations, then run `--prune` to remove resolved rows. An added row is
an error even when the count falls. Q compares against its base as well as
HEAD. Remove the ledger when empty; without a ledger nothing is allowed.

## Applying a move

`tools/archmove/files.tsv` is a snapshot, not an inventory to regenerate after
each move. Columns: original file, assigned module, move lane, destination,
deletion owner. A dash means no move or no scheduled deletion. A file may
move and later be deleted. `repo` means unchanged repository infrastructure.
New domain files are owned by the module table. Add explicit rows for new
files in old trees. `LANE.md` belongs to its workflow. Deletion at cutover is
not an operation of the move command.

```
node tools/archmove/archmove.mjs M01 --plan
node tools/archmove/archmove.mjs M01
env -u NODE_ENV npm install --package-lock-only --ignore-scripts --offline --no-audit --no-fund
env -u NODE_ENV npm ci --prefer-offline --no-audit --no-fund
node tools/archlint/archlint.mjs --prune
node tools/archlint/archlint.mjs
git diff HEAD --stat
```

Use the assigned lane on a clean branch. The tool stages `git mv`, new
workspace scaffolding and obsolete barrel/manifest removals; review and stage
rewrites yourself. Repeat after merging other moves. The map drives import
and literal rewriting (including split JS/Go paths, verification scopes,
gate items, build inputs and golden metadata). Verb indexes stay together
so the computed source import and bundled loader agree. The core namespace
barrel is removed, not replaced by a forwarding layer. Cross-package relative
imports during mechanical moves still count as architecture debt.

A mechanical move does not choose APIs, split mixed-purpose files, rename
identifiers, change serialized data or rebuild generated artifacts. Review
computed paths, component scopes, package scripts, dependencies and tests
which assert the old layout. Run type checks, affected tests, Q, Go units
and a station bundle smoke test before merging. Do not regenerate the ledger.
