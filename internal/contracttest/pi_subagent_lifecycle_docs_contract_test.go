package test

import (
	"strings"
	"testing"
)

func TestPiSubagentLifecycleDocs(t *testing.T) {
	// the design reference's lifecycle section (§6.2's step-end paragraph)
	reference := w68Flat(t, "docs/design/polyforge-vnext/reference.md")
	for _, want := range []string{
		"cleanup_failed",          // the park kind and its release
		"still fails parks again", // the resume re-runs the sweep; a failing one keeps the park
		"cancelled context",       // Q10 A: the skip on ctx cancel, covered by the recovery Cleanup
	} {
		if !strings.Contains(reference, want) {
			t.Errorf("reference.md's lifecycle section must document %q (polyforge#200)", want)
		}
	}

	// the v2 design's pi adapter layer: the child worker's own lifecycle
	converge := w68Flat(t, "docs/design/polyforge-vnext/v2-converge.md")
	for _, want := range []string{
		"`timeoutSeconds`", "PF_SUBAGENT_ID",
	} {
		if !strings.Contains(converge, want) {
			t.Errorf("v2-converge.md's pi adapter layer must document %q (polyforge#200)", want)
		}
	}

}
