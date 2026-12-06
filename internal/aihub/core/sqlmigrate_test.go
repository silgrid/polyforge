package core

// carries: internal/aihub/core/sqlmigrate.go, deploy/sql/embed.go, deploy/sql/*/probe.sql, deploy/sql/*/upgrade.sql, internal/aihub/core/sqlmigrate_test.go

// sqlmigrate_test.go — polyforge#286 (the host's built-in AIHub, P0 G2):
// the Go executor of deploy/sql, the in-process twin of deploy.sh's
// python runner.
//
//   - the contract: EVERY embedded deploy/sql version passes the Go
//     executor on a database at the schema before it — the populated
//     pre-#149 fixture, each earlier version applied by the executor
//     itself — its probe answering 0 afterwards, and a second pass over
//     the migrated store applies nothing (run-once);
//   - a store the Core DDL creates answers 0 to every probe (the store
//     `pf aihub init` creates carries every version — what it records);
//   - one version is one transaction: a failing script, a script that
//     leaves its probe nonzero, and an expected_deltas mismatch each
//     commit nothing; a matching declaration commits.

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"

	deploysql "github.com/silgrid/polyforge/deploy/sql"
)

// embeddedSQLVersion reads one version's files out of the embedded tree.
func embeddedSQLVersion(t *testing.T, name string) SQLVersion {
	t.Helper()
	v, err := LoadSQLVersion(deploysql.FS, name)
	if err != nil {
		t.Fatalf("embedded %v", err)
	}
	return v
}

// lineRank answers a release version's key in the order the directories
// were historically applied: the retired v2.x line first, then v0.2 and
// later (the kept old directories; deploy.sh itself orders plain SemVer).
func lineRank(t *testing.T, v string) [3]int {
	t.Helper()
	parts := strings.Split(strings.TrimPrefix(v, "v"), ".")
	if len(parts) != 3 {
		t.Fatalf("deploy/sql/%s is no vX.Y.Z release tag", v)
	}
	var k [3]int
	for i, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil {
			t.Fatalf("deploy/sql/%s is no vX.Y.Z release tag", v)
		}
		k[i] = n
	}
	if k[0] == 0 && k[1] >= 2 {
		k[0] = 1000
	}
	return k
}

// embeddedSQLNames answers every embedded version, ascending by line rank.
func embeddedSQLNames(t *testing.T) []string {
	t.Helper()
	entries, err := fs.ReadDir(deploysql.FS, ".")
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range entries {
		if e.IsDir() {
			out = append(out, e.Name())
		}
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := lineRank(t, out[i]), lineRank(t, out[j])
		for k := range a {
			if a[k] != b[k] {
				return a[k] < b[k]
			}
		}
		return false
	})
	return out
}

func TestDeploySQLGoExecutorContract(t *testing.T) {
	names := embeddedSQLNames(t)
	// the embedded tree is the repo's deploy/sql, in the order the
	// per-version upgrade tests (sqlVers) apply it
	if strings.Join(names, " ") != strings.Join(sqlVers, " ") {
		t.Fatalf("embedded deploy/sql versions = %v, want the repo's %v in that order", names, sqlVers)
	}
	dataDir, raw := oldSchemaDB(t, true)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		v := embeddedSQLVersion(t, name)
		applied, err := MigrateVersion(dataDir, v)
		if err != nil {
			t.Fatalf("deploy/sql/%s on the store at the schema before it: the Go executor refused: %v", name, err)
		}
		if !applied {
			t.Fatalf("deploy/sql/%s: its probe answered 0 on the store at the schema before it — the version was never exercised", name)
		}
		db, err := OpenMigration(dataDir)
		if err != nil {
			t.Fatal(err)
		}
		n, err := ProbeSQLVersion(db, v)
		db.Close()
		if err != nil || n != 0 {
			t.Fatalf("deploy/sql/%s: the probe answers %d (%v) after the executor applied it, want 0", name, n, err)
		}
	}
	// run-once: a second pass over the migrated store applies nothing
	for _, name := range names {
		if applied, err := MigrateVersion(dataDir, embeddedSQLVersion(t, name)); err != nil || applied {
			t.Fatalf("deploy/sql/%s on the migrated store: applied=%v err=%v, want a probe-0 skip", name, applied, err)
		}
	}
	// the current code opens the migrated store
	db, err := Open(dataDir)
	if err != nil {
		t.Fatalf("the current Core must open the store the executor migrated: %v", err)
	}
	db.Close()
}

func TestFreshStoreProbesAnswerZero(t *testing.T) {
	dir := t.TempDir()
	db, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, name := range embeddedSQLNames(t) {
		n, err := ProbeSQLVersion(db, embeddedSQLVersion(t, name))
		if err != nil || n != 0 {
			t.Fatalf("deploy/sql/%s: the probe answers %d (%v) on a store the Core DDL created, want 0 — the DDL must carry every version", name, n, err)
		}
	}
}

func TestMigrateVersionOneTransaction(t *testing.T) {
	// a synthetic version on a fresh store: users gains a column; the
	// probe answers 1 until it exists
	const probe = `SELECT CASE WHEN (SELECT COUNT(*) FROM pragma_table_info('users') WHERE name='t_note') = 1 THEN 0 ELSE 1 END;`
	fresh := func(t *testing.T) string {
		t.Helper()
		dir := t.TempDir()
		db, err := Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO users(id, display_name, kind, role, created_at) VALUES ('u1','one','human','writer','2026-12-01T00:00:00Z'),('u2','two','human','writer','2026-12-01T00:00:00Z')`); err != nil {
			t.Fatal(err)
		}
		db.Close()
		return dir
	}
	hasColumn := func(t *testing.T, dir string) bool {
		t.Helper()
		db, err := OpenMigration(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('users') WHERE name='t_note'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n == 1
	}
	users := func(t *testing.T, dir string) int {
		t.Helper()
		db, err := OpenMigration(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	t.Run("a failing script commits nothing", func(t *testing.T) {
		dir := fresh(t)
		_, err := MigrateVersion(dir, SQLVersion{Name: "v0.9.1", Probe: probe,
			Upgrade: "ALTER TABLE users ADD COLUMN t_note TEXT;\nINSERT INTO no_such_table VALUES (1);\n"})
		if err == nil || !strings.Contains(err.Error(), "nothing of it applied") {
			t.Fatalf("a failing upgrade.sql must refuse naming the rollback: %v", err)
		}
		if !errors.Is(err, ErrVersionAbsent) || errors.Is(err, ErrCommitUnknown) {
			t.Fatalf("a script that rolled back after a nonzero probe proves the version absent: %v", err)
		}
		if hasColumn(t, dir) {
			t.Fatal("the failing script's first statement survived — the version must be one transaction")
		}
	})

	t.Run("a script that leaves its probe nonzero commits nothing", func(t *testing.T) {
		dir := fresh(t)
		_, err := MigrateVersion(dir, SQLVersion{Name: "v0.9.1", Probe: probe,
			Upgrade: "ALTER TABLE users ADD COLUMN t_other TEXT;\n"})
		if err == nil || !strings.Contains(err.Error(), "after upgrade.sql") {
			t.Fatalf("a probe still nonzero after the script must refuse: %v", err)
		}
		if !errors.Is(err, ErrVersionAbsent) {
			t.Fatalf("a refused post-probe rolls back a version found absent: %v", err)
		}
		db, err := OpenMigration(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var n int
		_ = db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('users') WHERE name='t_other'`).Scan(&n)
		if n != 0 {
			t.Fatal("the script's change survived a nonzero post-probe")
		}
	})

	t.Run("expected_deltas: a mismatch commits nothing, a match commits", func(t *testing.T) {
		dir := fresh(t)
		v := SQLVersion{Name: "v0.9.1", Probe: probe,
			Upgrade:        "ALTER TABLE users ADD COLUMN t_note TEXT;\nDELETE FROM users WHERE id='u2';\n",
			ExpectedDeltas: "# the migration drops one user\nusers: -2\n"}
		if _, err := MigrateVersion(dir, v); err == nil || !strings.Contains(err.Error(), "expected_deltas declares -2") || !errors.Is(err, ErrVersionAbsent) {
			t.Fatalf("a declared delta the script does not produce must refuse, the version found absent: %v", err)
		}
		if hasColumn(t, dir) || users(t, dir) != 2 {
			t.Fatal("a delta mismatch must commit nothing")
		}
		v.ExpectedDeltas = "users: -1\n"
		if applied, err := MigrateVersion(dir, v); err != nil || !applied {
			t.Fatalf("the matching declaration must commit: applied=%v err=%v", applied, err)
		}
		if !hasColumn(t, dir) || users(t, dir) != 1 {
			t.Fatal("the committed version must carry its change")
		}
		v.ExpectedDeltas = "users -1\n"
		if _, err := MigrateVersion(dir, v); err == nil || !strings.Contains(err.Error(), "malformed") || errors.Is(err, ErrVersionAbsent) || errors.Is(err, ErrCommitUnknown) {
			t.Fatalf("a malformed declaration must refuse before the probe, proving nothing: %v", err)
		}
	})

	t.Run("a probe answering no integer is refused", func(t *testing.T) {
		dir := fresh(t)
		for _, p := range []string{`SELECT 'applied';`, `SELECT -1;`, `SELECT NULL;`} {
			if _, err := MigrateVersion(dir, SQLVersion{Name: "v0.9.1", Probe: p, Upgrade: "SELECT 1;"}); err == nil || errors.Is(err, ErrVersionAbsent) || errors.Is(err, ErrCommitUnknown) {
				t.Fatalf("probe %q must be refused (0 = applied, a positive count = apply), proving nothing: %v", p, err)
			}
		}
	})

	t.Run("the executor never creates a store", func(t *testing.T) {
		dir := t.TempDir()
		if _, err := MigrateVersion(dir, SQLVersion{Name: "v0.9.1", Probe: probe, Upgrade: "SELECT 1;"}); err == nil || errors.Is(err, ErrVersionAbsent) || errors.Is(err, ErrCommitUnknown) {
			t.Fatalf("a migration of a missing database must refuse, proving nothing: %v", err)
		}
		if _, err := os.Stat(filepath.Join(dir, "aihub.db")); !os.IsNotExist(err) {
			t.Fatalf("a refused migration must create no database: %v", err)
		}
	})

	t.Run("a commit that errs leaves the version's presence unknown", func(t *testing.T) {
		// a script that commits itself: the executor's own commit errs
		// while the change is durable
		dir := fresh(t)
		_, err := MigrateVersion(dir, SQLVersion{Name: "v0.9.1", Probe: probe,
			Upgrade: "ALTER TABLE users ADD COLUMN t_note TEXT;\nCOMMIT;\n"})
		if err == nil || !errors.Is(err, ErrCommitUnknown) || errors.Is(err, ErrVersionAbsent) {
			t.Fatalf("an erring commit must be reported ErrCommitUnknown: %v", err)
		}
		if !hasColumn(t, dir) {
			t.Fatal("the script committed itself: its change must be there")
		}
	})
}
