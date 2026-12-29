package core

// carries: deploy/sql/<sqlVer0321>/upgrade.sql, deploy/sql/<sqlVer0321>/probe.sql, deploy/sql/<sqlVer0321>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/thread.go, internal/aihub/core/upgrade_v0321_test.go

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// v0321Env is a store of the version before, with a ticket that has an automatic record, and a memory.
func v0321Env(t *testing.T, dataDir string) (env *testEnv, wi, mem ThreadTarget) {
	t.Helper()
	env = newEnvAt(t, dataDir)
	id := mustCreateWI(t, env, "comments survive", nil, "normal")
	if _, err := env.WIs.AddComment(id, env.UserID, api.AddCommentRequest{Body: "an automatic record"}); err != nil {
		t.Fatal(err)
	}
	if _, err := env.DB.Exec(`INSERT INTO memories(id, project_id, owner_user_id, type, visibility, authority_path, content_sha, content_len, created_at, updated_at)
		SELECT 'mem_old', project_id, reporter, 'fact.note', 'project', '', '', 0, created_at, created_at FROM work_items WHERE id=?1`, id); err != nil {
		t.Fatal(err)
	}
	if _, err := env.DB.Exec(`DROP TABLE thread_comments`); err != nil {
		t.Fatal(err)
	}
	return env, WorkItemThread(id), MemoryThread("mem_old")
}

func threadSchema(t *testing.T, db *DB) (stmts string) {
	t.Helper()
	if err := db.QueryRow(`SELECT COALESCE(group_concat(sql, char(10)),'') FROM
		(SELECT sql FROM sqlite_master WHERE tbl_name='thread_comments' AND sql IS NOT NULL ORDER BY name)`).Scan(&stmts); err != nil {
		t.Fatal(err)
	}
	return stmts
}

func TestV0321UpgradeMakesTheFreshShape(t *testing.T) {
	dataDir := t.TempDir()
	old, wi, _ := v0321Env(t, dataDir)
	if got := sqlProbe(t, old.DB.DB, sqlVer0321); got != 2 {
		t.Fatalf("probe before the upgrade = %d, want 2", got)
	}
	old.DB.Close()
	v, err := LoadSQLVersion(os.DirFS(filepath.Join(repoRoot(t), "deploy", "sql")), sqlVer0321)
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
	upgraded := &DB{DB: raw}
	if got, want := threadSchema(t, upgraded), threadSchema(t, newEnv(t).DB); got != want || want == "" {
		t.Fatalf("the upgraded store:\n%s\nwant the Core DDL's\n%s", got, want)
	}
	if records, err := NewWIManager(upgraded).Comments(wi.id); err != nil || len(records) != 1 {
		t.Fatalf("the automatic records after the upgrade: %+v %v", records, err)
	}
	v030FKClean(t, raw)
}

func TestV0321RollbackKeepsTheComments(t *testing.T) {
	env, wi, mem := v0321Env(t, t.TempDir())
	raw := env.DB.DB
	up := loadSQLFileOf(t, sqlVer0321, "upgrade.sql")
	if err := w174ApplyTx(t, raw, up); err != nil {
		t.Fatal(err)
	}
	want := map[ThreadTarget][]api.ThreadComment{}
	for _, on := range []ThreadTarget{wi, mem} {
		first, err := env.DB.AddThreadComment(on, env.UserID, api.ThreadCommentRequest{Body: "a"}, nil)
		if err != nil {
			t.Fatal(err)
		}
		second, err := env.DB.AddThreadComment(on, env.UserIDB, api.ThreadCommentRequest{Body: "b", ReplyTo: first.ID, AIDrafted: true}, nil)
		if err != nil {
			t.Fatal(err)
		}
		want[on] = []api.ThreadComment{*first, *second}
	}
	unchanged := func(when string) {
		t.Helper()
		for on, list := range want {
			if got, err := env.DB.Thread(on); err != nil || !slices.Equal(got, list) {
				t.Fatalf("%s %s: %+v %v, want %+v", on.id, when, got, err, list)
			}
		}
		if records, err := env.WIs.Comments(wi.id); err != nil || len(records) != 1 {
			t.Fatalf("the automatic records %s: %+v %v", when, records, err)
		}
		v030FKClean(t, raw)
	}
	rollbackThrough(t, raw, sqlVer0321)
	if got := sqlProbe(t, raw, sqlVer0321); got != 2 {
		t.Fatalf("probe after the rollback = %d, want 2", got)
	}
	unchanged("after the rollback")
	if err := w174ApplyTx(t, raw, up); err != nil {
		t.Fatal(err)
	}
	if got := sqlProbe(t, raw, sqlVer0321); got != 0 {
		t.Fatalf("probe after the second upgrade = %d, want 0", got)
	}
	unchanged("after the second upgrade")
}
