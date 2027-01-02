package core

import (
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

const sqlVer0326 = "v0.3.26"

func v0326Counts(t *testing.T, db *sql.DB) [4]int {
	t.Helper()
	var out [4]int
	for i, tbl := range []string{"projects", "work_items", "memories", "project_members"} {
		if err := db.QueryRow(`SELECT COUNT(*) FROM ` + tbl).Scan(&out[i]); err != nil {
			t.Fatalf("count %s: %v", tbl, err)
		}
	}
	return out
}

func v0326Statuses(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query(`SELECT name, status FROM projects ORDER BY name`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var parts []string
	for rows.Next() {
		var name, status string
		if err := rows.Scan(&name, &status); err != nil {
			t.Fatal(err)
		}
		parts = append(parts, name+"="+status)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return strings.Join(parts, ",")
}

func TestV0326SoftDeleteColumnUpgradeAndRollback(t *testing.T) {
	dataDir := t.TempDir()
	env := newEnvAt(t, dataDir)
	frozen, err := env.Admin.CreateProject(CreateProjectRequest{Name: "frozen"}, env.UserID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.Admin.DeactivateProject(frozen.ID); err != nil {
		t.Fatal(err)
	}
	if err := env.Admin.AddMember(env.Project, env.UserIDB, "writer"); err != nil {
		t.Fatal(err)
	}
	wi, err := fileWI(env, CreateRequest{Project: "alpha", Goal: "keep across upgrade", Reporter: env.UserID})
	if err != nil {
		t.Fatal(err)
	}
	now := Now()
	if _, err := env.DB.Exec(`INSERT INTO memories(id, project_id, owner_user_id, work_item_id, type, title, visibility,
		authority_path, content_sha, content_len, tags, related, status, created_at, updated_at, content)
		VALUES ('mem_v0326', ?1, ?2, ?3, 'fact.note', 'keep', 'project', 'memory/alpha/mem_v0326', ?4, 4, '[]', '[]', 'active', ?5, ?5, 'body')`,
		env.Project, env.UserID, wi.ID, strings.Repeat("a", 64), now); err != nil {
		t.Fatal(err)
	}

	if rawColumnExists(t, env.DB.DB, "projects", "deleted_at") {
		applySQLText(t, env.DB.DB, loadSQLFileOf(t, sqlVer0326, "rollback.sql"))
	}
	if rawColumnExists(t, env.DB.DB, "projects", "deleted_at") {
		t.Fatal("pre-upgrade projects still has deleted_at")
	}
	beforeCounts := v0326Counts(t, env.DB.DB)
	beforeStatuses := v0326Statuses(t, env.DB.DB)
	if beforeStatuses != "alpha=active,frozen=deactivated" {
		t.Fatalf("pre-upgrade statuses = %q", beforeStatuses)
	}
	if got := sqlProbe(t, env.DB.DB, sqlVer0326); got != 1 {
		t.Fatalf("probe before upgrade = %d, want 1", got)
	}
	env.DB.Close()

	v, err := LoadSQLVersion(os.DirFS(filepath.Join(repoRoot(t), "deploy", "sql")), sqlVer0326)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []bool{true, false} {
		if applied, err := MigrateVersion(dataDir, v); err != nil || applied != want {
			t.Fatalf("migrate: applied=%v err=%v, want %v", applied, err, want)
		}
	}

	raw, err := OpenMigration(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	if got := sqlProbe(t, raw, sqlVer0326); got != 0 {
		t.Fatalf("probe after upgrade = %d, want 0", got)
	}
	if !rawColumnExists(t, raw, "projects", "deleted_at") {
		t.Fatal("projects lacks deleted_at after upgrade")
	}
	if got := v0326Counts(t, raw); got != beforeCounts {
		t.Fatalf("counts after upgrade = %v, want %v", got, beforeCounts)
	}
	if got := v0326Statuses(t, raw); got != beforeStatuses {
		t.Fatalf("statuses after upgrade = %q, want %q", got, beforeStatuses)
	}
	var nonNull int
	if err := raw.QueryRow(`SELECT COUNT(*) FROM projects WHERE deleted_at IS NOT NULL`).Scan(&nonNull); err != nil || nonNull != 0 {
		t.Fatalf("non-null deleted_at after upgrade = %d err=%v, want 0", nonNull, err)
	}
	v030FKClean(t, raw)

	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0326, "rollback.sql"))
	if got := sqlProbe(t, raw, sqlVer0326); got != 1 {
		t.Fatalf("probe after rollback = %d, want 1", got)
	}
	if rawColumnExists(t, raw, "projects", "deleted_at") {
		t.Fatal("projects still has deleted_at after rollback")
	}
	if got := v0326Counts(t, raw); got != beforeCounts {
		t.Fatalf("counts after rollback = %v, want %v", got, beforeCounts)
	}
	if got := v0326Statuses(t, raw); got != beforeStatuses {
		t.Fatalf("statuses after rollback = %q, want %q", got, beforeStatuses)
	}
	v030FKClean(t, raw)

	raw.Close()
	if applied, err := MigrateVersion(dataDir, v); err != nil || !applied {
		t.Fatalf("re-upgrade after rollback: applied=%v err=%v", applied, err)
	}
	raw2, err := OpenMigration(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer raw2.Close()
	if got := sqlProbe(t, raw2, sqlVer0326); got != 0 {
		t.Fatalf("probe after re-upgrade = %d, want 0", got)
	}
	if got := v0326Counts(t, raw2); got != beforeCounts {
		t.Fatalf("counts after re-upgrade = %v, want %v", got, beforeCounts)
	}
	if got := v0326Statuses(t, raw2); got != beforeStatuses {
		t.Fatalf("statuses after re-upgrade = %q, want %q", got, beforeStatuses)
	}
	if err := raw2.QueryRow(`SELECT COUNT(*) FROM projects WHERE deleted_at IS NOT NULL`).Scan(&nonNull); err != nil || nonNull != 0 {
		t.Fatalf("non-null deleted_at after re-upgrade = %d err=%v, want 0", nonNull, err)
	}
	if _, err := raw2.Exec(`UPDATE projects SET status=?1, deleted_at=?2 WHERE name='frozen'`, api.ProjectStatusDeactivated, Now()); err != nil {
		t.Fatalf("write deleted_at after re-upgrade: %v", err)
	}
	v030FKClean(t, raw2)
}
