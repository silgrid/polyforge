# version — which build is this

Read-only contract: this fragment prints the pf binary's build version
and stops — it dispatches no verb, performs no wi-lifecycle action and
edits no file.

Run `pf version` and relay the output: one line, the build-injected
version string — the same value the global `pf --version` flag prints.
The machine spelling is `pf --json version`
(or `pf version --json`): exactly one machine line, `{"version":"<v>",…}` —
script against that shape, not the prose. A packaged build adds the source
commit it was cut from (`commit`); every line carries `contract: {"min":…,"max":…}`, the
workflow formats this build reads. The
verb needs no config and touches no face (aihub, daemon): it answers
even where `pf doctor` would fail on an unloadable config, which makes
it the right query from scripts and workflow steps alike.
