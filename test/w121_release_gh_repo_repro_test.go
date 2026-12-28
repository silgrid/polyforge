// carries: .polyforge/release.sh, test/w121_release_gh_repo_repro_test.go

package test

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const (
	w121InternalRepo = "silgrid/polyforge"
	w121PublicRepo   = "silgrid/polyforge"
)

func w121RunWithoutGHRepo(t *testing.T, w *relWorld, extra []string, args ...string) (string, error) {
	t.Helper()
	env := w.env(extra...)
	kept := make([]string, 0, len(env))
	for _, kv := range env {
		if strings.HasPrefix(kv, "RELEASE_GH_REPO=") {
			continue
		}
		kept = append(kept, kv)
	}
	argv := append([]string{w.script}, args...)
	pinned := len(args) == 0 || (args[0] != "--verify" && args[0] != "--help" && args[0] != "-h")
	if pinned {
		argv = append(argv, "--pins", w.relPins(relGit(t, w.work, "rev-parse", "HEAD"), nil))
	}
	c := exec.Command("sh", argv...)
	c.Dir = w.work
	c.Env = kept
	out, err := c.CombinedOutput()
	return string(out), err
}

// Without RELEASE_GH_REPO both modes use the default repository.
func TestReleaseGHRepoFailLoud(t *testing.T) {
	repos := func(w *relWorld) []string {
		b, _ := os.ReadFile(filepath.Join(w.fakeRel, "repos.log"))
		return strings.Fields(string(b))
	}
	t.Run("release mode uses the internal repo when unset", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.2.0"}, nil)
		out, err := w121RunWithoutGHRepo(t, w, nil) // the helper pins HEAD itself
		if err != nil {
			t.Fatalf("release with RELEASE_GH_REPO unset must use the internal default: %v\n%s", err, out)
		}
		got := repos(w)
		if len(got) == 0 {
			t.Fatalf("no gh call recorded a repository:\n%s", out)
		}
		for _, r := range got {
			if r != w121InternalRepo {
				t.Fatalf("a gh call targeted %q, want only %s (never %s): %v", r, w121InternalRepo, w121PublicRepo, got)
			}
		}
	})

	t.Run("verify mode uses the internal repo when unset", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.2.0"}, nil)
		if out, err := w.runPinned(nil); err != nil {
			t.Fatalf("release: %v\n%s", err, out)
		}
		_ = os.Remove(filepath.Join(w.fakeRel, "repos.log"))
		out, err := w121RunWithoutGHRepo(t, w, nil, "--verify", "v1.2.1")
		if err != nil {
			t.Fatalf("--verify with RELEASE_GH_REPO unset must audit the internal repo: %v\n%s", err, out)
		}
		for _, r := range repos(w) {
			if r != w121InternalRepo {
				t.Fatalf("--verify targeted %q, want only %s: %v", r, w121InternalRepo, repos(w))
			}
		}
	})
}
