// carries: .polyforge/release.sh, test/w121_release_gh_repo_repro_test.go

package test

// w121_release_gh_repo_repro_test.go: a bug repro.
//
// Reported failure: with RELEASE_GH_REPO unset, .polyforge/release.sh
// silently falls back to the public mirror silgrid/polyforge, so a release
// aimed at the internal repo publishes/verifies against the wrong repo — the
// v2.20.10 tag was pushed to the internal repo but `gh release create`
// defaulted to the public one. The root fix is fail-loud: an unset
// RELEASE_GH_REPO refuses before any work and names the internal example.
// The projection follows: the internal example line must stay under the
// public projection's REWRITE rules, which map it to silgrid/polyforge. The
// owner's ruling replaced the original "an OVERRIDE row must
// exist" requirement with that projection assertion: the existing REWRITE row
// already produced the identical mapping, while an OVERRIDE row would only
// have exempted the file from REWRITE and the identifier invariant.
//
// The fail-loud half is red on the defective tree (the script silently picks
// the public repo and pushes the tag); the projection subtest also fails there
// because release.sh has no internal example for REWRITE to map yet.
//
// replaced fail-loud with the internal default: an unset
// RELEASE_GH_REPO now means silgrid/polyforge (the projection maps the
// default to silgrid/polyforge on the public side), and the tag/release split
// that burned v2.20.10 is refused by comparing GH_REPO with REMOTE's GitHub URL
// (test/w372_release_lane_test.go). The fail-loud cost a release attempt of its
// own. This file keeps the half that still
// holds: an unset RELEASE_GH_REPO never reaches the public repo.

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const (
	// w121InternalRepo is the internal release channel the fail-loud refusal
	// must name as the correct example.
	w121InternalRepo = "silgrid/polyforge"
	// w121PublicRepo is the public mirror the defective default silently used.
	w121PublicRepo = "silgrid/polyforge"
)

// w121RunWithoutGHRepo runs release.sh with RELEASE_GH_REPO absent from the
// environment (the defect's precondition), keeping every other fake-env knob
// the release-script tests set.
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

// TestReleaseGHRepoFailLoud pins what is left of the fail-loud half after
// with RELEASE_GH_REPO unset, neither release mode nor --verify
// may touch the public mirror; both use the internal release repo.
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
