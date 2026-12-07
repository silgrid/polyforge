package aihub

// carries: internal/aihub/migrate.go, internal/aihub/main.go, deploy/sql/v0.3.2/probe.sql

import (
	"io/fs"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
)

// A store without schema.json starts only once deploy/sql/v0.3.2 is in:
// no database yet and a current one pass, one rolled back to v0.3.1 is
// refused aihub-schema-pending naming the version; a store with
// schema.json is schemaGate's alone.
func TestSharedStoreGateNeedsTheStateModel(t *testing.T) {
	dir := t.TempDir()
	if err := sharedStoreGate(dir); err != nil {
		t.Fatalf("no database yet: %v", err)
	}
	db, err := core.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	db.Close()
	if err := sharedStoreGate(dir); err != nil {
		t.Fatalf("a current store: %v", err)
	}
	rollback, err := fs.ReadFile(embeddedSQL, stateModelVersion+"/rollback.sql")
	if err != nil {
		t.Fatal(err)
	}
	mig, err := core.OpenMigration(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mig.Exec(string(rollback)); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	mig.Close()
	err = sharedStoreGate(dir)
	if err == nil || !strings.Contains(err.Error(), "aihub-schema-pending") || !strings.Contains(err.Error(), stateModelVersion) {
		t.Fatalf("a store without %s: %v", stateModelVersion, err)
	}
	if err := writeSchema(dir, []string{"v0.3.0"}); err != nil {
		t.Fatal(err)
	}
	if err := sharedStoreGate(dir); err != nil {
		t.Fatalf("a store with schema.json is schemaGate's: %v", err)
	}
}
