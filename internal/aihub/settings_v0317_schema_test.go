package aihub

// settings_v0317_schema_test.go — the project settings window through the
// built-in AIHub's executor and the older-pf schema gate.

import (
	"slices"
	"strings"
	"testing"

	deploysql "github.com/silgrid/polyforge/deploy/sql"
	"github.com/silgrid/polyforge/internal/aihub/core"
)

func TestV0317BuiltinStoreMigratesAndAnOlderPfRefusesIt(t *testing.T) {
	dir := func() string {
		withoutVersion(t, "v0.3.17")
		dir := initStore(t)
		db, err := core.OpenMigration(dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, stmt := range []string{`ALTER TABLE projects DROP COLUMN settings_rev`, `ALTER TABLE projects DROP COLUMN settings`} {
			if _, err := db.Exec(stmt); err != nil {
				t.Fatalf("%s: %v", stmt, err)
			}
		}
		db.Close()
		return dir
	}()
	embeddedSQL = deploysql.FS
	if got := recordedSchema(t, dir); slices.Contains(got, "v0.3.17") {
		t.Fatalf("the older store records v0.3.17: %v", got)
	}
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-pending") || !strings.Contains(err.Error(), "v0.3.17") {
		t.Fatalf("gate on older store: %v, want aihub-schema-pending naming v0.3.17", err)
	}
	if code, out, errb := migrateRun(t, "--data-dir", dir); code != 0 || !strings.Contains(out, "applied v0.3.17") {
		t.Fatalf("migrate: %d\n%s%s", code, out, errb)
	}
	if err := schemaGate(dir); err != nil {
		t.Fatalf("gate after migrate: %v", err)
	}
	db, err := core.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('projects') WHERE name IN ('settings', 'settings_rev')`).Scan(&n); err != nil || n != 2 {
		t.Fatalf("settings columns after migrate: %d %v", n, err)
	}
	db.Close()
	withoutVersion(t, "v0.3.17")
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-newer") || !strings.Contains(err.Error(), "v0.3.17") {
		t.Fatalf("an older pf's gate: %v, want aihub-schema-newer naming v0.3.17", err)
	}
}
