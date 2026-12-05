package core

// carries: deploy/sql/v0.3.1/upgrade.sql, deploy/sql/v0.3.1/probe.sql, deploy/sql/v0.3.1/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/workflows.go, internal/aihub/core/workitem.go, internal/aihub/core/upgrade_v031_test.go

// upgrade_v031_test.go — the deploy/sql/v0.3.1 window SQL (the AIHub
// workflow registry, polyforge#286 dev.31) on a POPULATED v0.3.0-shaped
// database: every earlier deploy/sql version applied to the pre-#149
// fixture. Pinned: the probe's run-once answers; that the upgrade is
// purely additive (every work item row survives, lane_pin NULL); the
// rollback→upgrade round trip; and the transition a shared AIHub goes
// through — a dev.31 binary opening a store WITHOUT this version (no
// deploy.sh window applies it before the v0.3.1 tag): Open creates the
// three registry tables (empty, its DDL is IF NOT EXISTS) but never
// work_items.lane_pin, the registry stays off, the work-item paths keep
// working, and the window's upgrade.sql still applies over the tables
// that Open created.

import (
	"database/sql"
	"encoding/json"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// v031Probe answers probe.sql's final statement: 0 = applied.
func v031Probe(t *testing.T, db *sql.DB) int {
	t.Helper()
	stmts := upgradeStatements(loadSQLFileOf(t, sqlVer031, "probe.sql"))
	var v int
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&v); err != nil {
		t.Fatalf("probe statement failed: %v\n%s", err, stmts[len(stmts)-1])
	}
	return v
}

// v031Fixture answers a populated v0.3.0-shaped database (data dir plus a
// raw handle, foreign_keys OFF — the deploy runner's connection).
func v031Fixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer031 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	return dataDir, raw
}

// v031Rows answers every work item row's id and bundle as text.
func v031Rows(t *testing.T, db *sql.DB) []string {
	t.Helper()
	rows, err := db.Query(`SELECT id || '|' || COALESCE(bundle_name,'') || '|' || updated_at FROM work_items ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

// v031Schema answers the registry's table and index statements and the
// lane_pin column's declared type, whitespace collapsed.
func v031Schema(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query(`SELECT name, sql FROM sqlite_master
		WHERE name IN ('workflows','workflow_versions','workflow_installs','idx_workflow_versions_hash') ORDER BY name`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var name, stmt string
		if err := rows.Scan(&name, &stmt); err != nil {
			t.Fatal(err)
		}
		out = append(out, name+": "+strings.Join(strings.Fields(stmt), " "))
	}
	var typ string
	if err := db.QueryRow(`SELECT type FROM pragma_table_info('work_items') WHERE name='lane_pin'`).Scan(&typ); err != nil {
		t.Fatalf("lane_pin: %v", err)
	}
	return strings.Join(append(out, "work_items.lane_pin: "+typ), "\n")
}

func v031Tables(t *testing.T, db *sql.DB) (tables int, column bool) {
	t.Helper()
	for _, name := range []string{"workflows", "workflow_versions", "workflow_installs"} {
		if rawTableExists(t, db, name) {
			tables++
		}
	}
	return tables, rawColumnExists(t, db, "work_items", "lane_pin")
}

func TestV031ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	_, raw := v031Fixture(t)
	before := v031Rows(t, raw)
	if len(before) == 0 {
		t.Fatal("the fixture carries no work item")
	}
	if got := v031Probe(t, raw); got != 5 {
		t.Fatalf("probe on the v0.3.0 shape = %d, want 5 (three tables, workflows.project_id and the lane_pin column missing)", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer031, "upgrade.sql"))
	if got := v031Probe(t, raw); got != 0 {
		t.Fatalf("probe after upgrade.sql = %d, want 0", got)
	}
	if n, col := v031Tables(t, raw); n != 3 || !col {
		t.Fatalf("after upgrade.sql: %d registry tables, lane_pin %v; want 3 and true", n, col)
	}
	if got := v031Rows(t, raw); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("the upgrade rewrote work item rows:\n%v\nwant\n%v", got, before)
	}
	var pinned int
	if err := raw.QueryRow(`SELECT COUNT(*) FROM work_items WHERE lane_pin IS NOT NULL`).Scan(&pinned); err != nil || pinned != 0 {
		t.Fatalf("an existing row gained a lane_pin (%d, %v)", pinned, err)
	}
	// the upgraded shape is the Core DDL's: the same table and index
	// statements as a store Open creates (whitespace aside)
	fresh, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	if got, want := v031Schema(t, raw), v031Schema(t, fresh.DB); got != want {
		t.Fatalf("upgrade.sql's registry shape differs from the Core DDL's:\n%s\nwant\n%s", got, want)
	}

	rollbackThrough(t, raw, sqlVer031)
	if got := v031Probe(t, raw); got != 5 {
		t.Fatalf("probe after rollback.sql = %d, want 5", got)
	}
	if n, col := v031Tables(t, raw); n != 0 || col {
		t.Fatalf("after rollback.sql: %d registry tables, lane_pin %v; want none", n, col)
	}
	if got := v031Rows(t, raw); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("the rollback rewrote work item rows:\n%v\nwant\n%v", got, before)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer031, "upgrade.sql"))
	if got := v031Probe(t, raw); got != 0 {
		t.Fatalf("probe after rollback → upgrade = %d, want 0", got)
	}
}

// TestV031DevBinaryOnAStoreWithoutTheVersion: the shared AIHub between the
// dev.31 image and the v0.3.1 tag. Open starts on the store, creates the
// three tables (empty) and not the column; the registry is off; creating,
// reading, listing, patching and claiming work items keep working, a
// lane_pin on create and claim is ignored and one on PATCH refused like
// any unpatchable field — an older AIHub's answers. The window's
// upgrade.sql later applies over the tables Open created, and the
// registry is on at the next Open.
func TestV031DevBinaryOnAStoreWithoutTheVersion(t *testing.T) {
	dataDir, raw := v031Fixture(t)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	env := newEnvAt(t, dataDir)
	if env.DB.RegistryPresent() {
		t.Fatal("the registry is on over a store without deploy/sql/v0.3.1")
	}
	if n, col := v031Tables(t, env.DB.DB); n != 3 || col {
		t.Fatalf("after Open: %d registry tables, lane_pin %v; want the three (empty) tables and no column", n, col)
	}
	if got := v031Probe(t, env.DB.DB); got != 1 {
		t.Fatalf("probe after Open = %d, want 1 (only the column missing)", got)
	}

	pin := &api.LanePin{Source: api.LaneSourceBuiltin, Name: "demo-bundle"}
	wi, err := env.WIs.Create(CreateRequest{Project: "alpha", Goal: "on the transition store", Reporter: env.UserID,
		BundleName: strPtrTest("demo-bundle"), LanePin: pin})
	if err != nil {
		t.Fatalf("create with a lane_pin on a store without the registry: %v", err)
	}
	if wi.LanePin != nil {
		t.Fatalf("the create answer carries a lane_pin the store cannot hold: %+v", wi.LanePin)
	}
	if _, err := env.WIs.Get(wi.ID, GetOptions{IncludeEvents: true}); err != nil {
		t.Fatalf("get: %v", err)
	}
	if _, _, err := env.WIs.List(ListFilters{Project: "alpha"}); err != nil {
		t.Fatalf("list: %v", err)
	}
	if _, err := env.WIs.ReadyQueue("alpha"); err != nil {
		t.Fatalf("ready queue: %v", err)
	}
	if _, err := env.WIs.Patch(wi.ID, map[string]json.RawMessage{"priority": json.RawMessage(`"high"`)}, env.UserID); err != nil {
		t.Fatalf("patch: %v", err)
	}
	_, err = env.WIs.Patch(wi.ID, map[string]json.RawMessage{"lane_pin": json.RawMessage(`{"source":"builtin","name":"demo-bundle"}`)}, env.UserID)
	if ae := asAPIError(err); ae == nil || ae.Code != api.ErrCoreBadInput || !strings.Contains(ae.Detail, `field "lane_pin" is not patchable`) {
		t.Fatalf("PATCH lane_pin without the registry: %v, want the unpatchable-field refusal an older AIHub answers", err)
	}
	if _, err := NewSessionManager(env.DB).Claim(wi.ID, api.SessionClaimRequest{
		SessionID: strings.Repeat("7", 32), MachineID: "m1", LanePin: pin}, env.UserID); err != nil {
		t.Fatalf("claim with a lane_pin without the registry: %v", err)
	}
	env.DB.Close()

	// the v0.3.1 window: upgrade.sql over the tables Open created
	mig, err := OpenMigration(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	applySQLText(t, mig, loadSQLFileOf(t, sqlVer031, "upgrade.sql"))
	if got := v031Probe(t, mig); got != 0 {
		t.Fatalf("probe after the window = %d, want 0", got)
	}
	mig.Close()
	db2, err := Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db2.Close()
	if !db2.RegistryPresent() {
		t.Fatal("the registry is off after deploy/sql/v0.3.1 applied")
	}
	got, err := NewWIManager(db2).Create(CreateRequest{Project: "alpha", Goal: "pinned", Reporter: env.UserID,
		BundleName: strPtrTest("demo-bundle"), LanePin: pin})
	if err != nil {
		t.Fatalf("create with a lane_pin after the window: %v", err)
	}
	if got.LanePin == nil || *got.LanePin != *pin {
		t.Fatalf("lane_pin after the window = %+v, want %+v", got.LanePin, pin)
	}
}

// asAPIError answers err as an *api.Error (nil when it is none).
func asAPIError(err error) *api.Error {
	ae, _ := err.(*api.Error)
	return ae
}
