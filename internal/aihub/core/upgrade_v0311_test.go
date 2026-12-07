package core

// carries: deploy/sql/v0.3.11/upgrade.sql, deploy/sql/v0.3.11/probe.sql, deploy/sql/v0.3.11/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/workflows.go, internal/aihub/core/upgrade_v0311_test.go

// upgrade_v0311_test.go — the deploy/sql/v0.3.11 window SQL (AIHub-wide
// lane installs, the market's switch) on a POPULATED database at the
// schema before it. Pinned: the probe's run-once answers; that the
// upgrade is purely additive (a project-scoped workflow and a project's
// lane install stay as rows and are no longer read: the workflow is
// visible to every key and no lane is installed); that its shape is the
// Core DDL's; the rollback→upgrade round trip; and that a binary carrying
// the version that opened the store first leaves the window nothing to
// apply.

import (
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
)

func v0311Probe(t *testing.T, db *sql.DB) int {
	t.Helper()
	stmts := upgradeStatements(loadSQLFileOf(t, sqlVer0311, "probe.sql"))
	var v int
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&v); err != nil {
		t.Fatalf("probe statement failed: %v\n%s", err, stmts[len(stmts)-1])
	}
	return v
}

func v0311Fixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer0311 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	return dataDir, raw
}

func v0311Schema(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query(`SELECT name, sql FROM sqlite_master
		WHERE name IN ('lane_installs','workflow_market') ORDER BY name`)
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

// v0311Registry seeds what an older store carries: a workflow scoped to a
// project, installed there.
func v0311Registry(t *testing.T, db *sql.DB) {
	t.Helper()
	var user, project string
	if err := db.QueryRow(`SELECT id FROM users LIMIT 1`).Scan(&user); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(`SELECT id FROM projects LIMIT 1`).Scan(&project); err != nil {
		t.Fatal(err)
	}
	for _, stmt := range []string{
		`INSERT INTO workflows(name, publisher_user_id, status, project_id, created_at) VALUES ('scoped', ?1, 'active', ?2, '2026-12-06T00:00:00Z')`,
		`INSERT INTO workflow_versions(name, version, content_hash, contract, manifest, archive, size, published_at)
			VALUES ('scoped', 1, 'sha256:' || 'scoped', 1, '[]', x'00', 1, '2026-12-06T00:00:00Z')`,
		`INSERT INTO workflow_installs(project_id, name, version, installed_by, installed_at) VALUES (?2, 'scoped', 1, ?1, '2026-12-06T00:00:00Z')`,
	} {
		if _, err := db.Exec(stmt, user, project); err != nil {
			t.Fatalf("%s: %v", stmt, err)
		}
	}
}

func v0311Count(t *testing.T, db *sql.DB, q string) int {
	t.Helper()
	var n int
	if err := db.QueryRow(q).Scan(&n); err != nil {
		t.Fatalf("%s: %v", q, err)
	}
	return n
}

func TestV0311ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	dataDir, raw := v0311Fixture(t)
	v0311Registry(t, raw)
	before := v031Rows(t, raw)
	if len(before) == 0 {
		t.Fatal("the fixture carries no work item")
	}
	if got := v0311Probe(t, raw); got != 2 {
		t.Fatalf("probe before the upgrade = %d, want 2 (both tables missing)", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0311, "upgrade.sql"))
	if got := v0311Probe(t, raw); got != 0 {
		t.Fatalf("probe after upgrade.sql = %d, want 0", got)
	}
	if got := v031Rows(t, raw); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("the upgrade rewrote work item rows:\n%v\nwant\n%v", got, before)
	}
	if n := v0311Count(t, raw, `SELECT COUNT(*) FROM workflows WHERE name='scoped' AND project_id IS NOT NULL`) +
		v0311Count(t, raw, `SELECT COUNT(*) FROM workflow_installs WHERE name='scoped'`); n != 2 {
		t.Fatalf("the upgrade rewrote the registry's rows (%d of 2 left)", n)
	}
	fresh, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	got, want := v0311Schema(t, raw), v0311Schema(t, fresh.DB)
	if got != want || strings.Count(want, "\n") != 1 {
		t.Fatalf("upgrade.sql's shape differs from the Core DDL's:\n%s\nwant\n%s", got, want)
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	// the current code on the upgraded store: the scoped workflow is
	// everyone's, and its project install is not a lane install
	db, err := Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	reg := NewRegistryManager(db)
	cat, err := reg.Catalog("lane", false)
	if err != nil || len(cat.Workflows) != 1 || cat.Workflows[0].Name != "scoped" {
		t.Fatalf("the catalog on the upgraded store: %+v %v", cat, err)
	}
	if list, err := reg.LaneInstalls(); err != nil || len(list.Installs) != 0 {
		t.Fatalf("lane installs on the upgraded store: %+v %v (want none: lanes are not migrated)", list, err)
	}
	var project string
	if err := db.QueryRow(`SELECT id FROM projects LIMIT 1`).Scan(&project); err != nil {
		t.Fatal(err)
	}
	if list, err := reg.Installs(project, "schedule"); err != nil || len(list.Installs) != 0 {
		t.Fatalf("the project's schedule installs: %+v %v (a lane row is not one)", list, err)
	}
	db.Close()

	raw, err = sql.Open("sqlite", "file:"+filepath.Join(dataDir, "aihub.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	rollbackThrough(t, raw, sqlVer0311)
	if got := v0311Probe(t, raw); got != 2 {
		t.Fatalf("probe after rollback.sql = %d, want 2", got)
	}
	if n := v0311Count(t, raw, `SELECT COUNT(*) FROM workflow_installs WHERE name='scoped'`); n != 1 {
		t.Fatalf("the rollback took the older binary's install (%d rows)", n)
	}
	if got := v031Rows(t, raw); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("the rollback rewrote work item rows:\n%v\nwant\n%v", got, before)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0311, "upgrade.sql"))
	if got := v0311Probe(t, raw); got != 0 {
		t.Fatalf("probe after rollback → upgrade = %d, want 0", got)
	}
}

func TestV0311BinaryOpeningTheStoreFirstLeavesTheWindowNothing(t *testing.T) {
	dataDir, raw := v0311Fixture(t)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if got := v0311Probe(t, db.DB); got != 0 {
		t.Fatalf("probe after Open = %d, want 0 (the DDL created both tables)", got)
	}
	if open, err := NewRegistryManager(db).MarketOpen(); err != nil || open {
		t.Fatalf("the market on the opened store: %v %v, want closed", open, err)
	}
}
