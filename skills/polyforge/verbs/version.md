# version — which build is this

Read-only contract: this fragment prints the pf binary's build version
and stops — it dispatches no verb, performs no wi-lifecycle action and
edits no file.

Run `pf version` and relay the output: one line, the build-injected
version string — the same value the global `pf --version` flag prints
(stamped into bin/pf by its build, `packages/pf-cli/scripts/build.mjs`). The machine spelling is `pf --json version`
(the global `--json` goes before the verb — the usage line in
`pf help version`): exactly one machine line, `{"version":"<v>"}` —
script against that shape, not the prose. A development-channel build
(a dev-channel Bundle — `tools/release/dev-release.sh … --channel dev`, polyforge#136) adds one field to that machine
line: `commit`, the source commit the build was cut from —
`{"version":"v0.3.0-dev.31","commit":"05819e2…","capabilities":[…]}`.
Every build's line also carries `contract: {"min":…,"max":…}`, the
workflow contracts it loads (`max` the one it implements, `min` the oldest
its adapters read). A release build's line omits `commit` entirely (the tag already names
the commit), and the version string itself never carries the commit —
a pre-release version (`vX.Y.Z-dev.N`, `vX.Y.Z-rc.N`) compares by SemVer
everywhere, so the downgrade guard
holds; the commit rides its own field. The verb registers no local
flags, so there is no `pf version --json` spelling (that hits the
flag-parse error, exit 2). The
verb needs no config and touches no face (aihub, daemon): it answers
even where `pf doctor` would fail on an unloadable config, which makes
it the right query from scripts and workflow steps alike.
