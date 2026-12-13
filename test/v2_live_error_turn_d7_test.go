// carries: packages/session/src/supervise/*, packages/session/index.ts, packages/session/src/adapters/pi.ts

package test

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

func TestLiveErrorTurnGoesThroughCandidateRotation(t *testing.T) {
	const errMsg = `429 {"type":"error","error":{"type":"rate_limit_error","message":"rate limit exceeded"}}`
	inst := newV1Install(t)
	wi := inst.newWI(t, "live error turn 429", plan([]map[string]any{
		{"do": "envelope", "id": "fix", "error_turn": errMsg, "error_retries": 2}, w222Env("fix"),
	}), nil)
	grace := 2 * time.Second
	d := newSessionDaemon(t, inst, optHostChain(), optSupervision(supBounds{modelErrorGrace: grace}))
	dir := supervisedStart(t, d, wi)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	s := supervisedRetry(t, dir, "rate_limited")
	raw, err := os.ReadFile(supervisedHistory(d, s[0].Change.Session))
	if err != nil {
		t.Fatal(err)
	}
	quoted, _ := json.Marshal(errMsg)
	if !strings.Contains(string(raw), string(quoted)) {
		t.Error("the live session has no record of the 429 error message")
	}
	for _, e := range supervisedLedger(t, dir) {
		if e.Change.Kind == "step.ended" {
			if backoff := s[1].At.Sub(e.At); backoff < time.Second {
				t.Errorf("first throttle backoff %s, want at least 1s", backoff)
			}
		}
	}
	if wall := s[1].At.Sub(s[0].At); wall < grace+time.Second {
		t.Errorf("step wall %s excludes error grace or backoff", wall)
	}
}
