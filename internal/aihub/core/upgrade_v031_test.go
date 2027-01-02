package core

// carries: deploy/sql/<sqlVer031>/upgrade.sql, deploy/sql/<sqlVer031>/probe.sql, deploy/sql/<sqlVer031>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/workitem.go, internal/aihub/core/workitem_read.go, internal/aihub/core/workitem_patch.go, internal/aihub/core/upgrade_v031_test.go

import (
	"database/sql"
	"strings"
	"testing"
)

func v031Probe(t *testing.T, db *sql.DB) int {
	t.Helper()
	stmts := upgradeStatements(loadSQLFileOf(t, sqlVer031, "probe.sql"))
	var v int
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&v); err != nil {
		t.Fatalf("probe statement failed: %v\n%s", err, stmts[len(stmts)-1])
	}
	return v
}

func v031Fixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer031 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	return dataDir, raw
}

func v031Rows(t *testing.T, db *sql.DB) []string {
	t.Helper()
	rows, err := db.Query(`SELECT id || '|' || COALESCE(bundle_name,'') || '|' || updated_at FROM work_items ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

func v031Schema(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query(`SELECT name, sql FROM sqlite_master
		WHERE name IN ('workflows','workflow_versions','workflow_installs','idx_workflow_versions_hash') ORDER BY name`)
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
	var typ string
	if err := db.QueryRow(`SELECT type FROM pragma_table_info('work_items') WHERE name='lane_pin'`).Scan(&typ); err != nil {
		t.Fatalf("lane_pin: %v", err)
	}
	return strings.Join(append(out, "work_items.lane_pin: "+typ), "\n")
}

func v031Tables(t *testing.T, db *sql.DB) (tables int, column bool) {
	t.Helper()
	for _, name := range []string{"workflows", "workflow_versions", "workflow_installs"} {
		if rawTableExists(t, db, name) {
			tables++
		}
	}
	return tables, rawColumnExists(t, db, "work_items", "lane_pin")
}

func TestV031ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	_, raw := v031Fixture(t)
	before := v031Rows(t, raw)
	if len(before) == 0 {
		t.Fatal("the fixture carries no work item")
	}
	if got := v031Probe(t, raw); got != 5 {
		t.Fatalf("probe on the v0.3.0 shape = %d, want 5 (three tables, workflows.project_id and the lane_pin column missing)", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer031, "upgrade.sql"))
	if got := v031Probe(t, raw); got != 0 {
		t.Fatalf("probe after upgrade.sql = %d, want 0", got)
	}
	if n, col := v031Tables(t, raw); n != 3 || !col {
		t.Fatalf("after upgrade.sql: %d registry tables, lane_pin %v; want 3 and true", n, col)
	}
	if got := v031Rows(t, raw); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("the upgrade rewrote work item rows:\n%v\nwant\n%v", got, before)
	}
	var pinned int
	if err := raw.QueryRow(`SELECT COUNT(*) FROM work_items WHERE lane_pin IS NOT NULL`).Scan(&pinned); err != nil || pinned != 0 {
		t.Fatalf("an existing row gained a lane_pin (%d, %v)", pinned, err)
	}
	fresh, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	if got, want := v031Schema(t, raw), v031Schema(t, fresh.DB); got != want {
		t.Fatalf("upgrade.sql's registry shape differs from the Core DDL's:\n%s\nwant\n%s", got, want)
	}

	rollbackThrough(t, raw, sqlVer031)
	if got := v031Probe(t, raw); got != 5 {
		t.Fatalf("probe after rollback.sql = %d, want 5", got)
	}
	if n, col := v031Tables(t, raw); n != 0 || col {
		t.Fatalf("after rollback.sql: %d registry tables, lane_pin %v; want none", n, col)
	}
	if got := v031Rows(t, raw); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("the rollback rewrote work item rows:\n%v\nwant\n%v", got, before)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer031, "upgrade.sql"))
	if got := v031Probe(t, raw); got != 0 {
		t.Fatalf("probe after rollback → upgrade = %d, want 0", got)
	}
}
