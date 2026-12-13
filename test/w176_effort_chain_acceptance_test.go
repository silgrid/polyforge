// carries: packages/session/src/adapters/claude-options.ts, packages/session/src/adapters/pi.ts, packages/execution/src/butler.ts, test/fakepi/main.go

package test

import (
	"strings"
	"testing"
)

func TestMixedEffortChain(t *testing.T) {
	d, dir := failedClaudeHead(t, "steps:\n  e2e:\n    fix: { models: [claude:claude-opus-5-5:high, pi:example-gateway/model-a:low] }\n")
	pi := checkHarnessSwitch(t, d, dir, "claude:claude-opus-5-5:high", "pi:example-gateway/model-a:low")
	cl := w159Spawns(t, dir, "fakeclaude.jsonl")
	if len(cl) != 1 || cl[0]["model"] != "claude-opus-5-5" {
		t.Fatalf("claude spawns %v, want exactly the fix step's head candidate", cl)
	}
	if argv := w159Argv(cl[0]); !strings.Contains(argv, "--model claude-opus-5-5 --effort high") || strings.Contains(argv, "--thinking") || strings.Contains(argv, "claude-opus-5-5:high") {
		t.Fatalf("claude argv %q, want --model claude-opus-5-5 --effort high", argv)
	}
	if pi.Requested.Model.Provider != "example-gateway" || pi.Requested.Model.ID != "model-a" || pi.Requested.Effort != "low" {
		t.Fatalf("fix model and effort: %+v", pi.Requested)
	}
	review := boundaryStarts(t, dir, "review")
	if len(review) != 1 {
		t.Fatalf("review starts: %+v", review)
	}
	r, _ := readBoundarySession(t, d, dir, review[0])
	if r.Harness != "pi" || r.Requested.Effort != "" {
		t.Fatalf("review should have no effort: %+v", r)
	}
	spawns := w159Spawns(t, dir, "fakepi.jsonl")
	if len(spawns) != 2 || spawns[0]["handle"] != pi.ID || spawns[1]["handle"] != r.ID {
		t.Fatalf("expected fix and review on Pi, got %v", spawns)
	}
	for _, e := range spawns {
		if argv := w159Argv(e); strings.Contains(argv, "--thinking") || strings.Contains(argv, "--effort") {
			t.Fatalf("unexpected effort flag on Pi: %q", argv)
		}
	}
	checkPiPick(t, dir, 2, "example-gateway/model-a", "low")
	checkPiPick(t, dir, 4, "", "")
}
