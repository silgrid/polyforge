package aihub

// primary_v0314_schema_test.go — deploy/sql/v0.3.14 (each user's
// primary machine) through the built-in AIHub's executor: a store from before
// it migrates with `pf aihub migrate`, and a store that records it is
// refused as aihub-schema-newer by a pf that does not embed it (rc.2's) —
// the signal the launcher's revert reads before it restores the snapshot
// taken before the upgrade.

import (
	"slices"
	"strings"
	"testing"

	deploysql "github.com/silgrid/polyforge/deploy/sql"
	"github.com/silgrid/polyforge/internal/aihub/core"
)

func TestV0314BuiltinStoreMigratesAndAnOlderPfRefusesIt(t *testing.T) {
	dir := func() string {
		withoutVersion(t, "v0.3.14")
		dir := initStore(t)
		db, err := core.OpenMigration(dir)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`ALTER TABLE users DROP COLUMN primary_machine_id`); err != nil {
			t.Fatal(err)
		}
		db.Close()
		return dir
	}()
	embeddedSQL = deploysql.FS
	if got := recordedSchema(t, dir); slices.Contains(got, "v0.3.14") {
		t.Fatalf("the older store records %v", got)
	}
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-pending") || !strings.Contains(err.Error(), "v0.3.14") {
		t.Fatalf("this pf's gate on the older store: %v, want aihub-schema-pending naming v0.3.14", err)
	}
	if code, out, errb := migrateRun(t, "--data-dir", dir); code != 0 || !strings.Contains(out, "applied v0.3.14") {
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
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('users') WHERE name='primary_machine_id'`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("users.primary_machine_id after migrate: %d %v", n, err)
	}
	db.Close()

	withoutVersion(t, "v0.3.14")
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-newer") || !strings.Contains(err.Error(), "v0.3.14") {
		t.Fatalf("an older pf's gate: %v, want aihub-schema-newer naming v0.3.14", err)
	}
}
