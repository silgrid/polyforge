package workflow_test

// owner_asks_key_test.go: the lane key `owner_asks` — a boolean, absent =
// false — says whether a step of the lane may put a question to the owner
// at run time. A lane that does not declare it takes no question, so the
// zero value is the safe one.

import (
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
)

func TestOwnerAsksLaneKey(t *testing.T) {
	for _, c := range []struct {
		front string
		want  bool
	}{{"", false}, {"owner_asks: true\n", true}, {"owner_asks: false\n", false}} {
		lane, errs := workflow.Load(workflowtest.WriteLane(t, t.TempDir(), "demo", c.front+"steps:\n  - { id: fix }\n"))
		if len(errs) != 0 || lane == nil || lane.OwnerAsks != c.want {
			t.Fatalf("%q: Lane.OwnerAsks = %v (defects %v), want %v", c.front, lane, errs, c.want)
		}
	}
	bad := workflowtest.WriteLaneUnchecked(t, t.TempDir(), "demo", "owner_asks: \"yes\"\nsteps:\n  - { id: fix }\n")
	_, errs := workflow.Load(bad)
	if len(errs) != 1 || errs[0].Code != workflow.CodeInvalidValue || errs[0].Path != "owner_asks" {
		t.Fatalf("defects %v, want one %s at owner_asks", errs, workflow.CodeInvalidValue)
	}
}
