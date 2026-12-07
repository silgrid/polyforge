package core

// carries: deploy/sql/v0.3.4/upgrade.sql, deploy/sql/v0.3.4/probe.sql, deploy/sql/v0.3.4/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/notes.go, internal/aihub/core/upgrade_v034_test.go

// upgrade_v034_test.go — the deploy/sql/v0.3.4 window SQL (run notes) on
// a POPULATED database at the schema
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

func v034Probe(t *testing.T, db *sql.DB) int {
	t.Helper()
	stmts := upgradeStatements(loadSQLFileOf(t, sqlVer034, "probe.sql"))
	var v int
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&v); err != nil {
		t.Fatalf("probe statement failed: %v\n%s", err, stmts[len(stmts)-1])
	}
	return v
}

// v034Fixture answers a populated database at the schema before v0.3.4.
func v034Fixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer034 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	return dataDir, raw
}

// v034Schema answers the notes table's and index's statements, whitespace
// collapsed.
func v034Schema(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query(`SELECT name, sql FROM sqlite_master
		WHERE name IN ('wi_notes','idx_wi_notes_state') ORDER BY name`)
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

func TestV034ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	_, raw := v034Fixture(t)
	before := v031Rows(t, raw)
	if len(before) == 0 {
		t.Fatal("the fixture carries no work item")
	}
	if got := v034Probe(t, raw); got != 2 {
		t.Fatalf("probe before the upgrade = %d, want 2 (the table and the index missing)", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer034, "upgrade.sql"))
	if got := v034Probe(t, raw); got != 0 {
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
	got, want := v034Schema(t, raw), v034Schema(t, fresh.DB)
	if got != want || strings.Count(want, "\n") != 1 {
		t.Fatalf("upgrade.sql's notes shape differs from the Core DDL's:\n%s\nwant\n%s", got, want)
	}

	rollbackThrough(t, raw, sqlVer034)
	if got := v034Probe(t, raw); got != 2 {
		t.Fatalf("probe after rollback.sql = %d, want 2", got)
	}
	if got := v031Rows(t, raw); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("the rollback rewrote work item rows:\n%v\nwant\n%v", got, before)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer034, "upgrade.sql"))
	if got := v034Probe(t, raw); got != 0 {
		t.Fatalf("probe after rollback → upgrade = %d, want 0", got)
	}
}

func TestV034BinaryOpeningTheStoreFirstLeavesTheWindowNothing(t *testing.T) {
	dataDir, raw := v034Fixture(t)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if got := v034Probe(t, db.DB); got != 0 {
		t.Fatalf("probe after Open = %d, want 0 (the DDL created the table and the index)", got)
	}
	if _, err := NewWIManager(db).ListNotes(NoteFilter{State: "unresolved"}); err != nil {
		t.Fatalf("notes on the opened store: %v", err)
	}
	db.Close()
}
