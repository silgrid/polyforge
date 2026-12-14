package core

// carries: deploy/sql/<sqlVer0313>/upgrade.sql, deploy/sql/<sqlVer0313>/probe.sql, deploy/sql/<sqlVer0313>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/upgrade_v0313_test.go

// upgrade_v0313_test.go — the
// project's max_running window SQL (deploy/sql, sqlVer0313) on a
// POPULATED database at the schema before it:
// the probe's run-once answers, every existing project taking the default,
// the column's shape being the Core DDL's, the rollback→upgrade round
// trip. Open adds no column to an older store: the start gate holds it
// until the window ran (internal/aihub's schema test for it).

import (
	"database/sql"
	"strings"
	"testing"
)

func v0313Probe(t *testing.T, db *sql.DB) int {
	t.Helper()
	stmts := upgradeStatements(loadSQLFileOf(t, sqlVer0313, "probe.sql"))
	var v int
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&v); err != nil {
		t.Fatalf("probe statement failed: %v\n%s", err, stmts[len(stmts)-1])
	}
	return v
}

func v0313Fixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer0313 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	return dataDir, raw
}

// v0313Column is the max_running column as pragma_table_info answers it.
func v0313Column(t *testing.T, db *sql.DB) string {
	t.Helper()
	var typ, dflt string
	var notnull int
	err := db.QueryRow(`SELECT type, "notnull", COALESCE(dflt_value, '') FROM pragma_table_info('projects') WHERE name='max_running'`).
		Scan(&typ, &notnull, &dflt)
	if err == sql.ErrNoRows {
		return ""
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Join([]string{typ, map[int]string{0: "null", 1: "not null"}[notnull], dflt}, " ")
}

func TestV0313ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	_, raw := v0313Fixture(t)
	var projects int
	if err := raw.QueryRow(`SELECT COUNT(*) FROM projects`).Scan(&projects); err != nil || projects == 0 {
		t.Fatalf("the fixture carries no project (%d, %v)", projects, err)
	}
	before := v031Rows(t, raw)
	if got := v0313Probe(t, raw); got != 1 {
		t.Fatalf("probe before the upgrade = %d, want 1", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0313, "upgrade.sql"))
	if got := v0313Probe(t, raw); got != 0 {
		t.Fatalf("probe after upgrade.sql = %d, want 0", got)
	}
	var notDefault int
	if err := raw.QueryRow(`SELECT COUNT(*) FROM projects WHERE max_running <> 8`).Scan(&notDefault); err != nil || notDefault != 0 {
		t.Fatalf("projects off the default after the upgrade: %d %v", notDefault, err)
	}
	if _, err := raw.Exec(`UPDATE projects SET max_running = 0`); err == nil {
		t.Fatal("the upgraded column took max_running 0")
	}
	if got := v031Rows(t, raw); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("the upgrade rewrote work item rows")
	}
	fresh, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	if got, want := v0313Column(t, raw), v0313Column(t, fresh.DB); got != want || want != "INTEGER not null 8" {
		t.Fatalf("upgrade.sql's column %q, the Core DDL's %q", got, want)
	}

	rollbackThrough(t, raw, sqlVer0313)
	if got := v0313Probe(t, raw); got != 1 {
		t.Fatalf("probe after rollback.sql = %d, want 1", got)
	}
	if got := v031Rows(t, raw); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("the rollback rewrote work item rows")
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0313, "upgrade.sql"))
	if got := v0313Probe(t, raw); got != 0 {
		t.Fatalf("probe after rollback → upgrade = %d, want 0", got)
	}
}
