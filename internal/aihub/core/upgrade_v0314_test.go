package core

// carries: deploy/sql/<sqlVer0314>/upgrade.sql, deploy/sql/<sqlVer0314>/probe.sql, deploy/sql/<sqlVer0314>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/upgrade_v0314_test.go

// upgrade_v0314_test.go — the each user's
// primary machine window SQL (deploy/sql, sqlVer0314) on a POPULATED
// database at the schema before it: the
// probe's run-once answers, the backfill's choice, the column's shape being
// the Core DDL's, the rollback→upgrade round trip.

import (
	"database/sql"
	"strings"
	"testing"
	"time"
)

func v0314Fixture(t *testing.T) *sql.DB {
	t.Helper()
	_, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer0314 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	return raw
}

func v0314Column(t *testing.T, db *sql.DB) string {
	t.Helper()
	var typ string
	var notnull int
	err := db.QueryRow(`SELECT type, "notnull" FROM pragma_table_info('users') WHERE name='primary_machine_id'`).Scan(&typ, &notnull)
	if err == sql.ErrNoRows {
		return ""
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Join([]string{typ, map[int]string{0: "null", 1: "not null"}[notnull]}, " ")
}

func TestV0314ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	raw := v0314Fixture(t)
	now := time.Now().UTC()
	at := func(d time.Duration) string { return now.Add(-d).Format(time.RFC3339Nano) }
	for _, u := range []string{"u-busy", "u-gone", "u-none"} {
		if _, err := raw.Exec(`INSERT INTO users(id,display_name,kind,role,created_at) VALUES(?1,?1,'human','writer',?2)`, u, at(0)); err != nil {
			t.Fatal(err)
		}
	}
	for _, m := range []struct{ id, op, hb string }{
		{"busy-retired", "u-busy", at(30 * 24 * time.Hour)}, // inserted first, long silent
		{"busy-first", "u-busy", at(time.Hour)},
		{"busy-later", "u-busy", at(time.Minute)},
		{"gone-old", "u-gone", at(40 * 24 * time.Hour)},
		{"gone-last", "u-gone", at(10 * 24 * time.Hour)},
	} {
		if _, err := raw.Exec(`INSERT INTO machines(id,last_heartbeat_at,role,operator_id) VALUES(?1,?2,'runner',?3)`, m.id, m.hb, m.op); err != nil {
			t.Fatal(err)
		}
	}
	if got := sqlProbe(t, raw, sqlVer0314); got != 1 {
		t.Fatalf("probe before the upgrade = %d, want 1", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0314, "upgrade.sql"))
	if got := sqlProbe(t, raw, sqlVer0314); got != 0 {
		t.Fatalf("probe after upgrade.sql = %d, want 0", got)
	}
	for user, want := range map[string]string{"u-busy": "busy-first", "u-gone": "gone-last", "u-none": "", "u-old": ""} {
		var got string
		if err := raw.QueryRow(`SELECT COALESCE(primary_machine_id,'') FROM users WHERE id=?1`, user).Scan(&got); err != nil || got != want {
			t.Fatalf("%s's primary machine after the upgrade: %q %v, want %q", user, got, err, want)
		}
	}
	fresh, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	if got, want := v0314Column(t, raw), v0314Column(t, fresh.DB); got != want || want != "TEXT null" {
		t.Fatalf("upgrade.sql's column %q, the Core DDL's %q", got, want)
	}

	rollbackThrough(t, raw, sqlVer0314)
	if got := sqlProbe(t, raw, sqlVer0314); got != 1 {
		t.Fatalf("probe after rollback.sql = %d, want 1", got)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0314, "upgrade.sql"))
	if got := sqlProbe(t, raw, sqlVer0314); got != 0 {
		t.Fatalf("probe after rollback → upgrade = %d, want 0", got)
	}
}
