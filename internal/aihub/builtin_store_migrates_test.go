package aihub

import (
	"slices"
	"strings"
	"testing"

	deploysql "github.com/silgrid/polyforge/deploy/sql"
	"github.com/silgrid/polyforge/internal/aihub/core"
)

func TestV0320BuiltinStoreMigratesAndAnOlderPfRefusesIt(t *testing.T) {
	builtinStoreMigrates(t, "v0.3.20")
}
func TestV0322BuiltinStoreMigrates(t *testing.T) { builtinStoreMigrates(t, "v0.3.22") }

func TestV0323BuiltinStoreMigrates(t *testing.T) { builtinStoreMigrates(t, "v0.3.23") }

func TestV0324BuiltinStoreMigrates(t *testing.T) {
	builtinStoreMigrates(t, "v0.3.24")
	for _, drop := range []string{"agent_starts", "shared_items"} {
		t.Run("partial_"+drop, func(t *testing.T) {
			withoutVersion(t, "v0.3.24")
			dir := initStore(t)
			db, err := core.OpenMigration(dir)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec(`DROP TABLE ` + drop); err != nil {
				db.Close()
				t.Fatal(err)
			}
			db.Close()
			embeddedSQL = deploysql.FS
			if code, out, errb := migrateRun(t, "--data-dir", dir); code != 0 || !strings.Contains(out, "applied v0.3.24") {
				t.Fatalf("migrate partial %s: %d\n%s%s", drop, code, out, errb)
			}
			if err := schemaGate(dir); err != nil {
				t.Fatalf("gate after partial %s: %v", drop, err)
			}
		})
	}
}

func TestV0325BuiltinStoreMigrates(t *testing.T) {
	builtinStoreMigrates(t, "v0.3.25")
}

func TestV0326BuiltinStoreMigrates(t *testing.T) {
	builtinStoreMigrates(t, "v0.3.26")
}

// builtinStoreMigrates takes a built-in store from before ver through the migration and back to an older pf.
func builtinStoreMigrates(t *testing.T, ver string) {
	t.Helper()
	withoutVersion(t, ver)
	dir := initStore(t)
	db, err := core.OpenMigration(dir)
	if err != nil {
		t.Fatal(err)
	}
	back, err := deploysql.FS.ReadFile(ver + "/rollback.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(string(back)); err != nil {
		t.Fatalf("the shape before the version: %v", err)
	}
	db.Close()
	embeddedSQL = deploysql.FS
	if got := recordedSchema(t, dir); slices.Contains(got, ver) {
		t.Fatalf("the older store records %v", got)
	}
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-pending") || !strings.Contains(err.Error(), ver) {
		t.Fatalf("this pf's gate on the older store: %v, want aihub-schema-pending naming %s", err, ver)
	}
	if code, out, errb := migrateRun(t, "--data-dir", dir); code != 0 || !strings.Contains(out, "applied "+ver) {
		t.Fatalf("migrate: %d\n%s%s", code, out, errb)
	}
	if code, out, errb := migrateRun(t, "--data-dir", dir); code != 0 || strings.Contains(out, ver) {
		t.Fatalf("a second migrate: %d\n%s%s", code, out, errb)
	}
	if err := schemaGate(dir); err != nil {
		t.Fatalf("the gate after migrate: %v", err)
	}

	withoutVersion(t, ver)
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-newer") || !strings.Contains(err.Error(), ver) {
		t.Fatalf("an older pf's gate: %v, want aihub-schema-newer naming %s", err, ver)
	}
}
