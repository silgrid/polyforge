package test

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The first process has a transcript to resume. The retry must die at
// birth, before it reads a prompt, not merely report a failed hand-off.
func TestRecoveryBudgetBoundedFail(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	wi := inst.newWI(t, "every retry fails at birth", nil, nil)
	writePlanExtra(t, inst, wi, nil, nil, map[string]any{
		"fail_spawn_resume": true, "fail_spawn_fresh": true, "session_turn": true,
		"by_step": map[string][]map[string]any{"fix": {{"id": "fix", "ms": 2500}, {"id": "fix"}}, "review": {{"id": "review"}}},
	})
	d := newSessionDaemon(t, inst)
	d.start()
	t.Cleanup(func() { killOrphans(wi) })
	d.pf(t, "submit", wi)
	dir := filepath.Join(v1CellStateDir(d.dataDir), "capsules", wi)
	waitUntil(t, 30*time.Second, "original dispatch", func() bool { return len(recoveryBirths(t, dir)) >= 1 })
	pid := recoveryPID(t, dir, wi)
	waitUntil(t, 30*time.Second, "first spawn transcript", func() bool {
		path, _ := recoveryBirths(t, dir)[0]["session"].(string)
		st, err := os.Stat(path)
		for _, e := range fakeJournal(t, dir) {
			if e["type"] == "prompt" {
				return err == nil && st.Size() > 0 && recoveryRunAt(dir).Session != ""
			}
		}
		return false
	})
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatalf("kill -9 %d: %v", pid, err)
	}
	deadline := time.Now().Add(120 * time.Second)
	waitUntil(t, time.Until(deadline), "resume never launched", func() bool {
		return len(recoveryBirths(t, dir)) >= 2
	})
	retry := recoveryBirths(t, dir)[1]
	retryPID, _ := retry["pid"].(float64)
	if retry["type"] != "spawn_fail" || retry["mode"] != "must_fail_at_spawn" || retry["wi"] != wi || retryPID <= 1 || retryPID == float64(pid) {
		t.Fatalf("expected a new process to die at birth: type=%v mode=%v pid=%v", retry["type"], retry["mode"], retry["pid"])
	}
	t.Logf("resume birth: round=%v resumed=%v mode=%v", retry["spawn_n"], retry["resume"], retry["mode"])
	inst.waitWIStatus(t, wi, "parked", time.Until(deadline))
	item, err := inst.client.GetWorkItem(wi)
	if err != nil {
		t.Fatalf("get work item: %v", err)
	}
	if item.WaitingOn == nil || *item.WaitingOn != "owner" {
		t.Fatalf("blocked work item waiting_on = %v, want owner", item.WaitingOn)
	}
	if item.ClosedAt != nil {
		t.Fatalf("blocked work item must not be closed, got closed_at %q", *item.ClosedAt)
	}
	if sess := inst.sessionOf(t, wi); sess.Fingerprint != "" {
		t.Fatalf("blocked work item still names session %q", sess.Fingerprint)
	}
	refuseClaim(t, inst, wi, "NOT_CLAIMABLE")
	waitUntil(t, 30*time.Second, "bounded-failed job never left live set", func() bool {
		for _, j := range d.status(t).Jobs {
			if j.WorkItemID == wi {
				return false
			}
		}
		return true
	})
	births := recoveryBirths(t, dir)
	if len(births) != 2 {
		t.Fatalf("got %d births, want original and failed resume", len(births))
	}
	for i, kind := range []string{"spawn", "spawn_fail"} {
		b := births[i]
		if b["type"] != kind || b["resume"] != (i == 1) || b["spawn_n"] != float64(i+1) || b["handle"] != births[0]["handle"] {
			t.Fatalf("unexpected birth %d: %v resume=%v round=%v", i, b["type"], b["resume"], b["spawn_n"])
		}
	}
	for _, row := range fakeJournal(t, dir) {
		if row["type"] == "prompt" && row["spawn_n"] == retry["spawn_n"] {
			t.Fatal("retry read a prompt before failing")
		}
	}
	r := recoveryRunAt(dir)
	if r.Status != "needs_owner" || r.Step != "fix" || r.Awaiting != "owner" || r.Session != "" {
		t.Fatalf("expected interrupted fix parked for owner, got %+v", r)
	}
	events := d.watch(t, wi).Events
	want := []string{"run.opened", "step.started", "step.ended", "step.started", "step.ended", "decision"}
	if len(events) != len(want) {
		t.Fatalf("got %d events, want %v", len(events), want)
	}
	var model string
	for i, e := range events {
		var c struct{ Step, Session, Cause, Model, Action, Why string }
		eventBody(t, e, &c)
		if e.Kind != want[i] || e.Seq != int64(i+1) {
			t.Fatalf("event %d: %s, want %s", i, e.Kind, want[i])
		}
		switch e.Kind {
		case "step.started":
			if i == 1 {
				model = c.Model
			}
			if c.Step != "fix" || c.Model != model || c.Session != births[0]["handle"] {
				t.Fatalf("not the same fix session: %+v", c)
			}
		case "step.ended":
			if c.Session != births[0]["handle"] || c.Cause != "exit_other" {
				t.Fatalf("failed attempt %d: %+v", i/2, c)
			}
		case "decision":
			if c.Action != "park" || !strings.Contains(c.Why, "after one resume") {
				t.Fatalf("expected bounded failure reason: %+v", c)
			}
		}
	}
}
