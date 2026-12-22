// carries: packages/execution/src/guard/*, packages/execution/src/tools/records.ts, apps/station/src/engine/connect.ts, test/fixtures/supervised-butler.mjs

package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestProviderErrorStorm(t *testing.T) {
	inst := newV1Install(t)
	inst.vehicleMaxRework = 3
	const reason = "upstream connection reset after 2 retries (fake harness injected)"
	var actions []map[string]any
	for range 4 {
		actions = append(actions, w222Env("fix"), map[string]any{"do": "envelope", "id": "review", "outcome": "gate_failed", "output": map[string]any{"fail_reason": reason, "verdict": "fail"}})
	}
	wi := inst.newWI(t, "consecutive gate failures, bounded", actions, nil)
	d := newSessionDaemon(t, inst, optHostChain())
	supervisedButler(t, d)
	dir := supervisedStart(t, d, wi)
	var run struct {
		Status, Step, Awaiting string
		Rework                 int
	}
	waitUntil(t, 240*time.Second, "fourth review never parked the run", func() bool {
		raw, err := os.ReadFile(filepath.Join(dir, "run.json"))
		if os.IsNotExist(err) {
			return false
		}
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(raw, &run); err != nil {
			t.Fatal(err)
		}
		return run.Status == "needs_owner"
	})
	// The exhausted decision retains the requested target, without granting a fourth rework.
	if run.Step != "review" || run.Awaiting != "owner" || run.Rework != 3 {
		t.Fatalf("park: %+v", run)
	}
	inst.waitWIStatus(t, wi, "paused", 60*time.Second)
	ledger := supervisedLedger(t, dir)
	handoffs := supervisedRows[supervisedChange](t, dir, "handoffs.jsonl")
	if len(ledger) != 25 || ledger[0].Change.Kind != "run.opened" || len(handoffs) != 8 {
		t.Fatalf("want one run, eight dispatches, handoffs and decisions: %+v, %+v", ledger, handoffs)
	}
	for i, h := range handoffs {
		step, status, action, target := "fix", "done", "next", "review"
		if i%2 != 0 {
			step, status, action, target = "review", "fail", "rework", "fix"
		}
		start, end, decision := ledger[3*i+1].Change, ledger[3*i+2].Change, ledger[3*i+3].Change
		if start.Kind != "step.started" || start.Step != step || start.Session == "" || end.Kind != "step.handed_off" || end.Session != start.Session || h.Step != step || h.Session != start.Session || h.Status != status || h.Round != 2*i+1 {
			t.Fatalf("dispatch %d: %+v %+v %+v", i+1, start, end, h)
		}
		if decision.Kind != "decision" || decision.Action != action || decision.Target != target {
			t.Fatalf("decision %d: %+v", i+1, decision)
		}
		if status == "fail" && (!strings.Contains(h.Body, reason) || !strings.Contains(decision.Why, reason) || !strings.Contains(decision.Why, step)) {
			t.Fatalf("failure lost its reason: %+v %+v", h, decision)
		}
	}
	if out := d.pf(t, "cancel", wi); !strings.Contains(out, "cancel") {
		t.Fatalf("cancel: %q", out)
	}
	inst.waitWIStatus(t, wi, "canceled", 60*time.Second)
	if sess := inst.sessionOf(t, wi); sess.Fingerprint != "" {
		t.Fatal("terminal work still held")
	}
	if n := len(supervisedEvents(t, dir, "spawn")); n != 8 {
		t.Fatalf("%d processes, want eight and none after the park", n)
	}
	waitUntil(t, 30*time.Second, "sealed chain missing archived handoffs and rework decisions", func() bool {
		if !inst.bareHasPath(t, wi, "ledger.jsonl") || !inst.bareHasPath(t, wi, "handoffs.jsonl") {
			return false
		}
		return strings.Count(inst.bareFileAtMain(t, wi, "ledger.jsonl"), `"action":"rework"`) == 4 && strings.Count(inst.bareFileAtMain(t, wi, "handoffs.jsonl"), reason) == 4
	})
}
