package workflow_test

// fixup_only_key_test.go: the Go loader takes `fixup_only` and
// `record_proof` exactly as the TS loader does (packages/pf-core
// test/workflow-fixup.test.ts): fixup_only only on a gate declaring
// on_fail right after another such gate, record_proof as one result file
// without {repo}.

import (
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
)

func fixupLane(review, fixup string) string {
	return "max_rewinds: 2\nsteps:\n  - id: build\n  - id: review\n" + review + "  - id: fixup\n" + fixup + "  - id: sync\n"
}

const fixupGate = "    gate: true\n    on_fail: { target: build }\n"

func TestFixupOnlyPlace(t *testing.T) {
	lane, errs := workflow.Load(workflowtest.WriteLane(t, t.TempDir(), "demo", fixupLane(fixupGate, fixupGate+"    fixup_only: true\n")))
	if len(errs) > 0 || lane == nil {
		t.Fatalf("defects %v, want none", errs)
	}
	if !lane.Steps[2].FixupOnly || lane.Steps[1].FixupOnly {
		t.Errorf("FixupOnly = %v/%v, want the fixup step only", lane.Steps[1].FixupOnly, lane.Steps[2].FixupOnly)
	}
	for name, tc := range map[string]struct{ front, want string }{
		"after a step that is no gate": {fixupLane("", fixupGate+"    fixup_only: true\n"), "nothing hands off fixup"},
		"on a step that is no gate":    {fixupLane(fixupGate, "    fixup_only: true\n"), "the step itself is no gate"},
	} {
		_, errs := workflow.Load(workflowtest.WriteLaneUnchecked(t, t.TempDir(), "demo", tc.front))
		if len(errs) != 1 || errs[0].Code != workflow.CodeInvalidValue || !strings.Contains(errs[0].Path, "(fixup).fixup_only") || !strings.Contains(errs[0].Msg, tc.want) {
			t.Errorf("%s: defects %v, want one WFC-112 at (fixup).fixup_only naming %q", name, errs, tc.want)
		}
	}
}

func TestRecordProofIsOneFile(t *testing.T) {
	lane, errs := workflow.Load(workflowtest.WriteLane(t, t.TempDir(), "demo", fixupLane(fixupGate+"    record_proof: { result: artifacts/r.json, command: write-r --out artifacts/r.json }\n", "")))
	if len(errs) > 0 || lane == nil {
		t.Fatalf("defects %v, want none", errs)
	}
	if p := lane.Steps[1].RecordProof; p == nil || p.Result != "artifacts/r.json" || p.Command != "write-r --out artifacts/r.json" {
		t.Errorf("RecordProof = %+v", p)
	}
	_, errs = workflow.Load(workflowtest.WriteLaneUnchecked(t, t.TempDir(), "demo", fixupLane(fixupGate+"    record_proof: { result: artifacts/r.json }\n", "")))
	if len(errs) != 1 || errs[0].Path != "steps[1](review).record_proof.command" {
		t.Errorf("defects %v, want the missing command", errs)
	}
}
