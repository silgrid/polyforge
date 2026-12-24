package test

import (
	"testing"
	"time"
)

func TestDaemonRestart(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	wi := inst.newWI(t, "s08: daemon crash mid-run",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed", "ms": 3000},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	d := newSessionDaemon(t, inst)
	capDir := submitSessionPlan(t, d, wi)
	// Start the first step through the public tools. The ticket session owns
	// the hand-off, the next dispatch and recovery, with the normal wake window.
	deadline := time.Now().Add(30 * time.Second)
	d.pf(t, "run", "start", wi)
	d.pf(t, "agent", "start", "--role", "step", wi, "fix")
	spawns := recoverySpawns(t, capDir, 2, time.Until(deadline))
	t.Cleanup(func() { killOrphans(wi) })
	checkLiveRound(t, capDir, "review", 3)

	sessBefore := inst.sessionOf(t, wi)
	if sessBefore.Fingerprint == "" {
		t.Fatal("running work item carries no session")
	}

	survivorPID := int(spawns[1]["pid"].(float64))
	d.crash()
	waitUntil(t, 10*time.Second, "the step process did not survive the daemon crash", func() bool {
		pids := orphanPIDs(wi)
		for _, p := range pids {
			if p == survivorPID {
				return true
			}
		}
		return false
	})

	restartSameDaemon(t, d, "daemon2.log")
	waitUntil(t, 30*time.Second, "the crashed daemon's step process survived the restart", func() bool {
		for _, p := range orphanPIDs(wi) {
			if p == survivorPID {
				return false
			}
		}
		return true
	})

	spawns = recoverySpawns(t, capDir, 3, 60*time.Second)
	if pid3, _ := spawns[2]["pid"].(float64); int(pid3) == survivorPID {
		t.Fatalf("restart re-used the crashed pid %v", spawns[2]["pid"])
	}
	if sessAfter := inst.sessionOf(t, wi); sessAfter.Fingerprint != sessBefore.Fingerprint {
		t.Fatalf("daemon-restart recovery changed the session: %q -> %q",
			sessBefore.Fingerprint, sessAfter.Fingerprint)
	}

	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	if sess := inst.sessionOf(t, wi); sess.Fingerprint != "" {
		t.Fatalf("wrapped work item still names session %q", sess.Fingerprint)
	}
	checkRecoveryRounds(t, capDir, "review", "station_restart")
	// The crash survivor was reaped at restart; nothing leaks.
	waitUntil(t, 15*time.Second, "step processes leaked after the work item wrapped", func() bool {
		return len(orphanPIDs(wi)) == 0
	})
}
