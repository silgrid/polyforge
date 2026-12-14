package aihub

// notes_v0316_schema_test.go — the run notes without a
// person's conclusion window (deploy/sql) through the built-in AIHub's
// executor: a store with
// the run notes table already in migrates with `pf aihub migrate`, and a
// store that
// records the version is refused as aihub-schema-newer by a pf that does
// not embed it — the signal a host rollback reads before it
// restores the snapshot taken before the upgrade.

import (
	"slices"
	"strings"
	"testing"

	deploysql "github.com/silgrid/polyforge/deploy/sql"
	"github.com/silgrid/polyforge/internal/aihub/core"
)

func TestV0316BuiltinStoreMigratesAndAnOlderPfRefusesIt(t *testing.T) {
	dir := func() string {
		withoutVersion(t, "v0.3.16")
		dir := initStore(t)
		db, err := core.OpenMigration(dir)
		if err != nil {
			t.Fatal(err)
		}
		old, err := deploysql.FS.ReadFile("v0.3.4/upgrade.sql")
		if err != nil {
			t.Fatal(err)
		}
		for _, stmt := range []string{`DROP INDEX idx_wi_notes_state`, `DROP TABLE wi_notes`, string(old)} {
			if _, err := db.Exec(stmt); err != nil {
				t.Fatalf("%s: %v", stmt, err)
			}
		}
		db.Close()
		return dir
	}()
	embeddedSQL = deploysql.FS
	if got := recordedSchema(t, dir); slices.Contains(got, "v0.3.16") {
		t.Fatalf("the older store records %v", got)
	}
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-pending") || !strings.Contains(err.Error(), "v0.3.16") {
		t.Fatalf("this pf's gate on the older store: %v, want aihub-schema-pending naming v0.3.16", err)
	}
	if code, out, errb := migrateRun(t, "--data-dir", dir); code != 0 || !strings.Contains(out, "applied v0.3.16") {
		t.Fatalf("migrate: %d\n%s%s", code, out, errb)
	}
	if err := schemaGate(dir); err != nil {
		t.Fatalf("the gate after migrate: %v", err)
	}
	db, err := core.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('wi_notes') WHERE name='resolution_reason'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("wi_notes.resolution_reason after migrate: %d %v", n, err)
	}
	db.Close()

	withoutVersion(t, "v0.3.16")
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-newer") || !strings.Contains(err.Error(), "v0.3.16") {
		t.Fatalf("an older pf's gate: %v, want aihub-schema-newer naming v0.3.16", err)
	}
}
