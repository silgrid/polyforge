
## v0.3.0, 纯文档票交接不再要求单元 (polyforge#350, rc.2)

A develop build of a docs-only ticket now hands off with no unit. When
every criterion of the judged list is covered `doc` in the plan's
`## Coverage` and the change touches only files under `docs/` or `*.md`
files, `facts.py build` and the hand-off gate's D1 take an empty (or
absent) `artifacts/build/units.json` as docs-only (`details.docs_only`)
instead of refusing it, and the build's hand-off says 「文档票，无单元」.
Any other change with no unit is still refused, its summary saying which
path or criterion makes it no docs-only ticket. Nothing on disk outside a
capsule, no station protocol and no AIHub data changed.
