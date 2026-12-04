// Package d2exval pins the Go execution driver's whole-run behaviour the TS
// driver is held to (polyforge#286 dev.29 D2e, the trajectory parity of
// plan-test G3): scenario vectors run through internal/polyforge/simulate —
// the real driver.New + Run over the in-process stub step agent — and the
// result each one records (the timeline of driver events and hand-offs,
// the final state, the counts, the error).
//
// conformance/tables/d2e-simulate-vectors.json is written by
// `PF_WRITE_D2E_VECTORS=1 GOWORK=off go test ./conformance/go/d2exval` and
// pinned by the same test without the switch (every vector is also run
// twice: a run that differs from its twin fails the test, so only
// deterministic trajectories are pinned); packages/pf-engine's
// test/simulate/vectors.test.ts replays every vector through the TS
// driver. The package imports the Go simulate and workflow packages: it
// goes with them when the Go tree is deleted, the table stays.
package d2exval
