package workflow_test

// wrap_key_test.go: the Go loader takes `wrap` exactly as the TS loader
// does (packages/pf-core test/workflow-wrap.test.ts): on the lane's last
// step only, no gate, never skipped, once.

import (
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
)

func TestWrapStepPlace(t *testing.T) {
	lane, errs := workflow.Load(workflowtest.WriteLane(t, t.TempDir(), "demo", "steps:\n  - id: build\n  - id: wrap\n    wrap: true\n"))
	if len(errs) > 0 || lane == nil {
		t.Fatalf("defects %v, want none", errs)
	}
	if !lane.Steps[1].Wrap || lane.Steps[0].Wrap {
		t.Errorf("Wrap = %v/%v, want the last step only", lane.Steps[0].Wrap, lane.Steps[1].Wrap)
	}
	for name, tc := range map[string]struct{ front, path, want string }{
		"before the last step": {"steps:\n  - id: wrap\n    wrap: true\n  - id: more\n", "steps[0](wrap).wrap", "not the lane's last step"},
		"on a gate":            {"max_rewinds: 1\nsteps:\n  - id: build\n  - id: wrap\n    wrap: true\n    gate: true\n    on_fail: { target: build }\n", "steps[1](wrap).wrap", "it is a gate"},
		"skippable":            {"steps:\n  - id: build\n  - id: wrap\n    wrap: true\n    skippable: true\n", "steps[1](wrap).wrap", "may be skipped"},
		"twice":                {"steps:\n  - id: wrap\n    wrap: true\n  - id: more\n    wrap: true\n", "steps[1](more).wrap", "already the lane's wrap step"},
	} {
		_, errs := workflow.Load(workflowtest.WriteLaneUnchecked(t, t.TempDir(), "demo", tc.front))
		found := false
		for _, e := range errs {
			if e.Code == workflow.CodeInvalidValue && e.Path == tc.path && strings.Contains(e.Msg, tc.want) {
				found = true
			}
		}
		if !found {
			t.Errorf("%s: defects %v, want WFC-112 at %s naming %q", name, errs, tc.path, tc.want)
		}
	}
}
