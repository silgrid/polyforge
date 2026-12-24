package test

import (
	"testing"
	"time"
)

func TestHangRecovery(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	wi := inst.newWI(t, "s06: step process dies without delivering (the delayed envelope never lands)",
		[]map[string]any{
			// Ordinal 1: 4s of silence, then die before the envelope write.
			{"do": "envelope", "id": "fix", "outcome": "completed",
				"ms": 4000, "crash": "before"},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	d := newSessionDaemon(t, inst)
	t.Cleanup(func() { killOrphans(wi) })
	capDir := submitSessionPlan(t, d, wi)
	waitUntil(t, 30*time.Second, "the before-write crash was never journaled", func() bool {
		for _, rec := range fakeJournal(t, capDir) {
			if rec["type"] == "crash_before" && rec["step"] == "fix" && rec["spawn_n"] == float64(1) {
				return true
			}
		}
		return false
	})
	waitRecoveryExit(t, capDir)
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	checkRecoveryRounds(t, capDir, "fix", "exit_other")
	waitUntil(t, 15*time.Second, "step processes survived the episode", func() bool {
		return len(orphanPIDs(wi)) == 0
	})
}
