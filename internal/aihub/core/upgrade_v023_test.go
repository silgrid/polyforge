package core

// carries: deploy/sql/<w107SQLVer>/upgrade.sql, deploy/sql/<w107SQLVer>/probe.sql, deploy/sql/<w107SQLVer>/rollback.sql, internal/aihub/core/store.go, internal/aihub/core/upgrade_test.go, internal/aihub/core/upgrade_v023_test.go

import (
	"database/sql"
	"testing"
)

// fixture keeps its pre-window shape either way.
const w107SQLVer = "v0.2.3"

// w107V022ShapeDB answers a populated database in the shape before v0.2.3, with
// three memories for the backfill to sort: one keyed pf-step-memory:, one keyed
// anything else, one with no key.
func w107V022ShapeDB(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == w107SQLVer {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	// That release's binary added the content column at start
	// (memory/migrate.go).
	applySQLText(t, raw, `ALTER TABLE memories ADD COLUMN content TEXT`)
	if rawColumnExists(t, raw, "memories", "writer_kind") {
		t.Fatal("fixture: the v0.2.2 shape must not carry memories.writer_kind")
	}
	now := Now()
	for _, row := range []struct{ id, key sql.NullString }{
		{sql.NullString{String: "mem_w107_step", Valid: true},
			sql.NullString{String: "pf-step-memory:wi_olda:build:2", Valid: true}},
		{sql.NullString{String: "mem_w107_plain", Valid: true},
			sql.NullString{String: "session-idem-key", Valid: true}},
		{sql.NullString{String: "mem_w107_bare", Valid: true},
			sql.NullString{}},
	} {
		if _, err := raw.Exec(`INSERT INTO memories(id, project_id, owner_user_id, type, visibility, authority_path,
			content_sha, content_len, status, created_at, updated_at, content, idempotency_key)
			VALUES(?1,'p-old','u-old','experience.wrap','project','memory/p-old/'||?1,?2,3,'active',?3,?3,'doc '||?1,?4)`,
			row.id.String, "sha_"+row.id.String, now, row.key); err != nil {
			t.Fatalf("fixture: seed memory %s: %v", row.id.String, err)
		}
	}
	return dataDir, raw
}

func w107ProbeValue(t *testing.T, db *sql.DB) int {
	t.Helper()
	stmts := upgradeStatements(loadSQLFileOf(t, w107SQLVer, "probe.sql"))
	if len(stmts) == 0 {
		t.Fatal("probe.sql carries no statements")
	}
	var v int
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&v); err != nil {
		t.Fatalf("probe statement failed: %v\n%s", err, stmts[len(stmts)-1])
	}
	return v
}

// w107MemDump answers every memories row without the two columns the migration
// adds: the values it must not move.
func w107MemDump(t *testing.T, db *sql.DB) string {
	t.Helper()
	rows, err := db.Query(`SELECT id || ':' || project_id || ':' || owner_user_id || ':' ||
		COALESCE(work_item_id,'') || ':' || type || ':' || COALESCE(title,'') || ':' || visibility || ':' ||
		authority_path || ':' || content_sha || ':' || content_len || ':' || tags || ':' || related || ':' ||
		COALESCE(idempotency_key,'') || ':' || status || ':' || created_at || ':' || updated_at || ':' ||
		COALESCE(content,'')
		FROM memories ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := ""
	for rows.Next() {
		var one string
		if err := rows.Scan(&one); err != nil {
			t.Fatal(err)
		}
		out += one + "\n"
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func w107Writer(t *testing.T, db *sql.DB, id string) (sql.NullString, sql.NullString) {
	t.Helper()
	var kind, details sql.NullString
	if err := db.QueryRow(`SELECT writer_kind, writer_details FROM memories WHERE id=?1`, id).
		Scan(&kind, &details); err != nil {
		t.Fatalf("read %s writer: %v", id, err)
	}
	return kind, details
}

func TestMemoryWriterUpgradeSchema(t *testing.T) {
	fresh, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("open fresh: %v", err)
	}
	if !rawColumnExists(t, fresh.DB, "memories", "writer_kind") ||
		!rawColumnExists(t, fresh.DB, "memories", "writer_details") {
		t.Fatal("a fresh database lacks the writer columns — the DDL must install writer_kind and writer_details")
	}
	if err := fresh.Close(); err != nil {
		t.Fatal(err)
	}

	_, raw := w107V022ShapeDB(t)

	if v := w107ProbeValue(t, raw); v == 0 {
		t.Fatal("probe answers 0 (already applied) on a v0.2.2-shape database")
	}
	before := w107MemDump(t, raw)

	// Open never migrates, so the reads fail until the SQL ran. The memory
	// store imports core, so a core test pins the statement shape, not the call.
	if _, err := raw.Exec(`SELECT m.id, u.display_name, m.writer_kind, m.writer_details
		FROM memories m JOIN users u ON u.id = m.owner_user_id
		WHERE m.id='mem_w107_step' AND m.content IS NOT NULL`); err == nil {
		t.Fatal("the v0.2.3 memory read shape works on an un-migrated v0.2.2-shape database; the v0.2.3 SQL is mandatory before the new server starts")
	}

	applySQLText(t, raw, loadSQLFileOf(t, w107SQLVer, "upgrade.sql"))
	if !rawColumnExists(t, raw, "memories", "writer_kind") ||
		!rawColumnExists(t, raw, "memories", "writer_details") {
		t.Fatal("upgrade did not add the writer columns")
	}
	if after := w107MemDump(t, raw); after != before {
		t.Errorf("memories rows changed across the upgrade beyond the writer columns:\nbefore:\n%safter:\n%s", before, after)
	}

	// Only the pf-step-memory:-keyed row is a step write; its details are parsed
	// from the key.
	kind, details := w107Writer(t, raw, "mem_w107_step")
	if !kind.Valid || kind.String != "step" {
		t.Fatalf("the pf-step-memory:-keyed row's writer_kind = %v, want step", kind)
	}
	if !details.Valid || details.String != `{"work_item":"wi_olda","step":"build","attempt":2}` {
		t.Fatalf("the pf-step-memory:-keyed row's writer_details = %q, want the wi/step/attempt parsed from the key",
			details.String)
	}
	for _, id := range []string{"mem_w107_plain", "mem_w107_bare"} {
		kind, details = w107Writer(t, raw, id)
		if kind.Valid || details.Valid {
			t.Fatalf("%s gained a writer across the backfill (%q, %q) — only pf-step-memory:-keyed rows are touched",
				id, kind.String, details.String)
		}
	}

	if v := w107ProbeValue(t, raw); v != 0 {
		t.Fatalf("probe answers %d (apply) after the upgrade — a re-deploy would run the SQL twice", v)
	}
	if _, err := raw.Exec(`ALTER TABLE memories ADD COLUMN writer_kind TEXT`); err == nil {
		t.Fatal("re-adding the column must fail — the probe, not the SQL, carries the run-once guarantee")
	}

	// The older binary's INSERT and SELECT name their columns, so it runs on
	// the migrated database too.
	if _, err := raw.Exec(`SELECT m.id, u.display_name, m.writer_kind, m.writer_details
		FROM memories m JOIN users u ON u.id = m.owner_user_id
		WHERE m.id='mem_w107_step' AND m.content IS NOT NULL`); err != nil {
		t.Fatalf("the v0.2.3 memory read shape fails on the migrated database: %v", err)
	}
	now := Now()
	if _, err := raw.Exec(`INSERT INTO memories(id, project_id, owner_user_id, type, visibility, authority_path,
		content_sha, content_len, status, created_at, updated_at, content)
		VALUES('mem_w107_oldwrite','p-old','u-old','fact.note','project','memory/p-old/mem_w107_oldwrite',
		'sha_oldwrite',4,'active',?1,?1,'doc')`, now); err != nil {
		t.Fatalf("the v0.2.2 write shape failed on the migrated database: %v", err)
	}
	if _, err := raw.Exec(`SELECT id, project_id, owner_user_id, work_item_id, type, title, visibility,
		content_sha, content_len, tags, related, status, created_at, updated_at FROM memories WHERE id='mem_w107_step'`); err != nil {
		t.Fatalf("the v0.2.2 read shape failed on the migrated database: %v", err)
	}

	// The rollback is a no-op: the writer attribution is durable, so the columns
	// stay and the probe still answers applied.
	applySQLText(t, raw, loadSQLFileOf(t, w107SQLVer, "rollback.sql"))
	if !rawColumnExists(t, raw, "memories", "writer_kind") ||
		!rawColumnExists(t, raw, "memories", "writer_details") {
		t.Fatal("the rollback dropped the writer columns — the writer attribution is durable data (Q7)")
	}
	if v := w107ProbeValue(t, raw); v != 0 {
		t.Fatalf("probe answers %d after the rollback — the columns are still present, so a re-deploy must skip the SQL", v)
	}
	kind, details = w107Writer(t, raw, "mem_w107_step")
	if !kind.Valid || kind.String != "step" || !details.Valid {
		t.Fatal("the rollback lost the backfilled writer attribution")
	}
	if _, err := raw.Exec(`INSERT INTO memories(id, project_id, owner_user_id, type, visibility, authority_path,
		content_sha, content_len, status, created_at, updated_at, content)
		VALUES('mem_w107_oldwrite2','p-old','u-old','fact.note','project','memory/p-old/mem_w107_oldwrite2',
		'sha_oldwrite2',5,'active',?1,?1,'doc2')`, now); err != nil {
		t.Fatalf("the v0.2.2 write shape failed after the rollback: %v", err)
	}
}
