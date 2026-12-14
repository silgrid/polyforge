package core

// carries: deploy/sql/<sqlVer0315>/upgrade.sql, deploy/sql/<sqlVer0315>/probe.sql, deploy/sql/<sqlVer0315>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/upgrade_v0315_test.go

// upgrade_v0315_test.go — the butler
// source window SQL (deploy/sql, sqlVer0315) on a POPULATED database at
// the schema before it: the probe's
// run-once answers, the rows kept byte for byte, the CHECK being the Core
// DDL's, the rollback's documented loss and the round trip.

import (
	"database/sql"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func v0315Fixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer0315 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	for _, r := range []struct{ id, source string }{{"wi_v315_h", "human"}, {"wi_v315_a", "ai"}, {"wi_v315_s", "schedule:integrate"}} {
		if _, err := raw.Exec(`INSERT INTO work_items(id,seq,project_id,goal,reporter,source,status,bundle_name,created_at,updated_at)
			SELECT ?1, COALESCE(MAX(seq),0)+1, 'p-old', 'g '||?1, 'u-old', ?2, 'ready', 'integrate', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z'
			  FROM work_items WHERE project_id='p-old'`, r.id, r.source); err != nil {
			t.Fatal(err)
		}
	}
	return dataDir, raw
}

func v0315Rows(t *testing.T, db *sql.DB) map[string]map[string]any {
	t.Helper()
	rows, err := db.Query(`SELECT * FROM work_items`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	cols, _ := rows.Columns()
	out := map[string]map[string]any{}
	for rows.Next() {
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			t.Fatal(err)
		}
		row := map[string]any{}
		for i, c := range cols {
			row[c] = vals[i]
		}
		out[row["id"].(string)] = row
	}
	return out
}

func v0315Butler(db *sql.DB) error {
	_, err := db.Exec(`INSERT INTO work_items(id,seq,project_id,goal,reporter,source,created_at,updated_at)
		SELECT 'wi_v315_b', MAX(seq)+1, 'p-old', 'batch', 'u-old', 'butler', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z'
		  FROM work_items WHERE project_id='p-old'`)
	return err
}

func TestV0315ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	_, raw := v0315Fixture(t)
	before := v0315Rows(t, raw)
	if err := v0315Butler(raw); err == nil || !strings.Contains(err.Error(), "CHECK") {
		t.Fatalf("a butler row before the upgrade: %v, want the CHECK refusal", err)
	}
	if got := sqlProbe(t, raw, sqlVer0315); got != 1 {
		t.Fatalf("probe before the upgrade = %d, want 1", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0315, "upgrade.sql"))
	if got := sqlProbe(t, raw, sqlVer0315); got != 0 {
		t.Fatalf("probe after upgrade.sql = %d, want 0", got)
	}
	if got := v0315Rows(t, raw); !reflect.DeepEqual(got, before) {
		t.Fatalf("rows changed by the upgrade:\n%v\nwant\n%v", got, before)
	}
	var n int
	if err := raw.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND tbl_name='work_items' AND name IN
		('idx_wi_status','idx_wi_assignee','idx_wi_waiting_on','idx_wi_parent','idx_wi_milestone')`).Scan(&n); err != nil || n != 5 {
		t.Fatalf("%d of the five indexes after the upgrade (%v)", n, err)
	}
	if err := v0315Butler(raw); err != nil {
		t.Fatalf("a butler row after the upgrade: %v", err)
	}
	if _, err := raw.Exec(`UPDATE work_items SET source='robot' WHERE id='wi_v315_h'`); err == nil {
		t.Fatal("an unknown source is accepted after the upgrade")
	}
	fresh, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	check := func(db *sql.DB) string {
		var ddl string
		if err := db.QueryRow(`SELECT sql FROM sqlite_master WHERE type='table' AND name='work_items'`).Scan(&ddl); err != nil {
			t.Fatal(err)
		}
		i := strings.Index(ddl, "CHECK (source")
		if i < 0 {
			t.Fatalf("no source CHECK in %s", ddl)
		}
		return ddl[i : i+strings.Index(ddl[i:], "\n")]
	}
	if got, want := check(raw), check(fresh.DB); got != want {
		t.Fatalf("upgrade.sql's source CHECK %q, the Core DDL's %q", got, want)
	}

	rollbackThrough(t, raw, sqlVer0315)
	if got := sqlProbe(t, raw, sqlVer0315); got != 1 {
		t.Fatalf("probe after rollback.sql = %d, want 1", got)
	}
	back := v0315Rows(t, raw)
	if got := back["wi_v315_b"]["source"]; got != "ai" {
		t.Fatalf("the butler's row after the rollback has source %v, want ai", got)
	}
	delete(back, "wi_v315_b")
	if !reflect.DeepEqual(back, before) {
		t.Fatalf("rows after the rollback:\n%v\nwant\n%v", back, before)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0315, "upgrade.sql"))
	if got := sqlProbe(t, raw, sqlVer0315); got != 0 {
		t.Fatalf("probe after rollback → upgrade = %d, want 0", got)
	}
}

// The Go executor (pf aihub migrate's) applies the version as one
// transaction and skips it once applied.
func TestV0315GoExecutor(t *testing.T) {
	dataDir, raw := v0315Fixture(t)
	before := v0315Rows(t, raw)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	v, err := LoadSQLVersion(os.DirFS(filepath.Join(repoRoot(t), "deploy", "sql")), sqlVer0315)
	if err != nil {
		t.Fatal(err)
	}
	if applied, err := MigrateVersion(dataDir, v); err != nil || !applied {
		t.Fatalf("migrate: applied %v, %v", applied, err)
	}
	if applied, err := MigrateVersion(dataDir, v); err != nil || applied {
		t.Fatalf("a second migrate: applied %v, %v (want skipped)", applied, err)
	}
	db, err := OpenMigration(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if got := v0315Rows(t, db); !reflect.DeepEqual(got, before) {
		t.Fatalf("rows changed by the Go executor")
	}
	if err := v0315Butler(db); err != nil {
		t.Fatalf("a butler row after the Go executor: %v", err)
	}
}
