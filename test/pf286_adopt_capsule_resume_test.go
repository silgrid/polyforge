// carries: internal/polyforge/runtime/adopt.go, internal/polyforge/gitops/adoptstore.go
package test

// pf286 MIG-G1: an exported capsule chain continues as a new work item
// (`pf submit <new> --adopt-capsule <chain.bundle>`), proved on the
// in-process rig — the production runtime, observe, the real driver and
// the fake harness against a REAL aihub process.
//
// Rig A runs the exported work item through its first step (fix: a
// task-repo commit plus an uncommitted file) and parks on the second
// (review); the operator pause publishes the chain, the carrier and the
// WIP snapshot. The hub repo is bundled the way the v0.2 exporter does
// (`git bundle create --all`, its carrier shallow). Rig B — another data
// dir and workspace — stages the bundle for a new registration ticket,
// binds the ticket's lane and claims it:
//
//   - B's first dispatch is the interrupted review (spawn #3): fix is not
//     run again;
//   - the execution record names the new work item over the old progress;
//   - the task repo stands on the fix step's commit with the uncommitted
//     file back, and the new work item's hub repo carries the chain and
//     the carrier;
//   - the store is gone.

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/protocol"
	"github.com/silgrid/polyforge/internal/polyforge/aihubclient"
)

func TestPF286AdoptedCapsuleResumesAtTheInterruptedStep(t *testing.T) {
	inst, remote := newV1InstallTaskRepo(t)
	const authored = "left uncommitted by the fix step\n"
	old := inst.newWI(t, "pf286 MIG-G1: the exported work item",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed",
				"name": "demo-src", "origin": remote.url,
				"files": map[string]string{"repos/demo-src/wip_note.txt": authored}},
			{"do": "envelope", "id": "review", "park": true},
		}, nil)
	t.Cleanup(func() { killOrphans(old) })

	rigA := newInprocRig(t, inst)
	rigA.start(old)
	capA := rigCapsule(t, rigA, old)
	waitExecution(t, capA, 90*time.Second, "A never finished fix and entered review", func(x *executionView) bool {
		return x.Steps["fix"] != nil && x.Steps["fix"].Status == "done" &&
			x.Steps["review"] != nil && x.Steps["review"].Status == "in_progress"
	})
	waitUntil(t, 30*time.Second, "A's review never parked", func() bool {
		for _, rec := range fakeJournal(t, capA) {
			if rec["type"] == "park" && rec["step"] == "review" {
				return true
			}
		}
		return false
	})
	codeHead := strings.TrimSpace(gitRun(t, filepath.Join(capA, "repos", "demo-src"), "rev-parse", "HEAD"))
	if codeHead == remote.head {
		t.Fatalf("the fix step left no task-repo commit")
	}
	if err := rigA.rt.Stop(context.Background(), old, protocol.FinishPaused); err != nil {
		t.Fatalf("pause: %v", err)
	}
	bareOld := inst.bareRepo(old)
	if got := strings.TrimSpace(gitRun(t, bareOld, "rev-parse", "refs/pf-task/demo-src")); got != codeHead {
		t.Fatalf("the pause carried %s, want %s", got, codeHead)
	}
	gitRun(t, bareOld, "rev-parse", "--verify", "refs/pf-wip/demo-src")
	bundle := filepath.Join(t.TempDir(), "chain.bundle")
	gitRun(t, bareOld, "bundle", "create", bundle, "--all")
	oldHead := strings.TrimSpace(gitRun(t, bareOld, "rev-parse", "refs/heads/main"))

	// the new registration ticket (no lane) on the same project; spawn
	// ordinals continue the chain's journal: B's first dispatch is #3, and
	// it parks there so the scene stays still while the test looks
	wi := newRegistrationWI(t, inst, "pf286 MIG-G1: the adopting registration ticket", []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "park": true},
		{"do": "envelope", "id": "review", "park": true},
	})

	rigB := newInprocRig(t, inst)
	item, err := inst.client.GetWorkItem(wi)
	if err != nil {
		t.Fatal(err)
	}
	info, err := rigB.rt.StageAdopt(context.Background(), item, bundle)
	if err != nil {
		t.Fatalf("StageAdopt: %v", err)
	}
	if info.Lane != vehicleLane || info.Head != oldHead || info.CurrentStep != "review" ||
		strings.Join(info.StepsDone, ",") != "fix" || strings.Join(info.TaskRefs, ",") != "demo-src" || strings.Join(info.WipRefs, ",") != "demo-src" {
		t.Fatalf("the staged chain = %+v", info)
	}
	if _, err := inst.client.PatchWorkItem(wi, map[string]any{"bundle_name": info.Lane}); err != nil {
		t.Fatalf("bind the lane: %v", err)
	}
	rigB.start(wi)
	capB := rigCapsule(t, rigB, wi)

	waitUntil(t, 60*time.Second, "B never dispatched its first step", func() bool {
		return len(spawnJournal(t, capB)) >= 3
	})
	spawns := spawnJournal(t, capB)
	if len(spawns) != 3 || spawns[2]["step_id"] != "review" {
		t.Fatalf("B's spawn journal %v: want A's fix and review plus B's review re-dispatch (#3)", spawns)
	}
	waitUntil(t, 30*time.Second, "B's review never parked", func() bool {
		for _, rec := range fakeJournal(t, capB) {
			if n, _ := rec["spawn_n"].(float64); rec["type"] == "park" && rec["step"] == "review" && int(n) == 3 {
				return true
			}
		}
		return false
	})
	for _, rec := range fakeJournal(t, capB) {
		if p, _ := rec["path"].(string); rec["type"] == "envelope" && strings.HasPrefix(p, capB+string(filepath.Separator)) {
			t.Fatalf("B ran a step to its envelope (fix must not run again): %v", rec)
		}
	}
	x := readExecution(t, capB)
	if x.CurrentStep != "review" || x.Steps["fix"].Status != "done" || x.Steps["review"].Status != "in_progress" {
		t.Fatalf("B's execution state: %s (current %s)", execDigest(x), x.CurrentStep)
	}
	var ident struct {
		WorkItemID string `json:"work_item_id"`
		CapsuleID  string `json:"capsule_id"`
	}
	exRaw, _ := os.ReadFile(filepath.Join(capB, "runtime-state", "execution.json"))
	if json.Unmarshal(exRaw, &ident) != nil || ident.WorkItemID != wi || ident.CapsuleID != "cap_"+wi {
		t.Fatalf("the execution record names %+v, want %s", ident, wi)
	}

	repoB := filepath.Join(capB, "repos", "demo-src")
	if head := strings.TrimSpace(gitRun(t, repoB, "rev-parse", "HEAD")); head != codeHead {
		t.Fatalf("B's task repo stands on %s, want the fix step's commit %s", head, codeHead)
	}
	if b, err := os.ReadFile(filepath.Join(repoB, "wip_note.txt")); err != nil || string(b) != authored {
		t.Fatalf("the uncommitted file did not come back: %q %v", b, err)
	}
	bareNew := inst.bareRepo(wi)
	if exec.Command("git", "--git-dir", bareNew, "merge-base", "--is-ancestor", oldHead, "refs/heads/main").Run() != nil {
		t.Fatal("the new work item's hub chain does not continue the exported chain")
	}
	if got := strings.TrimSpace(gitRun(t, bareNew, "rev-parse", "refs/pf-task/demo-src")); got != codeHead {
		t.Fatalf("the new hub carrier = %s, want %s", got, codeHead)
	}
	if _, err := os.Stat(filepath.Join(rigB.dataDir, "adopt", wi+".git")); !os.IsNotExist(err) {
		t.Fatalf("the store must be gone once the hub holds the chain: %v", err)
	}
}

// rigCapsule answers the capsule dir of wi's job on the rig.
func rigCapsule(t *testing.T, rig *inprocRig, wi string) string {
	t.Helper()
	ji, ok := rig.rt.Info(wi)
	if !ok || ji.CapsuleDir == "" {
		t.Fatalf("the rig holds no job of %s", wi)
	}
	return ji.CapsuleDir
}

// newRegistrationWI files a registration ticket (no lane) on the e2e
// project — the ticket an exported capsule chain is adopted into — and
// scripts its agent with actions.
func newRegistrationWI(t *testing.T, inst *v1Install, goal string, actions []map[string]any) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project: v1Project, Goal: goal, Content: strPtr(v1AcceptanceContent),
	})
	if err != nil {
		t.Fatalf("create the registration ticket: %v", err)
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &created); err != nil || created.ID == "" {
		t.Fatalf("create answer %s: %v", raw, err)
	}
	inst.trackWI(created.ID)
	t.Cleanup(func() { killOrphans(created.ID) })
	inst.setPlan(t, created.ID, actions)
	return created.ID
}
