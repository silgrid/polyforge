package aihub

// registry_schema_test.go — deploy/sql/v0.3.1 (the workflow registry,
// polyforge#286 dev.31) through the built-in AIHub's executor: a store
// from before it migrates with `pf aihub migrate` and opens with the
// registry on; a store this binary created or migrated records v0.3.1, so
// a pf that does not embed it (dev.30's) refuses the store as
// aihub-schema-newer at its start gate and at `migrate --check` — the
// signal a revert reads before it restores the snapshot taken before the
// upgrade.

import (
	"io/fs"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	deploysql "github.com/silgrid/polyforge/deploy/sql"
	"github.com/silgrid/polyforge/internal/aihub/core"
)

// withoutVersion swaps the embedded deploy/sql tree for one without the
// version's directory (an older pf's) for the test.
func withoutVersion(t *testing.T, version string) {
	t.Helper()
	m := fstest.MapFS{}
	if err := fs.WalkDir(deploysql.FS, ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || strings.HasPrefix(path, version+"/") {
			return err
		}
		raw, err := fs.ReadFile(deploysql.FS, path)
		if err != nil {
			return err
		}
		m[path] = &fstest.MapFile{Data: raw}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	prev := embeddedSQL
	embeddedSQL = m
	t.Cleanup(func() { embeddedSQL = prev })
}

func TestV031BuiltinStoreMigratesAndAnOlderPfRefusesIt(t *testing.T) {
	// a store an older pf initialized: v0.3.0 recorded, no registry schema
	dir := func() string {
		withoutVersion(t, "v0.3.1")
		dir := initStore(t)
		db, err := core.OpenMigration(dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, stmt := range []string{`DROP TABLE workflow_installs`, `DROP TABLE workflow_versions`, `DROP TABLE workflows`,
			`ALTER TABLE work_items DROP COLUMN lane_pin`} {
			if _, err := db.Exec(stmt); err != nil {
				t.Fatalf("%s: %v", stmt, err)
			}
		}
		db.Close()
		return dir
	}()
	embeddedSQL = deploysql.FS
	if got := recordedSchema(t, dir); slices.Contains(got, "v0.3.1") {
		t.Fatalf("the older store records %v", got)
	}
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-pending") || !strings.Contains(err.Error(), "v0.3.1") {
		t.Fatalf("this pf's gate on the older store: %v, want aihub-schema-pending naming v0.3.1", err)
	}
	if code, out, errb := migrateRun(t, "--data-dir", dir); code != 0 || !strings.Contains(out, "applied v0.3.1") {
		t.Fatalf("migrate: %d\n%s%s", code, out, errb)
	}
	if err := schemaGate(dir); err != nil {
		t.Fatalf("the gate after migrate: %v", err)
	}
	db, err := core.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	v, err := core.LoadSQLVersion(deploysql.FS, "v0.3.1")
	if err != nil {
		t.Fatal(err)
	}
	missing, err := core.ProbeSQLVersion(db.DB, v)
	db.Close()
	if err != nil || missing != 0 {
		t.Fatalf("registry on the migrated store: %d missing, %v", missing, err)
	}

	// the rollback: a pf that does not embed v0.3.1 refuses the store
	withoutVersion(t, "v0.3.1")
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-newer") || !strings.Contains(err.Error(), "v0.3.1") {
		t.Fatalf("an older pf's gate: %v, want aihub-schema-newer naming v0.3.1", err)
	}
	if code, _, errb := migrateRun(t, "--data-dir", dir, "--check"); code != 1 || !strings.Contains(errb, "aihub-schema-newer") {
		t.Fatalf("an older pf's migrate --check: %d %s, want exit 1 with aihub-schema-newer", code, errb)
	}
}

func TestV031FreshBuiltinStoreRecordsIt(t *testing.T) {
	dir := initStore(t)
	if got := recordedSchema(t, dir); !slices.Contains(got, "v0.3.1") {
		t.Fatalf("a fresh store records %v, want v0.3.1 among them", got)
	}
	withoutVersion(t, "v0.3.1")
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-newer") {
		t.Fatalf("an older pf's gate on a fresh store: %v", err)
	}
}
