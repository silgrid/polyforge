// carries: packages/pf-engine/src/driver/prompt/contractblock.ts, packages/pf-engine/src/driver/loop/start.ts
// carries: packages/pf-engine/src/runtime/scene/materialize.ts

package test

// pf286_unknown_lane_key_park_test.go (polyforge#286 dev.30 PARKKEY): a
// work item a newer pf claimed carries a lane snapshot with a key this pf
// does not know; after the host goes back to this pf (a rollback) its
// station restart must park it blocked, kind contract, naming the key —
// not fail its relaunch on the strict load and spend the recovery ladder.
// The newer pf is played by a key written into the capsule's snapshot
// while the station is down (the recovery commits it to the chain, as the
// newer pf's claim had). A `pf resume` re-claims it: the chain's snapshot
// is kept, and the work item parks again, nothing dispatched.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestPF286UnknownLaneKeySnapshotParksContract$' -count=1

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPF286UnknownLaneKeySnapshotParksContract(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "parkkey: a newer pf's lane key", []map[string]any{
		{"do": "envelope", "id": "fix", "park": true},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}, nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newV1Daemon(t, inst)
	d.start()
	d.pf(t, "submit", wi)
	waitStepStatus(t, d, wi, "fix", "in_progress", 90*time.Second)
	waitSpawnCount(t, d, wi, 1, 30*time.Second)
	time.Sleep(time.Second)
	d.crash()

	capDir := d.capsuleDir(wi)
	lane := filepath.Join(capDir, "workflows", vehicleLane, "workflow.yaml")
	raw, err := os.ReadFile(lane)
	if err != nil {
		t.Fatal(err)
	}
	newer := strings.Replace(string(raw), "  - id: fix\n", "  - id: fix\n    newer_key: x\n", 1)
	if newer == string(raw) {
		t.Fatalf("the snapshot has no fix step to give a key:\n%s", raw)
	}
	if err := os.Chmod(lane, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(lane, []byte(newer), 0o644); err != nil {
		t.Fatal(err)
	}

	d2 := d.restarted()
	d2.start()
	inst.waitWIStatus(t, wi, "parked", 120*time.Second)
	reason := blockedReasonOf(t, capDir)
	for _, want := range []string{"contract: ", "steps[0](fix).newer_key", "WFC-111", "upgrade pf", "cancel the work item"} {
		if !strings.Contains(reason, want) {
			t.Fatalf("the park's reason does not name %q: %s", want, reason)
		}
	}
	snap := d2.watch(t, wi)
	if b := snap.Execution.Blocked; b == nil || b.Kind != "contract" || b.Reason != reason {
		t.Fatalf("watch shows %+v, want kind contract with the reason", b)
	}
	waitUntil(t, 30*time.Second, "the hub note never carried the park's reason", func() bool {
		return strings.Count(wiRawWithEvents(t, inst, wi), "steps[0](fix).newer_key") >= 1
	})
	if got := spawnJournal(t, capDir); len(got) != 1 {
		t.Fatalf("spawn journal has %d dispatches, want only the first fix (nothing re-dispatched): %+v", len(got), got)
	}
	if !strings.Contains(inst.bareFileAtMain(t, wi, "workflows/"+vehicleLane+"/workflow.yaml"), "newer_key: x") {
		t.Fatal("the chain does not carry the newer snapshot the recovery committed")
	}

	// the owner's resume re-claims: the chain's snapshot is kept and parks again
	notes := strings.Count(wiRawWithEvents(t, inst, wi), "steps[0](fix).newer_key")
	d2.pfAnyExit("answer", wi, "--text", "continue")
	waitUntil(t, 120*time.Second, "the resumed work item never parked again", func() bool {
		return inst.wiStatus(t, wi) == "parked" && strings.Count(wiRawWithEvents(t, inst, wi), "steps[0](fix).newer_key") > notes
	})
	capDir2 := d2.capsuleDir(wi)
	if got, _ := os.ReadFile(filepath.Join(capDir2, "workflows", vehicleLane, "workflow.yaml")); string(got) != newer {
		t.Fatalf("the re-claim replaced the kept snapshot:\n%s", got)
	}
	if got := spawnJournal(t, capDir2); len(got) != 1 {
		t.Fatalf("the re-claim dispatched: the spawn journal has %d entries: %+v", len(got), got)
	}
}

// blockedReasonOf reads execution.json's blocked_reason from the capsule.
func blockedReasonOf(t *testing.T, capDir string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(capDir, "runtime-state", "execution.json"))
	if err != nil {
		t.Fatal(err)
	}
	var ex struct {
		WorkflowStatus string `json:"workflow_status"`
		BlockedReason  string `json:"blocked_reason"`
	}
	if err := json.Unmarshal(raw, &ex); err != nil {
		t.Fatalf("execution.json: %v (%s)", err, raw)
	}
	if ex.WorkflowStatus != "blocked" {
		t.Fatalf("execution.json says %q, want blocked: %s", ex.WorkflowStatus, raw)
	}
	return ex.BlockedReason
}
