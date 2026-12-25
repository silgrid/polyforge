// carries: .polyforge/release.sh, .polyforge/deploy.sh, packages/contract/src/release-order.mjs, conformance/tables/release-versions.json, test/release_rc_version_test.go

package test

// release.sh and deploy.sh order versions by the product's release order
// (packages/contract/src/release-order.mjs): release.sh calls it with node,
// deploy.sh carries an awk port of it (the server has no node). Both are
// held to the shared vectors, conformance/tables/release-versions.json,
// every pair compared by position.

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// releaseOrder answers the shared vectors' ordered release tags.
func releaseOrder(t *testing.T) []string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "conformance", "tables", "release-versions.json"))
	if err != nil {
		t.Fatal(err)
	}
	var table struct{ Ordered [][2]string }
	if err := json.Unmarshal(b, &table); err != nil {
		t.Fatal(err)
	}
	tags := make([]string, len(table.Ordered))
	for i, p := range table.Ordered {
		tags[i] = p[1]
	}
	if len(tags) < 2 {
		t.Fatalf("the shared vectors order %d versions", len(tags))
	}
	return tags
}

// scriptPart answers the part of a repository script re matches (group 1);
// a missing part fails the test.
func scriptPart(t *testing.T, file string, re *regexp.Regexp) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", file))
	if err != nil {
		t.Fatal(err)
	}
	m := re.FindSubmatch(b)
	if m == nil {
		t.Fatalf("%s: %s not found", file, re)
	}
	return string(m[1])
}

// TestDeployVordFollowsTheReleaseOrder: deploy.sh's vord orders every pair
// of the shared vectors by position, and vsort_uniq sorts them back.
func TestDeployVordFollowsTheReleaseOrder(t *testing.T) {
	tags := releaseOrder(t)
	awkVar := scriptPart(t, ".polyforge/deploy.sh", regexp.MustCompile(`(?s)\nvcmp\(\) \{\n[^\n]*"\$(V[A-Z]+_AWK)"`))
	lib := scriptPart(t, ".polyforge/deploy.sh", regexp.MustCompile(`(?s)\n(`+awkVar+`='.*?'\n)`)) +
		scriptPart(t, ".polyforge/deploy.sh", regexp.MustCompile(`(?s)\n(vsort_uniq\(\) \{\n.*?\n\}\n)`))
	pairs := `LC_ALL=C awk "$` + awkVar + `"'
  { t[++n] = $0 }
  END { for (i = 1; i <= n; i++) for (j = 1; j <= n; j++) print t[i], t[j], vord(t[i], t[j]) }'`
	in := strings.Join(tags, "\n") + "\n"
	run := func(script, stdin string) string {
		t.Helper()
		cmd := exec.Command("sh", "-c", lib+script)
		cmd.Stdin = strings.NewReader(stdin)
		out, err := cmd.Output()
		if err != nil {
			t.Fatalf("%v: %s", err, script)
		}
		return string(out)
	}
	pos := map[string]int{}
	for i, v := range tags {
		pos[v] = i
	}
	lines := strings.Split(strings.TrimSpace(run(pairs, in)), "\n")
	if len(lines) != len(tags)*len(tags) {
		t.Fatalf("vord compared %d pairs, want %d", len(lines), len(tags)*len(tags))
	}
	for _, l := range lines {
		f := strings.Fields(l)
		if want := fmt.Sprint(sign(pos[f[0]] - pos[f[1]])); f[2] != want {
			t.Errorf("deploy.sh vord %s %s = %s, want %s", f[0], f[1], f[2], want)
		}
	}
	rev := make([]string, len(tags))
	for i, v := range tags {
		rev[len(tags)-1-i] = v
	}
	if got := run("vsort_uniq", strings.Join(append(rev, rev[0]), "\n")+"\n"); got != in {
		t.Errorf("vsort_uniq = %q, want %q", got, in)
	}
}

// TestReleaseOrderRanksLikeTheSharedVectors: release.sh's release_order
// ranks every vector against all the others - every later one not below
// it, the one just before it its previous release - and admits rc and
// development versions only.
func TestReleaseOrderRanksLikeTheSharedVectors(t *testing.T) {
	tags := releaseOrder(t)
	mjs, err := filepath.Abs(filepath.Join("..", "packages", "contract", "src", "release-order.mjs"))
	if err != nil {
		t.Fatal(err)
	}
	fn := scriptPart(t, ".polyforge/release.sh", regexp.MustCompile(`(?s)\n(release_order\(\) \{\n.*?\n\}\n)`))
	run := func(stdin string, args ...string) (string, error) {
		t.Helper()
		cmd := exec.Command("sh", append([]string{"-c", `die() { echo "die: $*"; exit 3; }; RELEASE_ORDER_MJS=$0; ` + fn + `release_order "$@"`, mjs}, args...)...)
		cmd.Stdin = strings.NewReader(stdin)
		out, err := cmd.Output()
		return string(out), err
	}
	in := strings.Join(append(tags, "v0.3.0-beta.1", "not-a-tag"), "\n") + "\n"
	for i, v := range tags {
		out, err := run(in, "rank", v)
		if err != nil {
			t.Fatalf("rank %s: %v\n%s", v, err, out)
		}
		prev := ""
		if i > 0 {
			prev = tags[i-1]
		}
		if want := strings.Join(append([]string{"notgt"}, tags[i+1:]...), " ") + "\nprev " + prev + "\n"; out != want {
			t.Errorf("rank %s = %q, want %q", v, out, want)
		}
	}
	for v, ok := range map[string]bool{
		"v0.3.0-rc.4.dev.1": true, "v0.3.0-rc.4": true, "v0.3.0.dev.1": true,
		"v0.3.0-dev.32": false, "v0.3.0-rc.3.1": false, "v0.3.0-gmi.1": false, "v0.3.0": false,
		"v0.3.0-beta.1": false, "0.3.0-rc.4": false, "v0.3.0-rc.04": false,
	} {
		if _, err := run("", "admit", v); (err == nil) != ok {
			t.Errorf("admit %s: %v, want admitted=%v", v, err, ok)
		}
	}
}

func sign(n int) int {
	switch {
	case n > 0:
		return 1
	case n < 0:
		return -1
	}
	return 0
}

// TestReleaseDevChannelTakesAnRcVersion: --channel dev releases
// vX.Y.Z-rc.N above every older pre-release tag of its X.Y.Z (its previous
// release is the newest of them), and a development build of the next rc
// above the bridge; date-form development tags are ignored by the
// same-commit and rank checks, so an rc can be cut above them; a version
// below a release tag is refused; beta.N is no version of the channel.
func TestReleaseDevChannelTakesAnRcVersion(t *testing.T) {
	const rc = "v0.3.0-rc.1"
	build := `RELEASE_BUILD_CMD=mkdir -p artifacts/release-$TAG; echo aihub-bin > artifacts/release-$TAG/aihub`
	t.Run("rc above the dev tags", func(t *testing.T) {
		w, commit := newDevWorld(t, "v0.2.4", "v0.3.0-dev.30", "v0.3.0-dev.31")
		out, err := w.run([]string{build}, "--channel", "dev", "--version", rc, "--commit", commit, "--dry-run")
		if err != nil {
			t.Fatalf("an rc dry-run must pass: %v\n%s", err, out)
		}
		for _, want := range []string{"version " + rc + " (previous release v0.3.0-dev.31)", "gh release create " + rc + " --prerelease", "dry-run=" + rc} {
			if !strings.Contains(out, want) {
				t.Errorf("dry-run output lacks %q:\n%s", want, out)
			}
		}
		if p := devPublished(w.calls()); len(p) > 0 {
			t.Fatalf("a dry-run published: %v", p)
		}
	})
	t.Run("a development build above the bridge", func(t *testing.T) {
		const dev = "v0.3.0-rc.4.dev.1"
		w, commit := newDevWorld(t, "v0.3.0-dev.31", "v0.3.0-rc.3", "v0.3.0-rc.3.1")
		out, err := w.run([]string{build}, "--channel", "dev", "--version", dev, "--commit", commit, "--dry-run")
		if err != nil {
			t.Fatalf("a development build's dry-run must pass: %v\n%s", err, out)
		}
		for _, want := range []string{"version " + dev + " (previous release v0.3.0-rc.3.1)", "gh release create " + dev + " --prerelease", "dry-run=" + dev} {
			if !strings.Contains(out, want) {
				t.Errorf("dry-run output lacks %q:\n%s", want, out)
			}
		}
		if relIndex(w.calls(), "docker build -f deploy/Dockerfile -t ghcr.io/silgrid/polyforge-aihub:"+dev) < 0 {
			t.Errorf("the image must be tagged %s: %v", dev, w.calls())
		}
	})
	t.Run("rc above a date-form dev tag", func(t *testing.T) {
		w, commit := newDevWorld(t, "v0.2.4", "v0.3.0-rc.5", "v0.3.0-dev.20261217.1")
		out, err := w.run([]string{build}, "--channel", "dev", "--version", "v0.3.0-rc.6", "--commit", commit, "--dry-run")
		if err != nil {
			t.Fatalf("an rc dry-run above a date-form dev tag must pass: %v\n%s", err, out)
		}
		if want := "version v0.3.0-rc.6 (previous release v0.3.0-rc.5)"; !strings.Contains(out, want) {
			t.Errorf("dry-run output lacks %q:\n%s", want, out)
		}
		if p := devPublished(w.calls()); len(p) > 0 {
			t.Fatalf("a dry-run published: %v", p)
		}
	})
	t.Run("rc from the commit carrying a date-form dev tag", func(t *testing.T) {
		const devTag = "v0.3.0-dev.20261217.1"
		w, commit := newDevWorld(t, "v0.2.4", "v0.3.0-rc.5")
		relGit(t, w.work, "tag", "-a", "-m", devTag, devTag, commit)
		relGit(t, w.work, "push", "-q", "origin", "refs/tags/"+devTag)
		out, err := w.run([]string{build}, "--channel", "dev", "--version", "v0.3.0-rc.6", "--commit", commit, "--dry-run")
		if err != nil {
			t.Fatalf("an rc dry-run from a date-form dev tag's commit must pass: %v\n%s", err, out)
		}
		if want := "version v0.3.0-rc.6 (previous release v0.3.0-rc.5)"; !strings.Contains(out, want) {
			t.Errorf("dry-run output lacks %q:\n%s", want, out)
		}
		if p := devPublished(w.calls()); len(p) > 0 {
			t.Fatalf("a dry-run published: %v", p)
		}
	})
	for _, c := range []struct{ name, version, want string }{
		{"a development build below an rc tag", "v0.3.0-rc.2.dev.1", "not above every release tag"},
		{"an older rc", "v0.3.0-rc.1", "not above every release tag"},
		{"beta is not a channel version", "v0.3.0-beta.1", "is not vX.Y.Z-rc.N, vX.Y.Z-rc.N.dev.M"},
	} {
		t.Run(c.name, func(t *testing.T) {
			w, commit := newDevWorld(t, "v0.2.4", "v0.3.0-dev.31", "v0.3.0-rc.2")
			out, err := w.run([]string{build}, "--channel", "dev", "--version", c.version, "--commit", commit, "--dry-run")
			if err == nil || !strings.Contains(out, c.want) {
				t.Fatalf("want a refusal naming %q, got err=%v\n%s", c.want, err, out)
			}
			if calls := w.calls(); len(devPublished(calls)) > 0 || relIndex(calls, "docker build") >= 0 {
				t.Fatalf("a refusal must come before any build or publish: %v", calls)
			}
		})
	}
}

// TestDeployRcTargetCoreSQLIsAProbedCandidate: deploying v0.3.0-rc.1 over a
// running v0.3.0-dev.30 is an upgrade, and the rc target's core dir
// deploy/sql/v0.3.0 (outside the range (dev.30, rc.1]) is a candidate its
// probe judges, as for a dev target.
func TestDeployRcTargetCoreSQLIsAProbedCandidate(t *testing.T) {
	d := newDeployWorld(t, "v0.3.0-dev.30")
	d.release("v0.3.0-dev.30", true, digNew, digNew)
	dir := filepath.Join(d.repo, "deploy", "sql", "v0.3.0")
	wf(t, filepath.Join(dir, "upgrade.sql"), testUpgradeSQL, 0o644)
	wf(t, filepath.Join(dir, "rollback.sql"), testRollbackSQL, 0o644)
	wf(t, filepath.Join(dir, "probe.sql"), testProbeSQL, 0o644)
	d.git("add", "-A")
	d.git("commit", "-q", "-m", "sql v0.3.0")
	d.release("v0.3.0-rc.1", true, digNew, digNew)
	if err := os.RemoveAll(filepath.Join(d.repo, "deploy", "sql")); err != nil {
		t.Fatal(err)
	}
	out, err := d.run("", "v0.3.0-rc.1", "--dry-run")
	if err != nil || strings.Contains(out, "OLDER") ||
		!strings.Contains(out, "upgrade SQL candidates (dry-run - the probes run at deploy time): v0.3.0") {
		t.Fatalf("an rc target over a dev build is an upgrade naming its core dir v0.3.0 as a candidate: %v\n%s", err, out)
	}
}

// TestDeployDevelopmentBuildOrder: a development build of the next rc
// upgrades the running rc - the target tree's version dirs after the
// running rc (v0.3.0, v0.3.13) its probe-judged candidates, as for the rc
// itself - and sorts below its anchor: rc.4 over it is an upgrade, it over
// rc.4 a downgrade.
func TestDeployDevelopmentBuildOrder(t *testing.T) {
	const dev = "v0.3.0-rc.4.dev.1"
	t.Run("over the previous rc", func(t *testing.T) {
		d := newDeployWorld(t, "v0.3.0-rc.3")
		d.release("v0.3.0-rc.3", true, digOld, digOld)
		for _, v := range []string{"v0.3.0", "v0.3.13"} {
			dir := filepath.Join(d.repo, "deploy", "sql", v)
			wf(t, filepath.Join(dir, "upgrade.sql"), testUpgradeSQL, 0o644)
			wf(t, filepath.Join(dir, "rollback.sql"), testRollbackSQL, 0o644)
			wf(t, filepath.Join(dir, "probe.sql"), testProbeSQL, 0o644)
		}
		d.git("add", "-A")
		d.git("commit", "-q", "-m", "sql")
		d.release(dev, true, digNew, digNew)
		out, err := d.run("", dev, "--dry-run")
		if err != nil || strings.Contains(out, "OLDER") ||
			!strings.Contains(out, "upgrade SQL candidates (dry-run - the probes run at deploy time): v0.3.0 v0.3.13") {
			t.Fatalf("a development build over the previous rc is an upgrade naming its tree's dirs as candidates: %v\n%s", err, out)
		}
	})
	t.Run("below its anchor", func(t *testing.T) {
		d := newDeployWorld(t, "v0.3.0-rc.4")
		d.release("v0.3.0-rc.4", true, digOld, digOld)
		d.release(dev, true, digNew, digNew)
		out, err := d.run("", dev, "--dry-run")
		if exitCode(err) != 1 || !strings.Contains(out, dev+" is OLDER than the running v0.3.0-rc.4") {
			t.Fatalf("a development build over its anchor is a downgrade: %v\n%s", err, out)
		}
	})
	t.Run("its anchor over it", func(t *testing.T) {
		d := newDeployWorld(t, dev)
		d.release(dev, true, digOld, digOld)
		d.release("v0.3.0-rc.4", true, digNew, digNew)
		out, err := d.run("", "v0.3.0-rc.4", "--dry-run")
		if err != nil || strings.Contains(out, "OLDER") {
			t.Fatalf("the anchor over its development build is an upgrade: %v\n%s", err, out)
		}
	})
}

// TestDeployDateFormDevBuildOrder: a date-form development target
// vX.Y.Z-dev.YYYYMMDD.N upgrades a running rc and takes every deploy/sql dir
// of its tree after that rc as a candidate, while staying below X.dev.M and
// the stable version.
func TestDeployDateFormDevBuildOrder(t *testing.T) {
	const target = "v0.3.0-dev.20261217.1"
	t.Run("over the rc with its tree's sql dirs", func(t *testing.T) {
		d := newDeployWorld(t, "v0.3.0-rc.5")
		d.release("v0.3.0-rc.5", true, digOld, digOld)
		for _, v := range []string{"v0.3.0", "v0.3.18"} {
			dir := filepath.Join(d.repo, "deploy", "sql", v)
			wf(t, filepath.Join(dir, "upgrade.sql"), testUpgradeSQL, 0o644)
			wf(t, filepath.Join(dir, "rollback.sql"), testRollbackSQL, 0o644)
			wf(t, filepath.Join(dir, "probe.sql"), testProbeSQL, 0o644)
		}
		d.git("add", "-A")
		d.git("commit", "-q", "-m", "sql")
		d.release(target, true, digNew, digNew)
		out, err := d.run("", target, "--dry-run")
		if err != nil || strings.Contains(out, "OLDER") ||
			!strings.Contains(out, "upgrade SQL candidates (dry-run - the probes run at deploy time): v0.3.0 v0.3.18") {
			t.Fatalf("a date-form development target over rc.5 is an upgrade naming v0.3.0 and v0.3.18: %v\n%s", err, out)
		}
	})
	for _, old := range []string{"v0.3.0.dev.1", "v0.3.0"} {
		t.Run("below "+old, func(t *testing.T) {
			d := newDeployWorld(t, old)
			d.release(old, true, digOld, digOld)
			d.release(target, true, digNew, digNew)
			out, err := d.run("", target, "--dry-run")
			if exitCode(err) != 1 || !strings.Contains(out, target+" is OLDER than the running "+old) {
				t.Fatalf("a date-form development target over %s is a downgrade: %v\n%s", old, err, out)
			}
		})
	}
}
