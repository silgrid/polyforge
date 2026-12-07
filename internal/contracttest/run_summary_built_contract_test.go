package test

// carries: conformance/tables/run-summary.built.json, packages/pf-engine/src/runtime/core/runsummary.ts

// What the host's writer builds is on the shape its readers read: the
// summary the engine's test builds from its fixture capsule (it compares
// its build with this table byte for byte) validates against the schema.

import (
	"bytes"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v5"
)

func TestRunSummaryTheWriterBuildsValidates(t *testing.T) {
	c := jsonschema.NewCompiler()
	if err := c.AddResource("run-summary.schema.json", bytes.NewReader(runSummaryRead(t, runSummarySchema))); err != nil {
		t.Fatal(err)
	}
	s, err := c.Compile("run-summary.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Validate(runSummaryDecode(t, runSummaryRead(t, "conformance/tables/run-summary.built.json"))); err != nil {
		t.Fatalf("the built summary is off the schema: %v", err)
	}
}
