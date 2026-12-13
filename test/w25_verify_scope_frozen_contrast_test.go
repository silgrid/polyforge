// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts, .polyforge/verify-scope.conf

package test

import (
	"fmt"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// w25ioWorktree adds a detached throwaway worktree at sha and answers its
// dir; t.Cleanup removes it. Every run of a test on this machine registers
// its worktree in the one .git/worktrees of the clone the tree lives in,
// shared by every worktree of that clone (parallel lanes, their gates), so
// the worktree's name — the entry's name there — is unique to this call
// (pid + random): with one fixed name, a run's entry reused the name another
// run had just removed, and that run's prune — which had judged the old
// entry stale — deleted the live one ("not a git repository:
// .git/worktrees/wt", "Could not write new index file"). The cleanup
// removes this entry only; it never prunes the shared registry.
func w25ioWorktree(t *testing.T, root, sha string) string {
	t.Helper()
	name := fmt.Sprintf("w25-%d-%016x", os.Getpid(), rand.Uint64())
	dir := filepath.Join(t.TempDir(), name)
	if out, err := exec.Command("git", "-C", root, "worktree", "add", "--detach", dir, sha).CombinedOutput(); err != nil {
		t.Fatalf("git worktree add %s: %v\n%s", sha, err, out)
	}
	raw, err := exec.Command("git", "-C", dir, "rev-parse", "--absolute-git-dir").Output()
	admin := strings.TrimSpace(string(raw))
	t.Cleanup(func() {
		_, _ = exec.Command("git", "-C", root, "worktree", "remove", "--force", dir).CombinedOutput()
		// a remove that failed leaves the entry: drop it by name, it is ours
		if filepath.Base(admin) == name && filepath.Base(filepath.Dir(admin)) == "worktrees" {
			_ = os.RemoveAll(admin)
		}
	})
	if err != nil || filepath.Base(admin) != name {
		t.Fatalf("the worktree %s must have its own entry .git/worktrees/%s, rev-parse answered %q (%v)", dir, name, admin, err)
	}
	return dir
}

// w25ioCommit stages everything in a worktree w25ioWorktree made, commits and
// answers the new HEAD.
func w25ioCommit(t *testing.T, dir, msg string) string {
	t.Helper()
	w25e2eGit(t, dir, "add", "-A")
	w25e2eGit(t, dir, "commit", "-q", "-m", msg)
	return w25e2eGit(t, dir, "rev-parse", "HEAD")
}

// TestFrozenContrastOnRealRanges replays the last ten merge ranges in
// throwaway worktrees and requires byte-identical stdout.
// w111Conf reads the worktree conf's go_harness, exclude= and
// scoped_command= lines (file order; a malformed scoped_command line is
// dropped — its fail-closed divergence reds the contrast unmodelled).
func w111Conf(t *testing.T, dir string) (harness string, excludes []string, scoped []struct{ glob, cmd string }, release []struct {
	globs []string
	cmd   string
}) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, ".polyforge", "verify-scope.conf"))
	if err != nil {
		t.Fatalf("the worktree conf must be readable: %v", err)
	}
	for _, raw := range strings.Split(string(raw), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if v, ok := strings.CutPrefix(line, "go_harness="); ok && harness == "" {
			harness = v
		} else if v, ok := strings.CutPrefix(line, "exclude="); ok {
			excludes = append(excludes, v)
		} else if v, ok := strings.CutPrefix(line, "scoped_command="); ok {
			glob, cmd, ok := strings.Cut(v, "|")
			if ok && glob != "" && cmd != "" {
				scoped = append(scoped, struct{ glob, cmd string }{glob, cmd})
			}
		} else if v, ok := strings.CutPrefix(line, "release_check="); ok {
			parts := strings.SplitN(v, "|", 3)
			if len(parts) == 3 && parts[0] != "" && parts[1] != "" && parts[2] != "" {
				release = append(release, struct {
					globs []string
					cmd   string
				}{strings.Split(parts[1], ","), parts[2]})
			}
		}
	}
	return harness, excludes, scoped, release
}
