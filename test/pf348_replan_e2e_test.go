package test

// pf348_replan_e2e_test.go: a running work item whose acceptance changed
// goes back to draft at the next step boundary — no further step runs,
// the session closes to draft, the capsule is rewound to the lane's first
// step and the branch kept — and a claim after that runs the lane from its
// first step. The kill -9 case: the station dies after the replan close is
// recorded and before the hub hears it; the restart still closes to draft.

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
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
	run := lifecycleState(t, capDir)
	if run.Step != "fix" || run.Session != "" || run.Status == "active" || run.Status == "done" {
		t.Fatalf("expected a stopped run rewound to fix: %+v", run)
	}
	entries := lifecycleLedger(t, capDir)
	if len(entries) == 0 {
		t.Fatal("missing replan ledger")
	}
	for _, row := range entries {
		if c := row.Change; c.Kind == "decision" && (c.Action == "next" || c.Action == "done") {
			t.Fatalf("accepted the obsolete fix: %+v", c)
		}
	}
	if last := entries[len(entries)-1].Change; last.Kind != "decision" || !strings.HasPrefix(last.Why, "replan: ") {
		t.Fatalf("missing durable replan reason: %+v", last)
	}
}

func TestRunningEditGoesBackToDraft(t *testing.T) {
	inst := newV1Install(t)
	dir := t.TempDir()
	wi := pf348RunningWI(t, inst, "pf348: an edit while running sends it back to draft", dir)
	t.Cleanup(func() { killOrphans(wi) })
	d := newSessionDaemon(t, inst)
	capDir := submitSessionPlan(t, d, wi)
	pf348EditAcceptance(t, inst, wi, dir)
	inst.waitWIStatus(t, wi, "draft", 120*time.Second)
	if n := len(lifecycleSpawns(t, capDir)); n != 1 {
		t.Fatalf("%d dispatches, want 1: the review must not run after the acceptance changed", n)
	}
	pf348AssertRewound(t, capDir)

	// the next claim runs the lane from its first step
	awaitOwner(t, inst, wi)
	d.pf(t, "submit", wi)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	var steps []string
	for _, line := range committedRows[map[string]any](t, filepath.Join(capDir, "logs", "fake-dispatches.jsonl")) {
		if s, _ := line["step_id"].(string); s != "" {
			steps = append(steps, s)
		}
	}
	if strings.Join(steps, ",") != "fix,fix,review" {
		t.Fatalf("dispatches %v, want fix,fix,review (the lane starts over at its first step)", steps)
	}
}

func TestKill9ReplanCloseConvergesToDraft(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	dir := t.TempDir()
	wi := pf348RunningWI(t, inst, "pf348: kill -9 between the replan and the hub", dir)
	t.Cleanup(func() { killOrphans(wi) })
	// Stop the actual close before the hub can commit it. No station failpoint is needed.
	target, err := url.Parse(inst.url)
	if err != nil {
		t.Fatal(err)
	}
	proxy := httputil.NewSingleHostReverseProxy(target)
	closing := make(chan string, 1)
	var restarted atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if restarted.Load() || r.Method != http.MethodPost || r.URL.Path != "/api/v1/work-items/"+wi+"/session-end" {
			proxy.ServeHTTP(w, r)
			return
		}
		var req struct{ Status string }
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode close: %v", err)
			return
		}
		select {
		case closing <- req.Status:
		case <-r.Context().Done():
		}
		<-r.Context().Done()
	}))
	t.Cleanup(server.Close)
	prepareSessionPlan(t, inst, wi)
	d := newSessionDaemon(t, inst, optServerURL(server.URL))
	d.start()
	d.pfAnyExit("submit", wi)
	pf348EditAcceptance(t, inst, wi, dir)
	select {
	case status := <-closing:
		if status != "draft" {
			t.Fatalf("closing to %s instead of draft after edit", status)
		}
	case <-time.After(120 * time.Second):
		t.Fatal("replan close did not reach the hub boundary")
	}
	d.crash()
	pf348AssertRewound(t, lifecycleDir(d, wi))
	if st := inst.wiStatus(t, wi); st != "running" {
		t.Fatalf("work item %s at the crash, want running (the close to draft not sent yet)", st)
	}
	restarted.Store(true)
	d2 := restartRunWriter(d)
	inst.waitWIStatus(t, wi, "draft", 120*time.Second)
	pf348AssertRewound(t, lifecycleDir(d2, wi))
	if n := len(lifecycleSpawns(t, lifecycleDir(d2, wi))); n != 1 {
		t.Fatalf("%d dispatches after the restart, want 1: nothing runs between the replan and the close", n)
	}

	// the next claim runs the lane from its first step
	awaitOwner(t, inst, wi)
	d2.pf(t, "submit", wi)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	var steps []string
	for _, line := range committedRows[map[string]any](t, filepath.Join(lifecycleDir(d2, wi), "logs", "fake-dispatches.jsonl")) {
		if s, _ := line["step_id"].(string); s != "" {
			steps = append(steps, s)
		}
	}
	if strings.Join(steps, ",") != "fix,fix,review" {
		t.Fatalf("dispatches %v, want fix,fix,review (the lane starts over at its first step)", steps)
	}
}
