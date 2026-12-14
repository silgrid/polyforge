package core

// carries: deploy/sql/<sqlVer033>/upgrade.sql, deploy/sql/<sqlVer033>/probe.sql, deploy/sql/<sqlVer033>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/alerts.go, internal/aihub/core/upgrade_v033_test.go

// upgrade_v033_test.go — the alert records
// and settings window SQL (deploy/sql, sqlVer033) on a POPULATED database
// at the schema
// before it. Pinned: the probe's run-once answers; that the upgrade is
// purely additive (every work item row survives); that its shape is the
// Core DDL's; the rollback→upgrade round trip; and that a binary carrying
// the version that opened the store first (its DDL creates the tables)
// leaves the window nothing to apply.

import (
	"database/sql"
	"strings"
	"testing"
)

func v033Probe(t *testing.T, db *sql.DB) int {
	t.Helper()
	stmts := upgradeStatements(loadSQLFileOf(t, sqlVer033, "probe.sql"))
	var v int
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&v); err != nil {
		t.Fatalf("probe statement failed: %v\n%s", err, stmts[len(stmts)-1])
	}
	return v
}

// v033Fixture answers a populated database at the schema before the window.
func v033Fixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer033 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	return dataDir, raw
}

// v033Schema answers the alert tables' and index's statements, whitespace
// collapsed.
func v033Schema(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query(`SELECT name, sql FROM sqlite_master
		WHERE name IN ('alerts','alert_settings','idx_alerts_open_key') ORDER BY name`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var name, stmt string
		if err := rows.Scan(&name, &stmt); err != nil {
			t.Fatal(err)
		}
		out = append(out, name+": "+strings.Join(strings.Fields(stmt), " "))
	}
	return strings.Join(out, "\n")
}

func TestV033ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	_, raw := v033Fixture(t)
	before := v031Rows(t, raw)
	if len(before) == 0 {
		t.Fatal("the fixture carries no work item")
	}
	if got := v033Probe(t, raw); got != 3 {
		t.Fatalf("probe before the upgrade = %d, want 3 (two tables and the index missing)", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer033, "upgrade.sql"))
	if got := v033Probe(t, raw); got != 0 {
		t.Fatalf("probe after upgrade.sql = %d, want 0", got)
	}
	if got := v031Rows(t, raw); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("the upgrade rewrote work item rows:\n%v\nwant\n%v", got, before)
	}
	fresh, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	got, want := v033Schema(t, raw), v033Schema(t, fresh.DB)
	if got != want || strings.Count(want, "\n") != 2 {
		t.Fatalf("upgrade.sql's alert shape differs from the Core DDL's:\n%s\nwant\n%s", got, want)
	}

	rollbackThrough(t, raw, sqlVer033)
	if got := v033Probe(t, raw); got != 3 {
		t.Fatalf("probe after rollback.sql = %d, want 3", got)
	}
	if got := v031Rows(t, raw); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("the rollback rewrote work item rows:\n%v\nwant\n%v", got, before)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer033, "upgrade.sql"))
	if got := v033Probe(t, raw); got != 0 {
		t.Fatalf("probe after rollback → upgrade = %d, want 0", got)
	}
}

func TestV033BinaryOpeningTheStoreFirstLeavesTheWindowNothing(t *testing.T) {
	dataDir, raw := v033Fixture(t)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if got := v033Probe(t, db.DB); got != 0 {
		t.Fatalf("probe after Open = %d, want 0 (the DDL created both tables and the index)", got)
	}
	if _, err := NewAlertManager(db).Settings(""); err != nil {
		t.Fatalf("settings on the opened store: %v", err)
	}
	db.Close()
}
