package test

// carries: conformance/tables/run-summary.built.json, conformance/tables/run-summary.schema.json

import (
	"bytes"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v5"
)

func TestRecordedRunSummaryMatchesTheReaderSchema(t *testing.T) {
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
