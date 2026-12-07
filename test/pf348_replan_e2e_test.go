package test

// pf348_replan_e2e_test.go: a running work item whose acceptance changed
// goes back to draft at the next step boundary — no further step runs,
// the session closes to draft, the capsule is rewound to the lane's first
// step and the branch kept — and a claim after that runs the lane from its
// first step. The kill -9 case: the station dies after the replan close is
// recorded and before the hub hears it; the restart still closes to draft.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// pf348RunningWI files a work item whose fix step waits for go before it
// hands off, so the test can edit the ticket while the step runs.
func pf348RunningWI(t *testing.T, inst *v1Install, goal, dir string) string {
	t.Helper()
	started, release := filepath.Join(dir, "started"), filepath.Join(dir, "go")
	return inst.newWI(t, goal, []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed", "run": []string{
			"touch " + started + "; while [ ! -f " + release + " ]; do sleep 0.1; done",
		}},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
}

// pf348EditAcceptance waits for the fix step to start, changes the work
// item's acceptance at the hub and lets the step hand off.
func pf348EditAcceptance(t *testing.T, inst *v1Install, wi, dir string) {
	t.Helper()
	waitUntil(t, 60*time.Second, "the fix step to start", func() bool {
		_, err := os.Stat(filepath.Join(dir, "started"))
		return err == nil
	})
	content := strings.Replace(v1AcceptanceContent, "## Acceptance\n\n", "## Acceptance\n\n- AC0 the scenario also logs its start — carried by build\n", 1)
	if err := inst.client.Do("PATCH", "/api/v1/work-items/"+wi, map[string]any{"content": content}, nil); err != nil {
		t.Fatalf("edit the acceptance of %s: %v", wi, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "go"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
}

func pf348AssertRewound(t *testing.T, capDir string) {
	t.Helper()
	x := readExecution(t, capDir)
	if x.WorkflowStatus != "blocked" || !strings.HasPrefix(x.BlockedReason, "replan: ") || x.CurrentStep != "fix" {
		t.Fatalf("execution = status %q reason %q step %q, want blocked for a replan at the first step", x.WorkflowStatus, x.BlockedReason, x.CurrentStep)
	}
	if st := x.Steps["fix"]; st != nil && st.Status == "done" {
		t.Fatalf("the first step stayed done after the replan rewind: %+v", st)
	}
}

func TestPF348RunningEditGoesBackToDraft(t *testing.T) {
	inst := newV1Install(t)
	dir := t.TempDir()
	wi := pf348RunningWI(t, inst, "pf348: an edit while running sends it back to draft", dir)
	t.Cleanup(func() { killOrphans(wi) })
	d := newV1Daemon(t, inst)
	d.start()
	d.pf(t, "submit", wi)
	pf348EditAcceptance(t, inst, wi, dir)
	inst.waitWIStatus(t, wi, "draft", 120*time.Second)
	if n := len(spawnJournal(t, d.capsuleDir(wi))); n != 1 {
		t.Fatalf("%d dispatches, want 1: the review must not run after the acceptance changed", n)
	}
	pf348AssertRewound(t, d.capsuleDir(wi))

	// the next claim runs the lane from its first step
	d.pf(t, "submit", wi)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	var steps []string
	for _, line := range spawnJournal(t, d.capsuleDir(wi)) {
		if s, _ := line["step_id"].(string); s != "" {
			steps = append(steps, s)
		}
	}
	if strings.Join(steps, ",") != "fix,fix,review" {
		t.Fatalf("dispatches %v, want fix,fix,review (the lane starts over at its first step)", steps)
	}
}

func TestPF348Kill9ReplanCloseConvergesToDraft(t *testing.T) {
	inst := newV1Install(t)
	dir := t.TempDir()
	wi := pf348RunningWI(t, inst, "pf348: kill -9 between the replan and the hub", dir)
	t.Cleanup(func() { killOrphans(wi) })
	d := armed(newV1Daemon(t, inst), "seal.committing")
	d.start()
	d.pfAnyExit("submit", wi)
	pf348EditAcceptance(t, inst, wi, dir)
	d.waitCrashed(120 * time.Second)
	if st := inst.wiStatus(t, wi); st != "running" {
		t.Fatalf("work item %s at the crash, want running (the close to draft not sent yet)", st)
	}
	d2 := d.restarted()
	d2.start()
	inst.waitWIStatus(t, wi, "draft", 120*time.Second)
	pf348AssertRewound(t, d2.capsuleDir(wi))
	if n := len(spawnJournal(t, d2.capsuleDir(wi))); n != 1 {
		t.Fatalf("%d dispatches after the restart, want 1: nothing runs between the replan and the close", n)
	}
}
