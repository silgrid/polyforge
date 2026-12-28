package test

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The kill comes while the next step runs, so no close point ever snapshots the uncommitted work, and the local capsule is lost
// too. The push at the fix step's end already carried it to refs/pf-wip, so a fresh claim has it back, still uncommitted.
func TestStepEndWIPSurvivesKill9(t *testing.T) { // suite: kill9
	inst, remote := newV1InstallTaskRepo(t)
	const authored = "package demo // left uncommitted by the fix step\n"
	review := map[string]any{"id": "review", "ms": 120000}
	wi := inst.newWI(t, "v5: step-end WIP survives kill -9",
		[]map[string]any{
			recoveryFix(authored),
			// The next step stays in flight, before and after the re-claim.
			review, review, review,
		}, nil)
	t.Cleanup(func() { killOrphans(wi) })

	d := newSessionDaemon(t, inst)
	capA := submitSessionPlan(t, d, wi)

	// The re-claim resumes from the hub's capsule chain, so that must already record the review step.
	waitUntil(t, 120*time.Second, "the hub's capsule chain never recorded the review step running", func() bool {
		return reviewCheckpoint(t, inst, wi) && len(recoveryBirths(t, capA)) == 2
	})
	repoA := filepath.Join(capA, "repos", "demo-src")
	codeHead := strings.TrimSpace(gitRun(t, repoA, "rev-parse", "HEAD"))
	if codeHead == remote.head {
		t.Fatalf("the fix step left no commit (head %s)", codeHead)
	}
	if st := gitRun(t, repoA, "status", "--porcelain"); !strings.Contains(st, "e2e_wip_test.go") || !strings.Contains(st, "work.txt") {
		t.Fatalf("setup: the task repo is not dirty: %q", st)
	}

	checkRecoveryRefs(t, inst, wi, codeHead)
	if err := d.cmd.Process.Signal(syscall.SIGKILL); err != nil {
		t.Fatalf("kill -9 the daemon: %v", err)
	}
	<-d.exit
	d.cmd = nil
	killOrphans(wi)
	if err := os.RemoveAll(capA); err != nil {
		t.Fatal(err)
	}

	d2 := restartRecovery(t, d)
	inst.waitWIStatus(t, wi, "parked", 90*time.Second)
	if out := d2.pf(t, "answer", wi, "--text", "continue"); !strings.Contains(out, "message") {
		t.Fatalf("answer: %q", out)
	}
	repoB := filepath.Join(capA, "repos", "demo-src")
	waitUntil(t, 90*time.Second, "the re-claimed capsule never restored the fix step's uncommitted work", func() bool {
		b, err := os.ReadFile(filepath.Join(repoB, "e2e_wip_test.go"))
		return err == nil && string(b) == authored
	})
	if head := strings.TrimSpace(gitRun(t, repoB, "rev-parse", "HEAD")); head != codeHead {
		t.Fatalf("re-claimed HEAD = %s, want the code head %s", head, codeHead)
	}
	if b, err := os.ReadFile(filepath.Join(repoB, "work.txt")); err != nil || string(b) != "edited after the commit\n" {
		t.Fatalf("the uncommitted edit of work.txt is missing: %q, %v", b, err)
	}
	if staged := strings.TrimSpace(gitRun(t, repoB, "diff", "--cached", "--name-only")); staged != "" {
		t.Fatalf("staged WIP: %s", staged)
	}
	if st := gitRun(t, repoB, "status", "--porcelain"); !strings.Contains(st, "?? e2e_wip_test.go") || !strings.Contains(st, "M work.txt") {
		t.Fatalf("re-claimed status %q, want the uncommitted edit and the untracked file", st)
	}
}
