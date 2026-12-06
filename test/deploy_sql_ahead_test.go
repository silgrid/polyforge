package test

// deploy_sql_ahead_test.go — deploy.sh applies the schema its target
// carries (polyforge#301 REG-SCOPE, rule 甲, owner 12-06): every
// deploy/sql/<v> directory of the target's own tree that sorts after the
// target (and after the running version) on the target's major line is an
// upgrade candidate its probe judges, as `pf aihub migrate` compares the
// embedded set with the store — so v0.3.0-rc.1 (and a dev target) brings
// deploy/sql/v0.3.1 to a shared AIHub, never a retired v2.x directory; and
// a downgrade is refused only when the running version's tree carries a
// deploy/sql directory the target's tree does not.

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// aheadCandidates answers the dry-run's SQL candidate list.
func aheadCandidates(t *testing.T, out string) string {
	t.Helper()
	const line = "upgrade SQL candidates (dry-run - the probes run at deploy time): "
	i := strings.Index(out, line)
	if i < 0 {
		t.Fatalf("dry-run names no SQL candidate:\n%s", out)
	}
	return strings.TrimSpace(strings.SplitN(out[i+len(line):], "\n", 2)[0])
}

// realTreeWorld: the server runs running; the deployer repo carries the
// real deploy/sql tree (retired v2.x and v0.2.x directories included),
// released as running and as each of tags, all on that one tree.
func realTreeWorld(t *testing.T, running string, tags ...string) *deployWorld {
	t.Helper()
	d := newDeployWorld(t, running)
	copyRealSQLTree(t, d)
	d.git("add", "-A")
	d.git("commit", "-q", "-m", "real deploy/sql")
	d.release(running, true, digOld, digOld)
	for _, tag := range tags {
		d.release(tag, true, digNew, digNew)
	}
	return d
}

func TestDeployTargetCarriesItsAheadSchema(t *testing.T) {
	for _, c := range []struct{ name, running, target, want string }{
		// the shared AIHubs today: dev.31 running, the beta's rc target
		{"an rc target over dev.31", "v0.3.0-dev.31", "v0.3.0-rc.1", "v0.3.0 v0.3.1"},
		// a dev target likewise (dev.31 used to leave v0.3.1 out)
		{"a dev target over a dev build", "v0.3.0-dev.30", "v0.3.0-dev.31", "v0.3.0 v0.3.1"},
		// the formal release after the beta: its own tag's dir and the one ahead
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

// aheadWorld: dev.31 running on a store a dev.31 binary opened (the three
// registry tables empty, no work_items.lane_pin); the tree carries a v0.3.0
// dir its probe always calls applied (the fixture db is no real v0.3.0
// store) and the real v0.3.1 dir; v0.3.0-rc.1 and v0.3.0 are released on it.
func aheadWorld(t *testing.T) *deployWorld {
	t.Helper()
	d := newDeployWorld(t, "v0.3.0-dev.31")
	dir := filepath.Join(d.repo, "deploy", "sql", "v0.3.0")
	wf(t, filepath.Join(dir, "upgrade.sql"), "SELECT 1;\n", 0o644)
	wf(t, filepath.Join(dir, "rollback.sql"), "SELECT 1;\n", 0o644)
	wf(t, filepath.Join(dir, "probe.sql"), "SELECT 0;\n", 0o644)
	real := filepath.Join("..", "deploy", "sql", "v0.3.1")
	for _, f := range []string{"upgrade.sql", "rollback.sql", "probe.sql"} {
		b, err := os.ReadFile(filepath.Join(real, f))
		if err != nil {
			t.Fatal(err)
		}
		wf(t, filepath.Join(d.repo, "deploy", "sql", "v0.3.1", f), string(b), 0o644)
	}
	d.git("add", "-A")
	d.git("commit", "-q", "-m", "sql v0.3.0 (applied) and the real v0.3.1")
	d.release("v0.3.0-dev.31", true, digOld, digOld)
	d.release("v0.3.0-rc.1", true, digNew, digNew)
	py := `import sqlite3, sys
sql = open(sys.argv[2]).read().replace("ALTER TABLE work_items ADD COLUMN lane_pin TEXT;", "")
c = sqlite3.connect(sys.argv[1])
c.executescript(sql)
c.commit()`
	if out, err := exec.Command("python3", "-I", "-c", py, d.dbPath(), filepath.Join(real, "upgrade.sql")).CombinedOutput(); err != nil {
		t.Fatalf("dev.31 tables fixture: %v\n%s", err, out)
	}
	return d
}

func TestDeployRcOverDev31AppliesV031(t *testing.T) {
	t.Run("applied in the window, then skipped by the formal release", func(t *testing.T) {
		d := aheadWorld(t)
		out, err := d.run("", "v0.3.0-rc.1", "--confirm", "v0.3.0-rc.1")
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		for _, want := range []string{
			"upgrade SQL v0.3.0: already applied (probe) - skipped",
			"upgrade SQL v0.3.1: not yet applied (probe: 1)",
			"upgrade SQL:    applied v0.3.1",
			"deployed=v0.3.0-rc.1 previous=v0.3.0-dev.31",
		} {
			if !strings.Contains(out, want) {
				t.Errorf("output lacks %q\n%s", want, out)
			}
		}
		if n, col := registryShape(t, d.dbPath()); n != 3 || !col {
			t.Fatalf("after the window: %d registry tables, lane_pin %v; want 3 and true", n, col)
		}
		// the formal release after it: v0.3.1 is ahead again, and its probe skips it
		d.release("v0.3.0", true, digNew, digNew)
		out, err = d.run("", "v0.3.0", "--confirm", "v0.3.0")
		if err != nil {
			t.Fatalf("v0.3.0 over the rc failed: %v\n%s", err, out)
		}
		if !strings.Contains(out, "upgrade SQL v0.3.1: already applied (probe) - skipped") {
			t.Fatalf("the formal release must skip the applied v0.3.1:\n%s", out)
		}
	})
	t.Run("a post-swap failure rolls v0.3.1 back", func(t *testing.T) {
		d := aheadWorld(t)
		d.env = append(d.env, "FAKE_BAD_IMG=polyforge/aihub:v0.3.0-rc.1")
		out, err := d.run("", "v0.3.0-rc.1", "--confirm", "v0.3.0-rc.1")
		if exitCode(err) != 10 {
			t.Fatalf("want exit 10, got %v\n%s", err, out)
		}
		if !strings.Contains(out, "rollback SQL: applying deploy/sql/v0.3.1/rollback.sql (one transaction)") {
			t.Fatalf("the rollback SQL did not run:\n%s", out)
		}
		if n, col := registryShape(t, d.dbPath()); n != 0 || col {
			t.Fatalf("after the rollback: %d registry tables, lane_pin %v; want none (dev.31 recreates its empty tables)", n, col)
		}
	})
}

func TestDeployDowngradeComparesTheTwoTrees(t *testing.T) {
	t.Run("rc.1 back to dev.31: the same dirs, allowed with --force", func(t *testing.T) {
		d := realTreeWorld(t, "v0.3.0-rc.1", "v0.3.0-dev.31")
		out, err := d.run("", "v0.3.0-dev.31", "--dry-run", "--force")
		if err != nil || strings.Contains(out, "REFUSED") || !strings.Contains(out, "WARNING: downgrade v0.3.0-rc.1 -> v0.3.0-dev.31") {
			t.Fatalf("want an allowed downgrade: %v\n%s", err, out)
		}
	})
	t.Run("v0.3.1 back to an rc whose tree carries v0.3.1: allowed with --force", func(t *testing.T) {
		d := realTreeWorld(t, "v0.3.1", "v0.3.0-rc.1")
		out, err := d.run("", "v0.3.0-rc.1", "--dry-run", "--force")
		if err != nil || strings.Contains(out, "REFUSED") {
			t.Fatalf("the rc's binary carries v0.3.1's schema: want the downgrade allowed: %v\n%s", err, out)
		}
	})
	t.Run("a running tree with a dir the target lacks: refused even with --force", func(t *testing.T) {
		// rc.2 runs; its tree carries a v0.3.2 dir (ahead of it, no tag of its own) that rc.1's tree lacks
		d := newDeployWorld(t, "v0.3.0-rc.2")
		copyRealSQLTree(t, d)
		d.git("add", "-A")
		d.git("commit", "-q", "-m", "real deploy/sql")
		d.release("v0.3.0-rc.1", true, digOld, digOld)
		dir := filepath.Join(d.repo, "deploy", "sql", "v0.3.2")
		wf(t, filepath.Join(dir, "upgrade.sql"), "CREATE TABLE regscope_x (a TEXT);\n", 0o644)
		wf(t, filepath.Join(dir, "rollback.sql"), "DROP TABLE regscope_x;\n", 0o644)
		wf(t, filepath.Join(dir, "probe.sql"), "SELECT 1 - COUNT(*) FROM sqlite_master WHERE name = 'regscope_x';\n", 0o644)
		d.git("add", "-A")
		d.git("commit", "-q", "-m", "sql v0.3.2")
		d.release("v0.3.0-rc.2", true, digNew, digNew)
		out, err := d.run("", "v0.3.0-rc.1", "--dry-run", "--force")
		if exitCode(err) != 1 || !strings.Contains(out, "REFUSED: the downgrade v0.3.0-rc.2 -> v0.3.0-rc.1 crosses the schema change of v0.3.2") {
			t.Fatalf("want exit 1 + REFUSED naming v0.3.2, got %v\n%s", err, out)
		}
		d.assertNothingMutated("v0.3.0-rc.2")
	})
}
