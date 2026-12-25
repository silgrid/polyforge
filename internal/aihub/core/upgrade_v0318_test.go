package core

// carries: deploy/sql/<sqlVer0318>/upgrade.sql, deploy/sql/<sqlVer0318>/probe.sql, deploy/sql/<sqlVer0318>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/upgrade_v0318_test.go

// upgrade_v0318_test.go — the agent mail window SQL (deploy/sql, sqlVer0318)
// on a POPULATED database of the schema before it: direct and group history,
// read cursors and an alert whose messages go to a group. Pinned: a script
// that fails half way leaves nothing; every row survives and the upgraded
// shape is the Core DDL's; a rollback takes exactly the agent rounds and
// restores the shape before it; the round trip and a second run.

import (
	"database/sql"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// v0318Fixture answers a populated database of the shape before the window
// (foreign_keys OFF, the runner's connection).
func v0318Fixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := v030Fixture(t)
	for _, v := range sqlVers[indexOfSQLVer(t, sqlVer030):indexOfSQLVer(t, sqlVer0318)] {
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	for _, stmt := range []string{
		`INSERT INTO conversations(id, kind, name, created_by, created_at) VALUES
		 ('conv_g','group','team','u-alice','2026-11-02T00:00:00Z')`,
		`INSERT INTO conversation_members(conversation_id,user_id,delivered_seq,read_seq,joined_at) VALUES
		 ('conv_g','u-alice',0,5,'2026-11-02T00:00:00Z'),
		 ('conv_g','u-bob',0,4,'2026-11-02T00:00:00Z'),
		 ('conv_g','u-carol',4,4,'2026-11-02T00:00:02Z')`,
		`INSERT INTO messages(id,conversation_id,sender_id,text,about_wi,reply_to,created_at) VALUES
		 ('msg_4','conv_g','u-alice','four',NULL,NULL,'2026-11-02T00:00:01Z'),
		 ('msg_5','conv_g','u-alice','five','wi_x','msg_4','2026-11-02T00:00:03Z')`,
		`INSERT INTO alert_settings(id, group_id, machine_lost_minutes, rate_limit_minutes, updated_by, updated_at) VALUES
		 (1,'conv_g',10,5,'u-alice','2026-11-02T00:00:04Z')`,
		`INSERT INTO alerts(id, key, kind, subject, detail, opened_at, opened_by) VALUES
		 ('alr_1','rate_limit:x','rate_limit','x','d','2026-11-02T00:00:05Z','u-alice')`,
	} {
		if _, err := raw.Exec(stmt); err != nil {
			t.Fatalf("seed fixture: %v\n%s", err, stmt)
		}
	}
	return dataDir, raw
}

func indexOfSQLVer(t *testing.T, ver string) int {
	t.Helper()
	for i, v := range sqlVers {
		if v == ver {
			return i
		}
	}
	t.Fatalf("%q is not a deploy/sql version", ver)
	return -1
}

// v0318Tables are the tables whose rows the window must keep, each with the
// columns it has on both sides of it.
var v0318Tables = map[string]string{
	"conversations":        `SELECT id, kind, hex(direct_key), name, created_by, created_at FROM conversations WHERE kind<>'agent' ORDER BY id`,
	"conversation_members": `SELECT conversation_id, user_id, delivered_seq, read_seq, joined_at FROM conversation_members ORDER BY 1, 2`,
	"messages": `SELECT seq, id, conversation_id, sender_id, text, about_wi, reply_to, created_at FROM messages
		WHERE conversation_id IN (SELECT id FROM conversations WHERE kind<>'agent') ORDER BY seq`,
	"alerts":         `SELECT * FROM alerts ORDER BY id`,
	"alert_settings": `SELECT * FROM alert_settings ORDER BY id`,
}

func v0318Rows(t *testing.T, db *sql.DB) string {
	t.Helper()
	var out []string
	for _, table := range []string{"conversations", "conversation_members", "messages", "alerts", "alert_settings"} {
		rows, err := db.Query(v0318Tables[table])
		if err != nil {
			t.Fatalf("dump %s: %v", table, err)
		}
		cols, _ := rows.Columns()
		for rows.Next() {
			vals := make([]sql.NullString, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			if err := rows.Scan(ptrs...); err != nil {
				t.Fatal(err)
			}
			line := table
			for _, v := range vals {
				if !v.Valid {
					line += "|NULL"
				} else {
					line += "|" + v.String
				}
			}
			out = append(out, line)
		}
		if err := rows.Close(); err != nil {
			t.Fatal(err)
		}
	}
	return strings.Join(out, "\n")
}

var (
	sqlCommentRe = regexp.MustCompile(`--[^\n]*`)
	sqlPunctRe   = regexp.MustCompile(`\s*([(),])\s*`)
)

// v0318Shape answers the definition of the window's tables and of every
// index on them, whitespace, comments and the quotes a RENAME adds removed.
func v0318Shape(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query(`SELECT name, sql FROM sqlite_master
		WHERE tbl_name IN ('conversations','conversation_members','messages','agents') AND sql IS NOT NULL ORDER BY type, name`)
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
		stmt = strings.ReplaceAll(sqlCommentRe.ReplaceAllString(stmt, ""), `"`, "")
		out = append(out, name+": "+sqlPunctRe.ReplaceAllString(strings.Join(strings.Fields(stmt), " "), "$1"))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return strings.Join(out, "\n")
}

// v0318Round writes one agent round with a letter from each side, raw.
func v0318Round(t *testing.T, db *sql.DB) {
	t.Helper()
	for _, stmt := range []string{
		`INSERT INTO machines(id, last_heartbeat_at, operator_id) VALUES ('m-alice','2026-12-01T00:00:00Z','u-alice')`,
		`INSERT INTO agents(id, machine_id, auto_name, last_active_at) VALUES ('sess-a','m-alice','the first forty','2026-12-01T00:00:00Z')`,
		`INSERT INTO conversations(id, kind, created_by, created_at, from_agent, to_user) VALUES
		 ('conv_r','agent','u-alice','2026-12-01T00:00:01Z','agent:sess-a','u-bob')`,
		`INSERT INTO messages(id, conversation_id, sender_id, text, created_at, from_agent, from_start) VALUES
		 ('msg_r1','conv_r','u-alice','look at this','2026-12-01T00:00:01Z','agent:sess-a',1)`,
		`INSERT INTO messages(id, conversation_id, sender_id, text, reply_to, created_at, from_agent, from_start) VALUES
		 ('msg_r2','conv_r','u-bob','done','msg_r1','2026-12-01T00:00:02Z','agent:sess-b',0)`,
	} {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatalf("agent round: %v\n%s", err, stmt)
		}
	}
}

func TestV0318ProbeUpgradeRollbackRoundTrip(t *testing.T) {
	_, raw := v0318Fixture(t)
	before, shape := v0318Rows(t, raw), v0318Shape(t, raw)
	if n := strings.Count(before, "\n") + 1; n != 17 {
		t.Fatalf("the fixture carries %d rows, want 17:\n%s", n, before)
	}
	if got := sqlProbe(t, raw, sqlVer0318); got != 2 {
		t.Fatalf("probe before the upgrade = %d, want 2", got)
	}
	up := loadSQLFileOf(t, sqlVer0318, "upgrade.sql")

	if err := w174ApplyTx(t, raw, up); err != nil {
		t.Fatalf("upgrade: %v", err)
	}
	if got := sqlProbe(t, raw, sqlVer0318); got != 0 {
		t.Fatalf("probe after the upgrade = %d, want 0", got)
	}
	if got := v0318Rows(t, raw); got != before {
		t.Fatalf("rows after the upgrade:\n%s\nwant them unchanged:\n%s", got, before)
	}
	v030FKClean(t, raw)
	fresh, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	if got, want := v0318Shape(t, raw), v0318Shape(t, fresh.DB); !strings.Contains(want, "\nagents: ") || shapeWithout(got, "conversation_members") != shapeWithout(want, "conversation_members") {
		t.Fatalf("the upgraded shape differs from the Core DDL's:\n%s\nwant\n%s", got, want)
	}

	v0318Round(t, raw)
	if _, err := raw.Exec(`UPDATE messages SET ai_drafted=1 WHERE id='msg_2'`); err != nil {
		t.Fatal(err)
	}
	rollbackThrough(t, raw, sqlVer0318)
	if got := sqlProbe(t, raw, sqlVer0318); got != 2 {
		t.Fatalf("probe after the rollback = %d, want 2", got)
	}
	if got := v0318Shape(t, raw); got != shape {
		t.Fatalf("the shape after the rollback:\n%s\nwant the one before the upgrade:\n%s", got, shape)
	}
	if got := v0318Rows(t, raw); got != before {
		t.Fatalf("rows after the rollback:\n%s\nwant them as before the upgrade:\n%s", got, before)
	}
	for _, q := range []string{`SELECT COUNT(*) FROM messages WHERE id LIKE 'msg_r%'`, `SELECT COUNT(*) FROM conversations WHERE id='conv_r'`} {
		var n int
		if err := raw.QueryRow(q).Scan(&n); err != nil || n != 0 {
			t.Fatalf("the rollback kept an agent round: %s = %d (%v)", q, n, err)
		}
	}
	v030FKClean(t, raw)

	if err := w174ApplyTx(t, raw, up); err != nil {
		t.Fatalf("upgrade after the rollback: %v", err)
	}
	if got := sqlProbe(t, raw, sqlVer0318); got != 0 {
		t.Fatalf("probe after rollback -> upgrade = %d, want 0", got)
	}
	if got := v0318Rows(t, raw); got != before {
		t.Fatalf("rows after the second upgrade:\n%s\nwant\n%s", got, before)
	}
	if err := w174ApplyTx(t, raw, up); err == nil {
		t.Fatal("upgrade.sql ran twice: the probe is what makes it run once")
	}
	if got := v0318Rows(t, raw); got != before {
		t.Fatalf("a refused second run changed rows:\n%s", got)
	}
}

// shapeWithout drops one object's line: conversation_members got its
// cursors by ALTER TABLE in an earlier window, in another column order.
func shapeWithout(shape, name string) string {
	var out []string
	for _, l := range strings.Split(shape, "\n") {
		if !strings.HasPrefix(l, name+": ") {
			out = append(out, l)
		}
	}
	return strings.Join(out, "\n")
}

// Both scripts are one transaction each: stopped after any of its
// statements, the store is as it was before.
func TestV0318StoppedHalfWayChangesNothing(t *testing.T) {
	_, raw := v0318Fixture(t)
	halfWay := func(name string) {
		t.Helper()
		rows, shape := v0318Rows(t, raw), v0318Shape(t, raw)
		stmts := upgradeStatements(loadSQLFileOf(t, sqlVer0318, name))
		for n := 1; n <= len(stmts); n++ {
			broken := strings.Join(append(append([]string{}, stmts[:n]...), "SELECT nothing FROM no_such_table"), ";\n") + ";"
			if err := w174ApplyTx(t, raw, broken); err == nil {
				t.Fatalf("%s: the broken script applied", name)
			}
			if got := v0318Shape(t, raw); got != shape {
				t.Fatalf("%s stopped after %d statements left:\n%s\nwant\n%s", name, n, got, shape)
			}
			if got := v0318Rows(t, raw); got != rows {
				t.Fatalf("%s stopped after %d statements left the rows:\n%s\nwant\n%s", name, n, got, rows)
			}
		}
	}
	halfWay("upgrade.sql")
	if _, err := raw.Exec(`PRAGMA foreign_keys=ON`); err != nil {
		t.Fatal(err)
	}
	if err := w174ApplyTx(t, raw, loadSQLFileOf(t, sqlVer0318, "upgrade.sql")); err == nil {
		t.Fatal("the rebuild applied under foreign_keys ON; it must refuse as one transaction")
	}
	if _, err := raw.Exec(`PRAGMA foreign_keys=OFF`); err != nil {
		t.Fatal(err)
	}
	if got := sqlProbe(t, raw, sqlVer0318); got != 2 {
		t.Fatalf("probe after the refused upgrades = %d, want 2", got)
	}
	if err := w174ApplyTx(t, raw, loadSQLFileOf(t, sqlVer0318, "upgrade.sql")); err != nil {
		t.Fatalf("the upgrade after the refused ones: %v", err)
	}
	v0318Round(t, raw)
	halfWay("rollback.sql")
	if got := sqlProbe(t, raw, sqlVer0318); got != 0 {
		t.Fatalf("probe after the refused rollbacks = %d, want 0", got)
	}
}

// The Go executor (pf aihub migrate's) applies the version once, also on a
// store whose agents table a binary's Core DDL already added, and the
// current code reads the old history on it.
func TestV0318GoExecutorAndTheOldHistory(t *testing.T) {
	dataDir, raw := v0318Fixture(t)
	before := v0318Rows(t, raw)
	ddl := DDL[strings.Index(DDL, "CREATE TABLE IF NOT EXISTS agents ("):]
	if _, err := raw.Exec(ddl[:strings.Index(ddl, ";")]); err != nil {
		t.Fatal(err)
	}
	if got := sqlProbe(t, raw, sqlVer0318); got != 1 {
		t.Fatalf("probe with the agents table alone = %d, want 1", got)
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	v, err := LoadSQLVersion(os.DirFS(filepath.Join(repoRoot(t), "deploy", "sql")), sqlVer0318)
	if err != nil {
		t.Fatal(err)
	}
	if applied, err := MigrateVersion(dataDir, v); err != nil || !applied {
		t.Fatalf("migrate: applied %v, %v", applied, err)
	}
	if applied, err := MigrateVersion(dataDir, v); err != nil || applied {
		t.Fatalf("a second migrate: applied %v, %v (want skipped)", applied, err)
	}

	env := newEnvAt(t, dataDir)
	if got := v0318Rows(t, env.DB.DB); got != before {
		t.Fatalf("rows after the Go executor:\n%s\nwant\n%s", got, before)
	}
	list, err := env.Admin.ListConversations("u-bob", false)
	if err != nil || len(list) != 2 || list[1].ID != "conv_g" || list[1].Name != "team" || list[1].Unread != 1 || list[1].LastSeq != 5 {
		t.Fatalf("bob's upgraded list: %+v %v", list, err)
	}
	if m, err := env.Admin.Send("u-bob", api.SendMessage{ConversationID: "conv_g", Text: "after the window", ReplyTo: "msg_5"}); err != nil || m.Seq != 6 {
		t.Fatalf("a send to the upgraded group: %+v %v", m, err)
	}
	change, err := NewAlertManager(env.DB).Clear("u-alice", "alr_1", api.AlertClear{Message: "over"})
	if err != nil || !change.Changed || change.MessageID == "" {
		t.Fatalf("the alert's message to the upgraded group: %+v %v", change, err)
	}
}

// A host's inbox reads the letters still waiting in their order through the
// partial index, not by walking every message.
func TestV0318WaitingLettersReadThroughTheirIndex(t *testing.T) {
	env := newEnv(t)
	rows, err := env.DB.Query(`EXPLAIN QUERY PLAN SELECT msg.id FROM messages msg JOIN conversations c ON c.id=msg.conversation_id
		WHERE msg.from_agent IS NOT NULL AND msg.delivered_at IS NULL AND msg.bounced_at IS NULL ORDER BY msg.seq`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	if got := strings.Join(plan, "; "); !strings.Contains(got, "idx_messages_mail_pending") || strings.Contains(got, "TEMP B-TREE") {
		t.Fatalf("the waiting letters are read by %q", got)
	}
}

// TestV0318ChecksKeepTheKindsApart: a round names both people and nothing of
// a chat's; a chat carries nothing of a round's.
func TestV0318ChecksKeepTheKindsApart(t *testing.T) {
	env := newEnv(t)
	insert := func(cols, vals string) error {
		_, err := env.DB.Exec(`INSERT INTO conversations(id, created_at, ` + cols + `) VALUES (hex(randomblob(8)), 't', ` +
			strings.ReplaceAll(vals, "ME", "'"+env.UserID+"'") + `)`)
		return err
	}
	for _, c := range []struct {
		cols, vals string
		ok         bool
	}{
		{"kind, created_by, to_user, from_agent", "'agent',ME,ME,'agent:a'", true},
		{"kind, created_by, to_user, from_agent, to_agent, done_at", "'agent',ME,ME,'agent:a','butler:wi_x','t'", true},
		{"kind, created_by", "'agent',ME", false},
		{"kind, to_user", "'agent',ME", false},
		{"kind, created_by, to_user, direct_key", "'agent',ME,ME,'k'", false},
		{"kind, created_by, to_user, name", "'agent',ME,ME,'n'", false},
		{"kind, direct_key, to_user", "'direct','k1',ME", false},
		{"kind, direct_key, done_at", "'direct','k2','t'", false},
		{"kind, name, created_by, to_agent", "'group','n',ME,'agent:a'", false},
		{"kind, name, created_by, from_agent", "'group','n',ME,'agent:a'", false},
		{"kind, direct_key", "'letter','k3'", false},
	} {
		if err := insert(c.cols, c.vals); (err == nil) != c.ok {
			t.Errorf("%s = %s: %v, want accepted=%v", c.cols, c.vals, err, c.ok)
		}
	}
}
