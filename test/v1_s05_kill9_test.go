package test

import (
	"syscall"
	"testing"
	"time"
)

func TestAgentKill9(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	wi := inst.newWI(t, "s05: agent killed mid-run",
		[]map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed", "ms": 2500},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "review", "outcome": "completed"},
		}, nil)
	d := newSessionDaemon(t, inst)
	dir := submitSessionPlan(t, d, wi)
	spawn := recoverySpawns(t, dir, 1, 30*time.Second)[0]
	sessBefore := inst.sessionOf(t, wi)
	if sessBefore.Fingerprint == "" {
		t.Fatal("running work item carries no session")
	}

	pid := int(spawn["pid"].(float64))
	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatalf("kill -9 %d: %v", pid, err)
	}
	waitRecoveryExit(t, dir)
	if sessAfter := inst.sessionOf(t, wi); sessAfter.Fingerprint != sessBefore.Fingerprint {
		t.Fatalf("same-machine recovery changed the session: %q -> %q",
			sessBefore.Fingerprint, sessAfter.Fingerprint)
	}
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	checkRecoveryRounds(t, dir, "fix", "exit_other")
	if !inst.bareHasPath(t, wi, "ledger.jsonl") {
		t.Fatal("sealed chain misses the dispatch ledger")
	}
	if item, err := inst.client.GetWorkItem(wi); err != nil || item.Status != "done" {
		t.Fatalf("final state: %+v %v", item, err)
	}
	if sess := inst.sessionOf(t, wi); sess.Fingerprint != "" {
		t.Fatalf("wrapped work item still names session %q", sess.Fingerprint)
	}
}
