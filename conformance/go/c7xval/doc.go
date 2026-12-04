// Package c7xval pins the Go behaviour the TS `pf workflows check` reads
// test scenarios with (polyforge#286 dev.29 C7): internal/polyforge/
// simulate's Load (yaml.v3 KnownFields over a struct whose `project` and
// script outcomes carry their own UnmarshalYAML) and Validate against a
// lane — every error text and every problem.
//
// conformance/tables/c7-scenario-vectors.json is written by
// `PF_WRITE_C7_VECTORS=1 GOWORK=off go test ./conformance/go/c7xval` and
// pinned by the same test without the switch; packages/pf-engine's
// test/simulate/scenario-vectors.test.ts replays every vector through the
// TS reader (@polyforge/pf-engine/simulate, D2e; check and simulate share
// it). The package imports the Go simulate and workflow packages:
// it goes with them when the Go tree is deleted, the table stays.
package c7xval
