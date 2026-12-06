package test

// w14_model_health_acceptance_test.go: end-to-end acceptance
// for model health tracking + the per-step model profile, authored against
// artifacts/spec.md BEFORE the implementation lands. The scenarios drive
// the project's real faces only: a real `pf daemon` over the durable
// events log, the raw UDS route, the real `pf` CLI and `pf doctor`; the
// candidate-identity scenario additionally runs a real fakepi dispatch.
//
// Every scenario is RED on the pre-implementation tree at assertion level
// (there is no model-health profile, no /models route, no `ops models`
// action, no `model_health` status object, no model-health doctor row and
// no `candidate` on the driver events).

import (
	"encoding/json"
	"testing"
	"time"
)

// TestW14EventCandidateIdentity pins the event self-description: the start
// and its failure carry the same dispatched candidate; step_dead keeps
// today's body (no candidate). A real fakepi dispatch produces both.
func TestW14EventCandidateIdentity(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "w14: candidate identity on start and failure",
		plan([]map[string]any{
			{"do": "envelope", "id": "fix", "error_turn": "provider error: 400 invalid_request_error: messages must alternate"},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
		}), nil)
	d := newV1Daemon(t, inst, optSupervision(supBounds{modelErrorGrace: 2 * time.Second}), optHostChain())
	d.start()
	t.Cleanup(func() { killOrphans(wi) })
	d.pf(t, "submit", wi)
	waitForEvent(t, d, wi, "step_dead", 60*time.Second)

	var startBody, failBody, deadBody map[string]any
	for _, e := range d.eventsOf(t, wi) {
		var body map[string]any
		_ = json.Unmarshal(e.Body, &body)
		switch {
		case e.Kind == "step_started" && startBody == nil && body["step"] == "fix":
			startBody = body
		case e.Kind == "step_failed" && failBody == nil && body["step"] == "fix":
			failBody = body
		case e.Kind == "step_dead" && deadBody == nil && body["step"] == "fix":
			deadBody = body
		}
	}
	if startBody == nil || failBody == nil || deadBody == nil {
		t.Fatalf("missing events: start=%v fail=%v dead=%v", startBody, failBody, deadBody)
	}
	cand, _ := startBody["candidate"].(string)
	if cand == "" {
		t.Fatalf("step_started must carry the dispatch's candidate; body: %v", startBody)
	}
	if got, _ := failBody["candidate"].(string); got != cand {
		t.Fatalf("step_failed candidate %q, want the failing dispatch's %q (not its successor); body: %v", got, cand, failBody)
	}
	if _, ok := deadBody["candidate"]; ok {
		t.Fatalf("step_dead must keep today's shape (no candidate); body: %v", deadBody)
	}
}
