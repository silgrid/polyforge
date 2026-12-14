package core

// carries: deploy/sql/<sqlVer036>/upgrade.sql, deploy/sql/<sqlVer036>/probe.sql, deploy/sql/<sqlVer036>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/followups.go, internal/aihub/core/upgrade_v036_test.go

// upgrade_v036_test.go — the follow-up
// ledger and the run summaries window SQL (deploy/sql, sqlVer036) on a
// POPULATED database at the schema before it. Pinned: the
// probe's run-once answers; that the upgrade is purely additive; that its
// shape is the Core DDL's; that the rollback removes ledger rows written
// after the upgrade and leaves a store whose foreign keys check clean;
// and that a binary carrying the version that opened the store first
// leaves the window nothing to apply.

import (
	"database/sql"
	"strings"
	"testing"
)

func v036Probe(t *testing.T, db *sql.DB) int {
	t.Helper()
	stmts := upgradeStatements(loadSQLFileOf(t, sqlVer036, "probe.sql"))
	var v int
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&v); err != nil {
		t.Fatalf("probe statement failed: %v\n%s", err, stmts[len(stmts)-1])
	}
	return v
}

func v036Fixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer036 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	return dataDir, raw
}

func v036Schema(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query(`SELECT name, sql FROM sqlite_master
		WHERE name IN ('followups','followup_sources','idx_followups_state','idx_followup_sources_wi',
		'run_summaries','idx_run_summaries_lane','idx_run_summaries_wi') ORDER BY name`)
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

func v036ForeignKeyCheck(t *testing.T, db *sql.DB) {
	t.Helper()
	rows, err := db.Query(`PRAGMA foreign_key_check`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	if rows.Next() {
		t.Fatal("foreign_key_check reports a violation")
	}
}

func TestV036ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	_, raw := v036Fixture(t)
	before := v031Rows(t, raw)
	if len(before) == 0 {
		t.Fatal("the fixture carries no work item")
	}
	if got := v036Probe(t, raw); got != 7 {
		t.Fatalf("probe before the upgrade = %d, want 7 (three tables and four indexes missing)", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer036, "upgrade.sql"))
	if got := v036Probe(t, raw); got != 0 {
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
	got, want := v036Schema(t, raw), v036Schema(t, fresh.DB)
	if got != want || strings.Count(want, "\n") != 6 {
		t.Fatalf("upgrade.sql's ledger shape differs from the Core DDL's:\n%s\nwant\n%s", got, want)
	}

	var wi, project, reporter string
	if err := raw.QueryRow(`SELECT id, project_id, reporter FROM work_items ORDER BY id LIMIT 1`).Scan(&wi, &project, &reporter); err != nil {
		t.Fatal(err)
	}
	for _, stmt := range []string{
		`INSERT INTO followups(id, project_id, fp, title, created_by, created_at, updated_at) VALUES ('fu_1', ?1, 'x', 'x', ?2, 't', 't')`,
		`INSERT INTO followup_sources(followup_id, work_item_id, created_by, created_at) VALUES ('fu_1', ?3, ?2, 't')`,
		`INSERT INTO run_summaries(id, work_item_id, project_id, capsule_id, session_fingerprint, outcome, lane_name, lane_source,
			session_ended_at, written_at, machine_id, summary, created_at, updated_at)
			VALUES ('rsm_1', ?3, ?1, 'cap', 'fp', 'parked', 'develop', 'builtin', 't', 't', 'm', '{}', 't', 't')`,
	} {
		if _, err := raw.Exec(stmt, project, reporter, wi); err != nil {
			t.Fatalf("%s: %v", stmt, err)
		}
	}

	rollbackThrough(t, raw, sqlVer036)
	if got := v036Probe(t, raw); got != 7 {
		t.Fatalf("probe after rollback.sql = %d, want 7", got)
	}
	if got := v031Rows(t, raw); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("the rollback rewrote work item rows:\n%v\nwant\n%v", got, before)
	}
	v036ForeignKeyCheck(t, raw)
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer036, "upgrade.sql"))
	if got := v036Probe(t, raw); got != 0 {
		t.Fatalf("probe after rollback → upgrade = %d, want 0", got)
	}
}

func TestV036BinaryOpeningTheStoreFirstLeavesTheWindowNothing(t *testing.T) {
	dataDir, raw := v036Fixture(t)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if got := v036Probe(t, db.DB); got != 0 {
		t.Fatalf("probe after Open = %d, want 0 (the DDL created every table and index)", got)
	}
}
