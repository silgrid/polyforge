// carries: packages/pf-engine/src/driver/state/supervision.ts, packages/pf-engine/src/driver/loop/supervision.ts

package test

// pf471_model_wait_test.go: the model wait on processes only — one AIHub
// and one station whose step chain is two fixture models. Both die with a
// model-class error: the step does not block, it waits the first rung
// (5 minutes) and says so in a model_wait event. The station is killed
// -9 inside the wait and started again: the successor serves the same
// wait (the same end, the same count — never a fresh or shorter one) and
// dispatches nothing before it ends; the owner's pause and cancel end it.

import (
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestPF471ModelWaitSurvivesKill9(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	w33Yaml(t, ws, w33StepYaml("pi:mw-a, pi:mw-b"))
	rig := w33RigAt(t, inst, ws)
	d := rig.daemon(t, "--model-error-grace", "2s")
	wi := w113NewWI(t, inst, "e2e", "pf471: no usable model waits", []map[string]any{
		{"do": "envelope", "id": "fix", "crash": "before", "crash_stderr": w079ProviderErr}, // a → b
		{"do": "envelope", "id": "fix", "crash": "before", "crash_stderr": w079ProviderErr}, // b: none left
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	})
	t.Cleanup(func() { killOrphans(wi) })
	d.pfWant(inst, -1, "submit", wi)
	capDir := w079Capsule(t, inst, ws, wi)
	w113WaitCapsule(t, capDir, 90*time.Second)

	begun := w33WaitEvent(t, rig.data, wi, "model_wait", 180*time.Second)
	until, _ := begun["until"].(string)
	at, err := time.Parse(time.RFC3339Nano, until)
	if err != nil {
		t.Fatalf("model_wait carries no next time: %v", begun)
	}
	if left := time.Until(at); left < 4*time.Minute || left > 5*time.Minute+time.Second {
		t.Fatalf("the first wait ends in %v, want the 5-minute rung (%v)", left, begun)
	}
	if begun["candidate"] != "pi:mw-b" || begun["retry_candidate"] != "pi:mw-a" || begun["count"] != float64(1) ||
		!strings.Contains(begun["reason"].(string), "exit") {
		t.Fatalf("model_wait body %v: want the dead model, the list head it retries, the count and the reason", begun)
	}
	x := readExecution(t, capDir)
	sup := x.Steps["fix"].Supervision
	if x.WorkflowStatus != "running" || sup["model_waits"] != float64(1) || sup["model_wait_until"] != until {
		t.Fatalf("execution.json: workflow %q supervision %v, want running with the wait recorded", x.WorkflowStatus, sup)
	}
	if st := inst.wiStatus(t, wi); st == "parked" {
		t.Fatalf("the work item parked (%s): a model wait keeps it running", st)
	}

	d.crash()
	for _, pid := range orphanPIDs(wi) {
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}
	d2 := rig.daemon(t, "--model-error-grace", "2s")
	defer d2.stop()
	waitUntil(t, 120*time.Second, "the restarted station never resumed the model wait", func() bool {
		for _, e := range w33EventsOf(t, rig.data, wi, "model_wait") {
			if e.body["resumed"] == true {
				return true
			}
		}
		return false
	})
	evs := w33EventsOf(t, rig.data, wi, "model_wait")
	if len(evs) != 2 {
		t.Fatalf("model_wait events %v, want the begun wait and its resumption only", evs)
	}
	resumed := evs[1].body
	if resumed["until"] != until || resumed["count"] != float64(1) {
		t.Fatalf("the restart changed the wait: %v, want until %s count 1", resumed, until)
	}
	if w, _ := resumed["wait_ms"].(float64); time.Duration(w)*time.Millisecond > time.Until(at)+time.Second {
		t.Fatalf("the successor waits %vms, longer than what is left of the wait (%v)", w, time.Until(at))
	}
	x = readExecution(t, capDir)
	if sup := x.Steps["fix"].Supervision; x.WorkflowStatus != "running" || sup["model_waits"] != float64(1) || sup["model_wait_until"] != until {
		t.Fatalf("execution.json after the restart: workflow %q supervision %v", x.WorkflowStatus, sup)
	}
	if got := w33Models(t, capDir); len(got) != 2 {
		t.Fatalf("dispatches %v: nothing runs before the wait ends", got)
	}

	pf471PauseAndCancel(t, d2, inst, wi)
}

// pf471PauseAndCancel ends a work item waiting for a model the owner's
// way: a running work item is paused before it is cancelled.
func pf471PauseAndCancel(t *testing.T, d *w113Daemon, inst *v1Install, wi string) {
	t.Helper()
	d.pfWant(inst, 0, "pause", wi)
	inst.waitWIStatus(t, wi, "paused", 60*time.Second)
	d.pfWant(inst, 0, "cancel", wi)
	inst.waitWIStatus(t, wi, "canceled", 60*time.Second)
}
