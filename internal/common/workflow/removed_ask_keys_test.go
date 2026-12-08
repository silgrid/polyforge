package workflow_test

// removed_ask_keys_test.go: a step asks no one at run time, so the lane key
// `owner_asks` and the step key `protected_stop` mean nothing and a lane
// that still declares either is refused as an unknown key.

import (
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
)

func TestRemovedAskKeysAreUnknown(t *testing.T) {
	for _, c := range []struct{ body, path string }{
		{"owner_asks: true\nsteps:\n  - { id: fix }\n", "owner_asks"},
		{"steps:\n  - { id: fix, protected_stop: true }\n", "steps[0](fix).protected_stop"},
	} {
		_, errs := workflow.Load(workflowtest.WriteLaneUnchecked(t, t.TempDir(), "demo", c.body))
		if len(errs) != 1 || errs[0].Code != workflow.CodeUnknownKey || errs[0].Path != c.path {
			t.Fatalf("%q: defects %v, want one %s at %s", c.body, errs, workflow.CodeUnknownKey, c.path)
		}
	}
}
