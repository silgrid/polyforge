// carries: packages/session/src/supervise/*, packages/session/src/service/watch.ts, apps/station/src/services.ts

package test

import (
	"os"
	"syscall"
	"testing"
	"time"
)

func w114Plan() []map[string]any {
	return plan([]map[string]any{{"do": "envelope", "id": "fix", "park": true}, w222Env("fix")})
}

func w114WaitParked(t *testing.T, dir string) int {
	t.Helper()
	var pid int
	waitUntil(t, 30*time.Second, "the wedge never engaged", func() bool {
		for _, rec := range supervisedEvents(t, dir, "park") {
			if rec["step"] == "fix" {
				pid = int(rec["pid"].(float64))
				return true
			}
		}
		return false
	})
	waitUntil(t, 15*time.Second, "parked process is not alive", func() bool { return lifecycleProcLive(pid) })
	if len(supervisedRows[supervisedChange](t, dir, "handoffs.jsonl")) != 0 {
		t.Fatal("wedged dispatch handed off")
	}
	return pid
}

func supervisedExit(t *testing.T, dir, cause string, bound time.Duration) supervisedEntry {
	t.Helper()
	var exit supervisedEntry
	waitUntil(t, bound, "missing "+cause, func() bool {
		for _, e := range supervisedLedger(t, dir) {
			if e.Change.Kind == "step.ended" || e.Change.Kind == "step.overtime" {
				if e.Change.Cause != cause {
					t.Fatalf("unexpected verdict: %+v", e)
				}
				exit = e
				return true
			}
		}
		return false
	})
	return exit
}

func TestStepWedgeDetectedWithoutOperator(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "silent provider mid-turn", w114Plan(), nil)
	d := newSessionDaemon(t, inst, optSupervision(supBounds{silence: 2 * time.Second}), optHostChain())
	supervisedButler(t, d)
	dir := supervisedStart(t, d, wi)
	pid := w114WaitParked(t, dir)
	exit := supervisedExit(t, dir, "model_hung", 30*time.Second)
	history, err := os.ReadFile(supervisedHistory(d, exit.Change.Session))
	if err != nil || len(history) == 0 {
		t.Fatalf("missing session evidence: %v", err)
	}
	waitUntil(t, 30*time.Second, "no candidate switch", func() bool { return len(supervisedEvents(t, dir, "set_model")) >= 2 })
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	if lifecycleProcLive(pid) {
		t.Fatalf("wedged process %d survived its verdict", pid)
	}
	s := supervisedDispatches(t, dir, "model_hung", "step.handed_off", "step.handed_off")
	a, b := s[0].Change, s[1].Change
	if a.Step != "fix" || b.Step != "fix" || a.Model != fixtureHostChain[0] || b.Model != fixtureHostChain[1] || a.Session == b.Session || exit.At.Sub(s[0].At) < 2*time.Second {
		t.Fatalf("expected one silence window then fresh candidate: %+v", s)
	}
}

func TestStepWedgeOperatorKillRecovers(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	wi := inst.newWI(t, "operator kills a wedged dispatch", w114Plan(), nil)
	d := newSessionDaemon(t, inst, optHostChain())
	dir := supervisedStart(t, d, wi)
	pid := w114WaitParked(t, dir)
	// Hold the open turn beyond the detection scenario's silence window.
	time.Sleep(3 * time.Second)
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	supervisedExit(t, dir, "exit_other", 60*time.Second)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	supervisedRetry(t, dir, "exit_other")
}
