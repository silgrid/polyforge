package core

// carries: deploy/sql/<sqlVer0324>/upgrade.sql, deploy/sql/<sqlVer0324>/probe.sql, deploy/sql/<sqlVer0324>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/shares.go, internal/aihub/core/upgrade_v0324_test.go

import (
	"os"
	"path/filepath"
	"testing"
)

func TestV0324AddsSharedItems(t *testing.T) {
	dataDir := t.TempDir()
	env := newEnvAt(t, dataDir)
	wi := mustCreateWI(t, env, "keep existing data", nil, "normal")
	fresh := rawTableSQL(t, env.DB.DB, "shared_items")
	oldWorkflowTables := map[string]string{}
	for _, tbl := range []string{"workflows", "workflow_versions", "workflow_installs", "lane_installs"} {
		oldWorkflowTables[tbl] = rawTableSQL(t, env.DB.DB, tbl)
	}
	applySQLText(t, env.DB.DB, loadSQLFileOf(t, sqlVer0324, "rollback.sql"))
	env.DB.Close()

	v, err := LoadSQLVersion(os.DirFS(filepath.Join(repoRoot(t), "deploy", "sql")), sqlVer0324)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []bool{true, false} {
		if applied, err := MigrateVersion(dataDir, v); err != nil || applied != want {
			t.Fatalf("migrate: applied %v, %v, want %v", applied, err, want)
		}
	}

	raw, err := OpenMigration(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	if got := rawTableSQL(t, raw, "shared_items"); got != fresh || fresh == "" {
		t.Fatalf("upgraded shared_items:\n%s\nwant Core DDL:\n%s", got, fresh)
	}
	for tbl, want := range oldWorkflowTables {
		if got := rawTableSQL(t, raw, tbl); got != want {
			t.Fatalf("old table %s changed:\n%s\nwant:\n%s", tbl, got, want)
		}
	}
	if _, err := raw.Exec(
		`INSERT INTO shared_items(kind, user_id, item, name, note, version, content, hash, shared_at) VALUES ('agent', ?1, 'coder', 'Coder', 'writes code', '20261231.1', '{}', 'abc', '2026-12-31T00:00:00Z')`,
		env.UserID,
	); err != nil {
		t.Fatal(err)
	}

	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0324, "rollback.sql"))
	if got := sqlProbe(t, raw, sqlVer0324); got != 1 {
		t.Fatalf("probe after rollback = %d, want 1", got)
	}
	if rawTableExists(t, raw, "shared_items") {
		t.Fatal("shared_items still exists after rollback")
	}
	var goal string
	if err := raw.QueryRow(`SELECT goal FROM work_items WHERE id=?1`, wi).Scan(&goal); err != nil || goal != "keep existing data" {
		t.Fatalf("work item after rollback: %q %v", goal, err)
	}
	for tbl, want := range oldWorkflowTables {
		if got := rawTableSQL(t, raw, tbl); got != want {
			t.Fatalf("old table %s changed after rollback:\n%s\nwant:\n%s", tbl, got, want)
		}
	}
	v030FKClean(t, raw)
}
