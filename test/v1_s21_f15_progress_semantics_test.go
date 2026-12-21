package test

import (
	"testing"
	"time"
)

// v1_s21: the F15 progress-semantics regression, v2 supervisor edition (v2-converge 2.3 "real
// output": only work-class harness signals count as life). The pilot's
// double-blind wedge was a turn stuck on an in-flight model call
// while an extension's UI chatter kept streaming records — under the old
// "any record refreshes the heartbeat" rule the stream looked forever
// fresh. Two shapes on the driver's step processes, whose stdout reaches
// the supervisor through the harness translator:
//
//   - shape A: a step process emitting ONLY extension_ui_request records
//     (UI noise — never work) is silence: rule 0 judges it harness_silent
//     within the silence window although records keep flowing, the ops
//     status shows a step age with NO last-work age meanwhile, and the
//     driver's same-model retry then completes the step;
//   - shape B (legal slow work): an open turn whose model keeps
//     streaming deltas stays alive past many silence windows — LAST-WORK
//     stays fresh, no verdict fires.
//
// s21Window is that shrunk silence and stall bound. Besides firing where
// the scenario wants a verdict, it must NOT fire on the legitimate work in
// between: the driver's step-end → next step-start path (a few ms idle, a
// handful of fsynced writes) and a fresh dispatch's first output (~0.4s
// idle). At 2s a loaded gate exceeded it once: the stall rule judged the
// driver stalled between dispatch 1's verdict and dispatch 2's start, the
// recovery relaunch cancelled dispatch 2 and the plan's next ordinal
// completed the workflow. Every wait below is expressed in windows of it.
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
	// Charge operator dispatch to the same observation window as the live session.
	deadline := time.Now().Add(15 * time.Second)
	d.pf(t, "run", "start", wi)
	d.pf(t, "agent", "start", "--role", "step", wi, "fix")
	return d, time.Until(deadline)
}

func progressSilence(t *testing.T) {
	inst := newV1Install(t)

	wiA := inst.newWI(t, "s21-A: UI noise never proves progress (rule 0)",
		[]map[string]any{
			// Ordinal 1: the zero-work harness streaming UI chatter.
			{"do": "envelope", "id": "fix", "silent": true, "noise": "ui", "noise_ms": 50},
			// Ordinal 2: the same-model retry completes the step.
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	d, remaining := startProgressStep(t, inst, wiA)
	capA := lifecycleDir(d, wiA)
	// While the chattering dispatch is alive its step age grows and its
	// last-work age stays absent: the owner face tells "records flowing"
	// from "work happening".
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
	// Three silence windows of streaming: LAST-WORK stays fresh, nothing
	// fires.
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
