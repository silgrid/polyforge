package gitops

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// shallowCarrierStore builds the shape an exported v0.2 hub repo has: a
// bare repo whose carrier ref was pushed shallow — the boundary commit
// is present, its parent is not, and the repo's shallow file names it.
// It answers the store and the carrier and WIP commits.
func shallowCarrierStore(t *testing.T) (store, carrier, wip string) {
	t.Helper()
	base := t.TempDir()
	task := filepath.Join(base, "task")
	mustRun(t, "git", "init", "-q", "-b", "main", task)
	mustRun(t, "git", "-C", task, "commit", "-q", "--allow-empty", "-m", "upstream 1")
	mustRun(t, "git", "-C", task, "commit", "-q", "--allow-empty", "-m", "upstream 2")
	boundary := strings.TrimSpace(mustRun(t, "git", "-C", task, "rev-parse", "HEAD"))
	if err := os.WriteFile(filepath.Join(task, "work.txt"), []byte("task work\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustRun(t, "git", "-C", task, "add", "work.txt")
	mustRun(t, "git", "-C", task, "commit", "-q", "-m", "task work")
	carrier = strings.TrimSpace(mustRun(t, "git", "-C", task, "rev-parse", "HEAD"))
	if err := os.WriteFile(filepath.Join(task, "wip.txt"), []byte("uncommitted\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustRun(t, "git", "-C", task, "add", "wip.txt")
	mustRun(t, "git", "-C", task, "commit", "-q", "-m", "wip snapshot")
	wip = strings.TrimSpace(mustRun(t, "git", "-C", task, "rev-parse", "HEAD"))

	// the shallow push the carrier lane makes, from a temporary repo that
	// borrows the task repo's objects
	tmp := filepath.Join(base, "tmp.git")
	mustRun(t, "git", "init", "-q", "--bare", tmp)
	if err := os.WriteFile(filepath.Join(tmp, "shallow"), []byte(boundary+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tmp, "objects", "info", "alternates"), []byte(filepath.Join(task, ".git", "objects")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	store = filepath.Join(base, "store.git")
	mkBare(t, store, false)
	// one ref per push, as the carrier and WIP lanes push
	mustRun(t, "git", "--git-dir="+tmp, "push", "-q", store, carrier+":refs/pf-task/demo")
	mustRun(t, "git", "--git-dir="+tmp, "push", "-q", store, wip+":refs/pf-wip/demo")
	if _, err := os.Stat(filepath.Join(store, "shallow")); err != nil {
		t.Fatalf("setup: the store must be shallow: %v", err)
	}
	return store, carrier, wip
}

// PushStoreRefs lands the adopt store's carrier refs — shallow ones
// included — in the work item's hub repo under the same names; a second
// push of the same refs is a no-op, and a ref the hub holds elsewhere is
// refused, never overwritten.
func TestPushStoreRefsLandsShallowCarriersWithoutForce(t *testing.T) {
	setIdentity(t)
	o, barePath := testOpts(t, "wi_store_refs")
	mkBare(t, barePath, false)
	store, carrier, wip := shallowCarrierStore(t)

	refs := []string{"refs/pf-task/demo", "refs/pf-wip/demo"}
	if err := PushStoreRefs(context.Background(), o, store, refs); err != nil {
		t.Fatalf("PushStoreRefs: %v", err)
	}
	for ref, want := range map[string]string{"refs/pf-task/demo": carrier, "refs/pf-wip/demo": wip} {
		if got := strings.TrimSpace(mustRun(t, "git", "--git-dir="+barePath, "rev-parse", ref)); got != want {
			t.Fatalf("hub %s = %s, want %s", ref, got, want)
		}
	}
	// a crash before the store was removed: the next claim pushes again
	if err := PushStoreRefs(context.Background(), o, store, refs); err != nil {
		t.Fatalf("the repeated push of the same refs must be a no-op: %v", err)
	}
	// the hub's carrier moved on (a later publish): the store's older
	// value is refused, the hub keeps its own
	mustRun(t, "git", "--git-dir="+barePath, "update-ref", "refs/pf-task/demo", wip)
	if err := PushStoreRefs(context.Background(), o, store, refs[:1]); err == nil {
		t.Fatal("a store ref behind the hub's must be refused (no force)")
	}
	if got := strings.TrimSpace(mustRun(t, "git", "--git-dir="+barePath, "rev-parse", "refs/pf-task/demo")); got != wip {
		t.Fatalf("the refused push moved the hub's carrier to %s", got)
	}
	if err := PushStoreRefs(context.Background(), o, store, nil); err != nil {
		t.Fatalf("no refs is nothing to push: %v", err)
	}
}
