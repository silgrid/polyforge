// carries: .polyforge/release.sh, test/release_dev_channel_test.go

package test

// Fake-env tests for .polyforge/release.sh's dev channel: `--channel dev
// --version vX.Y.Z-rc.N.dev.M --commit <sha>` with --dry-run (nothing
// published) or --confirm <version>. Same world as release_script_test.go:
// a local bare origin, stubs for git push/docker/gh/npm on PATH; nothing
// real is touched.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const devVer = "v0.3.0-rc.4.dev.1"

// newDevWorld is a release world whose origin carries the release tag
// v0.2.4 and whose clone is a release worktree detached at origin/main's
// head (the commit already on a branch of origin). It answers the world
// and the commit.
func newDevWorld(t *testing.T, originTags ...string) (*relWorld, string) {
	t.Helper()
	if len(originTags) == 0 {
		originTags = []string{"v0.2.4"}
	}
	w := newRelWorld(t, originTags, nil)
	relGit(t, w.work, "checkout", "-q", "--detach", "HEAD")
	return w, relGit(t, w.work, "rev-parse", "HEAD")
}

// devPublished reports whether the run published anything public: a tag
// push, an image push, or a GitHub release create/upload.
func devPublished(calls []string) []string {
	var p []string
	for _, c := range calls {
		for _, pre := range []string{"git push", "docker push", "gh release create", "gh release upload", "gh release edit"} {
			if strings.HasPrefix(c, pre) {
				p = append(p, c)
			}
		}
	}
	return p
}

// TestReleaseDevDryRunPublishesNothing: a --dry-run runs every check and
// the build (from git archive of the commit - no ignored local file in it)
// and the image build, prints what a real run would publish, and stops:
// no tag (local or origin), no image push, no GitHub release.
func TestReleaseDevDryRunPublishesNothing(t *testing.T) {
	w, commit := newDevWorld(t)
	// an ignored local file the archive must not carry
	relWrite(t, filepath.Join(w.work, "artifacts", "release-local", "leak"), "x\n", 0o644)
	build := `RELEASE_BUILD_CMD=echo build >> "$CALLLOG"; [ -d .git ] && echo build-in-a-git-checkout >> "$CALLLOG"; ` +
		`[ -e artifacts/release-local/leak ] && echo build-saw-ignored-file >> "$CALLLOG"; ` +
		`mkdir -p artifacts/release-$TAG; echo aihub-bin > artifacts/release-$TAG/aihub`
	out, err := w.run([]string{build}, "--channel", "dev", "--version", devVer, "--commit", commit, "--dry-run")
	if err != nil {
		t.Fatalf("dry-run failed: %v\n%s", err, out)
	}
	calls := w.calls()
	for _, want := range []string{"xrefs", "build", "audit", "docker build -f deploy/Dockerfile -t ghcr.io/silgrid/polyforge-aihub:" + devVer} {
		if relIndex(calls, want) < 0 {
			t.Errorf("the dry-run must run %q: %v", want, calls)
		}
	}
	for _, bad := range []string{"build-in-a-git-checkout", "build-saw-ignored-file"} {
		if relIndex(calls, bad) >= 0 {
			t.Errorf("the build must run in git archive of the commit (%s): %v", bad, calls)
		}
	}
	if p := devPublished(calls); len(p) > 0 {
		t.Fatalf("a dry-run published: %v\n%s", p, out)
	}
	if got := w.originTags(); strings.Contains(got, devVer) {
		t.Fatalf("a dry-run pushed the tag: %q", got)
	}
	if got := relGit(t, w.work, "tag", "-l", devVer); got != "" {
		t.Fatalf("a dry-run made a local tag: %q", got)
	}
	if _, err := os.Stat(filepath.Join(w.fakeRel, devVer)); err == nil {
		t.Fatal("a dry-run created a GitHub release")
	}
	if b, err := os.ReadFile(filepath.Join(w.work, "artifacts", "release-"+devVer, "aihub")); err != nil || string(b) != "aihub-bin\n" {
		t.Fatalf("the built binary must be copied to artifacts/release-%s/aihub: %q %v", devVer, b, err)
	}
	for _, want := range []string{
		"git push origin refs/tags/" + devVer, "docker push ghcr.io/silgrid/polyforge-aihub:" + devVer,
		"gh release create " + devVer + " --prerelease", "nothing published", "dry-run=" + devVer, "commit=" + commit,
		"pr-only: skipped",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("dry-run output lacks %q:\n%s", want, out)
		}
	}
}

// TestReleaseDevPublishesAPrerelease: --confirm publishes the same objects
// as a formal release, in the same order - tag, image, GitHub release with
// the same three assets - the release marked a pre-release, its notes
// naming the dev channel instead of an integrate batch. A first-parent
// commit with no merged PR does not block it (the PR-only check is the
// formal main line's), and no pins file is read.
func TestReleaseDevPublishesAPrerelease(t *testing.T) {
	w := newRelWorld(t, []string{"v0.2.4"}, nil)
	w.commitOnMain("lane", "lane merge, no PR") // a formal release would refuse this
	relGit(t, w.work, "checkout", "-q", "--detach", "HEAD")
	commit := relGit(t, w.work, "rev-parse", "HEAD")
	out, err := w.run(nil, "--channel", "dev", "--version", devVer, "--commit", commit, "--confirm", devVer)
	if err != nil {
		t.Fatalf("dev release failed: %v\n%s", err, out)
	}
	calls := w.calls()
	last := -1
	for _, p := range []string{"xrefs", "build", "audit", "docker build", "git push", "docker push", "docker inspect", "gh release create"} {
		i := relIndex(calls, p)
		if i < 0 || i <= last {
			t.Fatalf("effect %q out of order or missing in %v", p, calls)
		}
		last = i
	}
	if got := relGit(t, w.origin, "rev-list", "-n", "1", devVer); got != commit {
		t.Fatalf("origin's %s is on %q, want %s", devVer, got, commit)
	}
	rel := filepath.Join(w.fakeRel, devVer)
	for _, f := range []string{"aihub-image.digest", "SHA256SUMS", "release-manifest.json", ".body", ".prerelease"} {
		if _, err := os.Stat(filepath.Join(rel, f)); err != nil {
			t.Fatalf("release lacks %s: %v", f, err)
		}
	}
	sums, _ := os.ReadFile(filepath.Join(rel, "SHA256SUMS"))
	if man, _ := os.ReadFile(filepath.Join(rel, "release-manifest.json")); string(man) != relManifest(devVer, commit, string(sums)) {
		t.Fatalf("release-manifest.json = %q", man)
	}
	body, _ := os.ReadFile(filepath.Join(rel, ".body"))
	if !strings.Contains(string(body), "## Dev channel") || strings.Contains(string(body), "## Integration batch") || !strings.Contains(string(body), "Changes since v0.2.4") {
		t.Fatalf("notes must name the dev channel (and the range since v0.2.4), not an integrate batch:\n%s", body)
	}
	tail := strings.Split(strings.TrimSpace(out), "\n")
	tail = tail[len(tail)-3:]
	want := []string{"version=" + devVer, "commit=" + commit, "notes=https://github.com/silgrid/polyforge/releases/tag/" + devVer}
	for i := range want {
		if tail[i] != want[i] {
			t.Fatalf("tail line %d = %q want %q\n%s", i, tail[i], want[i], out)
		}
	}
	if !strings.Contains(out, "publishing "+devVer+" means") {
		t.Errorf("a real run must name what it publishes before it does:\n%s", out)
	}
}

// TestReleaseDevResumesItsOwnTag: --version's tag already on origin at the
// same commit (an earlier run died after the claim) is resumed like a
// formal release: the tag is not pushed again, what is missing is published.
func TestReleaseDevResumesItsOwnTag(t *testing.T) {
	w, commit := newDevWorld(t)
	relGit(t, w.work, "tag", "-a", "-m", devVer, devVer, commit)
	relGit(t, w.work, "push", "-q", "origin", "refs/tags/"+devVer)
	out, err := w.run([]string{"FAKE_REGISTRY_MISSING=1"}, "--channel", "dev", "--version", devVer, "--commit", commit, "--confirm", devVer)
	if err != nil {
		t.Fatalf("resume failed: %v\n%s", err, out)
	}
	calls := w.calls()
	if relIndex(calls, "git push") >= 0 {
		t.Fatalf("a resume must not push the tag again: %v", calls)
	}
	for _, want := range []string{"docker push", "gh release create " + devVer} {
		if relIndex(calls, want) < 0 {
			t.Fatalf("a resume must publish what is missing (%q): %v\n%s", want, calls, out)
		}
	}
	if _, err := os.Stat(filepath.Join(w.fakeRel, devVer, ".prerelease")); err != nil {
		t.Fatalf("the resumed release must be a pre-release: %v", err)
	}
}

// TestReleaseDevRefusals: every refusal comes before anything is built or
// published.
func TestReleaseDevRefusals(t *testing.T) {
	type tc struct {
		name  string
		setup func(w *relWorld, commit string) []string // the arguments
		want  string
		tags  []string
	}
	dev := func(commit string, more ...string) []string {
		return append([]string{"--channel", "dev", "--version", devVer, "--commit", commit}, more...)
	}
	cases := []tc{
		{"neither --confirm nor --dry-run", func(w *relWorld, c string) []string { return dev(c) }, "needs --confirm " + devVer, nil},
		{"--confirm differs", func(w *relWorld, c string) []string { return dev(c, "--confirm", "v0.3.0-dev.31") }, "does not equal --version", nil},
		{"--dry-run and --confirm", func(w *relWorld, c string) []string { return dev(c, "--dry-run", "--confirm", devVer) }, "exclude each other", nil},
		{"not a dev version", func(w *relWorld, c string) []string {
			return []string{"--channel", "dev", "--version", "v0.3.0-beta.1", "--commit", c, "--dry-run"}
		}, "is not vX.Y.Z-rc.N, vX.Y.Z-rc.N.dev.M", nil},
		{"a plain version", func(w *relWorld, c string) []string {
			return []string{"--channel", "dev", "--version", "v0.3.0", "--commit", c, "--dry-run"}
		}, "is not vX.Y.Z-rc.N, vX.Y.Z-rc.N.dev.M", nil},
		{"the retired dev line", func(w *relWorld, c string) []string {
			return []string{"--channel", "dev", "--version", "v0.3.0-dev.32", "--commit", c, "--dry-run"}
		}, "is not vX.Y.Z-rc.N, vX.Y.Z-rc.N.dev.M", nil},
		{"below the latest release", func(w *relWorld, c string) []string {
			return []string{"--channel", "dev", "--version", "v0.1.0-rc.1.dev.1", "--commit", c, "--dry-run"}
		}, "is not above every release tag on", nil},
		{"another channel", func(w *relWorld, c string) []string {
			return []string{"--channel", "beta", "--version", devVer, "--commit", c, "--dry-run"}
		}, "the one channel is dev", nil},
		{"--version without --channel", func(w *relWorld, c string) []string {
			return []string{"--version", devVer, "--commit", c, "--dry-run"}
		}, "the one channel is dev", nil},
		{"pins with the dev channel", func(w *relWorld, c string) []string {
			return dev(c, "--dry-run", "--pins", w.relPins(c, nil))
		}, "takes no --pins", nil},
		{"a bump with the dev channel", func(w *relWorld, c string) []string { return dev(c, "patch", "--dry-run") }, "takes no --pins and no bump", nil},
		{"no --commit", func(w *relWorld, c string) []string {
			return []string{"--channel", "dev", "--version", devVer, "--dry-run"}
		}, "needs --commit", nil},
		{"dirty worktree", func(w *relWorld, c string) []string {
			relWrite(w.t, filepath.Join(w.work, "README"), "dirty\n", 0o644)
			return dev(c, "--dry-run")
		}, "dirty", nil},
		{"HEAD on a branch", func(w *relWorld, c string) []string {
			relGit(w.t, w.work, "checkout", "-q", "main")
			return dev(c, "--dry-run")
		}, "HEAD is on branch main", nil},
		{"--commit is not HEAD", func(w *relWorld, c string) []string {
			return dev(relGit(w.t, w.work, "rev-parse", "HEAD~1"), "--dry-run")
		}, "but HEAD is", nil},
		{"commit on no branch of origin", func(w *relWorld, c string) []string {
			relWrite(w.t, filepath.Join(w.work, "local"), "l\n", 0o644)
			relGit(w.t, w.work, "add", "-A")
			relGit(w.t, w.work, "commit", "-q", "-m", "unpushed")
			return dev(relGit(w.t, w.work, "rev-parse", "HEAD"), "--dry-run")
		}, "is on no branch of origin", nil},
		{"a formal release above it", func(w *relWorld, c string) []string { return dev(c, "--dry-run") }, "not above every release tag", []string{"v0.2.4", "v0.3.0"}},
		{"its anchor's rc tag", func(w *relWorld, c string) []string { return dev(c, "--dry-run") }, "not above every release tag", []string{"v0.2.4", "v0.3.0-rc.4"}},
		{"a newer development build", func(w *relWorld, c string) []string { return dev(c, "--dry-run") }, "not above every release tag", []string{"v0.2.4", "v0.3.0-rc.4.dev.2"}},
		{"its tag on another commit", func(w *relWorld, c string) []string { return dev(c, "--dry-run") }, "already exists on origin on another commit", []string{"v0.2.4", devVer}},
		{"the commit released as another version", func(w *relWorld, c string) []string {
			relGit(w.t, w.work, "tag", "-a", "-m", "x", "v0.3.0-dev.29", c)
			relGit(w.t, w.work, "push", "-q", "origin", "refs/tags/v0.3.0-dev.29")
			return dev(c, "--dry-run")
		}, "already carries release tag(s) v0.3.0-dev.29", nil},
		{"a suffixed line", func(w *relWorld, c string) []string {
			relWrite(w.t, filepath.Join(w.work, ".polyforge", "release.conf"), "suffix=gmi\nupstream="+w.origin+"\n", 0o644)
			relGit(w.t, w.work, "add", "-A")
			relGit(w.t, w.work, "commit", "-q", "-m", "conf")
			return dev(relGit(w.t, w.work, "rev-parse", "HEAD"), "--dry-run")
		}, "has no dev channel", nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			// the "tags" cases put the tags on origin's FIRST commit (newRelWorld
			// tags it), so the released head is another commit
			w, commit := newDevWorld(t, c.tags...)
			args := c.setup(w, commit)
			out, err := w.run(nil, args...)
			if err == nil || !strings.Contains(out, c.want) {
				t.Fatalf("want a refusal naming %q, got err=%v\n%s", c.want, err, out)
			}
			calls := w.calls()
			if p := devPublished(calls); len(p) > 0 || relIndex(calls, "build") >= 0 || relIndex(calls, "docker build") >= 0 {
				t.Fatalf("a refusal must come before any build or publish: %v\n%s", calls, out)
			}
		})
	}
}

// TestReleaseFormalPathIgnoresDevTags: the dev channel's tags never move
// the formal line - the version floor, the resume and --verify read plain
// vX.Y.Z tags only.
func TestReleaseFormalPathIgnoresDevTags(t *testing.T) {
	t.Run("floor", func(t *testing.T) {
		w := newRelWorld(t, []string{"v0.2.4", "v0.3.0-dev.30"}, nil)
		out, err := w.runPinned(nil)
		if err != nil {
			t.Fatalf("formal release failed: %v\n%s", err, out)
		}
		if !strings.Contains(out, "floor v0.2.4 -> version v0.2.5") {
			t.Fatalf("a dev tag moved the formal floor:\n%s", out)
		}
		if _, err := os.Stat(filepath.Join(w.fakeRel, "v0.2.5", ".prerelease")); err == nil {
			t.Fatal("a formal release must not be a pre-release")
		}
	})
	t.Run("a dev tag on HEAD is no formal resume", func(t *testing.T) {
		w := newRelWorld(t, []string{"v0.2.4"}, nil)
		relGit(t, w.work, "tag", "-a", "-m", devVer, devVer)
		relGit(t, w.work, "push", "-q", "origin", "refs/tags/"+devVer)
		out, err := w.runPinned(nil)
		if err != nil {
			t.Fatalf("formal release failed: %v\n%s", err, out)
		}
		if strings.Contains(out, "resuming") || !strings.Contains(out, "version v0.2.5") {
			t.Fatalf("a dev tag on HEAD must not be resumed as a formal release:\n%s", out)
		}
	})
	t.Run("--verify audits formal tags only", func(t *testing.T) {
		w := newRelWorld(t, []string{"v0.2.4", devVer}, nil)
		out, err := w.run(nil, "--verify", devVer)
		if err == nil || !strings.Contains(out, "FAIL tag format") {
			t.Fatalf("--verify of a dev tag must fail its tag format: err=%v\n%s", err, out)
		}
	})
}
