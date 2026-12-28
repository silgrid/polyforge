package test

import (
	"testing"
	"time"
)

// s21Window is the shortened silence and stall bound; only real work, not UI records, may count as a sign of life.
// It must not fire on the short idle stretches of legitimate work, such as a fresh dispatch's first output: at 2 s a loaded
// machine exceeded it, and the stall rule cancelled a healthy dispatch.
const s21Window = 5 * time.Second

func TestProgressSemantics(t *testing.T) {
	t.Run("ui-noise", progressSilence)
	t.Run("streaming", progressStreaming)
}

func startProgressStep(t *testing.T, inst *v1Install, wi string) (*v1Daemon, time.Duration) {
	t.Helper()
	d := newSessionDaemon(t, inst, optSupervision(supBounds{
		silence: s21Window, stall: s21Window, tool: 30 * time.Second,
	}))
	t.Cleanup(func() { killOrphans(wi) })
	prepareSessionPlan(t, inst, wi)
	d.start()
	d.pf(t, "submit", wi)
	// The operator's dispatch counts towards the same observation window.
	deadline := time.Now().Add(15 * time.Second)
	d.pf(t, "run", "start", wi)
	d.pf(t, "agent", "start", "--role", "step", wi, "fix")
	return d, time.Until(deadline)
}

func progressSilence(t *testing.T) {
	inst := newV1Install(t)

	wiA := inst.newWI(t, "s21-A: UI noise never proves progress (rule 0)",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "silent": true, "noise": "ui", "noise_ms": 50},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	d, remaining := startProgressStep(t, inst, wiA)
	capA := lifecycleDir(d, wiA)
	waitUntil(t, remaining, "shape A: STEP-AGE never showed without LAST-WORK through the UI noise", func() bool {
		for _, j := range d.status(t).Jobs {
			if j.WorkItemID == wiA && j.StepAgeSec != nil && *j.StepAgeSec >= 1 && j.LastWorkAgoSec == nil {
				for _, rec := range fakeJournal(t, capA) {
					if rec["type"] == "ui_noise" && rec["kind"] == "ui" {
						return true
					}
				}
			}
		}
		return false
	})
	waitUntil(t, 30*time.Second, "UI noise never led to harness_silent", func() bool {
		for _, row := range lifecycleLedger(t, capA) {
			if row.Change.Kind == "step.ended" {
				if row.Change.Cause != "harness_silent" {
					t.Fatalf("UI noise verdict: %+v", row.Change)
				}
				return true
			}
		}
		return false
	})
	waitUntil(t, 120*time.Second, "retry did not complete", func() bool { return lifecycleState(t, capA).Status == "done" })
	spawns := lifecycleSpawns(t, capA)
	if len(spawns) != 3 || spawns[0]["model"] != spawns[1]["model"] {
		t.Fatal("expected one same-model retry")
	}
	inst.waitWIStatus(t, wiA, "done", 60*time.Second)
}

func progressStreaming(t *testing.T) {
	inst := newV1Install(t)
	wiB := inst.newWI(t, "s21-B: model deltas prove progress (alive stays alive)",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed",
				"open_turn": true, "noise": "progress", "noise_ms": 50, "ms": int((3*s21Window + time.Second) / time.Millisecond)},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	d, remaining := startProgressStep(t, inst, wiB)
	capB := lifecycleDir(d, wiB)

	waitUntil(t, remaining, "shape B: the progress stream never started", func() bool {
		for _, rec := range fakeJournal(t, capB) {
			if rec["type"] == "ui_noise" && rec["kind"] == "progress" {
				return true
			}
		}
		return false
	})
	observed := false
	deadline := time.Now().Add(3 * s21Window)
	for time.Now().Before(deadline) {
		for _, j := range d.status(t).Jobs {
			if j.WorkItemID == wiB && j.LastWorkAgoSec != nil {
				observed = true
				if float64(*j.LastWorkAgoSec) >= s21Window.Seconds() {
					t.Fatalf("shape B: LAST-WORK stale (%vs) while the model streams deltas", *j.LastWorkAgoSec)
				}
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	if !observed {
		t.Error("streaming model had no last-work observation")
	}
	for _, row := range lifecycleLedger(t, capB) {
		if row.Change.Kind == "step.ended" || row.Change.Kind == "step.overtime" {
			t.Fatalf("streaming model judged dead: %+v", row.Change)
		}
	}
	waitUntil(t, 120*time.Second, "streaming run did not finish", func() bool { return lifecycleState(t, capB).Status == "done" })
}
