package core

// upgrade_test.go — the in-window-SQL upgrade pins.
// The fixture is a REAL preW149DDL-shape database: the literal old DDL (preW149DDL,
// copied verbatim from `git show 85cf926:internal/aihub/core/store.go`),
// populated through raw SQL because the current code cannot write to it.
// The upgrade/rollback/probe SQL is read DIRECTLY out of
// deploy/sql/<sqlVer>/ (the files deploy.sh executes inside the switch
// window — the single source of truth); docs/upgrade.md is pinned to quote
// verbatim the upgrade files a database of the earlier public line needs.
// After the SQL runs, the current server's write paths must succeed on the
// upgraded database, and without it they must not.
// The rollback round-trip (upgrade -> new code -> rollback -> old-code
// write shape) and the probe's run-once semantics are pinned here too.

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/docfrag"
)

// preW149DDL is the Core schema exactly as shipped before the
// in-window-SQL model (commit 85cf926). Do not edit: it is the shape real old databases have.
const preW149DDL = `
CREATE TABLE IF NOT EXISTS core_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id           TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  email        TEXT,
  kind         TEXT NOT NULL CHECK (kind IN ('human','machine')),
  role         TEXT NOT NULL DEFAULT 'writer' CHECK (role IN ('admin','writer')),
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  project_id  TEXT REFERENCES projects(id),
  name        TEXT NOT NULL DEFAULT '',
  key_hash    TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  revoked_at  TEXT
);

CREATE TABLE IF NOT EXISTS machines (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  runtime_version TEXT,
  -- M3 heartbeat wiring (lane hb-m3, additive): the daemon's liveness
  -- payload carries its current mode and the WI ids it holds live, so the
  -- machines read face (GET /api/v1/machines) answers not just "alive?"
  -- but "alive and running what?". live_wi_ids is a JSON array string.
  mode        TEXT,
  live_wi_ids TEXT,
  last_heartbeat_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  repos       TEXT NOT NULL DEFAULT '[]',
  visible     INTEGER NOT NULL DEFAULT 1,
  scenario    TEXT,
  identifier_hash TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  role       TEXT NOT NULL CHECK (role IN ('viewer','writer','maintainer')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);

CREATE TABLE IF NOT EXISTS work_items (
  id           TEXT PRIMARY KEY,
  -- seq is the per-project display number (<project>#<seq>): unique per
  -- project, NOT globally (the legacy library numbers per project —
  -- aiterm#1 and defswitch#1 both exist). The constraint lives at the
  -- bottom of this table definition.
  seq          INTEGER NOT NULL,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  goal         TEXT NOT NULL,
  content      TEXT,
  parent_id    TEXT REFERENCES work_items(id),
  status       TEXT NOT NULL DEFAULT 'queued'
               CHECK (status IN ('queued','running','paused','blocked',
                                 'wrapped','failed','canceled')),
  priority     TEXT NOT NULL DEFAULT 'normal'
               CHECK (priority IN ('low','normal','high','urgent')),
  milestone    TEXT,
  labels       TEXT NOT NULL DEFAULT '[]',
  attrs        TEXT NOT NULL DEFAULT '{}',
  reporter     TEXT NOT NULL REFERENCES users(id),
  assignee     TEXT REFERENCES users(id),
  waiting_on   TEXT,
  bundle_name  TEXT,
  bundle_digest TEXT,
  workflow_budget_baseline TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  closed_at    TEXT,
  -- v1.5 session model (v1.5-session-model.md / v1.5-api-contract.md):
  -- the ownership epoch lives ON the row. session_hash is
  -- hex(sha256(session_id)) — the SECRET itself never lands here;
  -- session_fingerprint is its 16-hex public prefix (B3 split).
  -- clean_pause marks an OPERATOR pause (M3): a restart must not
  -- auto-resume it, unlike a daemon-shutdown pause (0).
  session_hash        TEXT,
  session_fingerprint TEXT,
  session_machine     TEXT,
  session_owner       TEXT,
  session_started_at  TEXT,
  clean_pause         INTEGER NOT NULL DEFAULT 0,
  -- per-project display seq (seq-fix lane owner ruling).
  UNIQUE (project_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_wi_status     ON work_items(status, priority DESC, created_at);
CREATE INDEX IF NOT EXISTS idx_wi_assignee   ON work_items(assignee) WHERE status IN ('running','paused','blocked');
CREATE INDEX IF NOT EXISTS idx_wi_waiting_on ON work_items(waiting_on) WHERE waiting_on IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_wi_parent     ON work_items(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_wi_milestone  ON work_items(project_id, milestone) WHERE milestone IS NOT NULL;

CREATE TABLE IF NOT EXISTS wi_repo_inventory (
  -- §4.6: the WI repo-reference triple. The declaration (name/url/
  -- subdir) and the frozen base sha are written ONLY inside the WI
  -- create transaction; there is no UPDATE path (base immutable
  -- after create — a changed inventory means a new WI).
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  position     INTEGER NOT NULL,            -- declaration order, 1..8
  name         TEXT NOT NULL,               -- repo short name
  url          TEXT NOT NULL,
  subdir       TEXT,                        -- in-repo subdirectory anchor, nullable
  base         TEXT,                        -- commit sha, frozen at create
  PRIMARY KEY (work_item_id, position)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_name ON wi_repo_inventory(work_item_id, name);

CREATE TABLE IF NOT EXISTS wi_ship_ledger (
  -- polyforge#123 (P1b): the ship-time WI → repo → branch-top SHA
  -- ledger. One row per (WI, repo); ship upserts the branch top it
  -- pushed (or re-used), so the ledger always answers "where this WI's
  -- copy of the repo lives in git". It is
  -- recorded through POST /api/v1/work-items/{id}/ship-ledger by the ship
  -- bridge (no HTTP read face). Not execution state (INV-1): it is delivery
  -- accounting about git remotes, written by the daemon's ship bridge.
  work_item_id   TEXT NOT NULL REFERENCES work_items(id),
  repo           TEXT NOT NULL,               -- repo short name (inventory spelling)
  branch         TEXT NOT NULL DEFAULT '',    -- the delivery branch (polyforge/<wi>)
  branch_top_sha TEXT NOT NULL,               -- the pushed/re-used branch top
  pushed_at      TEXT NOT NULL,               -- RFC3339, server-stamped at record time
  PRIMARY KEY (work_item_id, repo)
);

CREATE TABLE IF NOT EXISTS wi_dependencies (
  blocking_wi_id TEXT NOT NULL REFERENCES work_items(id),
  blocked_wi_id  TEXT NOT NULL REFERENCES work_items(id),
  kind           TEXT NOT NULL CHECK (kind IN ('blocks','supersedes','related')),
  created_at     TEXT NOT NULL,
  PRIMARY KEY (blocking_wi_id, blocked_wi_id, kind),
  CHECK (blocking_wi_id <> blocked_wi_id)
);

CREATE TABLE IF NOT EXISTS claim_idempotency (
  idempotency_key TEXT PRIMARY KEY,
  work_item_id    TEXT NOT NULL REFERENCES work_items(id),
  caller_identity TEXT NOT NULL,
  response_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wi_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  work_item_id TEXT NOT NULL REFERENCES work_items(id),
  created_at   TEXT NOT NULL,
  actor        TEXT REFERENCES users(id),
  event_type   TEXT NOT NULL,
  payload      TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_wi ON wi_events(work_item_id, id);

CREATE TABLE IF NOT EXISTS memories (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  work_item_id TEXT REFERENCES work_items(id),
  type         TEXT NOT NULL,
  title        TEXT,
  visibility   TEXT NOT NULL,
  authority_path TEXT NOT NULL,
  content_sha  TEXT NOT NULL,
  content_len  INTEGER NOT NULL,
  tags         TEXT NOT NULL DEFAULT '[]',
  related      TEXT NOT NULL DEFAULT '[]',
  idempotency_key TEXT UNIQUE,
  status       TEXT NOT NULL DEFAULT 'active',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  -- polyforge#129 freshness stamp: the authority file's observed state
  -- (Stat mtime in nanoseconds + byte size) at the moment the row was
  -- written, recorded by the write path in the same transaction as the
  -- row. The reconcile consults it before any per-entry work — stamp
  -- match ⇒ skip (no read, no hash, no FTS write); mismatch ⇒ verify by
  -- content sha. NULL means "unverified" (pre-#129 rows, backfills
  -- awaiting their batched index write): the next reconcile pass
  -- verifies the row against the file and stamps it.
  fs_mtime_ns  INTEGER,
  fs_size      INTEGER
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  mem_id UNINDEXED, body,
  tokenize='trigram'
);
`

// repoRoot walks up from the working directory to the module root.
func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("module root (go.mod) not found")
		}
		dir = parent
	}
}

// upgradeSQLBlocks extracts the fenced ```sql blocks of a markdown body.
func upgradeSQLBlocks(body string) []string {
	var out []string
	rest := body
	for {
		i := strings.Index(rest, "```sql")
		if i < 0 {
			return out
		}
		rest = rest[i+len("```sql"):]
		j := strings.Index(rest, "```")
		if j < 0 {
			return out
		}
		out = append(out, rest[:j])
		rest = rest[j+3:]
	}
}

// upgradeStatements splits one SQL block into executable statements,
// dropping `--` comments and blank statements.
func upgradeStatements(block string) []string {
	var clean []string
	for _, line := range strings.Split(block, "\n") {
		if i := strings.Index(line, "--"); i >= 0 {
			line = line[:i]
		}
		clean = append(clean, line)
	}
	var out []string
	for _, stmt := range strings.Split(strings.Join(clean, "\n"), ";") {
		if s := strings.TrimSpace(stmt); s != "" {
			out = append(out, s)
		}
	}
	return out
}

// sqlVer is the first in-window instance directory: the first release
// tag that ships its schema delta as window SQL.
// sqlVer250 ships the repo inventory column;
// sqlVer2140 drops the memories freshness columns and claim_idempotency;
// sqlVer2170 adds the project-delete audit table;
// sqlVer2206 adds the machine identity columns and messaging tables;
// sqlVer2207 splits the messaging read cursor into delivery and read cursors.
// sqlVer2208 drops machines.user_id and deletes the unreferenced
// heartbeat-minted machine users.
// sqlVer021 adds the project deactivation status column
// (the first public-tagged window: a first-public-release database
// picks it up in that deploy).
// sqlVer023 adds the memory writer columns and backfills the step
// dispatch rows (its rollback is a no-op — the columns
// are durable provenance and never dropped).
// sqlVer024 moves the flat split attrs keys and adds the lease tables.
// sqlVer030 rebuilds conversations for the group kind.
// sqlVer031 adds the workflow registry's tables and work_items.lane_pin
// (the host's built-in hub's registry).
// sqlVer032 rebuilds work_items and wi_dependencies for the work-item
// main states, the source column and the fixes / follows_up kinds.
// sqlVer033 adds the alert records and settings.
// sqlVer034 adds the run notes.
// sqlVer035 adds schedules' kind rows and the idempotent create's keys.
// sqlVer036 adds the follow-up ledger.
// sqlVer0311 adds the AIHub-wide lane installs and the market's switch.
// sqlVer0313 adds the project's max_running.
// sqlVer0314 adds each user's primary machine.
// sqlVer0315 rebuilds work_items for the butler source.
// sqlVer0316 drops the run notes' conclusions.
// sqlVer0317 adds the project settings object and its revision.
// sqlVer0318 adds agent mail to the chat's tables and the agent directory.
const (
	sqlVer     = "v2.4.0"
	sqlVer250  = "v2.5.0"
	sqlVer2140 = "v2.14.0"
	sqlVer2170 = "v2.17.0"
	sqlVer2206 = "v2.20.6"
	sqlVer2207 = "v2.20.7"
	sqlVer2208 = "v2.20.8"
	sqlVer021  = "v0.2.1"
	sqlVer023  = "v0.2.3"
	sqlVer024  = "v0.2.4"
	sqlVer030  = "v0.3.0"
	sqlVer031  = "v0.3.1"
	sqlVer032  = "v0.3.2"
	sqlVer033  = "v0.3.3"
	sqlVer034  = "v0.3.4"
	sqlVer035  = "v0.3.5"
	sqlVer036  = "v0.3.6"
	sqlVer0311 = "v0.3.11"
	sqlVer0313 = "v0.3.13"
	sqlVer0314 = "v0.3.14"
	sqlVer0315 = "v0.3.15"
	sqlVer0316 = "v0.3.16"
	sqlVer0317 = "v0.3.17"
	sqlVer0318 = "v0.3.18"
	sqlVer0319 = "v0.3.19"
)

// sqlVers lists every deploy/sql version in ascending order: a
// preW149DDL-shape
// database needs all of them before the current code runs on it.
var sqlVers = []string{sqlVer, sqlVer250, sqlVer2140, sqlVer2170, sqlVer2206, sqlVer2207, sqlVer2208, sqlVer021, sqlVer023, sqlVer024, sqlVer030, sqlVer031, sqlVer032, sqlVer033, sqlVer034, sqlVer035, sqlVer036, sqlVer0311, sqlVer0313, sqlVer0314, sqlVer0315, sqlVer0316, sqlVer0317, sqlVer0318, sqlVer0319}

// loadSQLFile reads one file of deploy/sql/<sqlVer>/.
func loadSQLFile(t *testing.T, name string) string { return loadSQLFileOf(t, sqlVer, name) }

// loadSQLFileOf reads one file of deploy/sql/<ver>/ — the SQL deploy.sh
// executes inside the switch window (upgrade.sql / rollback.sql /
// probe.sql).
func loadSQLFileOf(t *testing.T, ver, name string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(repoRoot(t), "deploy", "sql", ver, name))
	if err != nil {
		t.Fatalf("read deploy/sql/%s/%s: %v", ver, name, err)
	}
	if len(upgradeStatements(string(raw))) == 0 {
		t.Fatalf("deploy/sql/%s/%s carries no statements", ver, name)
	}
	return string(raw)
}

// applyLaterUpgrades applies every deploy/sql version after sqlVer in
// ascending order: the shape the current code needs.
func applyLaterUpgrades(t *testing.T, db *sql.DB) {
	t.Helper()
	for _, v := range sqlVers[1:] {
		applySQLText(t, db, loadSQLFileOf(t, v, "upgrade.sql"))
	}
}

// applyUpgradesAfter applies every deploy/sql version strictly AFTER
// afterVer, in ascending order — the per-version round-trips run the
// CURRENT code, and the current code needs the whole chain, so a fixture
// that stops at its own release applies the rest before that leg. A
// version whose probe answers 0 is skipped, as the window skips it: a
// fixture the current code opened already carries the Core DDL's shape.
func applyUpgradesAfter(t *testing.T, db *sql.DB, afterVer string) {
	t.Helper()
	seen := false
	for _, v := range sqlVers {
		if v == afterVer {
			seen = true
			continue
		}
		if seen && sqlProbe(t, db, v) != 0 {
			applySQLText(t, db, loadSQLFileOf(t, v, "upgrade.sql"))
		}
	}
	if !seen {
		t.Fatalf("applyUpgradesAfter: %q is not a deploy/sql version", afterVer)
	}
}

// sqlProbe answers version v's probe on db (0: applied).
func sqlProbe(t *testing.T, db *sql.DB, v string) int64 {
	t.Helper()
	stmts := upgradeStatements(loadSQLFileOf(t, v, "probe.sql"))
	var n int64
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&n); err != nil {
		t.Fatalf("probe of %s: %v", v, err)
	}
	return n
}

// rollbackThrough rolls back every deploy/sql version from the newest
// down to AND INCLUDING throughVer, descending — deploy.sh's
// auto-rollback order — so a fixture that applied the chain above
// throughVer returns to that version's pre-upgrade shape. A version
// whose probe says it never ran is skipped, as deploy.sh rolls back only
// what its run applied (a dropped column has no IF EXISTS).
func rollbackThrough(t *testing.T, db *sql.DB, throughVer string) {
	t.Helper()
	for i := len(sqlVers) - 1; i >= 0; i-- {
		if sqlVers[i] != throughVer && sqlProbe(t, db, sqlVers[i]) != 0 {
			continue
		}
		applySQLText(t, db, loadSQLFileOf(t, sqlVers[i], "rollback.sql"))
		if sqlVers[i] == throughVer {
			return
		}
	}
	t.Fatalf("rollbackThrough: %q is not a deploy/sql version", throughVer)
}

// loadUpgradeDoc answers the fenced sql blocks of docs/upgrade.md as a
// release assembles it (its waiting fragments appended).
func loadUpgradeDoc(t *testing.T) []string {
	t.Helper()
	raw, err := docfrag.Compose(repoRoot(t), "docs/upgrade.md")
	if err != nil {
		t.Fatalf("compose docs/upgrade.md: %v", err)
	}
	blocks := upgradeSQLBlocks(string(raw))
	if len(blocks) == 0 {
		t.Fatalf("docs/upgrade.md carries no fenced sql block")
	}
	return blocks
}

// rawTableExists and rawColumnExists probe the schema on a raw handle.
func rawTableExists(t *testing.T, db *sql.DB, table string) bool {
	t.Helper()
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1`, table).Scan(&n); err != nil {
		t.Fatalf("probe table %s: %v", table, err)
	}
	return n > 0
}

func rawColumnExists(t *testing.T, db *sql.DB, table, column string) bool {
	t.Helper()
	rows, err := db.Query(`PRAGMA table_info(` + table + `)`)
	if err != nil {
		t.Fatalf("pragma %s: %v", table, err)
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
			t.Fatalf("pragma scan %s: %v", table, err)
		}
		if name == column {
			return true
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("pragma walk %s: %v", table, err)
	}
	return false
}

// oldSchemaDB builds a data dir holding a preW149DDL-shape database (the literal
// old DDL) and answers it with an open raw handle. populate fills every
// affected table/column through raw SQL, including the four waiting_on
// value classes (two dead, two live).
func oldSchemaDB(t *testing.T, populate bool) (string, *sql.DB) {
	t.Helper()
	dataDir := t.TempDir()
	db, err := sql.Open("sqlite", "file:"+filepath.Join(dataDir, "aihub.db"))
	if err != nil {
		t.Fatalf("fixture: open: %v", err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(preW149DDL); err != nil {
		t.Fatalf("fixture: old DDL: %v", err)
	}
	if !populate {
		return dataDir, db
	}
	now := Now()
	stmts := []struct {
		stmt string
		args []any
	}{
		{`INSERT INTO core_meta(key,value) VALUES('schema_version','1')`, nil},
		{`INSERT INTO users(id,display_name,kind,role,created_at) VALUES('u-old','old','human','admin',?1)`, []any{now}},
		{`INSERT INTO projects(id,name,scenario,identifier_hash,created_at,updated_at)
			VALUES('p-old','legacy','legacy','deadbeef',?1,?1)`, []any{now}},
	}
	for i, w := range []string{"gate", "runtime:spawn", "owner", "dependency:demo-bundle"} {
		stmts = append(stmts, struct {
			stmt string
			args []any
		}{`INSERT INTO work_items(id,seq,project_id,goal,reporter,waiting_on,bundle_name,
			bundle_digest,workflow_budget_baseline,session_owner,created_at,updated_at)
			VALUES(?1,?2,'p-old',?3,'u-old',?4,'demo-bundle',?5,'{}','m-old',?6,?6)`,
			[]any{oldWIID(i), i + 1, "old row " + w, w, strings.Repeat("d", 64), now}})
	}
	stmts = append(stmts, struct {
		stmt string
		args []any
	}{`INSERT INTO wi_ship_ledger(work_item_id,repo,branch,branch_top_sha,pushed_at)
		VALUES(?1,'demo-src','polyforge/old',?2,?3)`, []any{oldWIID(0), strings.Repeat("e", 40), now}})
	for _, s := range stmts {
		if _, err := db.Exec(s.stmt, s.args...); err != nil {
			t.Fatalf("fixture: populate (%s): %v", s.stmt, err)
		}
	}
	return dataDir, db
}

// oldWIID is the id of the i-th seeded old work item.
func oldWIID(i int) string { return "wi_old" + string(rune('a'+i)) }

// assertDeadGone asserts every dead table/column is absent.
func assertDeadGone(t *testing.T, db *sql.DB) {
	t.Helper()
	for _, table := range []string{"core_meta", "wi_ship_ledger"} {
		if rawTableExists(t, db, table) {
			t.Errorf("dead table %s still present after the upgrade SQL", table)
		}
	}
	for _, d := range []struct{ table, column string }{
		{"projects", "scenario"},
		{"projects", "identifier_hash"},
		{"work_items", "bundle_digest"},
		{"work_items", "workflow_budget_baseline"},
		{"work_items", "session_owner"},
	} {
		if rawColumnExists(t, db, d.table, d.column) {
			t.Errorf("dead column %s.%s still present after the upgrade SQL", d.table, d.column)
		}
	}
}

// applySQLText executes the statements of one SQL text in order (the
// deploy.sh runner executes the same statements inside one transaction;
// statement-level equivalence is what matters here).
func applySQLText(t *testing.T, db *sql.DB, sqlText string) {
	t.Helper()
	applied := 0
	for _, stmt := range upgradeStatements(sqlText) {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatalf("sql statement failed: %v\n%s", err, stmt)
		}
		applied++
	}
	if applied == 0 {
		t.Fatalf("sql text carries no applicable statements")
	}
}

// isMandatoryBlock answers whether one doc sql block is a window
// upgrade: a DROP (the subtraction releases), a CREATE TABLE (the
// admin_audit release — its upgrade carries no DROP) or an ALTER TABLE
// (the additive releases; the project-status column's window is
// ALTER-only).
func isMandatoryBlock(upper string) bool {
	return strings.Contains(upper, "DROP") || strings.Contains(upper, "CREATE TABLE") ||
		strings.Contains(upper, "ALTER TABLE")
}

// publicBaseSQL is the newest deploy/sql version a database written by the
// earlier public v0.1.x line already carries (that line shipped the same
// statements under another directory name), and publicMissingSQL the older
// ones it lacks: docs/upgrade.md starts at the first public release,
// and quotes only what a v0.1.x database needs on that move.
const publicBaseSQL = sqlVer2208

var publicMissingSQL = []string{sqlVer2207}

// docSQLVers answers the versions docs/upgrade.md quotes, in order: the
// ones a v0.1.x database lacks, then every version after publicBaseSQL
// (each later one appended with its own section).
func docSQLVers() []string {
	out := append([]string{}, publicMissingSQL...)
	for i, v := range sqlVers {
		if v == publicBaseSQL {
			return append(out, sqlVers[i+1:]...)
		}
	}
	return out
}

// docSQLOrderedUpTo is the last version docs/upgrade.md quotes in version
// order. The later ones arrive as fragments that assemble by work item, and
// one release may carry several, so their blocks keep no version order.
const docSQLOrderedUpTo = sqlVer031

// TestDocsQuoteTheWindowSQL: for every version docSQLVers names, one
// upgrade block of docs/upgrade.md (as a release assembles it) is equal to
// deploy/sql/<ver>/upgrade.sql modulo comments/whitespace — the file is the
// source of truth, the doc must not drift from it. The blocks up to
// docSQLOrderedUpTo stand in version order; a later version's block is
// matched by its content, before and after the fragments are assembled.
func TestDocsQuoteTheWindowSQL(t *testing.T) {
	norm := func(s string) string { return strings.Join(upgradeStatements(s), "\n") }
	var mandatory []string
	for _, blk := range loadUpgradeDoc(t) {
		if isMandatoryBlock(strings.ToUpper(blk)) {
			mandatory = append(mandatory, norm(blk))
		}
	}
	vers := docSQLVers()
	if len(mandatory) != len(vers) {
		t.Fatalf("docs/upgrade.md carries %d mandatory upgrade blocks, want one per version %v", len(mandatory), vers)
	}
	ordered := slices.Index(vers, docSQLOrderedUpTo) + 1
	if ordered == 0 {
		t.Fatalf("docSQLOrderedUpTo %s is no version docs/upgrade.md quotes (%v)", docSQLOrderedUpTo, vers)
	}
	for i, v := range vers {
		want := norm(loadSQLFileOf(t, v, "upgrade.sql"))
		if i < ordered {
			if mandatory[i] != want {
				t.Fatalf("docs/upgrade.md's upgrade block %d differs from deploy/sql/%s/upgrade.sql", i+1, v)
			}
			continue
		}
		if !slices.Contains(mandatory[ordered:], want) {
			t.Fatalf("no upgrade block of docs/upgrade.md after %s quotes deploy/sql/%s/upgrade.sql", docSQLOrderedUpTo, v)
		}
	}
}

// upgradeRun builds a real old database, applies the window upgrade SQL
// (deploy/sql/<ver>/upgrade.sql), reopens it with the current Open and
// drives the live write paths.
func upgradeRun(t *testing.T, populate bool) {
	upSQL := loadSQLFile(t, "upgrade.sql")
	dataDir, raw := oldSchemaDB(t, populate)

	applySQLText(t, raw, upSQL)
	assertDeadGone(t, raw)
	applyLaterUpgrades(t, raw)

	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	// The current server on the upgraded file: user, project (the write
	// the old identifier_hash NOT NULL column broke), work item, claim,
	// patch, ready queue.
	env := newEnvAt(t, dataDir)
	id := mustCreateExecWI(t, env, "post-upgrade smoke ticket", nil, "")
	m := NewSessionManager(env.DB)
	if _, err := m.Claim(id, api.SessionClaimRequest{
		SessionID: strings.Repeat("7", 32), MachineID: "m1",
	}, env.UserID); err != nil {
		t.Fatalf("post-upgrade claim: %v", err)
	}
	wi, err := env.WIs.Get(id, GetOptions{})
	if err != nil || wi.Status != api.StatusRunning {
		t.Fatalf("post-upgrade claim left status %v (%v)", wi, err)
	}
	if _, err := env.WIs.ReadyQueue("alpha"); err != nil {
		t.Fatalf("post-upgrade ready queue: %v", err)
	}

	if populate {
		// The old rows read and write through the live columns.
		old := oldWIID(2)
		if _, err := env.WIs.Patch(old, map[string]json.RawMessage{"priority": json.RawMessage(`"high"`)}, env.UserID); err != nil {
			t.Fatalf("post-upgrade patch of an old row: %v", err)
		}
		if _, err := env.WIs.Cancel(oldWIID(0), env.UserID, api.CancelRequest{}); err != nil {
			t.Fatalf("post-upgrade cancel of an old row: %v", err)
		}
		if _, err := env.WIs.Create(CreateRequest{Project: "legacy", Goal: "new in old project", Reporter: env.UserID}); err != nil {
			t.Fatalf("post-upgrade create in an old project: %v", err)
		}
		if _, err := env.WIs.ReadyQueue("legacy"); err != nil {
			t.Fatalf("post-upgrade ready queue of an old project: %v", err)
		}
	}
}

func TestUpgradeOldEmptyDB(t *testing.T)     { upgradeRun(t, false) }
func TestUpgradeOldPopulatedDB(t *testing.T) { upgradeRun(t, true) }

// TestOpenRunsNoAutoMigration: `Open` on a real old-schema database
// leaves the dead shapes exactly as they are, and the current write
// path fails on it — the documented SQL is mandatory before the new
// server starts.
func TestOpenRunsNoAutoMigration(t *testing.T) {
	dataDir, raw := oldSchemaDB(t, true)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := Open(dataDir)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer db.Close()
	for _, table := range []string{"wi_ship_ledger", "core_meta"} {
		if !rawTableExists(t, db.DB, table) {
			t.Fatalf("Open migrated the old schema (%s is gone): no auto migration is the contract", table)
		}
	}
	if !rawColumnExists(t, db.DB, "projects", "identifier_hash") {
		t.Fatal("Open dropped projects.identifier_hash: no auto migration is the contract")
	}
	if _, err := NewAdminManager(db).CreateProject(CreateProjectRequest{Name: "alpha"}, "u-old"); err == nil {
		t.Fatal("CreateProject succeeded on an un-upgraded database; docs/upgrade.md says it fails until the SQL runs")
	}
}

// ---------------------------------------------------------------------------
// The owner-confirmed acceptance of the deploy.sh window (wi_xKcIlUlXhPSX):
// round-trip through the real SQL files and the probe's run-once semantics.
// ---------------------------------------------------------------------------

// probeValue executes probe.sql's FINAL statement and answers its scalar:
// 0 = already applied (skip), nonzero = apply — the deploy.sh contract.
func probeValue(t *testing.T, db *sql.DB) int {
	t.Helper()
	stmts := upgradeStatements(loadSQLFile(t, "probe.sql"))
	if len(stmts) == 0 {
		t.Fatal("probe.sql carries no statements")
	}
	var v int
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&v); err != nil {
		t.Fatalf("probe statement failed: %v\n%s", err, stmts[len(stmts)-1])
	}
	return v
}

// assertDeadShapesRestored asserts the rollback SQL put every dead table
// and column back (old-version code needs the full old shape).
func assertDeadShapesRestored(t *testing.T, db *sql.DB) {
	t.Helper()
	for _, table := range []string{"core_meta", "wi_ship_ledger"} {
		if !rawTableExists(t, db, table) {
			t.Errorf("rollback did not rebuild the dead table %s", table)
		}
	}
	for _, d := range []struct{ table, column string }{
		{"projects", "scenario"},
		{"projects", "identifier_hash"},
		{"work_items", "bundle_digest"},
		{"work_items", "workflow_budget_baseline"},
		{"work_items", "session_owner"},
	} {
		if !rawColumnExists(t, db, d.table, d.column) {
			t.Errorf("rollback did not re-add the dead column %s.%s", d.table, d.column)
		}
	}
}

// TestProbeRunOnceSemantics — the run-once guarantee of the window SQL:
// the structural probe answers "apply" on the old schema, "skip" after the
// upgrade; the upgrade SQL itself is NOT re-runnable (the second DROP
// COLUMN fails), so the probe is the guard; after the rollback SQL the
// probe answers "apply" again, and a retry upgrade works.
func TestProbeRunOnceSemantics(t *testing.T) {
	_, raw := oldSchemaDB(t, true)
	if v := probeValue(t, raw); v == 0 {
		t.Fatal("probe answers 0 (already applied) on a fresh old-schema db")
	}
	applySQLText(t, raw, loadSQLFile(t, "upgrade.sql"))
	if v := probeValue(t, raw); v != 0 {
		t.Fatalf("probe answers %d (apply) after the upgrade - a re-deploy would run the SQL twice", v)
	}
	// The upgrade SQL is deliberately not idempotent: re-running it must
	// FAIL (a DROP COLUMN of a missing column), proving the probe - not
	// the SQL - carries the run-once guarantee.
	failed := false
	for _, stmt := range upgradeStatements(loadSQLFile(t, "upgrade.sql")) {
		if _, err := raw.Exec(stmt); err != nil {
			failed = true
			break
		}
	}
	if !failed {
		t.Fatal("re-running the upgrade SQL must fail - the probe is the run-once guard")
	}
	applySQLText(t, raw, loadSQLFile(t, "rollback.sql"))
	if v := probeValue(t, raw); v == 0 {
		t.Fatal("probe answers 0 (already applied) after the rollback - a retry upgrade must be allowed")
	}
	applySQLText(t, raw, loadSQLFile(t, "upgrade.sql"))
	assertDeadGone(t, raw)
}

// TestUpgradeRollbackRoundTrip: a real
// preW149DDL-shape database with data -> upgrade SQL -> the CURRENT (new-version)
// code reads and writes, project creation included -> rollback SQL -> the
// OLD-version code's write shape works again (INSERTs naming every dead
// column, the rebuilt tables), with defaults on the rows the new version
// created meanwhile.
func TestUpgradeRollbackRoundTrip(t *testing.T) {
	dataDir, raw := oldSchemaDB(t, true)
	applySQLText(t, raw, loadSQLFile(t, "upgrade.sql"))
	assertDeadGone(t, raw)
	applyLaterUpgrades(t, raw)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	// ---- new-version code on the upgraded database -------------------
	env := newEnvAt(t, dataDir) // creates the user, a writer and project alpha
	id := mustCreateExecWI(t, env, "round-trip smoke ticket", nil, "")
	m := NewSessionManager(env.DB)
	if _, err := m.Claim(id, api.SessionClaimRequest{
		SessionID: strings.Repeat("3", 32), MachineID: "m1",
	}, env.UserID); err != nil {
		t.Fatalf("post-upgrade claim: %v", err)
	}
	if _, err := env.WIs.Patch(oldWIID(2), map[string]json.RawMessage{"priority": json.RawMessage(`"high"`)}, env.UserID); err != nil {
		t.Fatalf("post-upgrade patch of an old row: %v", err)
	}
	if _, err := env.WIs.ReadyQueue("legacy"); err != nil {
		t.Fatalf("post-upgrade ready queue of an old project: %v", err)
	}
	if err := env.DB.Close(); err != nil {
		t.Fatal(err)
	}

	// ---- rollback SQL: the old shape back ----------------------------
	db, err := sql.Open("sqlite", "file:"+filepath.Join(dataDir, "aihub.db"))
	if err != nil {
		t.Fatalf("reopen for rollback: %v", err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	// descending, like deploy.sh's auto-rollback
	for i := len(sqlVers) - 1; i >= 0; i-- {
		applySQLText(t, db, loadSQLFileOf(t, sqlVers[i], "rollback.sql"))
	}
	assertDeadShapesRestored(t, db)

	// the dropped-column data is gone by the upgrade (that is what a
	// drop is); after the rollback SQL EVERY row — old ones included —
	// carries the re-added defaults.
	var ih string
	var scen sql.NullString
	if err := db.QueryRow(`SELECT identifier_hash, scenario FROM projects WHERE id='p-old'`).Scan(&ih, &scen); err != nil {
		t.Fatal(err)
	}
	if ih != "" || scen.Valid {
		t.Fatalf("old project row after rollback: identifier_hash=%q (want the re-added default), scenario=%+v (want NULL)", ih, scen)
	}
	var fresh int
	if err := db.QueryRow(`SELECT COUNT(*) FROM projects WHERE identifier_hash=''`).Scan(&fresh); err != nil {
		t.Fatal(err)
	}
	if fresh < 1 {
		t.Fatal("no new-version project row carries the re-added identifier_hash default ''")
	}

	// ---- old-version code writes (the preW149DDL INSERT shapes) --------
	now := "2026-10-14T00:00:00Z"
	oldStmts := []string{
		// old code always wrote identifier_hash (NOT NULL, no default)
		`INSERT INTO projects(id,name,description,repos,visible,scenario,identifier_hash,created_at,updated_at)
			VALUES('p-rt','round-trip','','[]',1,NULL,'cafebabe','` + now + `','` + now + `')`,
		`INSERT INTO work_items(id,seq,project_id,goal,reporter,waiting_on,bundle_name,
			bundle_digest,workflow_budget_baseline,session_owner,created_at,updated_at)
			VALUES('wi_rt',1,'p-rt','old code writes the full old column set','u-old','owner','b',
			'` + strings.Repeat("d", 64) + `','{}','m-rt','` + now + `','` + now + `')`,
		// the ship bridge of the old version recorded into the rebuilt table
		`INSERT INTO wi_ship_ledger(work_item_id,repo,branch,branch_top_sha,pushed_at)
			VALUES('wi_rt','demo-src','polyforge/rt','` + strings.Repeat("e", 40) + `','` + now + `')`,
		`INSERT INTO core_meta(key,value) VALUES('rt','1')`,
	}
	for _, s := range oldStmts {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("old-version write failed after the rollback SQL: %v\n%s", err, s)
		}
	}
	// and the old-version reads (every re-added column scans):
	var bdl, wbb, so sql.NullString
	if err := db.QueryRow(`SELECT bundle_digest, workflow_budget_baseline, session_owner
		FROM work_items WHERE id='wi_rt'`).Scan(&bdl, &wbb, &so); err != nil {
		t.Fatalf("old-version read after the rollback: %v", err)
	}
	if !bdl.Valid || !wbb.Valid || !so.Valid || so.String != "m-rt" {
		t.Fatalf("old-version read got bundle_digest=%+v baseline=%+v session_owner=%+v", bdl, wbb, so)
	}
}
