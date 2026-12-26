package aihub

// message_images_v0319_schema_test.go — the chat images window (deploy/sql)
// through the built-in AIHub's executor: a store from before it migrates
// with `pf aihub migrate` once, and a store that records the version is
// refused as aihub-schema-newer by a pf that does not embed it — the signal
// a host rollback reads before it restores the snapshot.

import (
	"slices"
	"strings"
	"testing"

	deploysql "github.com/silgrid/polyforge/deploy/sql"
	"github.com/silgrid/polyforge/internal/aihub/core"
)

func TestV0319BuiltinStoreMigratesAndAnOlderPfRefusesIt(t *testing.T) {
	withoutVersion(t, "v0.3.19")
	dir := initStore(t)
	db, err := core.OpenMigration(dir)
	if err != nil {
		t.Fatal(err)
	}
	back, err := deploysql.FS.ReadFile("v0.3.19/rollback.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(string(back)); err != nil {
		t.Fatalf("the shape before the version: %v", err)
	}
	db.Close()
	embeddedSQL = deploysql.FS
	if got := recordedSchema(t, dir); slices.Contains(got, "v0.3.19") {
		t.Fatalf("the older store records %v", got)
	}
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-pending") || !strings.Contains(err.Error(), "v0.3.19") {
		t.Fatalf("this pf's gate on the older store: %v, want aihub-schema-pending naming v0.3.19", err)
	}
	if code, out, errb := migrateRun(t, "--data-dir", dir); code != 0 || !strings.Contains(out, "applied v0.3.19") {
		t.Fatalf("migrate: %d\n%s%s", code, out, errb)
	}
	if code, out, errb := migrateRun(t, "--data-dir", dir); code != 0 || strings.Contains(out, "v0.3.19") {
		t.Fatalf("a second migrate: %d\n%s%s", code, out, errb)
	}
	if err := schemaGate(dir); err != nil {
		t.Fatalf("the gate after migrate: %v", err)
	}

	withoutVersion(t, "v0.3.19")
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-newer") || !strings.Contains(err.Error(), "v0.3.19") {
		t.Fatalf("an older pf's gate: %v, want aihub-schema-newer naming v0.3.19", err)
	}
}
