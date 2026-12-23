package test

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func wiRawWithEvents(t *testing.T, inst *v1Install, wi string) string {
	t.Helper()
	var out json.RawMessage
	if err := inst.client.Do("GET", "/api/v1/work-items/"+wi+"?include=events", nil, &out); err != nil {
		t.Fatalf("get work item %s with events: %v", wi, err)
	}
	return string(out)
}

// A missing capsule must not strand the other ticket on this station.
func TestRestartCapsuleMissingBlocksThenResumeFromCheckpoint(t *testing.T) {
	inst, remote := newV1InstallTaskRepo(t)
	wi := inst.newWI(t, "restart: capsule missing -> blocked -> resume", []map[string]any{
		recoveryFix(""), {"id": "review", "ms": 120000}, {"id": "review"},
	}, nil)
	other := inst.newWI(t, "restart: bystander recovers normally", nil, nil)
	writePlanExtra(t, inst, other, nil, nil, map[string]any{"session_turn": true, "by_step": map[string][]map[string]any{
		"fix": {{"id": "fix", "ms": 120000}, {"id": "fix"}}, "review": {{"id": "review"}},
	}})
	t.Cleanup(func() { killOrphans(wi); killOrphans(other) })
	d := newSessionDaemon(t, inst)
	// The first submission flushes the startup wake, which starts the other ready ticket too: a second submit would race it.
	capA := submitSessionPlan(t, d, wi)
	waitRecoveryStep(t, capA, "review", 90*time.Second)
	waitRecoveryStep(t, filepath.Join(filepath.Dir(capA), other), "fix", 90*time.Second)
	repo := filepath.Join(capA, "repos", "demo-src")
	codeHead := strings.TrimSpace(gitRun(t, repo, "rev-parse", "HEAD"))
	if codeHead == remote.head {
		t.Fatalf("the fix step left no commit in the task repo (head %s)", codeHead)
	}
	waitUntil(t, 60*time.Second, "the carrier ref refs/pf-task/demo-src never reached the hub", func() bool {
		return strings.TrimSpace(gitRun(t, inst.bareRepo(wi), "for-each-ref", "--format=%(objectname)", "refs/pf-task/demo-src")) == codeHead
	})
	waitUntil(t, 60*time.Second, "hub never recorded fix done and review running", func() bool { return reviewCheckpoint(t, inst, wi) })
	preMax := recoveryRunAt(capA).Round
	if preMax != 3 || len(recoveryBirths(t, capA)) != 2 {
		t.Fatalf("want fix and review before loss at round 3; got round %d", preMax)
	}
	d.crash()
	if err := os.RemoveAll(capA); err != nil {
		t.Fatal(err)
	}
	d2 := restartRecovery(t, d)
	inst.waitWIStatus(t, wi, "parked", 60*time.Second)
	raw := wiRawWithEvents(t, inst, wi)
	if !strings.Contains(raw, "capsule missing") || !strings.Contains(raw, capA) {
		t.Fatalf("blocked reason does not name missing capsule %s: %s", capA, raw)
	}
	if st := watchSoft(d2, wi); st != nil && st.Job != nil {
		t.Fatalf("blocked work item still held locally: %+v", st.Job)
	}
	waitUntil(t, 20*time.Second, "crashed daemon's step survived", func() bool { return len(orphanPIDs(wi)) == 0 })
	if recoveryEventCount(t, d2, wi, "capsule_missing") == 0 {
		t.Fatal("missing capsule_missing event")
	}
	inst.waitWIStatus(t, other, "done", 180*time.Second)
	if out := d2.pf(t, "answer", wi, "--text", "continue"); !strings.Contains(out, "message") {
		t.Fatalf("answer: %q", out)
	}
	waitUntil(t, 90*time.Second, "task repo never restored", func() bool { st, err := os.Stat(filepath.Join(repo, ".git")); return err == nil && st.IsDir() })
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	if head := strings.TrimSpace(gitRun(t, repo, "rev-parse", "HEAD")); head != codeHead {
		t.Fatalf("task repo not restored from refs/pf-task: HEAD %s, want %s", head, codeHead)
	}
	if b, err := os.ReadFile(filepath.Join(repo, "work.txt")); err != nil || !strings.Contains(string(b), wi) {
		t.Fatalf("work.txt missing after resume: %q, %v", b, err)
	}
	resumed := 0
	for _, e := range fakeJournal(t, capA) {
		if e["type"] != "by_step" || e["spawn_n"].(float64) <= float64(preMax) {
			continue
		}
		resumed++
		if e["step"] != "review" {
			t.Fatalf("completed step re-run after resume: %v", e["step"])
		}
	}
	if resumed == 0 {
		t.Fatalf("nothing dispatched after round %d", preMax)
	}
	snap := d2.watch(t, wi)
	if snap.Execution.Steps["fix"].Status != "next" || snap.Execution.Steps["review"].Status != "accept" {
		t.Fatalf("incomplete steps: %+v", snap.Execution.Steps)
	}
}

// Recovery may not silently repin a missing lane. The owner must be able
// to rematerialize the exact original snapshot, not a newer factory lane.
func TestRestartSnapshotMissingBlocksThenResumeRematerializes(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "restart: snapshot missing -> blocked -> resume", []map[string]any{
		{"id": "fix", "ms": 120000}, {"id": "fix"}, {"id": "review"},
	}, nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newSessionDaemon(t, inst)
	dir := submitSessionPlan(t, d, wi)
	waitRecoveryStep(t, dir, "fix", 90*time.Second)
	marker := filepath.Join(dir, "lane", "LANE.md")
	before, err := os.ReadFile(marker)
	pin := recoveryRunAt(dir).Lane.Pin
	if err != nil || len(before) == 0 || len(pin) == 0 {
		t.Fatalf("missing claim-time lane or pin: %v", err)
	}
	d.crash()
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	d2 := restartRecovery(t, d)
	inst.waitWIStatus(t, wi, "parked", 60*time.Second)
	if raw := wiRawWithEvents(t, inst, wi); !strings.Contains(raw, "LANE.md") {
		t.Fatalf("blocked reason does not name missing snapshot: %s", raw)
	}
	if out := d2.pf(t, "answer", wi, "--text", "continue"); !strings.Contains(out, "message") {
		t.Fatalf("answer: %q", out)
	}
	inst.waitWIStatus(t, wi, "done", 180*time.Second)
	if b, err := os.ReadFile(marker); err != nil || !bytes.Equal(b, before) || !bytes.Equal(recoveryRunAt(dir).Lane.Pin, pin) {
		t.Fatalf("reclaim did not rematerialize the pinned lane: %v", err)
	}
}
