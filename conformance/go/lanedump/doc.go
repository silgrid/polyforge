// Package lanedump pins what the Go lane loader (internal/common/workflow)
// answers for a lane directory, so the TS port in packages/pf-core
// (src/workflow) can be held to it byte for byte (polyforge#286 dev.29 B1,
// plan-test §3 G2): the loaded Lane as encoding/json writes the struct, the
// defects in order, LoadError's text, every key's workflow.yaml line, each
// step's YAML path, hub verbs, tier candidates, where its definition and
// skill resolved and what the dispatch-time reads (ReadDefinition,
// RenderDefinition, Lane.Skill) answer; the lane set's verdicts and step
// facts; and the package's pure functions over a corpus.
//
// The cases are the built-in lanes under workflows/, the WFC fixtures
// under internal/common/workflow/testdata/, and the synthetic lanes of
// conformance/golden/workflows/load-cases.json (written by
// packages/pf-core/scripts/gen-lane-cases.ts). The dumps,
// conformance/golden/workflows/load-dumps.txt (one `<case>\t<json>` line
// each), are the TS loader's since dev.30 (packages/pf-core/test/
// workflow-dumps.test.ts records them); this package holds the Go loader to
// them case by case, a YAML syntax error compared up to its "yaml: " (npm
// yaml words it since dev.30 COMPAT) and the cases of goDiverges apart.
// conformance/tables/workflow-func-vectors.json is written by
// `PF_WRITE_LANE_DUMPS=1 GOWORK=off go test ./conformance/go/lanedump` and
// pinned by the same test without the switch. With PF_LANE_DUMP_IN set the
// test instead dumps the cases of that file into PF_LANE_DUMP_OUT (the
// differential fuzz of packages/pf-core/scripts/fuzz-lanes.ts).
//
// This is a test-only tool: it changes no product code and goes with the
// Go lane loader when dev.29 deletes it.
package lanedump
