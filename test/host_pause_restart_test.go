// carries: packages/execution/src/guard/slots.ts, packages/workflow/src/engine/slots.ts, packages/execution/src/butler/index.ts, packages/workflow/src/engine/butler.ts, packages/execution/src/station/recover.ts, apps/station/src/engine/status.ts

package test

import (
	"encoding/json"
	"testing"
	"time"
)

func TestHostUpdateInterruptsAStepAndTheTicketGoesOn(t *testing.T) {
	inst := newV1Install(t)
	hold := t.TempDir()
	wi := inst.newWI(t, "a host update interrupts the running step, and the ticket goes on after it",
		[]map[string]any{holdAction("fix", hold), {"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"}}, nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newSessionDaemon(t, inst)
	dir := submitSessionPlan(t, d, wi)
	waitHeld(t, hold, 60*time.Second)

	var reply struct {
		Paused, Idle bool
		BusyCells    []string
	}
	if err := json.Unmarshal([]byte(d.pf(t, "--json", "pause", "--host")), &reply); err != nil || !reply.Paused || !reply.Idle || len(reply.BusyCells) != 0 {
		t.Fatalf("a running step keeps the paused host busy: %+v %v", reply, err)
	}
	butlerLoopWantMoves(t, butlerLoopMoves(butlerLoopLedger(t, dir)), []string{"opened", "start:fix"})

	d.stop()
	if pids := orphanPIDs(wi); len(pids) > 0 {
		t.Fatalf("the interrupted step still runs: %v", pids)
	}
	restartSameDaemon(t, d, "daemon2.log")
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	checkRecoveryRounds(t, dir, "fix", "station_restart")
	butlerLoopWantMoves(t, butlerLoopMoves(butlerLoopLedger(t, dir)), []string{"opened", "start:fix", "ended:station_restart",
		"start:fix", "hand:fix", "next:review", "start:review", "hand:review", "done:"})
}
