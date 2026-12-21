package core

// carries: deploy/sql/<sqlVer0317>/upgrade.sql, deploy/sql/<sqlVer0317>/probe.sql, deploy/sql/<sqlVer0317>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/upgrade_v0317_test.go

import (
	"database/sql"
	"testing"
)

func v0317Columns(t *testing.T, db *sql.DB) string {
	t.Helper()
	var cols string
	err := db.QueryRow(`SELECT group_concat(d, char(10)) FROM (
		SELECT name || ' ' || type || ' ' || CASE "notnull" WHEN 1 THEN 'not null' ELSE 'null' END || ' ' || COALESCE(dflt_value, '') AS d
		FROM pragma_table_info('projects') WHERE name IN ('settings','settings_rev') ORDER BY name)`).Scan(&cols)
	if err != nil {
		t.Fatal(err)
	}
	return cols
}

func TestV0317ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	_, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer0317 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	if got := sqlProbe(t, raw, sqlVer0317); got != 2 {
		t.Fatalf("probe before upgrade = %d, want 2", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0317, "upgrade.sql"))
	if got := sqlProbe(t, raw, sqlVer0317); got != 0 {
		t.Fatalf("probe after upgrade = %d, want 0", got)
	}
	var off int
	if err := raw.QueryRow(`SELECT COUNT(*) FROM projects WHERE settings <> '{}' OR settings_rev <> 0`).Scan(&off); err != nil || off != 0 {
		t.Fatalf("projects off defaults: %d %v", off, err)
	}
	fresh, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	want := "settings TEXT not null '{}'\nsettings_rev INTEGER not null 0"
	if got := v0317Columns(t, raw); got != v0317Columns(t, fresh.DB) || got != want {
		t.Fatalf("upgrade columns %q, Core DDL %q, want %q", got, v0317Columns(t, fresh.DB), want)
	}
	rollbackThrough(t, raw, sqlVer0317)
	if got := sqlProbe(t, raw, sqlVer0317); got != 2 {
		t.Fatalf("probe after rollback = %d, want 2", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0317, "upgrade.sql"))
	if got := sqlProbe(t, raw, sqlVer0317); got != 0 {
		t.Fatalf("probe after rollback -> upgrade = %d, want 0", got)
	}
}
