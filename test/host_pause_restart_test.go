// carries: packages/execution/src/guard/slots.ts, packages/execution/src/butler/index.ts, apps/station/src/engine/status.ts

package test

import (
	"encoding/json"
	"path/filepath"
	"testing"
	"time"
)

func TestHostPauseCarriesARunningTicketAcrossARestart(t *testing.T) {
	inst := newV1Install(t)
	hold := t.TempDir()
	fix := holdAction("fix", hold)
	fix["run"] = append(fix["run"].([]string), "pf step run --heavy --label heavy -- true")
	wi := inst.newWI(t, "a host upgrade waits for the running step only",
		[]map[string]any{fix, {"do": "envelope", "id": "review", "outcome": "completed"}}, nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newSessionDaemon(t, inst)
	dir := submitSessionPlan(t, d, wi)
	waitHeld(t, hold, 60*time.Second)

	idle := func() bool {
		var reply struct{ Paused, Idle bool }
		if err := json.Unmarshal([]byte(d.pf(t, "--json", "pause", "--host")), &reply); err != nil || !reply.Paused {
			t.Fatalf("pause: %+v %v", reply, err)
		}
		return reply.Idle
	}
	if idle() {
		t.Fatal("the host is idle while a step runs")
	}
	releaseHold(t, hold)
	waitUntil(t, 60*time.Second, "the paused host to go idle once the step is over", idle)
	rows := butlerLoopEvidenceRows(t, dir)
	if len(rows) != 1 || rows[0].Label != "heavy" || rows[0].Exit != 0 {
		t.Fatalf("the heavy command of the running step: %+v", rows)
	}
	butlerLoopWantMoves(t, butlerLoopMoves(butlerLoopLedger(t, dir)), []string{"opened", "start:fix", "hand:fix"})

	d.stop()
	d2 := restartSameDaemon(t, d, "daemon2.log")
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	butlerLoopWantMoves(t, butlerLoopMoves(butlerLoopLedger(t, filepath.Join(d2.dataDir, "cells", "default", "capsules", wi))),
		[]string{"opened", "start:fix", "hand:fix", "next:review", "start:review", "hand:review", "done:"})
}
