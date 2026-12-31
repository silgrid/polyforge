# Architecture checks

Run from the repository root after `npm ci`. Q runs all three commands:

```
node tools/archlint/archlint.mjs
node --test tools/archlint/*.test.mjs
node tools/archlint/shape.mjs "$GATE_BASE"
```

Stage new files first: the input is the tracked tree, read from disk. The
module table is `.polyforge/arch.tsv`: module, path prefix, layer, allowed
imports. Above layer zero, the three foundations are implicit. Layer zero has
only its explicit edges. Even permitted peers cannot depend on each other in
both directions. A UI domain may use its domain model through the package's
`./model` entry; use the contract client for data. Desktop imports UI through exact
workspace exports where `./domain/path` targets the tracked
`./src/domain/path/index.ts` in that UI domain. A domain package has up to
three entries: `.`, `./host` (host code only) and `./model` (for screens). Relative paths,
private modules and unlisted nested indexes are not public imports. Only apps assemble packages. Model,
store and service placement is by directory or file stem. Go production
imports under `internal` follow the same table: `map.mjs` names the module of
each `internal/common` package; the rest of `internal` is apps. A file under
`packages` or `internal/common` that no module owns is a violation.

`--list` prints all violations by path, without line numbers. `--report`
prints module sizes, physical roots and import counts. Q rejects every
violation; a `.polyforge/arch-pending.tsv` is one too.

`shape.mjs` checks changed TS/JS production files under `packages/` and `apps/`
against the baseline (`Q.code-shape`): line length (140, discounting long string
or URL excess past 60), one action per line, function length (100, or 150 in
`.tsx`/`.jsx`, excluding nested named functions), positional parameters (5) and
file length (500). `--all` counts the whole tracked tree without failing.
