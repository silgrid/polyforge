package core

// carries: deploy/sql/<sqlVer0324>/upgrade.sql, deploy/sql/<sqlVer0324>/probe.sql, deploy/sql/<sqlVer0324>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/shares.go, internal/aihub/core/agents.go, internal/aihub/core/upgrade_v0324_test.go

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestV0324AddsSharedItemsAndAgentStarts(t *testing.T) {
	dataDir := t.TempDir()
	env := newEnvAt(t, dataDir)
	wi := mustCreateWI(t, env, "keep existing data", nil, "normal")
	wantShared := strings.Replace(rawTableSQL(t, env.DB.DB, "shared_items"), ",'automation'", "", 1)
	freshStarts := rawTableSQL(t, env.DB.DB, "agent_starts")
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
	if got := rawTableSQL(t, raw, "shared_items"); got != wantShared || wantShared == "" {
		t.Fatalf("upgraded shared_items:\n%s\nwant v0.3.24 DDL:\n%s", got, wantShared)
	}
	if got := rawTableSQL(t, raw, "agent_starts"); got != freshStarts || freshStarts == "" {
		t.Fatalf("upgraded agent_starts:\n%s\nwant Core DDL:\n%s", got, freshStarts)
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
	if _, err := raw.Exec(`INSERT INTO machines(id, last_heartbeat_at, operator_id) VALUES ('m-1', '2026-12-31T00:00:00Z', ?1)`, env.UserID); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(`INSERT INTO agents(id, machine_id, last_active_at) VALUES ('s-1', 'm-1', '2026-12-31T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(
		`INSERT INTO agent_starts(agent_id, started_at, starter, agent, project_id, recorded_at) VALUES ('s-1', '2026-12-31T00:00:00Z', 'user', 'coder', ?1, '2026-12-31T00:00:01Z')`,
		env.Project,
	); err != nil {
		t.Fatal(err)
	}
	if err := w174ApplyTx(t, raw, loadSQLFileOf(t, sqlVer0324, "upgrade.sql")); err != nil {
		t.Fatalf("rerun upgrade.sql: %v", err)
	}

	for _, drop := range []string{"agent_starts", "shared_items"} {
		if _, err := raw.Exec(`DROP TABLE ` + drop); err != nil {
			t.Fatal(err)
		}
		if got := sqlProbe(t, raw, sqlVer0324); got != 1 {
			t.Fatalf("probe without %s = %d, want 1", drop, got)
		}
		if applied, err := MigrateVersion(dataDir, v); err != nil || !applied {
			t.Fatalf("migrate missing %s: applied %v, %v", drop, applied, err)
		}
		if !rawTableExists(t, raw, "shared_items") || !rawTableExists(t, raw, "agent_starts") {
			t.Fatalf("after migrating missing %s, a table is still missing", drop)
		}
	}

	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0324, "rollback.sql"))
	if got := sqlProbe(t, raw, sqlVer0324); got != 2 {
		t.Fatalf("probe after rollback = %d, want 2", got)
	}
	for _, tbl := range []string{"shared_items", "agent_starts"} {
		if rawTableExists(t, raw, tbl) {
			t.Fatalf("%s still exists after rollback", tbl)
		}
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

	raw.Close()
	reopened, err := Open(dataDir)
	if err != nil {
		t.Fatalf("open before migrate: %v", err)
	}
	reopened.Close()
	if applied, err := MigrateVersion(dataDir, v); err != nil || applied {
		t.Fatalf("migrate after Open: applied %v, %v, want false nil", applied, err)
	}
}
