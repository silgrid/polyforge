package aihub

// agent_mail_v0318_schema_test.go — the agent mail window (deploy/sql)
// through the built-in AIHub's executor: a store from before it migrates
// with `pf aihub migrate`, a second run finds nothing to do, and a store
// that records the version is refused as aihub-schema-newer by a pf that
// does not embed it — the signal a host rollback reads before it restores
// the snapshot taken before the upgrade.

import (
	"slices"
	"strings"
	"testing"

	deploysql "github.com/silgrid/polyforge/deploy/sql"
	"github.com/silgrid/polyforge/internal/aihub/core"
)

func TestV0318BuiltinStoreMigratesAndAnOlderPfRefusesIt(t *testing.T) {
	dir := func() string {
		withoutVersion(t, "v0.3.18")
		dir := initStore(t)
		db, err := core.OpenMigration(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		back, err := deploysql.FS.ReadFile("v0.3.18/rollback.sql")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(string(back)); err != nil {
			t.Fatalf("the shape before the version: %v", err)
		}
		return dir
	}()
	embeddedSQL = deploysql.FS
	if got := recordedSchema(t, dir); slices.Contains(got, "v0.3.18") {
		t.Fatalf("the older store records %v", got)
	}
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-pending") || !strings.Contains(err.Error(), "v0.3.18") {
		t.Fatalf("this pf's gate on the older store: %v, want aihub-schema-pending naming v0.3.18", err)
	}
	if code, out, errb := migrateRun(t, "--data-dir", dir); code != 0 || !strings.Contains(out, "applied v0.3.18") {
		t.Fatalf("migrate: %d\n%s%s", code, out, errb)
	}
	if code, out, errb := migrateRun(t, "--data-dir", dir); code != 0 || strings.Contains(out, "v0.3.18") {
		t.Fatalf("a second migrate: %d\n%s%s", code, out, errb)
	}
	if err := schemaGate(dir); err != nil {
		t.Fatalf("the gate after migrate: %v", err)
	}
	db, err := core.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	var n int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM agents) + (SELECT COUNT(to_agent) FROM conversations) + (SELECT COUNT(from_agent) FROM messages)`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("the agent mail columns after migrate: %d %v", n, err)
	}
	db.Close()

	withoutVersion(t, "v0.3.18")
	if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-newer") || !strings.Contains(err.Error(), "v0.3.18") {
		t.Fatalf("an older pf's gate: %v, want aihub-schema-newer naming v0.3.18", err)
	}
}
