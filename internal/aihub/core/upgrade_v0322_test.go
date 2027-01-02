package core

// carries: deploy/sql/<sqlVer0322>/upgrade.sql, deploy/sql/<sqlVer0322>/probe.sql, deploy/sql/<sqlVer0322>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/jira.go, internal/aihub/core/upgrade_v0322_test.go

import (
	"database/sql"
	"os"
	"path/filepath"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func rawTableSQL(t *testing.T, db *sql.DB, table string) (stmt string) {
	t.Helper()
	if err := db.QueryRow(`SELECT COALESCE(MAX(sql),'') FROM sqlite_master WHERE type='table' AND name=?1`, table).Scan(&stmt); err != nil {
		t.Fatal(err)
	}
	return stmt
}

func v0322Schema(t *testing.T, db *sql.DB) (stmts string) {
	t.Helper()
	return rawTableSQL(t, db, "jira_users") + rawTableSQL(t, db, "jira_projects") + rawTableSQL(t, db, "jira_issues")
}

// v0322Kept is every ticket, comment and Slack account.
func v0322Kept(t *testing.T, db *sql.DB) (rows string) {
	t.Helper()
	if err := db.QueryRow(`SELECT (SELECT group_concat(id||goal||status||updated_at) FROM work_items)
		|| (SELECT group_concat(id||body) FROM thread_comments) || (SELECT group_concat(user_id||slack_id||dm) FROM slack_users)`).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	return rows
}

func jiraRows(t *testing.T, db *sql.DB, wi string) {
	t.Helper()
	for _, stmt := range []string{
		`INSERT INTO jira_users(user_id, name, since) SELECT reporter, 'Alice J', created_at FROM work_items WHERE id=?1`,
		`INSERT INTO jira_projects(project_id, cloud_id, site_url, jira_id, jira_key, jira_name, type_id, type_name, since)
			SELECT project_id, 'c1', 'https://example.atlassian.net', '10000', 'PLAT', 'Platform', '3', 'Task', created_at FROM work_items WHERE id=?1`,
		`INSERT INTO jira_issues(work_item_id, jira_id, issue_id, issue_key) VALUES (?1, 'c1/10000', '10128', 'PLAT-128')`,
	} {
		if _, err := db.Exec(stmt, wi); err != nil {
			t.Fatalf("%v\n%s", err, stmt)
		}
	}
}

func TestV0322AddsJiraTables(t *testing.T) {
	dataDir := t.TempDir()
	env := newEnvAt(t, dataDir)
	wi := mustCreateWI(t, env, "outlives the upgrade", nil, "normal")
	if _, err := env.DB.AddThreadComment(WorkItemThread(wi), env.UserID, api.ThreadCommentRequest{Body: "a"}, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := NewSlackManager(env.DB).Bind(env.UserID, "U1"); err != nil {
		t.Fatal(err)
	}
	fresh, kept := v0322Schema(t, env.DB.DB), v0322Kept(t, env.DB.DB)
	applySQLText(t, env.DB.DB, loadSQLFileOf(t, sqlVer0322, "rollback.sql"))
	if got := v0322Schema(t, env.DB.DB); got != "" {
		t.Fatalf("the rollback left\n%s", got)
	}
	env.DB.Close()

	v, err := LoadSQLVersion(os.DirFS(filepath.Join(repoRoot(t), "deploy", "sql")), sqlVer0322)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []bool{true, false} {
		if applied, err := MigrateVersion(dataDir, v); err != nil || applied != want {
			t.Fatalf("migrate: applied %v, %v, want %v", applied, err, want)
		}
	}
	raw, err := OpenMigration(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	if got := v0322Schema(t, raw); got != fresh || fresh == "" {
		t.Fatalf("the upgraded store:\n%s\nwant the Core DDL's\n%s", got, fresh)
	}
	jiraRows(t, raw, wi)
	if err := w174ApplyTx(t, raw, loadSQLFileOf(t, sqlVer0322, "upgrade.sql")); err != nil {
		t.Fatalf("a rerun: %v", err)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0322, "rollback.sql"))
	if got := sqlProbe(t, raw, sqlVer0322); got != 3 {
		t.Fatalf("probe after the rollback = %d, want 3", got)
	}
	if got := v0322Kept(t, raw); got != kept {
		t.Fatalf("tickets, comments and Slack accounts:\n%s\nwant\n%s", got, kept)
	}
	v030FKClean(t, raw)
}

func TestDeleteProjectPreservesJiraRows(t *testing.T) {
	env := newEnv(t)
	wi := mustCreateWI(t, env, "in Jira", nil, "normal")
	jiraRows(t, env.DB.DB, wi)
	if _, err := env.WIs.Cancel(wi, env.UserID, api.CancelRequest{}); err != nil {
		t.Fatal(err)
	}
	if _, err := env.Admin.DeleteProject(env.Project, false); err != nil {
		t.Fatal(err)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM jira_projects`); n != 1 {
		t.Fatalf("soft delete dropped jira_projects: %d", n)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM jira_issues`); n != 1 {
		t.Fatalf("soft delete dropped jira_issues: %d", n)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM jira_users`); n != 1 {
		t.Fatal("the person's own login went with the project")
	}
}
