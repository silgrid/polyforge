package test

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestFinalOutcomeReplayedAfterDaemonCrash(t *testing.T) { // suite: kill9
	inst := newV1Install(t)
	wi := inst.newWI(t, "the terminal outcome replayed after a crash", envelopeVehicle(), nil)
	t.Cleanup(func() { killOrphans(wi) })
	d := newSessionDaemon(t, inst)
	dir := submitSessionPlan(t, d, wi)
	waitUntil(t, 90*time.Second, "guard did not finish", func() bool {
		return lifecycleState(t, dir).Status == "done"
	})
	inst.waitWIStatus(t, wi, "done", 60*time.Second)
	read := func(file string) []byte {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(dir, file))
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	before := lifecycleState(t, dir)
	state, ledger := read("run.json"), read("ledger.jsonl")
	if before.WI != wi || before.Seq == 0 || before.Status != "done" {
		t.Fatalf("invalid terminal run: %+v", before)
	}
	lifecycleHandoffs(t, dir)
	if n := len(lifecycleSpawns(t, dir)); n != 2 {
		t.Fatalf("spawn journal has %d entries, want 2 (one pass)", n)
	}
	d.crash()
	d2 := restartSameDaemon(t, d, "daemon2.log")
	time.Sleep(5 * time.Second) // allow a duplicate dispatch to surface
	if st := inst.wiStatus(t, wi); st != "done" {
		t.Fatalf("the restarted daemon disturbed the terminal WI: %q", st)
	}
	if n := len(lifecycleSpawns(t, dir)); n != 2 {
		t.Fatalf("the restart re-ran work: spawn journal %d entries, want 2", n)
	}
	if after := lifecycleState(t, lifecycleDir(d2, wi)); after != before || !bytes.Equal(state, read("run.json")) {
		t.Fatalf("the terminal outcome moved: %+v -> %+v", before, after)
	}
	if !bytes.Equal(ledger, read("ledger.jsonl")) {
		t.Fatal("recovery changed the terminal ledger")
	}
	if st := d2.status(t); len(st.Jobs) != 0 {
		t.Fatalf("the restarted daemon holds jobs: %+v", st.Jobs)
	}
	if sess := inst.sessionOf(t, wi); sess.Fingerprint != "" {
		t.Fatalf("wrapped work item still names session %q", sess.Fingerprint)
	}
}
