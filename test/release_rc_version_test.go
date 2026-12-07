// carries: .polyforge/release.sh, .polyforge/deploy.sh, test/release_rc_version_test.go

package test

// polyforge#322 (BETA-VERSION): the beta ships as vX.Y.Z-rc.N on the dev
// channel - SemVer puts rc.N above every dev.N of its X.Y.Z (beta.N would
// sort below them). release.sh releases an rc tag like a dev one and ranks
// it by the same order; deploy.sh takes an rc target's core deploy/sql dir
// as a probe-judged candidate like a dev target's. The order chain here is
// the one packages/shared/test/versions.test.ts,
// apps/client/test/workstation-install.test.ts and
// tools/release/test/run-tests.sh check: every pair compares by position.

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

var releaseOrder = []string{"0.2.9", "0.3.0-dev.9", "0.3.0-dev.10", "0.3.0-dev.31", "0.3.0-rc.1", "0.3.0-rc.2", "0.3.0-rc.10",
	"0.3.0", "0.3.1-dev.1", "0.3.1-rc.1", "0.3.1", "0.10.0"}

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

// TestReleaseVersionOrderInDeployAndRelease: deploy.sh's vcmp and
// release.sh's devkey order the chain like SemVer - dev.N < rc.N < X.Y.Z.
func TestReleaseVersionOrderInDeployAndRelease(t *testing.T) {
	awkVar := scriptPart(t, ".polyforge/deploy.sh", regexp.MustCompile(`(?s)\nvcmp\(\) \{\n[^\n]*"\$(V[A-Z]+_AWK)"`))
	vcmp := scriptPart(t, ".polyforge/deploy.sh", regexp.MustCompile(`(?s)\n(`+awkVar+`='.*?'\n)`)) +
		scriptPart(t, ".polyforge/deploy.sh", regexp.MustCompile(`(?s)\n(vcmp\(\) \{\n.*?\n\}\n)`))
	devkey := scriptPart(t, ".polyforge/release.sh", regexp.MustCompile(`(?s)\n(devkey\(\) \{\n.*?\n\}\n)`))
	run := func(script string, args ...string) string {
		t.Helper()
		out, err := exec.Command("sh", append([]string{"-c", script, "sh"}, args...)...).Output()
		if err != nil {
			t.Fatalf("%v: %s", err, script)
		}
		return strings.TrimSpace(string(out))
	}
	keys := make([]string, len(releaseOrder))
	for i, v := range releaseOrder {
		keys[i] = run(devkey+`devkey "$1"`, "v"+v)
	}
	sign := func(n int) int {
		return map[bool]int{true: 1, false: 0}[n > 0] - map[bool]int{true: 1, false: 0}[n < 0]
	}
	for i, a := range releaseOrder {
		for j, b := range releaseOrder {
			want := sign(i - j)
			if got := run(vcmp+`vcmp "$1" "$2"`, "v"+a, "v"+b); got != fmt.Sprint(want) {
				t.Errorf("deploy.sh vcmp v%s v%s = %s, want %d", a, b, got, want)
			}
			if got := sign(strings.Compare(keys[i], keys[j])); got != want {
				t.Errorf("release.sh devkey v%s (%s) vs v%s (%s) = %d, want %d", a, keys[i], b, keys[j], got, want)
			}
		}
	}
}

// TestReleaseDevChannelTakesAnRcVersion: --channel dev releases
// vX.Y.Z-rc.N above every dev tag of its X.Y.Z (its previous release is the
// newest of them); a dev version below an rc tag is refused like any other
// version below a release tag; beta.N is no version of the channel.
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
	for _, c := range []struct{ name, version, want string }{
		{"a dev version below an rc tag", "v0.3.0-dev.32", "not above every release tag"},
		{"an older rc", "v0.3.0-rc.1", "not above every release tag"},
		{"beta is not a channel version", "v0.3.0-beta.1", "is not vX.Y.Z-dev.N or vX.Y.Z-rc.N"},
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
