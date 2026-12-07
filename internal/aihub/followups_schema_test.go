package aihub

// followups_schema_test.go — deploy/sql/v0.3.6 (the follow-up ledger and the run summaries)
// through the built-in AIHub's executor: a store from
// before it migrates with `pf aihub migrate`, and a store that records it
// is refused as aihub-schema-newer by a pf that does not embed it (rc.1's)
// — the signal the launcher's revert reads before it restores the
// snapshot taken before the upgrade.

import (
	"slices"
	"strings"
	"testing"

	deploysql "github.com/silgrid/polyforge/deploy/sql"
	"github.com/silgrid/polyforge/internal/aihub/core"
)

func TestV036BuiltinStoreMigratesAndAnOlderPfRefusesIt(t *testing.T) {
	dir := func() string {
		withoutVersion(t, "v0.3.6")
		dir := initStore(t)
		db, err := core.OpenMigration(dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, stmt := range []string{`DROP INDEX idx_run_summaries_wi`, `DROP INDEX idx_run_summaries_lane`, `DROP TABLE run_summaries`,
			`DROP INDEX idx_followup_sources_wi`, `DROP TABLE followup_sources`, `DROP INDEX idx_followups_state`, `DROP TABLE followups`} {
			if _, err := db.Exec(stmt); err != nil {
				t.Fatalf("%s: %v", stmt, err)
			}
		}
		db.Close()
		return dir
	}()
	embeddedSQL = deploysql.FS
	if got := recordedSchema(t, dir); slices.Contains(got, "v0.3.6") {
		t.Fatalf("the older store records %v", got)
	}
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-pending") || !strings.Contains(err.Error(), "v0.3.6") {
		t.Fatalf("this pf's gate on the older store: %v, want aihub-schema-pending naming v0.3.6", err)
	}
	if code, out, errb := migrateRun(t, "--data-dir", dir); code != 0 || !strings.Contains(out, "applied v0.3.6") {
		t.Fatalf("migrate: %d\n%s%s", code, out, errb)
	}
	if err := schemaGate(dir); err != nil {
		t.Fatalf("the gate after migrate: %v", err)
	}

	withoutVersion(t, "v0.3.6")
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-newer") || !strings.Contains(err.Error(), "v0.3.6") {
		t.Fatalf("an older pf's gate: %v, want aihub-schema-newer naming v0.3.6", err)
	}
	if code, _, errb := migrateRun(t, "--data-dir", dir, "--check"); code != 1 || !strings.Contains(errb, "aihub-schema-newer") {
		t.Fatalf("an older pf's migrate --check: %d %s, want exit 1 with aihub-schema-newer", code, errb)
	}
}
