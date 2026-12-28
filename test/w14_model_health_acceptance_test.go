// carries: packages/execution/src/tools/start.ts, packages/session/src/service/turns.ts, packages/session/src/store.ts
package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// The failure references its own session, not the step's current model. The
// termination verdict itself must remain free of candidate fields.
func TestEventCandidateIdentity(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "candidate identity on start and failure", []map[string]any{
		{"do": "envelope", "id": "fix", "error_turn": "provider error: 400 invalid_request_error: messages must alternate"},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	d := newSessionDaemon(t, inst, optSupervision(supBounds{modelErrorGrace: 2 * time.Second}), optHostChain())
	t.Cleanup(func() { killOrphans(wi) })
	dir := submitSessionPlan(t, d, wi)
	var start struct{ Step, Model, Session string }
	var dead map[string]any
	waitUntil(t, 60*time.Second, "no failure for the first fix dispatch", func() bool {
		snap, err := d.watchOf(wi)
		if err != nil {
			return false
		}
		for _, e := range snap.Events {
			switch e.Kind {
			case "step.started":
				if start.Session == "" {
					eventBody(t, e, &start)
				}
			case "step.ended":
				eventBody(t, e, &dead)
				return true
			}
		}
		return false
	})
	if start.Step != "fix" || start.Model != fixtureHostChain[0] || start.Session == "" || dead["session"] != start.Session || dead["cause"] != "exit_model_class" {
		t.Fatalf("start %+v, failure %v", start, dead)
	}
	for _, key := range []string{"candidate", "model"} {
		if _, ok := dead[key]; ok {
			t.Fatalf("termination verdict must not carry %s: %v", key, dead)
		}
	}
	var failed struct {
		ID, Harness string
		Requested   struct{ Model struct{ Provider, ID string } }
	}
	raw, err := os.ReadFile(filepath.Join(d.dataDir, "station", "sessions", dead["session"].(string), "meta.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &failed); err != nil {
		t.Fatal(err)
	}
	model := failed.Requested.Model.Provider + "/" + failed.Requested.Model.ID
	received := modelRPCs(t, dir)
	if failed.ID != start.Session || failed.Harness+":"+model != start.Model || len(received) == 0 || received[0] != model {
		t.Fatalf("failed session %+v, first dispatch %+v, set_model %v", failed, start, received)
	}
}
