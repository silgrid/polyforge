// carries: .polyforge/deploy.sh
package test

import (
	"path/filepath"
	"strings"
	"testing"
)

func aheadCandidates(t *testing.T, out string) string {
	t.Helper()
	const line = "upgrade SQL candidates (dry-run - the probes run at deploy time): "
	i := strings.Index(out, line)
	if i < 0 {
		t.Fatalf("dry-run names no SQL candidate:\n%s", out)
	}
	return strings.TrimSpace(strings.SplitN(out[i+len(line):], "\n", 2)[0])
}

func realTreeWorld(t *testing.T, running string, tags ...string) *deployWorld {
	t.Helper()
	d := newDeployWorld(t, running)
	copyRealSQLTree(t, d)
	d.git("add", "-A")
	d.git("commit", "-q", "-m", "real deploy/sql")
	d.release(running)
	for _, tag := range tags {
		d.release(tag)
	}
	return d
}

func TestDeployTargetCarriesItsAheadSchema(t *testing.T) {
	for _, c := range []struct{ name, running, target, want string }{
		{"an rc target over dev.31", "v0.3.0-dev.31", "v0.3.0-rc.1", "v0.3.0 v0.3.1"},
		{"a dev target over a dev build", "v0.3.0-dev.30", "v0.3.0-dev.31", "v0.3.0 v0.3.1"},
		{"the formal release over the rc", "v0.3.0-rc.1", "v0.3.0", "v0.3.0 v0.3.1"},
	} {
		t.Run(c.name, func(t *testing.T) {
			d := realTreeWorld(t, c.running, c.target)
			out, err := d.run("", c.target, "--dry-run")
			if err != nil || strings.Contains(out, "OLDER") {
				t.Fatalf("dry-run %s -> %s: %v\n%s", c.running, c.target, err, out)
			}
			if got := aheadCandidates(t, out); got != c.want {
				t.Fatalf("SQL candidates = %q, want %q (the target's own dirs ahead of it, never a retired v2.x one)\n%s", got, c.want, out)
			}
		})
	}
}

func TestDeployCandidatesReview(t *testing.T) {
	t.Run("a dir between running and target without a local tag still runs", func(t *testing.T) {
		d := realTreeWorld(t, "v0.3.0-dev.30", "v0.4.0")
		out, err := d.run("", "v0.4.0", "--dry-run")
		if err != nil {
			t.Fatalf("dry-run: %v\n%s", err, out)
		}
		if got := aheadCandidates(t, out); got != "v0.3.0 v0.3.1" {
			t.Fatalf("SQL candidates = %q, want \"v0.3.0 v0.3.1\" (every dir of the target's tree after the running version)\n%s", got, out)
		}
	})
	t.Run("v0.3.0 to v0.3.1: v0.3.1 once", func(t *testing.T) {
		d := realTreeWorld(t, "v0.3.0", "v0.3.1")
		out, _ := d.run("", "v0.3.1", "--dry-run")
		if got := aheadCandidates(t, out); got != "v0.3.1" {
			t.Fatalf("SQL candidates = %q, want \"v0.3.1\" exactly once\n%s", got, out)
		}
	})
	t.Run("a dir after the target on another major line, not the retired one: refused", func(t *testing.T) {
		d := newDeployWorld(t, "v0.3.0-dev.31")
		copyRealSQLTree(t, d)
		dir := filepath.Join(d.repo, "deploy", "sql", "v1.0.0")
		wf(t, filepath.Join(dir, "upgrade.sql"), "SELECT 1;\n", 0o644)
		wf(t, filepath.Join(dir, "rollback.sql"), "SELECT 1;\n", 0o644)
		wf(t, filepath.Join(dir, "probe.sql"), "SELECT 1;\n", 0o644)
		d.git("add", "-A")
		d.git("commit", "-q", "-m", "real deploy/sql and a v1.0.0 dir")
		d.release("v0.3.0-dev.31", "v0.3.0-rc.1")
		out, err := d.run("", "v0.3.0-rc.1", "--dry-run")
		if exitCode(err) != 1 || !strings.Contains(out, "REFUSED: deploy/sql/v1.0.0") {
			t.Fatalf("want exit 1 + a refusal naming deploy/sql/v1.0.0, got %v\n%s", err, out)
		}
	})
}
