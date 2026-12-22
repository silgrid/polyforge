// carries: packages/execution/src/tools/plan.ts, packages/execution/src/tools/scope.ts, .polyforge/verify-scope.conf

package test

import (
	"os"
	"os/exec"
	"path/filepath"

	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

// w25e2eRoot answers the repository root (this package's cwd is test/).
func w25e2eRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	return root
}

func w25e2eGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	return w25e2eGitEnv(t, dir, nil, args...)
}

// w25e2eGitEnv is w25e2eGit with extra environment entries appended last
// (the child sees the last duplicate key).
func w25e2eGitEnv(t *testing.T, dir string, extra []string, args ...string) string {
	t.Helper()
	c := exec.Command("git", args...)
	c.Dir = dir
	c.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=w25e2e", "GIT_AUTHOR_EMAIL=w25e2e@e",
		"GIT_COMMITTER_NAME=w25e2e", "GIT_COMMITTER_EMAIL=w25e2e@e")
	c.Env = append(c.Env, extra...)
	out, err := c.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s: %v\n%s", args, dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

// w25e2eFixtureSeq numbers every fixture so its base commit carries its own
// second. Two same-content fixtures then never share a base SHA, so a scenario
// can tell a stale --base from its own without waiting for the wall clock to
// turn (the w111 scenario once used a sleep for exactly that,
// which made the run depend on the host clock). The epoch is fixed, so the
// same tree produces the same SHAs on every run.
var w25e2eFixtureSeq atomic.Int64

const w25e2eFixtureEpoch = 1767225600 // 2026-01-01T00:00:00Z

func w25e2eFixtureDate() string {
	return time.Unix(w25e2eFixtureEpoch+w25e2eFixtureSeq.Add(1), 0).UTC().Format("2006-01-02T15:04:05Z")
}

// w25e2eWrite writes one file (creating parent dirs).
func w25e2eWrite(t *testing.T, dir, rel, body string) {
	t.Helper()
	p := filepath.Join(dir, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// w25e2eCommit stages everything and commits, answering the new HEAD.
func w25e2eCommit(t *testing.T, dir, msg string) string {
	t.Helper()
	w25e2eGit(t, dir, "add", "-A")
	w25e2eGit(t, dir, "commit", "-q", "-m", msg)
	return w25e2eGit(t, dir, "rev-parse", "HEAD")
}

// w25e2eCommitAt is w25e2eCommit with the given author/committer date; the
// fixture base uses it so each fixture lands in its own second.
func w25e2eCommitAt(t *testing.T, dir, msg, date string) string {
	t.Helper()
	env := []string{"GIT_AUTHOR_DATE=" + date, "GIT_COMMITTER_DATE=" + date}
	w25e2eGitEnv(t, dir, env, "add", "-A")
	w25e2eGitEnv(t, dir, env, "commit", "-q", "-m", msg)
	return w25e2eGitEnv(t, dir, env, "rev-parse", "HEAD")
}

// w25e2eFixture builds a clone whose default base is a recorded origin/main,
// writes the given files, commits a base, and answers the clone dir and base.
func w25e2eFixture(t *testing.T, files map[string]string) (dir, base string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Fatalf("git is required by the e2e acceptance suite: %v", err)
	}
	dir = t.TempDir()
	w25e2eGit(t, dir, "init", "-q", "-b", "main")
	w25e2eGit(t, dir, "config", "user.email", "w25e2e@e")
	w25e2eGit(t, dir, "config", "user.name", "w25e2e")
	for rel, body := range files {
		w25e2eWrite(t, dir, rel, body)
	}
	base = w25e2eCommitAt(t, dir, "w25e2e base", w25e2eFixtureDate())
	w25e2eGit(t, dir, "update-ref", "refs/remotes/origin/main", base)
	w25e2eGit(t, dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
	return dir, base
}

func w25e2eGoModule(mod string) map[string]string {
	return map[string]string{
		"go.mod":        "module " + mod + "\n\ngo 1.21\n",
		"leaf/leaf.go":  "package leaf\n\nfunc Leaf() int { return 1 }\n",
		"app/app.go":    "package app\n\nimport \"" + mod + "/leaf\"\n\nfunc App() int { return leaf.Leaf() }\n",
		"doc/readme.md": "fixture\n",
	}
}

func w25engShippedConf(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(w25e2eRoot(t), ".polyforge", "verify-scope.conf"))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func w25engShippedCapabilities(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(w25e2eRoot(t), ".polyforge", "capabilities.json"))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}
func declared(t *testing.T, key string) []string {
	t.Helper()
	var values []string
	for _, line := range strings.Split(w25engShippedConf(t), "\n") {
		if v, ok := strings.CutPrefix(line, key+"="); ok {
			values = append(values, v)
		}
	}
	if len(values) == 0 {
		t.Fatalf("missing declaration: %s", key)
	}
	return values
}
func TestStepPlanDocsAndProjection(t *testing.T) {
	root := w25e2eRoot(t)
	for path, words := range map[string][]string{
		"docs/contributing.md":                {"pf step plan", "verify-scope.conf", "fast", "light", "full", "carries:", "go build ./...", "go vet ./...", "gofmt", "check-xrefs.py"},
		"docs/reference/workflow-contract.md": {"pf step plan", "verify-scope.conf"},
	} {
		raw, err := os.ReadFile(filepath.Join(root, path))
		if err != nil {
			t.Fatal(err)
		}
		for _, word := range words {
			if !strings.Contains(string(raw), word) {
				t.Errorf("%s must teach %q", path, word)
			}
		}
	}
	dir, base := w25e2eFixture(t, w25e2eGoModule("fixture.test/defaults"))
	r := projectPlan(t, dir, base, "full")
	if got := strings.Join(r.phase("fast"), "\n"); got != `GOWORK=off go build ./...
GOWORK=off go vet ./...
test -z "$(gofmt -l .)"` {
		t.Fatalf("generic Go fast gates: %s", got)
	}
}
