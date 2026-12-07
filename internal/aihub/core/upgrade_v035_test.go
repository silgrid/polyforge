package core

// carries: deploy/sql/v0.3.5/upgrade.sql, deploy/sql/v0.3.5/probe.sql, deploy/sql/v0.3.5/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/workflows.go, internal/aihub/core/upgrade_v035_test.go

// upgrade_v035_test.go — the deploy/sql/v0.3.5 window SQL (schedules'
// kind rows, the idempotent create's keys) on a POPULATED database at the
// schema before it. Pinned: the probe's run-once answers; that the upgrade
// is purely additive; that its shape is the Core DDL's; that the rollback
// takes every schedule out of the registry and leaves every lane; the
// rollback→upgrade round trip; and that a binary carrying the version that
// opened the store first leaves the window nothing to apply.

import (
	"database/sql"
	"strings"
	"testing"
)

func v035Probe(t *testing.T, db *sql.DB) int {
	t.Helper()
	stmts := upgradeStatements(loadSQLFileOf(t, sqlVer035, "probe.sql"))
	var v int
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&v); err != nil {
		t.Fatalf("probe statement failed: %v\n%s", err, stmts[len(stmts)-1])
	}
	return v
}

func v035Fixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer035 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	return dataDir, raw
}

func v035Schema(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query(`SELECT name, sql FROM sqlite_master
		WHERE name IN ('workflow_kinds','wi_idempotency') ORDER BY name`)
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

// v035Registry seeds a lane and a schedule (each with a version and an
// install) and answers the registry's names.
func v035Registry(t *testing.T, db *sql.DB) {
	t.Helper()
	var user, project string
	if err := db.QueryRow(`SELECT id FROM users LIMIT 1`).Scan(&user); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(`SELECT id FROM projects LIMIT 1`).Scan(&project); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"lane-a", "sched-a"} {
		for _, stmt := range []string{
			`INSERT INTO workflows(name, publisher_user_id, status, created_at) VALUES (?1, ?2, 'active', '2026-12-07T00:00:00Z')`,
			`INSERT INTO workflow_versions(name, version, content_hash, contract, manifest, archive, size, published_at)
				VALUES (?1, 1, 'sha256:' || ?1, 1, '[]', x'00', 1, '2026-12-07T00:00:00Z')`,
			`INSERT INTO workflow_installs(project_id, name, version, installed_by, installed_at) VALUES (?3, ?1, 1, ?2, '2026-12-07T00:00:00Z')`,
		} {
			if _, err := db.Exec(stmt, name, user, project); err != nil {
				t.Fatalf("%s: %v", stmt, err)
			}
		}
	}
	if _, err := db.Exec(`INSERT INTO workflow_kinds(name, kind) VALUES ('sched-a', 'schedule')`); err != nil {
		t.Fatal(err)
	}
}

func v035Names(t *testing.T, db *sql.DB, table string) string {
	t.Helper()
	rows, err := db.Query(`SELECT name FROM ` + table + ` ORDER BY name`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			t.Fatal(err)
		}
		out = append(out, n)
	}
	return strings.Join(out, ",")
}

func TestV035ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	_, raw := v035Fixture(t)
	before := v031Rows(t, raw)
	if len(before) == 0 {
		t.Fatal("the fixture carries no work item")
	}
	if got := v035Probe(t, raw); got != 2 {
		t.Fatalf("probe before the upgrade = %d, want 2 (both tables missing)", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer035, "upgrade.sql"))
	if got := v035Probe(t, raw); got != 0 {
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
	got, want := v035Schema(t, raw), v035Schema(t, fresh.DB)
	if got != want || strings.Count(want, "\n") != 1 {
		t.Fatalf("upgrade.sql's shape differs from the Core DDL's:\n%s\nwant\n%s", got, want)
	}

	v035Registry(t, raw)
	rollbackThrough(t, raw, sqlVer035)
	if got := v035Probe(t, raw); got != 2 {
		t.Fatalf("probe after rollback.sql = %d, want 2", got)
	}
	for _, table := range []string{"workflows", "workflow_versions", "workflow_installs"} {
		if got := v035Names(t, raw, table); got != "lane-a" {
			t.Fatalf("%s after the rollback = %q, want the lane alone", table, got)
		}
	}
	if got := v031Rows(t, raw); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("the rollback rewrote work item rows:\n%v\nwant\n%v", got, before)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer035, "upgrade.sql"))
	if got := v035Probe(t, raw); got != 0 {
		t.Fatalf("probe after rollback → upgrade = %d, want 0", got)
	}
}

func TestV035BinaryOpeningTheStoreFirstLeavesTheWindowNothing(t *testing.T) {
	dataDir, raw := v035Fixture(t)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if got := v035Probe(t, db.DB); got != 0 {
		t.Fatalf("probe after Open = %d, want 0 (the DDL created both tables)", got)
	}
	cat, err := NewRegistryManager(db).Catalog("schedule", false, Viewer{Admin: true})
	if err != nil || cat.Kind != "schedule" {
		t.Fatalf("the schedule catalog on the opened store: %+v %v", cat, err)
	}
}
