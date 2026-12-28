package core

import (
	"database/sql"
	"testing"
)

// keeps the first public shape either way.
const w30SQLVer = "v0.2.1"

// w30V020ShapeDB answers a populated database in the first public release's
// shape: every deploy/sql version before v0.2.1 applied.
func w30V020ShapeDB(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == w30SQLVer {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	if rawColumnExists(t, raw, "projects", "status") {
		t.Fatal("fixture: the v0.2.0 shape must not carry projects.status")
	}
	now := Now()
	for _, stmt := range []string{
		`INSERT INTO projects(id,name,description,repos,created_at,updated_at)
			VALUES('p-w30','w30-keeper','kept','[]','` + now + `','` + now + `')`,
		`INSERT INTO project_members(project_id,user_id,role,created_at)
			VALUES('p-w30','u-old','maintainer','` + now + `')`,
		`INSERT INTO work_items(id,seq,project_id,goal,reporter,bundle_name,created_at,updated_at)
			VALUES('wi_w30',1,'p-w30','w30 keeper row','u-old','demo-bundle','` + now + `','` + now + `')`,
	} {
		if _, err := raw.Exec(stmt); err != nil {
			t.Fatalf("fixture: populate (%s): %v", stmt, err)
		}
	}
	return dataDir, raw
}

func w30ProbeValue(t *testing.T, db *sql.DB) int {
	t.Helper()
	stmts := upgradeStatements(loadSQLFileOf(t, w30SQLVer, "probe.sql"))
	if len(stmts) == 0 {
		t.Fatal("probe.sql carries no statements")
	}
	var v int
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&v); err != nil {
		t.Fatalf("probe statement failed: %v\n%s", err, stmts[len(stmts)-1])
	}
	return v
}

func w30Counts(t *testing.T, db *sql.DB) (map[string]int, string) {
	t.Helper()
	out := map[string]int{}
	for _, table := range []string{"projects", "work_items", "project_members", "users"} {
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM ` + table).Scan(&n); err != nil {
			t.Fatalf("count %s: %v", table, err)
		}
		out[table] = n
	}
	var ids string
	rows, err := db.Query(`SELECT id || ':' || name || ':' || description || ':' || created_at
		FROM projects ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var one string
		if err := rows.Scan(&one); err != nil {
			t.Fatal(err)
		}
		ids += one + "\n"
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out, ids
}

func TestUpgradeV021ProjectsStatus(t *testing.T) {
	dataDir, raw := w30V020ShapeDB(t)

	if v := w30ProbeValue(t, raw); v == 0 {
		t.Fatal("probe answers 0 (already applied) on a v0.2.0-shape database")
	}
	beforeCounts, beforeProjects := w30Counts(t, raw)

	// The un-migrated shape: Open never migrates, so the SQL is mandatory.
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := Open(dataDir)
	if err != nil {
		t.Fatalf("open un-migrated: %v", err)
	}
	if _, err := NewAdminManager(db).GetProject("legacy"); err == nil {
		t.Fatal("GetProject succeeded on an un-migrated v0.2.0-shape database; the v0.2.1 SQL is mandatory before the new server starts")
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	raw, err = sql.Open("sqlite", "file:"+dataDir+"/aihub.db")
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	raw.SetMaxOpenConns(1)

	applySQLText(t, raw, loadSQLFileOf(t, w30SQLVer, "upgrade.sql"))
	if !rawColumnExists(t, raw, "projects", "status") {
		t.Fatal("upgrade did not add projects.status")
	}
	var bad int
	if err := raw.QueryRow(`SELECT COUNT(*) FROM projects WHERE status <> 'active'`).Scan(&bad); err != nil {
		t.Fatalf("read statuses: %v", err)
	}
	if bad != 0 {
		t.Fatalf("%d pre-existing project(s) are not 'active' after the upgrade", bad)
	}
	afterCounts, afterProjects := w30Counts(t, raw)
	for table, n := range beforeCounts {
		if afterCounts[table] != n {
			t.Errorf("table %s: %d rows before the upgrade, %d after — the migration must not lose or add rows", table, n, afterCounts[table])
		}
	}
	if afterProjects != beforeProjects {
		t.Errorf("projects identity changed across the upgrade:\nbefore:\n%safter:\n%s", beforeProjects, afterProjects)
	}
	// The upgrade SQL is not re-runnable: only the probe guards a re-deploy.
	if v := w30ProbeValue(t, raw); v != 0 {
		t.Fatalf("probe answers %d (apply) after the upgrade — a re-deploy would run the SQL twice", v)
	}
	if _, err := raw.Exec(`ALTER TABLE projects ADD COLUMN status TEXT`); err == nil {
		t.Fatal("re-adding the column must fail — the probe, not the SQL, carries the run-once guarantee")
	}

	applyUpgradesAfter(t, raw, sqlVer021)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = Open(dataDir)
	if err != nil {
		t.Fatalf("open migrated: %v", err)
	}
	defer db.Close()
	admin := NewAdminManager(db)
	for _, name := range []string{"legacy", "w30-keeper"} {
		p, err := admin.GetProject(name)
		if err != nil {
			t.Fatalf("post-upgrade GetProject(%s): %v", name, err)
		}
		if p.Status != "active" {
			t.Fatalf("post-upgrade GetProject(%s).Status = %q, want active", name, p.Status)
		}
	}
	created, err := admin.CreateProject(CreateProjectRequest{Name: "w30-fresh"}, "u-old")
	if err != nil {
		t.Fatalf("post-upgrade CreateProject: %v", err)
	}
	if created.Status != "active" {
		t.Fatalf("post-upgrade CreateProject().Status = %q, want active", created.Status)
	}

	// The old binary's write shape has no status column.
	raw2, err := sql.Open("sqlite", "file:"+dataDir+"/aihub.db")
	if err != nil {
		t.Fatal(err)
	}
	defer raw2.Close()
	raw2.SetMaxOpenConns(1)
	applySQLText(t, raw2, loadSQLFileOf(t, w30SQLVer, "rollback.sql"))
	if rawColumnExists(t, raw2, "projects", "status") {
		t.Fatal("rollback left projects.status behind")
	}
	if v := w30ProbeValue(t, raw2); v == 0 {
		t.Fatal("probe answers 0 (already applied) after the rollback — a retry upgrade must be allowed")
	}
	now := Now()
	if _, err := raw2.Exec(`INSERT INTO projects(id,name,description,repos,created_at,updated_at)
		VALUES('p-w30-rt','w30-roundtrip','','[]',?1,?1)`, now); err != nil {
		t.Fatalf("old-version (v0.2.0) project write failed after the rollback: %v", err)
	}
}
