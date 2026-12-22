package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// A done hand-off from another round cannot settle the live step.
func TestLedgerSpawnFence(t *testing.T) {
	inst := newV1Install(t)
	hold := t.TempDir()
	wi := inst.newWI(t, "s10: the ledger spawn fence",
		[]map[string]any{holdAction("fix", hold), {"do": "envelope", "id": "review", "outcome": "completed"}}, nil)
	d := newSessionDaemon(t, inst)
	capDir := submitSessionPlan(t, d, wi)
	waitHeld(t, hold, 30*time.Second)
	checkLiveRound(t, capDir, "fix", 1)
	live := recoveryRows(t, capDir, "run.json")[0]

	// Keep the session identical: only the round distinguishes the stale hand-off.
	file := filepath.Join(capDir, "handoffs.jsonl")
	forged, err := json.Marshal(map[string]any{
		"step": "fix", "session": live.Session, "round": 999, "status": "done", "body": "stale",
		"header": map[string]string{}, "heads": map[string]string{}, "at": time.Now().UTC(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, append(forged, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1500 * time.Millisecond)
	checkLiveRound(t, capDir, "fix", 1)

	releaseHold(t, hold)
	waitUntil(t, 120*time.Second, "workflow did not complete", func() bool {
		return recoveryRows(t, capDir, "run.json")[0].Status == "done"
	})
	inst.waitWIStatus(t, wi, "done", 60*time.Second)

	rows := recoveryRows(t, capDir, "handoffs.jsonl")
	ledger := recoveryRows(t, capDir, "ledger.jsonl")
	if len(rows) != 3 || rows[0].Round != 999 || len(ledger) != 8 || ledger[6].Action != "accept" || ledger[7].Action != "done" {
		t.Fatalf("unexpected handoffs or ledger: %+v %+v", rows, ledger)
	}
	for i, step := range []string{"fix", "review"} {
		h := rows[i+1]
		start, end := ledger[3*i+1], ledger[3*i+2]
		if start.Kind != "step.started" || start.Step != step || end.Kind != "step.handed_off" || end.Session != start.Session ||
			h.Session != start.Session || h.Step != step || h.Round != 2*i+1 || h.Status != "done" || h.Body != step+" completed." {
			t.Fatalf("unexpected settlement for %s: %+v %+v %+v", step, start, end, h)
		}
	}
	if sess := inst.sessionOf(t, wi); sess.Fingerprint != "" {
		t.Fatalf("wrapped work item still names session %q", sess.Fingerprint)
	}
}
