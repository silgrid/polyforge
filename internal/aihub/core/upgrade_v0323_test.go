package core

// carries: deploy/sql/<sqlVer0323>/upgrade.sql, deploy/sql/<sqlVer0323>/probe.sql, deploy/sql/<sqlVer0323>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/jira.go, internal/aihub/core/upgrade_v0323_test.go

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestV0323AddsJiraComments(t *testing.T) {
	dataDir := t.TempDir()
	env := newEnvAt(t, dataDir)
	wi := mustCreateWI(t, env, "talked about", nil, "normal")
	on := WorkItemThread(wi)
	said, err := env.DB.AddThreadComment(on, env.UserID, api.ThreadCommentRequest{Body: "a"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	fresh := rawTableSQL(t, env.DB.DB, "jira_comments")
	applySQLText(t, env.DB.DB, loadSQLFileOf(t, sqlVer0323, "rollback.sql"))
	env.DB.Close()
	v, err := LoadSQLVersion(os.DirFS(filepath.Join(repoRoot(t), "deploy", "sql")), sqlVer0323)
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
	if got := rawTableSQL(t, raw, "jira_comments"); got != fresh || fresh == "" {
		t.Fatalf("the upgraded store:\n%s\nwant the Core DDL's\n%s", got, fresh)
	}
	if _, err := raw.Exec(`INSERT INTO jira_comments(comment_id, sent) VALUES (?1,1)`, said.ID); err != nil {
		t.Fatal(err)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0323, "rollback.sql"))
	if got := sqlProbe(t, raw, sqlVer0323); got != 1 {
		t.Fatalf("probe after the rollback = %d, want 1", got)
	}
	if got, err := (&DB{DB: raw}).Thread(on); err != nil || len(got) != 1 || got[0] != *said {
		t.Fatalf("the comments after the rollback: %+v %v", got, err)
	}
	v030FKClean(t, raw)
}
