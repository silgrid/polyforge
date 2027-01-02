package core

// carries: deploy/sql/<sqlVer0320>/upgrade.sql, deploy/sql/<sqlVer0320>/probe.sql, deploy/sql/<sqlVer0320>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/slack.go, internal/aihub/core/upgrade_v0320_test.go

import (
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func v0320Fixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := v0319Fixture(t)
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0319, "upgrade.sql"))
	return dataDir, raw
}

// v0320Columns is every column of the tables Slack touches: names, types, defaults and foreign keys, in no order.
func v0320Columns(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query(`SELECT m.name || '.' || c.name || ' ' || c.type || ' ' || c."notnull" || ' ' || COALESCE(c.dflt_value,'') || ' ' || c.pk
			FROM sqlite_master m, pragma_table_info(m.name) c
			WHERE m.type='table' AND m.name IN ('conversation_members','slack_users','slack_posts','slack_questions')
		UNION ALL SELECT m.name || '.' || f."from" || ' -> ' || f."table" || '.' || f."to" || ' ' || f.on_delete
			FROM sqlite_master m, pragma_foreign_key_list(m.name) f
			WHERE m.type='table' AND m.name IN ('conversation_members','slack_users','slack_posts','slack_questions')
		ORDER BY 1`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			t.Fatal(err)
		}
		out = append(out, line)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return strings.Join(out, "\n")
}

func v0320Slack(t *testing.T, db interface {
	Exec(string, ...any) (sql.Result, error)
}, user, conv, wi string) {
	t.Helper()
	for _, stmt := range []string{
		`INSERT INTO slack_users(user_id, slack_id, dm, event_id) VALUES ('` + user + `','U1','D1',0)`,
		`INSERT INTO slack_posts(user_id, ts, conversation_id) VALUES ('` + user + `','17.1','` + conv + `')`,
		`INSERT INTO slack_questions(user_id, machine_id, question_id, work_item_id, text) VALUES ('` + user + `','m1','q1','` + wi + `','which')`,
	} {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatalf("%v\n%s", err, stmt)
		}
	}
}

func v0320Migrated(t *testing.T, dataDir string) *testEnv {
	t.Helper()
	v, err := LoadSQLVersion(os.DirFS(filepath.Join(repoRoot(t), "deploy", "sql")), sqlVer0320)
	if err != nil {
		t.Fatal(err)
	}
	if applied, err := MigrateVersion(dataDir, v); err != nil || !applied {
		t.Fatalf("migrate: applied %v, %v", applied, err)
	}
	if applied, err := MigrateVersion(dataDir, v); err != nil || applied {
		t.Fatalf("a second migrate: applied %v, %v (want skipped)", applied, err)
	}
	after, err := OpenMigration(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	applyUpgradesAfter(t, after, sqlVer0320)
	after.Close()
	return newEnvAt(t, dataDir)
}

func v0320Fresh(t *testing.T) string {
	t.Helper()
	fresh, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	return v0320Columns(t, fresh.DB)
}

func TestV0320Upgrade(t *testing.T) {
	dataDir, raw := v0320Fixture(t)
	before := v0318Rows(t, raw)
	if got := sqlProbe(t, raw, sqlVer0320); got != 1 {
		t.Fatalf("probe before the upgrade = %d, want 1", got)
	}
	raw.Close()
	env := v0320Migrated(t, dataDir)
	if got := v0318Rows(t, env.DB.DB); got != before {
		t.Fatalf("messages, read marks and members after the upgrade:\n%s\nwant\n%s", got, before)
	}
	if got, want := v0320Columns(t, env.DB.DB), v0320Fresh(t); got != want {
		t.Fatalf("the upgraded store:\n%s\nwant the Core DDL's\n%s", got, want)
	}
	v030FKClean(t, env.DB.DB)
}

func TestV0320AfterOpen(t *testing.T) {
	dataDir, raw := v0320Fixture(t)
	before := v0318Rows(t, raw)
	raw.Close()
	db, err := Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if got := sqlProbe(t, db.DB, sqlVer0320); got != 1 {
		t.Fatalf("probe once this binary opened the store = %d, want 1: it adds no column", got)
	}
	db.Close()
	env := v0320Migrated(t, dataDir)
	if got, want := v0320Columns(t, env.DB.DB), v0320Fresh(t); got != want {
		t.Fatalf("the upgraded store:\n%s\nwant the Core DDL's\n%s", got, want)
	}
	if got := v0318Rows(t, env.DB.DB); got != before {
		t.Fatalf("rows:\n%s\nwant\n%s", got, before)
	}
}

func TestV0320Rollback(t *testing.T) {
	_, raw := v0320Fixture(t)
	rows, shape, columns := v0318Rows(t, raw), v0318Shape(t, raw), v0320Columns(t, raw)
	up := loadSQLFileOf(t, sqlVer0320, "upgrade.sql")
	for range 2 {
		if err := w174ApplyTx(t, raw, up); err != nil {
			t.Fatal(err)
		}
		v0320Slack(t, raw, "u-bob", "conv_g", "wi_x")
		rollbackThrough(t, raw, sqlVer0320)
		if got := sqlProbe(t, raw, sqlVer0320); got != 1 {
			t.Fatalf("probe after the rollback = %d, want 1", got)
		}
		if got := v0320Columns(t, raw); got != columns {
			t.Fatalf("after the rollback:\n%s\nwant what the older version opens\n%s", got, columns)
		}
		if got := v0318Rows(t, raw); got != rows {
			t.Fatalf("rows after the rollback:\n%s\nwant\n%s", got, rows)
		}
		if got := v0318Shape(t, raw); got != shape {
			t.Fatalf("the chat tables after the rollback:\n%s\nwant\n%s", got, shape)
		}
		v030FKClean(t, raw)
	}
}

func TestV0320DeleteGroup(t *testing.T) {
	dataDir, raw := v0320Fixture(t)
	raw.Close()
	env := v0320Migrated(t, dataDir)
	v0320Slack(t, env.DB, "u-bob", "conv_g", "wi_x")
	if err := env.Messages.DeleteGroup("u-alice", "conv_g"); err != nil {
		t.Fatalf("a group Slack told of: %v", err)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM slack_posts`); n != 0 {
		t.Fatalf("%d posts outlive their group", n)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM slack_users`) + countOf(t, env, `SELECT COUNT(*) FROM slack_questions`); n != 2 {
		t.Fatalf("the person and the question went too: %d of 2 left", n)
	}
}

func TestV0320DeleteProject(t *testing.T) {
	env := newEnv(t)
	wi := mustCreateWI(t, env, "asked in Slack", nil, "normal")
	if _, err := env.WIs.Cancel(wi, env.UserID, api.CancelRequest{}); err != nil {
		t.Fatal(err)
	}
	sent, err := env.Messages.Send(env.UserIDB, api.SendMessage{To: env.UserID, Text: "hi"})
	if err != nil {
		t.Fatal(err)
	}
	v0320Slack(t, env.DB, env.UserID, sent.ConversationID, wi)
	if _, err := env.Admin.DeleteProject(env.Project, false); err != nil {
		t.Fatalf("a project Slack holds a question of: %v", err)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM work_items WHERE id=?1`, wi); n != 1 {
		t.Fatal("soft delete removed the work item")
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM slack_questions WHERE work_item_id=?1`, wi); n != 1 {
		t.Fatal("soft delete removed the Slack question")
	}
}
