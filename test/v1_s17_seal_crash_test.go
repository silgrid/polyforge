package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// The hand-off endpoint stops its caller before returning. Freeze only the
// harness, leaving its tool free to write the hand-off, then kill the harness
// in the interval between persistence and completion of teardown.
func TestSealCrashResume(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	hold := t.TempDir()
	fix := holdAction("fix", hold)
	fix["run"] = []string{fix["run"].([]string)[0] + `; printf 'fix completed.' | pf step handoff --status done --body -`}
	wi := inst.newWI(t, "crash after handoff, collected exactly once", []map[string]any{fix, {"id": "review"}}, nil)
	d := newSessionDaemon(t, inst)
	t.Cleanup(func() { killOrphans(wi) })
	dir := submitSessionPlan(t, d, wi)
	deadline := time.Now().Add(30 * time.Second)
	waitHeld(t, hold, time.Until(deadline))
	pid := recoveryPID(t, dir, wi)
	if err := syscall.Kill(pid, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	releaseHold(t, hold)
	waitUntil(t, time.Until(deadline), "fix handoff not persisted before crash", func() bool {
		b, err := os.ReadFile(filepath.Join(dir, "handoffs.jsonl"))
		var h struct {
			Step, Status string
			Round        int
		}
		return err == nil && json.Unmarshal(b, &h) == nil && h.Step == "fix" && h.Status == "done" && h.Round == 1
	})
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, 30*time.Second, "handoff not accepted after crash", func() bool {
		return recoveryRunAt(dir).Seq >= 3
	})
	waitUntil(t, 90*time.Second, "run not sealed", func() bool { return recoveryRunAt(dir).Status == "done" })
	checkRecoveryHandoffs(t, d, wi, dir)
	inst.waitWIStatus(t, wi, "done", 60*time.Second)
	if n := len(recoveryBirths(t, dir)); n != 2 {
		t.Fatalf("got %d step processes, want two", n)
	}
	waitUntil(t, 15*time.Second, "processes survived the episode", func() bool {
		return len(orphanPIDs(wi)) == 0
	})
}
