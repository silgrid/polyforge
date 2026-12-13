// carries: .polyforge/verify-scope.conf, packages/execution/src/tools/plan.ts, docs/concepts.md, docs/contributing.md
package test

// w457_micro_docs_lane_test.go: this repository opts its docs into the micro
// lane. The suite pins three facts about the root conf:
//   - its micro_path= set covers exactly the docs a text-only change may
//     touch, and leaves out the append-only, hash-pinned or executable ones;
//   - `packages/execution/src/tools/plan.ts --micro --json` reports that set and the
//     micro_check= commands, run after the fast phase;
//   - breaking a sentence a contract test pins, in an in-scope doc, makes
//     `packages/execution/src/tools/plan.ts --micro --run` exit non-zero
//     through the fast check that runs the whole-repo contract tests
//     (contract-scan, which took the doc-pinning contract tests over from
//     the micro_check= lines; those keep the remaining doc tests).
//
// `--micro` reads the conf at the diff base, so each test commits this
// tree's conf as the base of a fixture instead of reading the real repo,
// which carries the declaration only once it is merged.
//
// Run (targeted): GOWORK=off go test ./test/ -run '^TestW457' -count=1 -v

import (
	"context"

	"os"
	"os/exec"
	"path"
	"path/filepath"

	"strings"
	"testing"
	"time"
)

// w457MicroPaths is the declared micro_path= set, in file order.
var w457MicroPaths = []string{
	"docs/architecture.md",
	"docs/bundles.md",
	"docs/concepts.md",
	"docs/contributing.md",
	"docs/extending.md",
	"docs/getting-started.md",
	"docs/install.md",
	"docs/quickstart-developers.md",
	"docs/user-guide.md",
	"docs/zh.md",
	"docs/zh/*.md",
	"docs/reference/*.md",
	"docs/design/polyforge-vnext/*.md",
	"docs/design/polyforge-vnext/archive/*.md",
}

// w457Excluded are the docs paths left out of micro on purpose (a path
// equal to an entry, or under an entry ending in `/`).
var w457Excluded = []string{
	"docs/upgrade.md",
	"docs/upgrade.d/",
	"docs/sync/",
	"docs/migration/",
	"docs/design/polyforge-vnext/tools/",
}

// w457Match is the micro_path glob semantics: segment by segment, `*`
// within one segment, `**` zero or more whole segments.
func w457Match(pattern, p string) bool {
	return w457MatchSegs(strings.Split(pattern, "/"), strings.Split(p, "/"))
}

func w457MatchSegs(pat, segs []string) bool {
	if len(pat) == 0 {
		return len(segs) == 0
	}
	if pat[0] == "**" {
		for i := 0; i <= len(segs); i++ {
			if w457MatchSegs(pat[1:], segs[i:]) {
				return true
			}
		}
		return false
	}
	if len(segs) == 0 {
		return false
	}
	if ok, err := path.Match(pat[0], segs[0]); err != nil || !ok {
		return false
	}
	return w457MatchSegs(pat[1:], segs[1:])
}

func w457IsExcluded(p string) bool {
	for _, e := range w457Excluded {
		if p == e || (strings.HasSuffix(e, "/") && strings.HasPrefix(p, e)) {
			return true
		}
	}
	return false
}

func TestMicroDocsDeclaration(t *testing.T) {
	paths := declared(t, "micro_path")
	if strings.Join(paths, "\n") != strings.Join(w457MicroPaths, "\n") {
		t.Fatalf("micro_paths = %q\nwant %q", paths, w457MicroPaths)
	}
	for _, cmd := range declared(t, "micro_check") {
		if strings.Contains(cmd, "TestMicroRunFailsOnABrokenPinnedDoc") {
			t.Fatalf("recursive micro check: %s", cmd)
		}
	}
	// Every tracked docs file is covered or excluded, never both.
	ls, err := exec.Command("git", "-C", v1Root(t), "ls-files", "docs").Output()
	if err != nil {
		t.Fatalf("git ls-files docs: %v", err)
	}
	files := strings.Fields(string(ls))
	if len(files) == 0 {
		t.Fatal("git ls-files docs listed nothing")
	}
	for _, f := range files {
		covered := false
		for _, p := range paths {
			if w457Match(p, f) {
				covered = true
			}
		}
		switch excl := w457IsExcluded(f); {
		case covered && excl:
			t.Errorf("%s is excluded from micro but a micro_path matches it", f)
		case !covered && !excl:
			t.Errorf("%s is neither in a micro_path nor a named exclusion: list it or exclude it with a reason", f)
		}
	}
}

// TestMicroRunFailsOnABrokenPinnedDoc: a micro change that breaks a
// sentence TestLaneRuleTextsContract pins in docs/concepts.md fails the
// micro evidence itself.
func TestMicroRunFailsOnABrokenPinnedDoc(t *testing.T) {
	root := v1Root(t)
	dir := filepath.Join(t.TempDir(), "clone")
	w25e2eGit(t, root, "clone", "-q", "--shared", root, dir)
	w25e2eGit(t, dir, "config", "user.email", "w457@e")
	w25e2eGit(t, dir, "config", "user.name", "w457")
	// The fast gates read no doc and every other bar proves them; dropping
	// them keeps the fixture off the network and the npm cache. The named
	// contract-scan check stays: the fixture clone carries test/ and the
	// copied dist tree, and the planted sentence below must reach its
	// pinning contract test through it.
	var kept []string
	for _, ln := range strings.SplitAfter(w25engShippedConf(t), "\n") {
		if !strings.HasPrefix(ln, "fast_gate=") {
			kept = append(kept, ln)
		}
	}
	w25e2eWrite(t, dir, ".polyforge/verify-scope.conf", strings.Join(kept, ""))
	w25e2eGit(t, dir, "add", ".polyforge/verify-scope.conf")
	w25e2eGit(t, dir, "commit", "-q", "--allow-empty", "-m", "w457 base")
	base := w25e2eGit(t, dir, "rev-parse", "HEAD")
	w25e2eGit(t, dir, "update-ref", "refs/remotes/origin/main", base)
	w25e2eGit(t, dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")

	const pinned = "weakening guarantees the work item does not name"
	concepts := filepath.Join(dir, "docs", "concepts.md")
	raw, err := os.ReadFile(concepts)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), pinned) {
		t.Fatalf("docs/concepts.md no longer carries %q: pick another sentence the contract-scan check's pinning contract tests pin", pinned)
	}
	w25e2eWrite(t, dir, "docs/concepts.md", strings.Replace(string(raw), pinned, "changing things the ticket leaves alone", 1))
	w25e2eGit(t, dir, "commit", "-q", "-am", "w457 break a pinned sentence")

	report := projectPlan(t, dir, base, "fast")
	var scanCmd string
	for _, c := range report.Commands {
		if c.Phase == "fast" && c.Name == "contract-scan" {
			scanCmd = c.script()
		}
	}
	if scanCmd == "" {
		t.Fatalf("the fast phase must carry the contract-scan check, which runs the doc-pinning contract tests: %+v", report.Commands)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "sh", "-c", scanCmd)
	cmd.Dir = dir
	// The nested go test gets its own TMPDIR, removed with this test's
	// temp dirs, so what its harness leaves never lands in ours.
	cmd.Env = append(os.Environ(), "TMPDIR="+t.TempDir())
	var out, errb strings.Builder
	cmd.Stdout, cmd.Stderr = &out, &errb
	runErr := cmd.Run()
	both := out.String() + errb.String()
	if runErr == nil {
		t.Fatalf("--micro --run exited 0 on a broken pinned sentence\n%s", both)
	}
	if ctx.Err() != nil {
		t.Fatalf("--micro --run did not finish within the deadline\n%s", both)
	}
	if !strings.Contains(both, "--- FAIL: TestLaneRuleTextsContract") {
		t.Fatalf("--micro --run failed, but not on the pinning contract test\n%s", both)
	}
}
