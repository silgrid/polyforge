package test

// carries: packages/workitem/src/jobs/sessionclaim.ts, packages/pf-station/src/jobs/routes.ts, apps/pf/src/verbs/exec/verbs_daemon.ts, apps/pf/src/verbs/step/verbs_step.ts

// pf358_session_claim_e2e_test.go — a session claim end to end: a real
// aihub and a real station. `pf submit --session` moves a draft to ready
// and claims it for the session (running, the current step "session", no
// capsule, no lane run); `pf step note --wi` records a run note through
// the session's claim; pause and resume keep the session; `pf wrap` goes
// through wrapping to done and marks the note. A kill -9 between wrapping
// and done converges on done at the next start. A draft with no workflow is
// claimed the same way, its workflow field then reading "session".

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

func sessionClaimWI(t *testing.T, inst *v1Install, goal string, bundle *string) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project: v1Project, Goal: goal, Content: strPtr(v1AcceptanceContent), BundleName: bundle,
	})
	if err != nil {
		t.Fatalf("create work item: %v", err)
	}
	var item struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &item); err != nil {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	inst.trackWI(item.ID)
	return item.ID
}

// currentStepOf reads the work item's current_step attrs key at the hub.
func currentStepOf(t *testing.T, inst *v1Install, wi string) map[string]any {
	t.Helper()
	var item struct {
		Attrs map[string]any `json:"attrs"`
	}
	if err := inst.client.Do("GET", "/api/v1/work-items/"+wi, nil, &item); err != nil {
		t.Fatalf("get %s: %v", wi, err)
	}
	cs, _ := item.Attrs["current_step"].(map[string]any)
	return cs
}

func TestSessionClaimToWrap(t *testing.T) {
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	d.start()
	wi := sessionClaimWI(t, inst, "pf358: a session works it by hand", strPtr(vehicleLane))
	if out := d.pf(t, "submit", wi, "--session"); !strings.Contains(out, "claimed") || !strings.Contains(out, "no lane runs it") {
		t.Fatalf("submit --session answer: %q", out)
	}
	if st := inst.wiStatus(t, wi); st != "running" {
		t.Fatalf("after the session claim the work item is %s, want running", st)
	}
	waitDeadline(t, 10*time.Second, func() string { return "the current step was never marked session" },
		func() bool {
			cs := currentStepOf(t, inst, wi)
			return cs != nil && cs["step"] == "session" && cs["machine"] == d.machineID
		})
	if _, err := os.Stat(d.capsuleDir(wi)); !os.IsNotExist(err) {
		t.Fatalf("a session claim made a capsule (%v): no lane runs it", err)
	}

	if out := d.pf(t, "step", "note", "--wi", wi, "--kind", "decision", "--title", "kept the old flag", "the new one breaks the CLI"); !strings.Contains(out, "noted ") {
		t.Fatalf("step note --wi answer: %q", out)
	}
	// a body that is no JSON is refused in the standard shape
	if code, body := w53Do(d.sock, "POST", "/jobs/"+wi+"/answer", "{not json", ""); code != 400 || !strings.Contains(body, `"code":"DAEMON-400","detail":"`) {
		t.Fatalf("an undecodable answer: HTTP %d %s, want 400 with a code and a detail", code, body)
	}
	d.pf(t, "pause", wi)
	if st := inst.wiStatus(t, wi); st != "paused" {
		t.Fatalf("after pause: %s", st)
	}
	inst.pfExit(t, 1, d.sock, "wrap", wi)
	if out := d.pf(t, "answer", wi, "--text", "continue"); !strings.Contains(out, "session claim holds it running again") {
		t.Fatalf("resume answer: %q", out)
	}
	if out := d.pf(t, "wrap", wi); !strings.Contains(out, "wrapped") {
		t.Fatalf("wrap answer: %q", out)
	}
	if st := inst.wiStatus(t, wi); st != "done" {
		t.Fatalf("after wrap: %s, want done", st)
	}
	notes := runNotesOf(t, inst, wi)
	if len(notes) != 1 || notes[0].Step != "session" || notes[0].MachineID != d.machineID || notes[0].State != "handled" {
		t.Fatalf("the session's note = %+v, want one, step session, marked handled by the wrap", notes)
	}

	// a draft with no workflow is claimed the same way, its workflow then reading "session"
	wi = sessionClaimWI(t, inst, "the main session works it", nil)
	var item struct {
		Status string  `json:"status"`
		Bundle *string `json:"bundle_name"`
	}
	read := func() {
		t.Helper()
		if err := inst.client.Do("GET", "/api/v1/work-items/"+wi, nil, &item); err != nil {
			t.Fatalf("get %s: %v", wi, err)
		}
	}
	if read(); item.Status != "draft" || item.Bundle != nil {
		t.Fatalf("filed as %+v, want a draft with no workflow", item)
	}
	d.pf(t, "submit", wi, "--session")
	if read(); item.Status != "running" || item.Bundle == nil || *item.Bundle != "session" {
		t.Fatalf("after the session claim: %+v, want running on the workflow name session", item)
	}
	if _, err := os.Stat(d.capsuleDir(wi)); !os.IsNotExist(err) {
		t.Fatalf("a session claim made a capsule (%v): no lane runs it", err)
	}
	d.pf(t, "wrap", wi)
	if st := inst.wiStatus(t, wi); st != "done" {
		t.Fatalf("after wrap: %s, want done", st)
	}
}

func TestSessionClaimWithoutWorkflow(t *testing.T) {
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	d.start()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project: v1Project, Goal: "the main session works it", Content: strPtr(v1AcceptanceContent),
	})
	if err != nil {
		t.Fatalf("create work item: %v", err)
	}
	var item struct {
		ID     string  `json:"id"`
		Status string  `json:"status"`
		Bundle *string `json:"bundle_name"`
	}
	if err := json.Unmarshal(raw, &item); err != nil {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	wi := item.ID
	inst.trackWI(wi)
	if item.Status != "draft" || item.Bundle != nil {
		t.Fatalf("filed as %s, want a draft with no workflow", raw)
	}
	d.pf(t, "submit", wi, "--session")
	if err := inst.client.Do("GET", "/api/v1/work-items/"+wi, nil, &item); err != nil {
		t.Fatalf("get %s: %v", wi, err)
	}
	if item.Status != "running" || item.Bundle == nil || *item.Bundle != "session" {
		t.Fatalf("after the session claim: %+v, want running on the workflow name session", item)
	}
	if _, err := os.Stat(d.capsuleDir(wi)); !os.IsNotExist(err) {
		t.Fatalf("a session claim made a capsule (%v): no lane runs it", err)
	}
	d.pf(t, "wrap", wi)
	if st := inst.wiStatus(t, wi); st != "done" {
		t.Fatalf("after wrap: %s, want done", st)
	}
}

func TestSessionClaimKill9BetweenWrappingAndDone(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	d := armed(newV1Daemon(t, inst), "session.wrapping")
	d.start()
	wi := sessionClaimWI(t, inst, "pf358: kill -9 after wrapping", strPtr(vehicleLane))
	d.pf(t, "submit", wi, "--session")
	d.pfAnyExit("wrap", wi)
	d.waitCrashed(60 * time.Second)
	if st := inst.wiStatus(t, wi); st != "wrapping" {
		t.Fatalf("work item %s at the crash, want wrapping", st)
	}
	d2 := d.restarted()
	d2.start()
	inst.waitWIStatus(t, wi, "done", 60*time.Second)
}
