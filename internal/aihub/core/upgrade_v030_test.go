package core

// carries: deploy/sql/<sqlVer030>/upgrade.sql, deploy/sql/<sqlVer030>/probe.sql, deploy/sql/<sqlVer030>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/messaging.go, internal/aihub/core/upgrade_v030_test.go

import (
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func v030Probe(t *testing.T, db *sql.DB) int {
	t.Helper()
	stmts := upgradeStatements(loadSQLFileOf(t, sqlVer030, "probe.sql"))
	var v int
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&v); err != nil {
		t.Fatalf("probe statement failed: %v\n%s", err, stmts[len(stmts)-1])
	}
	return v
}

// v030Fixture answers a populated database of the schema before v0.3.0 and a
// raw handle with foreign_keys OFF, as the deploy runner's.
func v030Fixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer030 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	for _, stmt := range []string{
		`INSERT INTO users(id, display_name, kind, role, created_at) VALUES
		 ('u-alice','Alice','human','writer','2026-11-01T00:00:00Z'),
		 ('u-bob','Bob','human','writer','2026-11-01T00:00:00Z'),
		 ('u-carol','Carol','human','writer','2026-11-01T00:00:00Z')`,
		`INSERT INTO conversations(id, kind, direct_key, created_at) VALUES
		 ('conv_ab','direct','u-alice' || char(0) || 'u-bob','2026-11-01T00:00:01Z'),
		 ('conv_ac','direct','u-alice' || char(0) || 'u-carol','2026-11-01T00:00:02Z')`,
		`INSERT INTO conversation_members(conversation_id,user_id,delivered_seq,read_seq,joined_at) VALUES
		 ('conv_ab','u-alice',2,1,'2026-11-01T00:00:01Z'),
		 ('conv_ab','u-bob',2,2,'2026-11-01T00:00:01Z'),
		 ('conv_ac','u-alice',0,0,'2026-11-01T00:00:02Z'),
		 ('conv_ac','u-carol',3,3,'2026-11-01T00:00:02Z')`,
		`INSERT INTO messages(id,conversation_id,sender_id,text,about_wi,created_at) VALUES
		 ('msg_1','conv_ab','u-alice','one',NULL,'2026-11-01T00:00:03Z'),
		 ('msg_2','conv_ab','u-bob','two','wi_x','2026-11-01T00:00:04Z'),
		 ('msg_3','conv_ac','u-carol','three',NULL,'2026-11-01T00:00:05Z')`,
	} {
		if _, err := raw.Exec(stmt); err != nil {
			t.Fatalf("seed fixture: %v\n%s", err, stmt)
		}
	}
	return dataDir, raw
}

func v030Dump(t *testing.T, db *sql.DB) map[string][]string {
	t.Helper()
	out := map[string][]string{}
	for name, q := range map[string]string{
		"conversations":        `SELECT id || '|' || kind || '|' || hex(direct_key) || '|' || created_at FROM conversations WHERE kind='direct' ORDER BY id`,
		"conversation_members": `SELECT conversation_id || '|' || user_id || '|' || delivered_seq || '|' || read_seq || '|' || joined_at FROM conversation_members ORDER BY 1`,
		"messages":             `SELECT seq || '|' || id || '|' || conversation_id || '|' || sender_id || '|' || text || '|' || COALESCE(about_wi,'') || '|' || created_at FROM messages ORDER BY seq`,
	} {
		rows, err := db.Query(q)
		if err != nil {
			t.Fatalf("dump %s: %v", name, err)
		}
		for rows.Next() {
			var line string
			if err := rows.Scan(&line); err != nil {
				t.Fatalf("dump %s: %v", name, err)
			}
			out[name] = append(out[name], line)
		}
		if err := rows.Close(); err != nil {
			t.Fatal(err)
		}
	}
	return out
}

func v030SameDump(t *testing.T, label string, got, want map[string][]string) {
	t.Helper()
	for table, rows := range want {
		if len(got[table]) != len(rows) {
			t.Fatalf("%s: %s rows = %v, want %v", label, table, got[table], rows)
		}
		for i := range rows {
			if got[table][i] != rows[i] {
				t.Fatalf("%s: %s row %d = %q, want %q", label, table, i, got[table][i], rows[i])
			}
		}
	}
}

func v030References(t *testing.T, db *sql.DB, child string) map[string]bool {
	t.Helper()
	rows, err := db.Query(`SELECT "table" FROM pragma_foreign_key_list(?1)`, child)
	if err != nil {
		t.Fatalf("foreign_key_list(%s): %v", child, err)
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var table string
		if err := rows.Scan(&table); err != nil {
			t.Fatal(err)
		}
		out[table] = true
	}
	return out
}

func v030FKClean(t *testing.T, db *sql.DB) {
	t.Helper()
	rows, err := db.Query(`PRAGMA foreign_key_check`)
	if err != nil {
		t.Fatalf("foreign_key_check: %v", err)
	}
	defer rows.Close()
	if rows.Next() {
		t.Fatal("foreign_key_check reports a dangling reference after the window SQL")
	}
}

func TestUpgradeV025GroupConversations(t *testing.T) {
	dataDir, raw := v030Fixture(t)
	before := v030Dump(t, raw)
	if v := v030Probe(t, raw); v == 0 {
		t.Fatal("probe answers 0 (already applied) on a v0.2.4-shaped database")
	}

	// foreign_keys ON: the DROP refuses on the member rows.
	if _, err := raw.Exec(`PRAGMA foreign_keys=ON`); err != nil {
		t.Fatal(err)
	}
	if err := w174ApplyTx(t, raw, loadSQLFileOf(t, sqlVer030, "upgrade.sql")); err == nil {
		t.Fatal("the rebuild applied under foreign_keys ON; it must refuse as one transaction")
	}
	if v := v030Probe(t, raw); v == 0 || rawTableExists(t, raw, "conversations_v030") {
		t.Fatal("a refused upgrade left part of its work behind")
	}
	v030SameDump(t, "after the refused upgrade", v030Dump(t, raw), before)
	if _, err := raw.Exec(`PRAGMA foreign_keys=OFF`); err != nil {
		t.Fatal(err)
	}

	if err := w174ApplyTx(t, raw, loadSQLFileOf(t, sqlVer030, "upgrade.sql")); err != nil {
		t.Fatalf("upgrade: %v", err)
	}
	if v := v030Probe(t, raw); v != 0 {
		t.Fatalf("probe answers %d (apply) after the upgrade", v)
	}
	v030SameDump(t, "after the upgrade", v030Dump(t, raw), before)
	var named int
	if err := raw.QueryRow(`SELECT COUNT(*) FROM conversations WHERE name IS NOT NULL OR created_by IS NOT NULL`).Scan(&named); err != nil || named != 0 {
		t.Fatalf("a direct row gained a group column: %d (%v)", named, err)
	}
	for _, child := range []string{"conversation_members", "messages"} {
		if refs := v030References(t, raw, child); !refs["conversations"] || refs["conversations_v030"] {
			t.Fatalf("%s references %v after the rebuild, want conversations", child, refs)
		}
	}
	v030FKClean(t, raw)
	applyUpgradesAfter(t, raw, sqlVer030)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	env := newEnvAt(t, dataDir)
	list, err := env.Messages.ListConversations("u-alice", false)
	if err != nil || len(list) != 2 {
		t.Fatalf("alice's upgraded list: %+v %v", list, err)
	}
	if list[0].ID != "conv_ab" || list[0].Kind != api.ConversationKindDirect || list[0].Unread != 1 || list[0].Name != "" {
		t.Fatalf("upgraded direct row = %+v, want conv_ab direct with bob's one unread message", list[0])
	}
	if list[1].ID != "conv_ac" || list[1].Unread != 1 {
		t.Fatalf("upgraded direct row = %+v, want conv_ac with carol's one unread message", list[1])
	}
	again, err := env.Messages.Send("u-alice", api.SendMessage{To: "u-bob", Text: "after the window"})
	if err != nil || again.ConversationID != "conv_ab" {
		t.Fatalf("post-upgrade direct send: %+v %v, want conv_ab reused", again, err)
	}
	group, err := env.Messages.CreateGroup("u-alice", api.CreateGroup{Name: "window", Members: []string{"u-bob", "u-carol"}})
	if err != nil {
		t.Fatalf("post-upgrade group create: %v", err)
	}
	if _, err := env.Messages.Send("u-bob", api.SendMessage{ConversationID: group.ID, Text: "group hello"}); err != nil {
		t.Fatalf("post-upgrade group send: %v", err)
	}
	// The rebuilt table under foreign_keys ON.
	gone, err := env.Messages.CreateGroup("u-alice", api.CreateGroup{Name: "gone", Members: []string{"u-carol"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.Messages.Send("u-carol", api.SendMessage{ConversationID: gone.ID, Text: "soon gone"}); err != nil {
		t.Fatal(err)
	}
	if _, err := env.Messages.AddGroupMembers("u-alice", gone.ID, api.AddMembers{Members: []string{"u-bob"}}); err != nil {
		t.Fatalf("post-upgrade group add: %v", err)
	}
	if err := env.Messages.LeaveGroup("u-carol", gone.ID); err != nil {
		t.Fatalf("post-upgrade group leave: %v", err)
	}
	if err := env.Messages.DeleteGroup("u-alice", gone.ID); err != nil {
		t.Fatalf("post-upgrade group delete: %v", err)
	}
	v030FKClean(t, env.DB.DB)
	if err := env.DB.Close(); err != nil {
		t.Fatal(err)
	}

	raw, err = sql.Open("sqlite", "file:"+filepath.Join(dataDir, "aihub.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	raw.SetMaxOpenConns(1)
	if err := w174ApplyTx(t, raw, loadSQLFileOf(t, sqlVer030, "rollback.sql")); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if v := v030Probe(t, raw); v == 0 {
		t.Fatal("probe answers 0 (already applied) after the rollback")
	}
	for _, q := range []string{
		`SELECT COUNT(*) FROM conversation_members WHERE conversation_id='` + group.ID + `'`,
		`SELECT COUNT(*) FROM messages WHERE conversation_id='` + group.ID + `'`,
		`SELECT COUNT(*) FROM conversations WHERE id='` + group.ID + `'`,
	} {
		var n int
		if err := raw.QueryRow(q).Scan(&n); err != nil || n != 0 {
			t.Fatalf("the rollback kept group data: %s = %d (%v)", q, n, err)
		}
	}
	var direct int
	if err := raw.QueryRow(`SELECT COUNT(*) FROM messages WHERE conversation_id='conv_ab'`).Scan(&direct); err != nil || direct != 3 {
		t.Fatalf("conv_ab messages after the rollback = %d (%v), want 3", direct, err)
	}
	after := v030Dump(t, raw)
	v030SameDump(t, "after the rollback", map[string][]string{"conversations": after["conversations"]}, map[string][]string{"conversations": before["conversations"]})
	if rawColumnExists(t, raw, "conversations", "name") || rawColumnExists(t, raw, "conversations", "created_by") {
		t.Fatal("the rollback left a group column behind")
	}
	v030FKClean(t, raw)
	if _, err := raw.Exec(`INSERT INTO conversations(id, kind, direct_key, created_at)
		VALUES ('conv_bc','direct','u-bob' || char(0) || 'u-carol','2026-11-02T00:00:00Z')`); err != nil {
		t.Fatalf("old-shape direct insert after the rollback: %v", err)
	}
	if _, err := raw.Exec(`INSERT INTO conversations(id, kind, direct_key, created_at)
		VALUES ('conv_g','group','g','2026-11-02T00:00:00Z')`); err == nil {
		t.Fatal("the rolled-back table accepted a group row")
	}

	if err := w174ApplyTx(t, raw, loadSQLFileOf(t, sqlVer030, "upgrade.sql")); err != nil {
		t.Fatalf("re-upgrade after the rollback: %v", err)
	}
	if v := v030Probe(t, raw); v != 0 {
		t.Fatalf("probe answers %d after the re-upgrade", v)
	}
}

func TestFreshDatabaseCarriesTheGroupShape(t *testing.T) {
	env := newEnv(t)
	if v := v030Probe(t, env.DB.DB); v != 0 {
		t.Fatalf("a fresh database answers probe %d, want 0 (applied)", v)
	}
	for _, bad := range []string{
		`INSERT INTO conversations(id, kind, created_at) VALUES ('conv_x','direct','t')`,
		`INSERT INTO conversations(id, kind, direct_key, name, created_by, created_at) VALUES ('conv_y','group','k','n','` + env.UserID + `','t')`,
		`INSERT INTO conversations(id, kind, name, created_at) VALUES ('conv_z','group','n','t')`,
		`INSERT INTO conversations(id, kind, direct_key, name, created_at) VALUES ('conv_w','direct','k2','n','t')`,
	} {
		if _, err := env.DB.Exec(bad); err == nil {
			t.Fatalf("the CHECK admitted %s", bad)
		}
	}
}
