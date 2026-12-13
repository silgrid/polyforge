package test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestBlockedResumeKeepsUncommittedTaskWork: the code
// step commits its work but leaves more UNCOMMITTED in the task repo (an
// edit of a tracked file and an untracked test file — the pi#102 shape
// that lost an e2e test three times). The next step crash-loops into the
// bounded-fail verdict (blocked). The blocked close snapshots the
// uncommitted work to refs/pf-wip/demo-src on the hub; `pf answer`
// re-claims a fresh capsule, restores the committed head from
// refs/pf-task/demo-src and checks the WIP tree out on top of it: the
// work is back in the working tree, uncommitted, HEAD unchanged.
func TestBlockedResumeKeepsUncommittedTaskWork(t *testing.T) {
	inst, remote := newV1InstallTaskRepo(t)
	const authored = "package demo // authored by the fix step, never committed\n"
	wi := crashReviewWI(t, inst, "wip: uncommitted task work survives blocked -> resume", authored)
	t.Cleanup(func() { killOrphans(wi) })

	d := newSessionDaemon(t, inst)
	capA := submitSessionPlan(t, d, wi)
	inst.waitWIStatus(t, wi, "parked", 180*time.Second)

	repoA := filepath.Join(capA, "repos", "demo-src")
	codeHead := strings.TrimSpace(gitRun(t, repoA, "rev-parse", "HEAD"))
	if codeHead == remote.head {
		t.Fatalf("the fix step left no commit (head %s)", codeHead)
	}
	if st := gitRun(t, repoA, "status", "--porcelain"); !strings.Contains(st, "e2e_wip_test.go") || !strings.Contains(st, "work.txt") {
		t.Fatalf("setup: the dead session's task repo is not dirty: %q", st)
	}
	checkRecoveryRefs(t, inst, wi, codeHead)
	round := recoveryRunAt(capA).Round
	reclaimReview(t, d, wi, capA)
	repoB := filepath.Join(capA, "repos", "demo-src")
	deadline := time.Now().Add(90 * time.Second)
	waitUntil(t, time.Until(deadline), "the re-claimed capsule never restored the task repo's uncommitted work", func() bool {
		b, err := os.ReadFile(filepath.Join(repoB, "e2e_wip_test.go"))
		return err == nil && string(b) == authored
	})
	waitReclaimedReview(t, capA, round, time.Until(deadline))
	if head := strings.TrimSpace(gitRun(t, repoB, "rev-parse", "HEAD")); head != codeHead {
		t.Fatalf("re-claimed HEAD = %s, want the code head %s", head, codeHead)
	}
	if b, err := os.ReadFile(filepath.Join(repoB, "work.txt")); err != nil || string(b) != "edited after the commit\n" {
		t.Fatalf("the uncommitted edit of work.txt is missing: %q, %v", b, err)
	}
	if staged := strings.TrimSpace(gitRun(t, repoB, "diff", "--cached", "--name-only")); staged != "" {
		t.Fatalf("the restore staged %q (the work must come back uncommitted)", staged)
	}
	if st := gitRun(t, repoB, "status", "--porcelain"); !strings.Contains(st, "?? e2e_wip_test.go") || !strings.Contains(st, "M work.txt") {
		t.Fatalf("re-claimed status %q, want the uncommitted edit and the untracked file", st)
	}
	if recoveryEventCount(t, d, wi, "task_wip_not_applied") != 0 {
		t.Fatal("a matching WIP raised task_wip_not_applied")
	}
}
