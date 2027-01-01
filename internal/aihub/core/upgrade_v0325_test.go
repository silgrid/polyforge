package core

// carries: deploy/sql/<sqlVer0325>/upgrade.sql, deploy/sql/<sqlVer0325>/probe.sql, deploy/sql/<sqlVer0325>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/shares.go, internal/aihub/core/upgrade_v0325_test.go

import (
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func v0325NormSQL(raw string) string {
	cleaned := strings.NewReplacer(`"shared_items"`, "shared_items", "shared_items_v0325", "shared_items", "shared_items_v0324", "shared_items").Replace(raw)
	return sqlPunctRe.ReplaceAllString(strings.Join(strings.Fields(cleaned), " "), "$1")
}

func v0325SharedRows(t *testing.T, db *sql.DB) []string {
	t.Helper()
	rows, err := db.Query(`SELECT kind, user_id, item, name, note, version, content, hash, shared_at FROM shared_items ORDER BY kind, user_id, item`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		cols := make([]string, 9)
		ptrs := make([]any, 9)
		for i := range cols {
			ptrs[i] = &cols[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			t.Fatal(err)
		}
		out = append(out, strings.Join(cols, "|"))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestV0325AllowsAutomationSharesAndRollsBackCleanly(t *testing.T) {
	dataDir := t.TempDir()
	env := newEnvAt(t, dataDir)
	freshShared := v0325NormSQL(rawTableSQL(t, env.DB.DB, "shared_items"))
	applySQLText(t, env.DB.DB, loadSQLFileOf(t, sqlVer0324, "rollback.sql"))
	applySQLText(t, env.DB.DB, loadSQLFileOf(t, sqlVer0324, "upgrade.sql"))
	v0324Shared := v0325NormSQL(rawTableSQL(t, env.DB.DB, "shared_items"))

	for _, row := range []struct{ kind, item, name string }{
		{"agent", "coder", "Coder"},
		{"skill", "review", "Review"},
		{"workflow", "release", "Release"},
	} {
		if _, err := env.DB.DB.Exec(
			`INSERT INTO shared_items(kind, user_id, item, name, note, version, content, hash, shared_at)
			 VALUES (?1, ?2, ?3, ?4, 'note', '20261231.1', '{}', 'h1', '2026-12-31T00:00:00Z')`,
			row.kind, env.UserID, row.item, row.name,
		); err != nil {
			t.Fatal(err)
		}
	}
	beforeRows := v0325SharedRows(t, env.DB.DB)
	if got := sqlProbe(t, env.DB.DB, sqlVer0325); got != 1 {
		t.Fatalf("probe before upgrade = %d, want 1", got)
	}
	if _, err := env.DB.DB.Exec(
		`INSERT INTO shared_items(kind, user_id, item, name, note, version, content, hash, shared_at)
		 VALUES ('automation', ?1, 'pr-watch', 'PR Watch', 'watch prs', '20270101.1', '{}', 'h2', '2027-01-01T00:00:00Z')`,
		env.UserID,
	); err == nil || !strings.Contains(err.Error(), "CHECK") {
		t.Fatalf("automation insert before upgrade: %v, want CHECK refusal", err)
	}
	env.DB.Close()

	v, err := LoadSQLVersion(os.DirFS(filepath.Join(repoRoot(t), "deploy", "sql")), sqlVer0325)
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
	if got := v0325NormSQL(rawTableSQL(t, raw, "shared_items")); got != freshShared || freshShared == "" {
		t.Fatalf("upgraded shared_items:\n%s\nwant Core DDL:\n%s", got, freshShared)
	}
	if got := strings.Join(v0325SharedRows(t, raw), "\n"); got != strings.Join(beforeRows, "\n") {
		t.Fatalf("rows after upgrade:\n%s\nwant:\n%s", got, strings.Join(beforeRows, "\n"))
	}
	if _, err := raw.Exec(
		`INSERT INTO shared_items(kind, user_id, item, name, note, version, content, hash, shared_at)
		 VALUES ('automation', ?1, 'pr-watch', 'PR Watch', 'watch prs', '20270101.1', '{}', 'h2', '2027-01-01T00:00:00Z')`,
		env.UserID,
	); err != nil {
		t.Fatalf("automation insert after upgrade: %v", err)
	}
	if err := w174ApplyTx(t, raw, loadSQLFileOf(t, sqlVer0325, "upgrade.sql")); err != nil {
		t.Fatalf("rerun upgrade.sql: %v", err)
	}
	if got := len(v0325SharedRows(t, raw)); got != 4 {
		t.Fatalf("row count after rerun = %d, want 4", got)
	}

	applySQLText(t, raw, loadSQLFileOf(t, sqlVer0325, "rollback.sql"))
	if got := sqlProbe(t, raw, sqlVer0325); got != 1 {
		t.Fatalf("probe after rollback = %d, want 1", got)
	}
	if got := v0325NormSQL(rawTableSQL(t, raw, "shared_items")); got != v0324Shared || v0324Shared == "" {
		t.Fatalf("rolled back shared_items:\n%s\nwant v0.3.24 DDL:\n%s", got, v0324Shared)
	}
	if got := strings.Join(v0325SharedRows(t, raw), "\n"); got != strings.Join(beforeRows, "\n") {
		t.Fatalf("rows after rollback:\n%s\nwant:\n%s", got, strings.Join(beforeRows, "\n"))
	}
	if _, err := raw.Exec(
		`INSERT INTO shared_items(kind, user_id, item, name, note, version, content, hash, shared_at)
		 VALUES ('automation', ?1, 'pr-watch', 'PR Watch', 'watch prs', '20270101.1', '{}', 'h2', '2027-01-01T00:00:00Z')`,
		env.UserID,
	); err == nil || !strings.Contains(err.Error(), "CHECK") {
		t.Fatalf("automation insert after rollback: %v, want CHECK refusal", err)
	}
	v030FKClean(t, raw)

	raw.Close()
	if applied, err := MigrateVersion(dataDir, v); err != nil || !applied {
		t.Fatalf("upgrade back after rollback: applied %v, %v, want true nil", applied, err)
	}
	raw2, err := OpenMigration(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer raw2.Close()
	if got := sqlProbe(t, raw2, sqlVer0325); got != 0 {
		t.Fatalf("probe after re-upgrade = %d, want 0", got)
	}
	if got := strings.Join(v0325SharedRows(t, raw2), "\n"); got != strings.Join(beforeRows, "\n") {
		t.Fatalf("rows after re-upgrade:\n%s\nwant:\n%s", got, strings.Join(beforeRows, "\n"))
	}
	if _, err := raw2.Exec(
		`INSERT INTO shared_items(kind, user_id, item, name, note, version, content, hash, shared_at)
		 VALUES ('automation', ?1, 'pr-watch', 'PR Watch', 'watch prs', '20270101.2', '{}', 'h3', '2027-01-01T01:00:00Z')`,
		env.UserID,
	); err != nil {
		t.Fatalf("automation insert after re-upgrade: %v", err)
	}
	v030FKClean(t, raw2)
}
