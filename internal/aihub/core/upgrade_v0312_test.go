package core

// carries: deploy/sql/v0.3.12/upgrade.sql, deploy/sql/v0.3.12/probe.sql, deploy/sql/v0.3.12/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/feedback.go, internal/aihub/core/upgrade_v0312_test.go

// upgrade_v0312_test.go — the deploy/sql/v0.3.12 window SQL (the feedback
// intake's installs and reports) on a POPULATED database at the schema
// before it. Pinned: the probe's run-once answers; that the upgrade is
// purely additive; that its shape is the Core DDL's; that a rollback keeps
// the work item a report filed and its comment; the rollback→upgrade
// round trip; and that a binary carrying the version that opened the
// store first leaves the window nothing to apply.

import (
	"database/sql"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func v0312Probe(t *testing.T, db *sql.DB) int {
	t.Helper()
	stmts := upgradeStatements(loadSQLFileOf(t, sqlVer0312, "probe.sql"))
	var v int
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&v); err != nil {
		t.Fatalf("probe statement failed: %v\n%s", err, stmts[len(stmts)-1])
	}
	return v
}

func v0312Schema(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query(`SELECT name, sql FROM sqlite_master
		WHERE tbl_name IN ('feedback_installs','feedback_reports') AND sql IS NOT NULL ORDER BY name`)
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
	return strings.Join(out, "\n")
}

func TestV0312ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer0312 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	before := v031Rows(t, raw)
	if len(before) == 0 {
		t.Fatal("the fixture carries no work item")
	}
	if got := v0312Probe(t, raw); got != 2 {
		t.Fatalf("probe before the upgrade = %d, want 2 (both tables missing)", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0312, "upgrade.sql"))
	if got := v0312Probe(t, raw); got != 0 {
		t.Fatalf("probe after upgrade.sql = %d, want 0", got)
	}
	if got := v031Rows(t, raw); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("the upgrade rewrote work item rows:\n%v\nwant\n%v", got, before)
	}
	fresh, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	got, want := v0312Schema(t, raw), v0312Schema(t, fresh.DB)
	if got != want || strings.Count(want, "\n") < 3 {
		t.Fatalf("upgrade.sql's shape differs from the Core DDL's:\n%s\nwant\n%s", got, want)
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	// the current code files a report on the upgraded store
	db, err := Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	var project string
	if err := db.QueryRow(`SELECT name FROM projects LIMIT 1`).Scan(&project); err != nil {
		t.Fatal(err)
	}
	fb := NewFeedbackManager(db, NewWIManager(db))
	if err := fb.Enable(project); err != nil {
		t.Fatal(err)
	}
	rep := api.FeedbackSubmit{ID: "r1", Kind: api.FeedbackKindBug, Summary: "broken", ErrorCode: "E1", Versions: map[string]string{"pf": "0.3.0"}}
	acc, err := fb.Submit(FeedbackInput{InstallID: "fbi_a", PublicKey: "k", Report: rep})
	if err != nil {
		t.Fatal(err)
	}
	rep.ID = "r2"
	if merged, err := fb.Submit(FeedbackInput{InstallID: "fbi_a", PublicKey: "k", Report: rep}); err != nil || !merged.Merged {
		t.Fatalf("the second report: %+v %v", merged, err)
	}
	wiID, err := NewWIManager(db).Resolve(acc.WorkItemSlug)
	if err != nil {
		t.Fatal(err)
	}
	db.Close()

	raw, err = sql.Open("sqlite", "file:"+filepath.Join(dataDir, "aihub.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0312, "rollback.sql"))
	if got := v0312Probe(t, raw); got != 2 {
		t.Fatalf("probe after rollback.sql = %d, want 2", got)
	}
	var n int
	if err := raw.QueryRow(`SELECT (SELECT COUNT(*) FROM work_items WHERE id=?1) + (SELECT COUNT(*) FROM wi_comments WHERE work_item_id=?1)`, wiID).Scan(&n); err != nil || n != 2 {
		t.Fatalf("the rollback took the filed work item or its comment: %d %v", n, err)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0312, "upgrade.sql"))
	if got := v0312Probe(t, raw); got != 0 {
		t.Fatalf("probe after rollback → upgrade = %d, want 0", got)
	}
}

func TestV0312BinaryOpeningTheStoreFirstLeavesTheWindowNothing(t *testing.T) {
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer0312 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if got := v0312Probe(t, db.DB); got != 0 {
		t.Fatalf("probe after Open = %d, want 0 (the DDL created both tables)", got)
	}
}
