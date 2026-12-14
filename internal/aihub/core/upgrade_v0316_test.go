package core

// carries: deploy/sql/<sqlVer0316>/upgrade.sql, deploy/sql/<sqlVer0316>/probe.sql, deploy/sql/<sqlVer0316>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/upgrade_v0316_test.go

// upgrade_v0316_test.go — the run notes
// without a person's conclusion window SQL (deploy/sql, sqlVer0316) on a
// POPULATED database at the schema
// before it: the probe's run-once answers, every concluded note handled and
// backed up, the rebuilt table's shape being the Core DDL's, and the
// rollback giving every note its state and conclusion back.

import (
	"database/sql"
	"strings"
	"testing"
)

func v0316Fixture(t *testing.T) *sql.DB {
	t.Helper()
	_, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer0316 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	return raw
}

// v0316Notes answers every note as "id state reason by at basis followup ms wi", in id order; the
// conclusion columns read empty once they are gone.
func v0316Notes(t *testing.T, db *sql.DB) string {
	t.Helper()
	concl := "'','','','','','',''"
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('wi_notes') WHERE name='resolution_reason'`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n == 1 {
		concl = `COALESCE(resolution_reason,''), COALESCE(resolved_by,''), COALESCE(resolved_at,''), COALESCE(resolved_basis,''),
			COALESCE(followup_wi_id,''), COALESCE(defer_milestone,''), COALESCE(defer_wi_id,'')`
	}
	rows, err := db.Query(`SELECT id, state, COALESCE(mark_reason,''), ` + concl + ` FROM wi_notes ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		f := make([]string, 10)
		p := make([]any, len(f))
		for i := range f {
			p[i] = &f[i]
		}
		if err := rows.Scan(p...); err != nil {
			t.Fatal(err)
		}
		out = append(out, strings.Join(f, "|"))
	}
	return strings.Join(out, "\n")
}

func v0316Shape(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query(`SELECT name, sql FROM sqlite_master WHERE name IN ('wi_notes','idx_wi_notes_state') ORDER BY name`)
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
		out = append(out, name+": "+strings.Join(strings.Fields(strings.NewReplacer(`"wi_notes"`, "wi_notes", "wi_notes_v0316", "wi_notes").Replace(stmt)), " "))
	}
	return strings.Join(out, "\n")
}

func TestV0316ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	raw := v0316Fixture(t)
	wi := oldWIID(0)
	for _, n := range []struct{ id, state, extra string }{
		{"win_open", "open", ""},
		{"win_handled", "handled", ""},
		{"win_follow", "follow_up", ""},
		{"win_pending", "pending", ""},
		{"win_agreed", "agreed", "resolution_reason='fine', resolved_by='u-old', resolved_at='2026-12-01T00:00:00Z', resolved_basis='admin'"},
		{"win_disagreed", "disagreed", "resolution_reason='no', resolved_by='u-old', resolved_at='2026-12-01T00:00:00Z', resolved_basis='reporter', followup_wi_id='" + oldWIID(1) + "'"},
		{"win_deferred", "deferred", "resolved_by='u-old', resolved_at='2026-12-01T00:00:00Z', resolved_basis='maintainer', defer_milestone='rc.4', defer_wi_id='" + oldWIID(2) + "'"},
	} {
		if _, err := raw.Exec(`INSERT INTO wi_notes(id, work_item_id, kind, title, machine_id, dedup, noted_at, created_at, state, mark_reason)
			VALUES (?1, ?2, 'decision', ?1, 'm-old', ?1, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', ?3, 'marked')`, n.id, wi, n.state); err != nil {
			t.Fatal(err)
		}
		if n.extra != "" {
			if _, err := raw.Exec(`UPDATE wi_notes SET `+n.extra+` WHERE id=?1`, n.id); err != nil {
				t.Fatal(err)
			}
		}
	}
	before := v0316Notes(t, raw)
	if got := sqlProbe(t, raw, sqlVer0316); got != 1 {
		t.Fatalf("probe before the upgrade = %d, want 1", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0316, "upgrade.sql"))
	if got := sqlProbe(t, raw, sqlVer0316); got != 0 {
		t.Fatalf("probe after upgrade.sql = %d, want 0", got)
	}
	want := strings.Join([]string{
		"win_agreed|handled|marked|||||||",
		"win_deferred|handled|marked|||||||",
		"win_disagreed|handled|marked|||||||",
		"win_follow|follow_up|marked|||||||",
		"win_handled|handled|marked|||||||",
		"win_open|open|marked|||||||",
		"win_pending|handled|marked|||||||",
	}, "\n")
	if got := v0316Notes(t, raw); got != want {
		t.Fatalf("notes after the upgrade:\n%s\nwant\n%s", got, want)
	}
	var backed int
	if err := raw.QueryRow(`SELECT COUNT(*) FROM wi_notes_v0316_bak`).Scan(&backed); err != nil || backed != 4 {
		t.Fatalf("backed-up notes = %d %v, want the 4 pending or concluded", backed, err)
	}
	if _, err := raw.Exec(`UPDATE wi_notes SET state='pending' WHERE id='win_open'`); err == nil {
		t.Fatal("the rebuilt table still takes the pending state")
	}
	fresh, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	if got, want := v0316Shape(t, raw), v0316Shape(t, fresh.DB); got != want || strings.Count(want, "\n") != 1 {
		t.Fatalf("upgrade.sql's notes shape differs from the Core DDL's:\n%s\nwant\n%s", got, want)
	}

	rollbackThrough(t, raw, sqlVer0316)
	if got := sqlProbe(t, raw, sqlVer0316); got != 1 {
		t.Fatalf("probe after rollback.sql = %d, want 1", got)
	}
	if got := v0316Notes(t, raw); got != before {
		t.Fatalf("notes after the rollback:\n%s\nwant them as before the upgrade:\n%s", got, before)
	}
	if rawTableExists(t, raw, "wi_notes_v0316_bak") {
		t.Fatal("the rollback left the backup table")
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0316, "upgrade.sql"))
	if got := sqlProbe(t, raw, sqlVer0316); got != 0 {
		t.Fatalf("probe after rollback → upgrade = %d, want 0", got)
	}
}
