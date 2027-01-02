package test

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

const (
	testProbeSQL = `SELECT COUNT(*) FROM pragma_table_info('projects') WHERE name = 'identifier_hash';
`
	testUpgradeSQL = `ALTER TABLE projects DROP COLUMN identifier_hash;
`
	testRollbackSQL = `ALTER TABLE projects ADD COLUMN identifier_hash TEXT NOT NULL DEFAULT '';
`
)

type sqlVer struct{ ver, upgrade, rollback, probe string }

func newSQLWorld(t *testing.T, upgradeSQL string, oldShape bool) *deployWorld {
	t.Helper()
	var cols []string
	if oldShape {
		cols = []string{"identifier_hash"}
	}
	return newSQLWorldVers(t, "v2.2.1", []string{"v2.3.0"},
		[]sqlVer{{"v2.3.0", upgradeSQL, testRollbackSQL, testProbeSQL}}, cols)
}

func newSQLWorldVers(t *testing.T, oldVer string, releases []string, vers []sqlVer, oldCols []string) *deployWorld {
	t.Helper()
	d := newDeployWorld(t, oldVer)
	for _, v := range vers {
		dir := filepath.Join(d.repo, "deploy", "sql", v.ver)
		wf(t, filepath.Join(dir, "upgrade.sql"), v.upgrade, 0o644)
		wf(t, filepath.Join(dir, "rollback.sql"), v.rollback, 0o644)
		wf(t, filepath.Join(dir, "probe.sql"), v.probe, 0o644)
	}
	d.git("add", "-A")
	d.git("commit", "-q", "-m", "sql")
	d.release(oldVer)
	for _, r := range releases {
		d.release(r)
	}
	if err := os.RemoveAll(filepath.Join(d.repo, "deploy", "sql")); err != nil {
		t.Fatal(err)
	}
	for _, c := range oldCols {
		py := `import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute("ALTER TABLE projects ADD COLUMN %s TEXT" % sys.argv[2])
c.commit()`
		if out, err := exec.Command("python3", "-I", "-c", py, d.dbPath(), c).CombinedOutput(); err != nil {
			t.Fatalf("old-shape fixture: %v\n%s", err, out)
		}
	}
	return d
}

func (d *deployWorld) dbPath() string {
	return filepath.Join(d.w, "srv", "data", "aihub", "aihub.db")
}

func dbHasColumn(t *testing.T, dbPath string) bool {
	t.Helper()
	return dbHasCol(t, dbPath, "identifier_hash")
}

func dbHasCol(t *testing.T, dbPath, col string) bool {
	t.Helper()
	py := `import sqlite3, sys
cols = [r[1] for r in sqlite3.connect(sys.argv[1]).execute("pragma table_info(projects)")]
print("yes" if sys.argv[2] in cols else "no")`
	out, err := exec.Command("python3", "-I", "-c", py, dbPath, col).CombinedOutput()
	if err != nil {
		t.Fatalf("column probe: %v\n%s", err, out)
	}
	return strings.TrimSpace(string(out)) == "yes"
}

func hostSQLiteVersion(t *testing.T) string {
	t.Helper()
	cmd := exec.Command("python3", "-")
	cmd.Stdin = strings.NewReader("import sqlite3\nprint(sqlite3.sqlite_version)\n")
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("host sqlite version probe: %v", err)
	}
	return strings.TrimSpace(string(out))
}

func sqlRuns(d *deployWorld, file string) int {
	n := 0
	for _, ln := range strings.Split(d.logOf("log-ssh"), "\n") {
		if strings.HasPrefix(ln, "ssh python3 - ") && strings.Contains(ln, file) {
			n++
		}
	}
	return n
}

func sqlRunIndex(sshLog, file string) int {
	for _, ln := range strings.Split(sshLog, "\n") {
		if strings.HasPrefix(ln, "ssh python3 - ") && strings.Contains(ln, file) {
			return strings.Index(sshLog, ln)
		}
	}
	return -1
}

func TestDeployWindowAppliesUpgradeSQLInOrder(t *testing.T) {
	d := newSQLWorld(t, testUpgradeSQL, true)
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if err != nil {
		t.Fatalf("deploy failed: %v\n%s", err, out)
	}
	// A version literal would hold only on hosts whose SQLite happens to match it.
	gateNote := "server python3 sqlite3: " + hostSQLiteVersion(t) + " (>= 3.35: DROP COLUMN supported)"
	for _, want := range []string{
		gateNote,
		"upgrade SQL v2.3.0: not yet applied (probe: 1) - runs in the window",
		"upgrade SQL of v2.3.0 applied: SQL-OK",
		"downtime: ", "upgrade SQL:    applied v2.3.0",
		"deployed=v2.3.0 previous=v2.2.1",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	if dbHasColumn(t, d.dbPath()) {
		t.Error("identifier_hash still present after the window's upgrade SQL")
	}
	if n := sqlRuns(d, "v2.3.0-rollback.sql"); n != 0 {
		t.Errorf("rollback SQL executed on the happy path (%d)\n%s", n, d.logOf("log-ssh"))
	}
	sshLog := d.logOf("log-ssh")
	iProbe := sqlRunIndex(sshLog, "v2.3.0-probe.sql")
	iStop := strings.Index(sshLog, " aihub-app aihub 15\n")
	iSQL := sqlRunIndex(sshLog, "v2.3.0-upgrade.sql")
	iUp := strings.Index(sshLog, " aihub-app aihub 8080 5")
	if !(iProbe >= 0 && iProbe < iStop && iStop < iSQL && iSQL < iUp) {
		t.Errorf("wrong window order probe=%d stop=%d sql=%d up=%d\n%s", iProbe, iStop, iSQL, iUp, sshLog)
	}
}

func TestDeploySQLFailureRollsBackWithoutRollbackSQL(t *testing.T) {
	d := newSQLWorld(t, "ALTER TABLE projects DROP COLUMN no_such_column;\n", true)
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if exitCode(err) != 10 {
		t.Fatalf("want exit 10, got %v\n%s", err, out)
	}
	for _, want := range []string{
		"upgrade SQL of v2.3.0 failed (its transaction rolled back",
		"AUTOMATIC ROLLBACK to v2.2.1",
		"schema: untouched by the rollback (no upgrade SQL was applied this run)",
		"deployed=ROLLED_BACK previous=v2.2.1 attempted=v2.3.0",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	if n := sqlRuns(d, "v2.3.0-rollback.sql"); n != 0 {
		t.Errorf("rollback SQL ran although nothing was applied (%d)\n%s", n, d.logOf("log-ssh"))
	}
	if !dbHasColumn(t, d.dbPath()) {
		t.Error("the db changed despite the failed transaction")
	}
	if !strings.Contains(d.composeText(), "image: polyforge/aihub:v2.2.1") {
		t.Errorf("compose not rolled back:\n%s", d.composeText())
	}
	if n := strings.Count(d.logOf("log-docker"), " up -d --no-deps aihub"); n != 1 {
		t.Errorf("want exactly 1 compose up (the rollback's), got %d\n%s", n, d.logOf("log-docker"))
	}
	if !d.lockFree() {
		t.Errorf("the lock is still held after the script exited")
	}
}

func TestDeployPostSwapFailureRunsRollbackSQLBeforeOldImage(t *testing.T) {
	d := newSQLWorld(t, testUpgradeSQL, true)
	d.env = append(d.env, "FAKE_BAD_IMG=polyforge/aihub:v2.3.0")
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if exitCode(err) != 10 {
		t.Fatalf("want exit 10, got %v\n%s", err, out)
	}
	for _, want := range []string{
		"upgrade SQL of v2.3.0 applied: SQL-OK",
		"rollback SQL: applying deploy/sql/v2.3.0/rollback.sql (one transaction)",
		"schema: rolled back by the rollback.sql of v2.3.0",
		"deployed=ROLLED_BACK previous=v2.2.1 attempted=v2.3.0",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	if !dbHasColumn(t, d.dbPath()) {
		t.Error("identifier_hash missing after the rollback SQL - the old binary would not run")
	}
	sshLog := d.logOf("log-ssh")
	iSQL := sqlRunIndex(sshLog, "v2.3.0-upgrade.sql")
	iRb := sqlRunIndex(sshLog, "v2.3.0-rollback.sql")
	iSed := strings.Index(sshLog, "sed -i 's|image: polyforge/aihub:v2.3.0|image: polyforge/aihub:v2.2.1|'")
	iUpOld := strings.LastIndex(sshLog, " aihub-app aihub 8080 5")
	if !(iSQL >= 0 && iSQL < iRb && iRb < iSed && iSed < iUpOld) {
		t.Errorf("wrong rollback order sql=%d rollbacksql=%d sed=%d up=%d\n%s", iSQL, iRb, iSed, iUpOld, sshLog)
	}
	if !strings.Contains(d.composeText(), "image: polyforge/aihub:v2.2.1") {
		t.Errorf("compose not rolled back:\n%s", d.composeText())
	}
}

func TestDeployRefusesOldSQLiteBeforeWindow(t *testing.T) {
	d := newSQLWorld(t, testUpgradeSQL, true)
	d.env = append(d.env, "FAKE_SQLITE_VERSION=3.31.1")
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if exitCode(err) != 1 || !strings.Contains(out, "3.35") || !strings.Contains(out, "refusing BEFORE the window") {
		t.Fatalf("want exit 1 + the >= 3.35 refusal, got %v\n%s", err, out)
	}
	d.assertNothingMutated("v2.2.1")
	if m := d.serverDockerMutations(); len(m) != 0 {
		t.Errorf("server docker was changed: %v", m)
	}
	if strings.Contains(d.logOf("log-docker"), " stop -t ") {
		t.Errorf("the switch window was entered despite the refusal:\n%s", d.logOf("log-docker"))
	}
	if n := sqlRuns(d, "v2.3.0-upgrade.sql"); n != 0 {
		t.Errorf("upgrade SQL executed despite the refusal (%d)\n%s", n, d.logOf("log-ssh"))
	}
	if !dbHasColumn(t, d.dbPath()) {
		t.Error("the db changed despite the refusal")
	}
}

func TestDeployProbeSkipsAlreadyAppliedSQL(t *testing.T) {
	d := newSQLWorld(t, testUpgradeSQL, false)
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if err != nil {
		t.Fatalf("deploy failed: %v\n%s", err, out)
	}
	if !strings.Contains(out, "upgrade SQL v2.3.0: already applied (probe) - skipped") {
		t.Errorf("no probe skip note\n%s", out)
	}
	if n := sqlRuns(d, "v2.3.0-upgrade.sql"); n != 0 {
		t.Errorf("upgrade SQL executed although the probe reported applied (%d)\n%s", n, d.logOf("log-ssh"))
	}
	if dbHasColumn(t, d.dbPath()) {
		t.Error("the db changed although the SQL was skipped")
	}
}

func TestDeployDryRunStagesAndRunsNoSQL(t *testing.T) {
	d := newSQLWorld(t, testUpgradeSQL, true)
	out, err := d.run("", "v2.3.0", "--dry-run")
	if err != nil {
		t.Fatalf("dry-run failed: %v\n%s", err, out)
	}
	if !strings.Contains(out, "upgrade SQL candidates (dry-run - the probes run at deploy time): v2.3.0") {
		t.Errorf("no dry-run SQL candidates note\n%s", out)
	}
	if strings.Contains(d.logOf("log-ssh"), "aihub-sql-") {
		t.Errorf("the dry-run staged SQL files on the server:\n%s", d.logOf("log-ssh"))
	}
	if n := sqlRuns(d, "v2.3.0-probe.sql"); n != 0 {
		t.Errorf("the dry-run executed a probe (%d)\n%s", n, d.logOf("log-ssh"))
	}
	d.assertNothingMutated("v2.2.1")
}

// A lexical sort would put v0.3.10 first.

func colProbe(c string) string {
	return "SELECT COUNT(*) FROM pragma_table_info('projects') WHERE name = '" + c + "';\n"
}

func newGapWorld(t *testing.T, oldCols ...string) *deployWorld {
	t.Helper()
	return newSQLWorldVers(t, "v0.3.8", []string{"v0.3.9", "v0.3.10"}, []sqlVer{
		{"v0.3.9", "ALTER TABLE projects DROP COLUMN col_a;\n", "ALTER TABLE projects ADD COLUMN col_a TEXT;\n", colProbe("col_a")},
		{"v0.3.10", "ALTER TABLE projects DROP COLUMN col_b;\n", "ALTER TABLE projects ADD COLUMN col_b TEXT;\n", colProbe("col_b")},
	}, oldCols)
}

func stagingLeft(d *deployWorld) []string {
	m, _ := filepath.Glob(filepath.Join(filepath.Dir(filepath.Dir(d.dbPath())), "aihub-sql-*"))
	return m
}

func TestDeploySQLGapAppliesAscending(t *testing.T) {
	d := newGapWorld(t, "col_a", "col_b")
	out, err := d.run("", "v0.3.10", "--confirm", "v0.3.10")
	if err != nil {
		t.Fatalf("deploy failed: %v\n%s", err, out)
	}
	if !strings.Contains(out, "upgrade SQL:    applied v0.3.9 v0.3.10") {
		t.Errorf("summary lacks the ascending applied list\n%s", out)
	}
	sshLog := d.logOf("log-ssh")
	i9, i10 := sqlRunIndex(sshLog, "v0.3.9-upgrade.sql"), sqlRunIndex(sshLog, "v0.3.10-upgrade.sql")
	if !(i9 >= 0 && i9 < i10) {
		t.Errorf("want v0.3.9 upgrade before v0.3.10 (got %d, %d)\n%s", i9, i10, sshLog)
	}
	if dbHasCol(t, d.dbPath(), "col_a") || dbHasCol(t, d.dbPath(), "col_b") {
		t.Error("a gap version's upgrade SQL did not apply")
	}
	if left := stagingLeft(d); len(left) != 0 {
		t.Errorf("SQL staging dir left on the server: %v", left)
	}
}

func TestDeploySQLGapProbeSkipsAppliedVersion(t *testing.T) {
	d := newGapWorld(t, "col_b")
	out, err := d.run("", "v0.3.10", "--confirm", "v0.3.10")
	if err != nil {
		t.Fatalf("deploy failed: %v\n%s", err, out)
	}
	for _, want := range []string{
		"upgrade SQL v0.3.9: already applied (probe) - skipped",
		"upgrade SQL v0.3.10: not yet applied (probe: 1) - runs in the window",
		"upgrade SQL:    applied v0.3.10",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	if n := sqlRuns(d, "v0.3.9-upgrade.sql"); n != 0 {
		t.Errorf("the probe-applied v0.3.9 upgrade SQL ran (%d)", n)
	}
	if dbHasCol(t, d.dbPath(), "col_b") {
		t.Error("v0.3.10's upgrade SQL did not apply")
	}
}

func assertGapRolledBack(t *testing.T, d *deployWorld, out string) {
	t.Helper()
	sshLog := d.logOf("log-ssh")
	r10, r9 := sqlRunIndex(sshLog, "v0.3.10-rollback.sql"), sqlRunIndex(sshLog, "v0.3.9-rollback.sql")
	iSed := strings.Index(sshLog, "sed -i 's|image: polyforge/aihub:v0.3.10|image: polyforge/aihub:v0.3.8|'")
	if !(r10 >= 0 && r10 < r9 && r9 < iSed) {
		t.Errorf("want rollback v0.3.10 -> v0.3.9 -> old image (got %d, %d, %d)\n%s", r10, r9, iSed, sshLog)
	}
	if !dbHasCol(t, d.dbPath(), "col_a") || !dbHasCol(t, d.dbPath(), "col_b") {
		t.Error("the old shapes are not restored by the rollback SQL")
	}
	if !strings.Contains(out, "deployed=ROLLED_BACK previous=v0.3.8 attempted=v0.3.10") {
		t.Errorf("no rolled-back result line\n%s", out)
	}
	if left := stagingLeft(d); len(left) != 0 {
		t.Errorf("SQL staging dir left on the server after the rollback: %v", left)
	}
}

func TestDeploySQLGapRollbackDescending(t *testing.T) {
	d := newGapWorld(t, "col_a", "col_b")
	d.env = append(d.env, "FAKE_BAD_IMG=polyforge/aihub:v0.3.10")
	out, err := d.run("", "v0.3.10", "--confirm", "v0.3.10")
	if exitCode(err) != 10 {
		t.Fatalf("want exit 10, got %v\n%s", err, out)
	}
	assertGapRolledBack(t, d, out)
}

func TestDeploySQLConnectionDropAfterCommitStillRollsBack(t *testing.T) {
	d := newGapWorld(t, "col_a", "col_b")
	d.env = append(d.env, "FAKE_SSH_DROP_AFTER=v0.3.10-upgrade.sql")
	out, err := d.run("", "v0.3.10", "--confirm", "v0.3.10")
	if exitCode(err) != 10 {
		t.Fatalf("want exit 10, got %v\n%s", err, out)
	}
	if !strings.Contains(out, "upgrade SQL of v0.3.10 reported failure but the probe says it IS applied") {
		t.Errorf("no probe re-check note\n%s", out)
	}
	assertGapRolledBack(t, d, out)
}

func seedTable(t *testing.T, dbPath, name string, rows int) {
	t.Helper()
	py := `import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute('create table if not exists "%s"(id integer)' % sys.argv[2])
c.executemany('insert into "%s"(id) values (?)' % sys.argv[2], [(i,) for i in range(int(sys.argv[3]))])
c.commit()`
	if out, err := exec.Command("python3", "-I", "-c", py, dbPath, name, strconv.Itoa(rows)).CombinedOutput(); err != nil {
		t.Fatalf("seed %s: %v\n%s", name, err, out)
	}
}

func newDropWorld(t *testing.T, upgradeSQL string) *deployWorld {
	t.Helper()
	d := newSQLWorldVers(t, "v2.2.1", []string{"v2.3.0"}, []sqlVer{{"v2.3.0", upgradeSQL,
		"CREATE TABLE wi_ship_ledger(id integer);\nCREATE TABLE \"Core_Meta\"(id integer);\n",
		"SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'wi_ship_ledger';\n"}}, nil)
	seedTable(t, d.dbPath(), "wi_ship_ledger", 94)
	seedTable(t, d.dbPath(), "Core_Meta", 2)
	seedTable(t, d.dbPath(), "machines", 3)
	return d
}

const dropUpgradeSQL = `-- drops the dead ledger; DROP TABLE machines would be a comment here
/* DROP TABLE machines; */
DROP TABLE IF EXISTS wi_ship_ledger;
DROP TABLE
  IF EXISTS "Core_Meta";
`

func TestDeployVerifyExcludesTablesTheUpgradeDrops(t *testing.T) {
	d := newDropWorld(t, dropUpgradeSQL)
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if err != nil {
		t.Fatalf("deploy failed: %v\n%s", err, out)
	}
	for _, want := range []string{
		"table wi_ship_ledger dropped by the upgrade SQL (was 94) - expected",
		"table Core_Meta dropped by the upgrade SQL (was 2) - expected",
		"row counts >= baseline",
		"deployed=v2.3.0",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	for _, bad := range []string{"missing (was", "BELOW the baseline", "ROLLED_BACK", "dropped by the upgrade SQL (was 3)"} {
		if strings.Contains(out, bad) {
			t.Errorf("output carries %q\n%s", bad, out)
		}
	}
	if n := sqlRuns(d, "v2.3.0-rollback.sql"); n != 0 {
		t.Errorf("rollback SQL ran %d times on a good deploy", n)
	}
}

func TestDeployVerifyStillStrictForTablesTheUpgradeKeeps(t *testing.T) {
	d := newDropWorld(t, dropUpgradeSQL+"DELETE FROM machines;\n")
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if exitCode(err) != 10 {
		t.Fatalf("want exit 10, got %v\n%s", err, out)
	}
	for _, want := range []string{
		"table machines LOST rows: 0 < 3",
		"row counts after the swap are BELOW the baseline",
		"deployed=ROLLED_BACK previous=v2.2.1 attempted=v2.3.0",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	if strings.Contains(out, "table wi_ship_ledger missing") || strings.Contains(out, "table Core_Meta missing") {
		t.Errorf("a dropped table was still compared\n%s", out)
	}
	if n := sqlRuns(d, "v2.3.0-rollback.sql"); n != 1 {
		t.Errorf("rollback SQL ran %d times, want 1", n)
	}
}

func rebuildUpgradeSQL(where string) string {
	return "ALTER TABLE projects DROP COLUMN identifier_hash;\n" +
		"CREATE TABLE audit_log_new(id integer);\n" +
		"INSERT INTO audit_log_new SELECT id FROM audit_log" + where + ";\n" +
		"DROP TABLE audit_log;\n" +
		"ALTER TABLE audit_log_new RENAME TO audit_log;\n"
}

func newRebuildWorld(t *testing.T, upgradeSQL string) *deployWorld {
	t.Helper()
	d := newSQLWorldVers(t, "v2.2.1", []string{"v2.3.0"},
		[]sqlVer{{"v2.3.0", upgradeSQL, testRollbackSQL, testProbeSQL}}, []string{"identifier_hash"})
	seedTable(t, d.dbPath(), "audit_log", 5)
	return d
}

func TestDeployVerifyChecksRebuiltTables(t *testing.T) {
	t.Run("rebuild loses rows", func(t *testing.T) {
		d := newRebuildWorld(t, rebuildUpgradeSQL(" WHERE id >= 2"))
		out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
		if exitCode(err) != 10 {
			t.Fatalf("want exit 10, got %v\n%s", err, out)
		}
		for _, want := range []string{
			"table audit_log LOST rows: 3 < 5",
			"row counts after the swap are BELOW the baseline",
			"deployed=ROLLED_BACK previous=v2.2.1 attempted=v2.3.0",
		} {
			if !strings.Contains(out, want) {
				t.Errorf("output lacks %q\n%s", want, out)
			}
		}
		if strings.Contains(out, "table audit_log dropped by the upgrade SQL") {
			t.Errorf("a rebuilt table was exempted as dropped\n%s", out)
		}
		if n := sqlRuns(d, "v2.3.0-rollback.sql"); n != 1 {
			t.Errorf("rollback SQL ran %d times, want 1", n)
		}
	})
	t.Run("rebuild keeps rows", func(t *testing.T) {
		d := newRebuildWorld(t, rebuildUpgradeSQL(""))
		out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		for _, want := range []string{"row counts >= baseline", "deployed=v2.3.0"} {
			if !strings.Contains(out, want) {
				t.Errorf("output lacks %q\n%s", want, out)
			}
		}
		for _, bad := range []string{"dropped by the upgrade SQL", "ROLLED_BACK"} {
			if strings.Contains(out, bad) {
				t.Errorf("output carries %q\n%s", bad, out)
			}
		}
	})
}

func dbTableCols(t *testing.T, dbPath, table string) []string {
	t.Helper()
	py := `import sqlite3, sys
print(" ".join(r[1] for r in sqlite3.connect(sys.argv[1]).execute("pragma table_info(%s)" % sys.argv[2])))`
	out, err := exec.Command("python3", "-I", "-c", py, dbPath, table).CombinedOutput()
	if err != nil {
		t.Fatalf("columns of %s: %v\n%s", table, err, out)
	}
	return strings.Fields(string(out))
}

func hasCol(cols []string, c string) bool {
	for _, x := range cols {
		if x == c {
			return true
		}
	}
	return false
}

func realSQLOf(t *testing.T, ver, name string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "deploy", "sql", ver, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func newV0317World(t *testing.T) *deployWorld {
	t.Helper()
	return newSQLWorldVers(t, "v0.3.16", []string{"v0.3.17"}, []sqlVer{{"v0.3.17",
		realSQLOf(t, "v0.3.17", "upgrade.sql"), realSQLOf(t, "v0.3.17", "rollback.sql"), realSQLOf(t, "v0.3.17", "probe.sql")}}, nil)
}

func TestDeployV0317ProjectSettingsSQL(t *testing.T) {
	t.Run("good deploy", func(t *testing.T) {
		d := newV0317World(t)
		out, err := d.run("", "v0.3.17", "--confirm", "v0.3.17")
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		for _, want := range []string{
			"upgrade SQL v0.3.17: not yet applied (probe: 2) - runs in the window",
			"upgrade SQL:    applied v0.3.17", "deployed=v0.3.17 previous=v0.3.16",
		} {
			if !strings.Contains(out, want) {
				t.Errorf("output lacks %q\n%s", want, out)
			}
		}
		if cols := dbTableCols(t, d.dbPath(), "projects"); !hasCol(cols, "settings") || !hasCol(cols, "settings_rev") {
			t.Errorf("projects columns after deploy: %v", cols)
		}
	})
	t.Run("post-swap failure rolls it back", func(t *testing.T) {
		d := newV0317World(t)
		d.env = append(d.env, "FAKE_BAD_IMG=polyforge/aihub:v0.3.17")
		out, err := d.run("", "v0.3.17", "--confirm", "v0.3.17")
		if exitCode(err) != 10 {
			t.Fatalf("want exit 10, got %v\n%s", err, out)
		}
		if !strings.Contains(out, "schema: rolled back by the rollback.sql of v0.3.17") {
			t.Errorf("no schema rollback line\n%s", out)
		}
		if cols := dbTableCols(t, d.dbPath(), "projects"); hasCol(cols, "settings") || hasCol(cols, "settings_rev") {
			t.Errorf("projects columns after rollback: %v", cols)
		}
	})
}

func newV0318World(t *testing.T) *deployWorld { return newChatWorld(t, "v0.3.17", "v0.3.18", "") }

func newChatWorld(t *testing.T, from, ver, after string) *deployWorld {
	t.Helper()
	d := newSQLWorldVers(t, from, []string{ver}, []sqlVer{{ver,
		realSQLOf(t, ver, "upgrade.sql"), realSQLOf(t, ver, "rollback.sql"), realSQLOf(t, ver, "probe.sql")}}, nil)
	seed := realSQLOf(t, "v2.20.6", "upgrade.sql")
	seed = seed[strings.Index(seed, "CREATE TABLE IF NOT EXISTS conversations"):] + realSQLOf(t, "v2.20.7", "upgrade.sql") + realSQLOf(t, "v0.3.0", "upgrade.sql") + `
INSERT INTO conversations(id, kind, direct_key, created_at) VALUES ('conv_d','direct','u1-u2','2026-12-01T00:00:00Z');
INSERT INTO conversations(id, kind, name, created_by, created_at) VALUES ('conv_g','group','team','u1','2026-12-01T00:00:01Z');
INSERT INTO conversation_members(conversation_id, user_id, delivered_seq, read_seq, joined_at) VALUES
  ('conv_d','u1',0,1,'2026-12-01T00:00:00Z'), ('conv_d','u2',0,0,'2026-12-01T00:00:00Z'), ('conv_g','u1',1,2,'2026-12-01T00:00:01Z');
INSERT INTO messages(id, conversation_id, sender_id, text, created_at) VALUES
  ('msg_1','conv_d','u1','hi','2026-12-01T00:00:02Z'), ('msg_2','conv_g','u1','all','2026-12-01T00:00:03Z');
` + after
	py := `import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.executescript(sys.stdin.read())
c.commit()`
	cmd := exec.Command("python3", "-I", "-c", py, d.dbPath())
	cmd.Stdin = strings.NewReader(seed)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("chat fixture: %v\n%s", err, out)
	}
	return d
}

func chatRows(t *testing.T, dbPath string) string {
	t.Helper()
	py := `import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
for q in ("select id, kind, direct_key, name, created_by, created_at from conversations order by id",
          "select conversation_id, user_id, delivered_seq, read_seq, joined_at from conversation_members order by 1, 2",
          "select seq, id, conversation_id, sender_id, text, created_at from messages order by seq"):
    for r in c.execute(q): print(r)`
	out, err := exec.Command("python3", "-I", "-c", py, dbPath).CombinedOutput()
	if err != nil {
		t.Fatalf("chat rows: %v\n%s", err, out)
	}
	return string(out)
}

func TestDeployV0318AgentMailSQL(t *testing.T) {
	t.Run("good deploy", func(t *testing.T) {
		d := newV0318World(t)
		before := chatRows(t, d.dbPath())
		if n := strings.Count(before, "\n"); n != 7 {
			t.Fatalf("the fixture carries %d chat rows, want 7\n%s", n, before)
		}
		out, err := d.run("", "v0.3.18", "--confirm", "v0.3.18")
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		for _, want := range []string{
			"upgrade SQL v0.3.18: not yet applied (probe: 2) - runs in the window",
			"upgrade SQL:    applied v0.3.18", "deployed=v0.3.18 previous=v0.3.17",
		} {
			if !strings.Contains(out, want) {
				t.Errorf("output lacks %q\n%s", want, out)
			}
		}
		if got := chatRows(t, d.dbPath()); got != before {
			t.Errorf("chat rows after the deploy:\n%s\nwant\n%s", got, before)
		}
		if cols := dbTableCols(t, d.dbPath(), "conversations"); !hasCol(cols, "to_agent") || !hasCol(cols, "done_at") {
			t.Errorf("conversations columns after the deploy: %v", cols)
		}
		if cols := dbTableCols(t, d.dbPath(), "messages"); !hasCol(cols, "from_agent") || !hasCol(cols, "ai_drafted") {
			t.Errorf("messages columns after the deploy: %v", cols)
		}
		if cols := dbTableCols(t, d.dbPath(), "agents"); !hasCol(cols, "machine_id") {
			t.Errorf("agents columns after the deploy: %v", cols)
		}
	})
	t.Run("post-swap failure rolls it back and a retry applies it", func(t *testing.T) {
		d := newV0318World(t)
		before := chatRows(t, d.dbPath())
		env := d.env
		d.env = append(append([]string{}, env...), "FAKE_BAD_IMG=polyforge/aihub:v0.3.18")
		out, err := d.run("", "v0.3.18", "--confirm", "v0.3.18")
		if exitCode(err) != 10 {
			t.Fatalf("want exit 10, got %v\n%s", err, out)
		}
		if !strings.Contains(out, "schema: rolled back by the rollback.sql of v0.3.18") {
			t.Errorf("no schema rollback line\n%s", out)
		}
		if got := chatRows(t, d.dbPath()); got != before {
			t.Errorf("chat rows after the rollback:\n%s\nwant\n%s", got, before)
		}
		if cols := dbTableCols(t, d.dbPath(), "conversations"); hasCol(cols, "to_agent") || !hasCol(cols, "created_by") {
			t.Errorf("conversations columns after the rollback: %v", cols)
		}
		if cols := dbTableCols(t, d.dbPath(), "messages"); hasCol(cols, "from_agent") || hasCol(cols, "ai_drafted") {
			t.Errorf("messages columns after the rollback: %v", cols)
		}
		if cols := dbTableCols(t, d.dbPath(), "agents"); len(cols) != 0 {
			t.Errorf("the rollback left agents: %v", cols)
		}
		d.env = env
		out, err = d.run("", "v0.3.18", "--confirm", "v0.3.18")
		if err != nil || !strings.Contains(out, "upgrade SQL:    applied v0.3.18") {
			t.Fatalf("the retry: %v\n%s", err, out)
		}
		if got := chatRows(t, d.dbPath()); got != before {
			t.Errorf("chat rows after the retry:\n%s\nwant\n%s", got, before)
		}
	})
}

func TestDeployV0319ChatImagesSQL(t *testing.T) {
	world := func(t *testing.T) *deployWorld {
		return newChatWorld(t, "v0.3.18", "v0.3.19", realSQLOf(t, "v0.3.18", "upgrade.sql"))
	}
	t.Run("good deploy", func(t *testing.T) {
		d := world(t)
		before := chatRows(t, d.dbPath())
		out, err := d.run("", "v0.3.19", "--confirm", "v0.3.19")
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		for _, want := range []string{
			"upgrade SQL v0.3.19: not yet applied (probe: 1) - runs in the window",
			"upgrade SQL:    applied v0.3.19", "deployed=v0.3.19 previous=v0.3.18",
		} {
			if !strings.Contains(out, want) {
				t.Errorf("output lacks %q\n%s", want, out)
			}
		}
		if cols := dbTableCols(t, d.dbPath(), "message_images"); !hasCol(cols, "message_id") || !hasCol(cols, "deleted_at") {
			t.Errorf("message_images columns after the deploy: %v", cols)
		}
		if got := chatRows(t, d.dbPath()); got != before {
			t.Errorf("chat rows after the deploy:\n%s\nwant\n%s", got, before)
		}
	})
	t.Run("post-swap failure rolls it back and a retry applies it", func(t *testing.T) {
		d := world(t)
		before, env := chatRows(t, d.dbPath()), d.env
		d.env = append(append([]string{}, env...), "FAKE_BAD_IMG=polyforge/aihub:v0.3.19")
		out, err := d.run("", "v0.3.19", "--confirm", "v0.3.19")
		if exitCode(err) != 10 || !strings.Contains(out, "schema: rolled back by the rollback.sql of v0.3.19") {
			t.Fatalf("want exit 10 and a schema rollback line, got %v\n%s", err, out)
		}
		if cols := dbTableCols(t, d.dbPath(), "message_images"); len(cols) != 0 {
			t.Errorf("the rollback left message_images: %v", cols)
		}
		if got := chatRows(t, d.dbPath()); got != before {
			t.Errorf("chat rows after the rollback:\n%s\nwant\n%s", got, before)
		}
		d.env = env
		if out, err = d.run("", "v0.3.19", "--confirm", "v0.3.19"); err != nil || !strings.Contains(out, "upgrade SQL:    applied v0.3.19") {
			t.Fatalf("the retry: %v\n%s", err, out)
		}
	})
}

func TestDeployV0320SlackSQL(t *testing.T) {
	world := func(t *testing.T) *deployWorld {
		return newChatWorld(t, "v0.3.19", "v0.3.20", realSQLOf(t, "v0.3.18", "upgrade.sql")+realSQLOf(t, "v0.3.19", "upgrade.sql"))
	}
	t.Run("good deploy", func(t *testing.T) {
		d := world(t)
		before := chatRows(t, d.dbPath())
		out, err := d.run("", "v0.3.20", "--confirm", "v0.3.20")
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		for _, want := range []string{
			"upgrade SQL v0.3.20: not yet applied (probe: 1) - runs in the window",
			"upgrade SQL:    applied v0.3.20", "deployed=v0.3.20 previous=v0.3.19",
		} {
			if !strings.Contains(out, want) {
				t.Errorf("output lacks %q\n%s", want, out)
			}
		}
		if cols := dbTableCols(t, d.dbPath(), "slack_questions"); !hasCol(cols, "question_id") {
			t.Errorf("slack_questions columns after the deploy: %v", cols)
		}
		if cols := dbTableCols(t, d.dbPath(), "conversation_members"); !hasCol(cols, "slack_seq") || !hasCol(cols, "slack_off") {
			t.Errorf("conversation_members columns after the deploy: %v", cols)
		}
		if got := chatRows(t, d.dbPath()); got != before {
			t.Errorf("chat rows after the deploy:\n%s\nwant\n%s", got, before)
		}
	})
	t.Run("post-swap failure rolls it back and a retry applies it", func(t *testing.T) {
		d := world(t)
		before, env := chatRows(t, d.dbPath()), d.env
		d.env = append(append([]string{}, env...), "FAKE_BAD_IMG=polyforge/aihub:v0.3.20")
		out, err := d.run("", "v0.3.20", "--confirm", "v0.3.20")
		if exitCode(err) != 10 || !strings.Contains(out, "schema: rolled back by the rollback.sql of v0.3.20") {
			t.Fatalf("want exit 10 and a schema rollback line, got %v\n%s", err, out)
		}
		if cols := dbTableCols(t, d.dbPath(), "slack_users"); len(cols) != 0 {
			t.Errorf("the rollback left slack_users: %v", cols)
		}
		if cols := dbTableCols(t, d.dbPath(), "conversation_members"); hasCol(cols, "slack_seq") {
			t.Errorf("the rollback left slack_seq: %v", cols)
		}
		if got := chatRows(t, d.dbPath()); got != before {
			t.Errorf("chat rows after the rollback:\n%s\nwant\n%s", got, before)
		}
		d.env = env
		if out, err = d.run("", "v0.3.20", "--confirm", "v0.3.20"); err != nil || !strings.Contains(out, "upgrade SQL:    applied v0.3.20") {
			t.Fatalf("the retry: %v\n%s", err, out)
		}
	})
}

func threadBodies(t *testing.T, dbPath string) string {
	t.Helper()
	py := `import sqlite3, sys
print(",".join(r[0] for r in sqlite3.connect(sys.argv[1]).execute("select body from thread_comments order by seq")))`
	out, err := exec.Command("python3", "-I", "-c", py, dbPath).CombinedOutput()
	if err != nil {
		t.Fatalf("comments: %v\n%s", err, out)
	}
	return strings.TrimSpace(string(out))
}

func TestDeployV0321CommentsSQL(t *testing.T) {
	world := func(t *testing.T, after string) *deployWorld {
		return newChatWorld(t, "v0.3.20", "v0.3.21", realSQLOf(t, "v0.3.18", "upgrade.sql")+
			realSQLOf(t, "v0.3.19", "upgrade.sql")+realSQLOf(t, "v0.3.20", "upgrade.sql")+after)
	}
	t.Run("good deploy", func(t *testing.T) {
		d := world(t, "")
		before := chatRows(t, d.dbPath())
		out, err := d.run("", "v0.3.21", "--confirm", "v0.3.21")
		if err != nil {
			t.Fatalf("deploy failed: %v\n%s", err, out)
		}
		for _, want := range []string{
			"upgrade SQL v0.3.21: not yet applied (probe: 2) - runs in the window",
			"upgrade SQL:    applied v0.3.21", "deployed=v0.3.21 previous=v0.3.20",
		} {
			if !strings.Contains(out, want) {
				t.Errorf("output lacks %q\n%s", want, out)
			}
		}
		if cols := dbTableCols(t, d.dbPath(), "thread_comments"); !hasCol(cols, "work_item_id") || !hasCol(cols, "memory_id") {
			t.Errorf("thread_comments columns after the deploy: %v", cols)
		}
		if got := chatRows(t, d.dbPath()); got != before {
			t.Errorf("chat rows after the deploy:\n%s\nwant\n%s", got, before)
		}
	})
	t.Run("comments outlive a post-swap failure and the retry", func(t *testing.T) {
		d := world(t, realSQLOf(t, "v0.3.21", "upgrade.sql")+`
INSERT INTO thread_comments(id, work_item_id, author, body, created_at) VALUES ('cmt_1','wi_1','u1','first','2026-12-29T00:00:00Z');
INSERT INTO thread_comments(id, memory_id, author, body, created_at) VALUES ('cmt_2','mem_1','u2','second','2026-12-29T00:00:01Z');
`+realSQLOf(t, "v0.3.21", "rollback.sql"))
		env := d.env
		d.env = append(append([]string{}, env...), "FAKE_BAD_IMG=polyforge/aihub:v0.3.21")
		out, err := d.run("", "v0.3.21", "--confirm", "v0.3.21")
		if exitCode(err) != 10 || !strings.Contains(out, "schema: rolled back by the rollback.sql of v0.3.21") {
			t.Fatalf("want exit 10 and a schema rollback line, got %v\n%s", err, out)
		}
		if got := threadBodies(t, d.dbPath()); got != "first,second" {
			t.Errorf("comments after the rollback: %q", got)
		}
		d.env = env
		if out, err = d.run("", "v0.3.21", "--confirm", "v0.3.21"); err != nil || !strings.Contains(out, "upgrade SQL:    applied v0.3.21") {
			t.Fatalf("the retry: %v\n%s", err, out)
		}
		if got := threadBodies(t, d.dbPath()); got != "first,second" {
			t.Errorf("comments after the retry: %q", got)
		}
	})
}

func TestDeployV0322JiraSQL(t *testing.T) {
	world := func(t *testing.T) *deployWorld {
		return newChatWorld(t, "v0.3.21", "v0.3.22", realSQLOf(t, "v0.3.18", "upgrade.sql")+realSQLOf(t, "v0.3.19", "upgrade.sql")+
			realSQLOf(t, "v0.3.20", "upgrade.sql")+realSQLOf(t, "v0.3.21", "upgrade.sql")+`
INSERT INTO thread_comments(id, work_item_id, author, body, created_at) VALUES ('cmt_1','wi_1','u1','first','2026-12-29T00:00:00Z');
`)
	}
	tables := func(t *testing.T, d *deployWorld) (n int) {
		for _, name := range []string{"jira_users", "jira_projects", "jira_issues"} {
			if len(dbTableCols(t, d.dbPath(), name)) > 0 {
				n++
			}
		}
		return n
	}
	d := world(t)
	before, env := chatRows(t, d.dbPath()), d.env
	kept := func(when string) {
		t.Helper()
		if got := chatRows(t, d.dbPath()); got != before {
			t.Errorf("chat rows %s:\n%s\nwant\n%s", when, got, before)
		}
		if got := threadBodies(t, d.dbPath()); got != "first" {
			t.Errorf("comments %s: %q", when, got)
		}
	}
	d.env = append(append([]string{}, env...), "FAKE_BAD_IMG=polyforge/aihub:v0.3.22")
	out, err := d.run("", "v0.3.22", "--confirm", "v0.3.22")
	if exitCode(err) != 10 || !strings.Contains(out, "schema: rolled back by the rollback.sql of v0.3.22") {
		t.Fatalf("want exit 10 and a schema rollback line, got %v\n%s", err, out)
	}
	if n := tables(t, d); n != 0 {
		t.Errorf("the rollback left %d Jira tables", n)
	}
	kept("after the rollback")
	d.env = env
	out, err = d.run("", "v0.3.22", "--confirm", "v0.3.22")
	if err != nil {
		t.Fatalf("deploy failed: %v\n%s", err, out)
	}
	for _, want := range []string{
		"upgrade SQL v0.3.22: not yet applied (probe: 3) - runs in the window",
		"upgrade SQL:    applied v0.3.22", "deployed=v0.3.22 previous=v0.3.21",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	if n := tables(t, d); n != 3 {
		t.Errorf("%d Jira tables after the deploy, want 3", n)
	}
	kept("after the deploy")
}

func TestDeployV0323JiraCommentsSQL(t *testing.T) {
	d := newChatWorld(t, "v0.3.22", "v0.3.23", realSQLOf(t, "v0.3.18", "upgrade.sql")+realSQLOf(t, "v0.3.19", "upgrade.sql")+
		realSQLOf(t, "v0.3.20", "upgrade.sql")+realSQLOf(t, "v0.3.21", "upgrade.sql")+realSQLOf(t, "v0.3.22", "upgrade.sql")+`
INSERT INTO thread_comments(id, work_item_id, author, body, created_at) VALUES ('cmt_1','wi_1','u1','first','2026-12-29T00:00:00Z');
`)
	env := d.env
	d.env = append(append([]string{}, env...), "FAKE_BAD_IMG=polyforge/aihub:v0.3.23")
	out, err := d.run("", "v0.3.23", "--confirm", "v0.3.23")
	if exitCode(err) != 10 || !strings.Contains(out, "schema: rolled back by the rollback.sql of v0.3.23") {
		t.Fatalf("want exit 10 and a schema rollback line, got %v\n%s", err, out)
	}
	if cols := dbTableCols(t, d.dbPath(), "jira_comments"); len(cols) != 0 {
		t.Errorf("the rollback left jira_comments: %v", cols)
	}
	d.env = env
	if out, err = d.run("", "v0.3.23", "--confirm", "v0.3.23"); err != nil || !strings.Contains(out, "upgrade SQL:    applied v0.3.23") {
		t.Fatalf("the retry: %v\n%s", err, out)
	}
	if cols := dbTableCols(t, d.dbPath(), "jira_comments"); !hasCol(cols, "comment_id") {
		t.Errorf("jira_comments columns after the deploy: %v", cols)
	}
	if got := threadBodies(t, d.dbPath()); got != "first" {
		t.Errorf("comments after the deploy: %q", got)
	}
}

func TestDeployV0324SharedItemsSQL(t *testing.T) {
	d := newChatWorld(t, "v0.3.23", "v0.3.24", realSQLOf(t, "v0.3.18", "upgrade.sql")+realSQLOf(t, "v0.3.19", "upgrade.sql")+
		realSQLOf(t, "v0.3.20", "upgrade.sql")+realSQLOf(t, "v0.3.21", "upgrade.sql")+realSQLOf(t, "v0.3.22", "upgrade.sql")+
		realSQLOf(t, "v0.3.23", "upgrade.sql")+`
INSERT INTO thread_comments(id, work_item_id, author, body, created_at) VALUES ('cmt_1','wi_1','u1','first','2026-12-29T00:00:00Z');
`)
	env := d.env
	d.env = append(append([]string{}, env...), "FAKE_BAD_IMG=polyforge/aihub:v0.3.24")
	out, err := d.run("", "v0.3.24", "--confirm", "v0.3.24")
	if exitCode(err) != 10 || !strings.Contains(out, "schema: rolled back by the rollback.sql of v0.3.24") {
		t.Fatalf("want exit 10 and a schema rollback line, got %v\n%s", err, out)
	}
	if cols := dbTableCols(t, d.dbPath(), "shared_items"); len(cols) != 0 {
		t.Errorf("the rollback left shared_items: %v", cols)
	}
	if cols := dbTableCols(t, d.dbPath(), "agent_starts"); len(cols) != 0 {
		t.Errorf("the rollback left agent_starts: %v", cols)
	}
	if got := threadBodies(t, d.dbPath()); got != "first" {
		t.Errorf("comments after the rollback: %q", got)
	}
	d.env = env
	if out, err = d.run("", "v0.3.24", "--confirm", "v0.3.24"); err != nil || !strings.Contains(out, "upgrade SQL:    applied v0.3.24") {
		t.Fatalf("the retry: %v\n%s", err, out)
	}
	if cols := dbTableCols(t, d.dbPath(), "shared_items"); !hasCol(cols, "kind") || !hasCol(cols, "hash") {
		t.Errorf("shared_items columns after the deploy: %v", cols)
	}
	if cols := dbTableCols(t, d.dbPath(), "agent_starts"); !hasCol(cols, "agent_id") || !hasCol(cols, "recorded_at") {
		t.Errorf("agent_starts columns after the deploy: %v", cols)
	}
	if got := threadBodies(t, d.dbPath()); got != "first" {
		t.Errorf("comments after the deploy: %q", got)
	}
}

func sqliteQuery(t *testing.T, dbPath, stmt string) string {
	t.Helper()
	py := `import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
rows = db.execute(sys.argv[2]).fetchall()
db.commit()
print("\n".join("|".join(str(c) for c in r) for r in rows))`
	out, err := exec.Command("python3", "-I", "-c", py, dbPath, stmt).CombinedOutput()
	if err != nil {
		t.Fatalf("sqlite %q: %v\n%s", stmt, err, out)
	}
	return strings.TrimSpace(string(out))
}

func TestDeployV0325SharedAutomationSQL(t *testing.T) {
	d := newChatWorld(t, "v0.3.24", "v0.3.25", realSQLOf(t, "v0.3.18", "upgrade.sql")+realSQLOf(t, "v0.3.19", "upgrade.sql")+
		realSQLOf(t, "v0.3.20", "upgrade.sql")+realSQLOf(t, "v0.3.21", "upgrade.sql")+realSQLOf(t, "v0.3.22", "upgrade.sql")+
		realSQLOf(t, "v0.3.23", "upgrade.sql")+realSQLOf(t, "v0.3.24", "upgrade.sql")+`
INSERT INTO shared_items(kind, user_id, item, name, note, version, content, hash, shared_at)
  VALUES ('agent', 'u1', 'coder', 'Coder', 'note', '20261231.1', '{}', 'h1', '2026-12-31T00:00:00Z');
`)
	env := d.env
	d.env = append(append([]string{}, env...), "FAKE_BAD_IMG=polyforge/aihub:v0.3.25")
	out, err := d.run("", "v0.3.25", "--confirm", "v0.3.25")
	if exitCode(err) != 10 || !strings.Contains(out, "schema: rolled back by the rollback.sql of v0.3.25") {
		t.Fatalf("want exit 10 and a schema rollback line, got %v\n%s", err, out)
	}
	if got := sqliteQuery(t, d.dbPath(), `SELECT COUNT(*) FROM shared_items WHERE kind='agent' AND item='coder'`); got != "1" {
		t.Errorf("existing share after rollback: %q", got)
	}
	d.env = env
	if out, err = d.run("", "v0.3.25", "--confirm", "v0.3.25"); err != nil || !strings.Contains(out, "upgrade SQL:    applied v0.3.25") {
		t.Fatalf("the retry: %v\n%s", err, out)
	}
	if got := sqliteQuery(t, d.dbPath(), `SELECT COUNT(*) FROM shared_items WHERE kind='agent' AND item='coder'`); got != "1" {
		t.Errorf("existing share after deploy: %q", got)
	}
	sqliteQuery(t, d.dbPath(), `INSERT INTO shared_items(kind, user_id, item, name, note, version, content, hash, shared_at) VALUES ('automation', 'u1', 'pr-watch', 'PR Watch', 'note', '20270101.1', '{}', 'h2', '2027-01-01T00:00:00Z')`)
	if got := sqliteQuery(t, d.dbPath(), `SELECT COUNT(*) FROM shared_items WHERE kind='automation'`); got != "1" {
		t.Errorf("automation share after deploy: %q", got)
	}
}

func TestDeployV0326SoftDeleteSQL(t *testing.T) {
	d := newSQLWorldVers(t, "v0.3.25", []string{"v0.3.26"}, []sqlVer{{"v0.3.26",
		realSQLOf(t, "v0.3.26", "upgrade.sql"), realSQLOf(t, "v0.3.26", "rollback.sql"), realSQLOf(t, "v0.3.26", "probe.sql")}}, nil)
	sqliteQuery(t, d.dbPath(), `INSERT INTO projects(id) VALUES (1), (2)`)
	env := d.env
	d.env = append(append([]string{}, env...), "FAKE_BAD_IMG=polyforge/aihub:v0.3.26")
	out, err := d.run("", "v0.3.26", "--confirm", "v0.3.26")
	if exitCode(err) != 10 || !strings.Contains(out, "schema: rolled back by the rollback.sql of v0.3.26") {
		t.Fatalf("want exit 10 and a schema rollback line, got %v\n%s", err, out)
	}
	if cols := dbTableCols(t, d.dbPath(), "projects"); hasCol(cols, "deleted_at") {
		t.Errorf("projects columns after rollback: %v", cols)
	}
	if got := sqliteQuery(t, d.dbPath(), `SELECT COUNT(*) FROM projects`); got != "2" {
		t.Errorf("projects rows after rollback: %q, want 2", got)
	}
	d.env = env
	if out, err = d.run("", "v0.3.26", "--confirm", "v0.3.26"); err != nil || !strings.Contains(out, "upgrade SQL:    applied v0.3.26") {
		t.Fatalf("the retry: %v\n%s", err, out)
	}
	if cols := dbTableCols(t, d.dbPath(), "projects"); !hasCol(cols, "deleted_at") {
		t.Errorf("projects columns after deploy: %v", cols)
	}
	if got := sqliteQuery(t, d.dbPath(), `SELECT COUNT(*) FROM projects WHERE deleted_at IS NULL`); got != "2" {
		t.Errorf("null deleted_at rows after deploy: %q, want 2", got)
	}
}

// The newest dir the v0.3.0-rc.1 tag shipped: a later dir in the tree would be taken as the scenarios' own schema.
const rc1SQLThrough = "v0.3.1"

func copyRealSQLTree(t *testing.T, d *deployWorld) {
	t.Helper()
	copySQLTreeThrough(t, filepath.Join("..", "deploy", "sql"), filepath.Join(d.repo, "deploy", "sql"), rc1SQLThrough)
}

func sqlDirVersion(name string) (v [3]int, ok bool) {
	parts := strings.Split(strings.TrimPrefix(name, "v"), ".")
	if !strings.HasPrefix(name, "v") || len(parts) != 3 {
		return v, false
	}
	for i, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return v, false
		}
		v[i] = n
	}
	return v, true
}

func copySQLTreeThrough(t *testing.T, src, dst, through string) {
	t.Helper()
	limit, ok := sqlDirVersion(through)
	if !ok {
		t.Fatalf("copySQLTreeThrough: %q is not a deploy/sql version", through)
	}
	entries, err := os.ReadDir(src)
	if err != nil {
		t.Fatalf("read %s: %v", src, err)
	}
	for _, e := range entries {
		v, ok := sqlDirVersion(e.Name())
		if !e.IsDir() || !ok {
			continue
		}
		after := v[0] > limit[0] || v[0] == limit[0] && (v[1] > limit[1] || v[1] == limit[1] && v[2] > limit[2])
		if after && v[0] != 2 {
			continue
		}
		files, err := os.ReadDir(filepath.Join(src, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(dst, e.Name()), 0o755); err != nil {
			t.Fatal(err)
		}
		for _, f := range files {
			raw, err := os.ReadFile(filepath.Join(src, e.Name(), f.Name()))
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dst, e.Name(), f.Name()), raw, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestDeployVersionOrderIsPlainSemVer(t *testing.T) {
	d := newDeployWorld(t, "v2.20.22")
	d.release("v2.20.22", "v0.3.0")
	out, err := d.run("", "v0.3.0", "--confirm", "v0.3.0")
	if exitCode(err) != 1 || !strings.Contains(out, "v0.3.0 is OLDER than the running v2.20.22 (--on-server only upgrades)") {
		t.Fatalf("want exit 1 + the downgrade refusal, got %v\n%s", err, out)
	}
	d.assertNothingMutated("v2.20.22")
}
