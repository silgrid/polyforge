package core

// carries: deploy/sql/<sqlVer032>/upgrade.sql, deploy/sql/<sqlVer032>/probe.sql, deploy/sql/<sqlVer032>/rollback.sql, internal/aihub/core/store.go, internal/common/api/contentfacts.go

// upgrade_v032_test.go — the work-item
// main states window SQL (deploy/sql, sqlVer032) on a populated
// pre-window-shaped database: every old status,
// the unconfirmed-analysis split checked against v032Unconfirmed on a
// corpus of section shapes, the parked seal's move, the source column,
// the new dependency kinds, updated_at untouched, both executors, the
// rollback back to the exact rows and a second upgrade to the same ones.

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

// v032MarkerCorpus is the unconfirmed-marker split's corpus: section
// headings, marker spellings and placements the SQL must judge as
// v032Unconfirmed does.
var v032MarkerCorpus = []string{
	"## 分析\n<!-- pf:auto-analysis t1 unconfirmed -->\ntext",
	"## 分析\n\n<!-- pf:auto-analysis t1 unconfirmed -->",
	"## Analysis\n<!-- pf:auto-analysis tk unconfirmed -->",
	"## analysis notes\n  <!--pf:auto-analysis   tok\tunconfirmed-->  tail",
	"## ANALYſIS\n<!-- pf:auto-analysis t unconfirmed -->",
	"##\t分析（第二轮）\n<!-- pf:auto-analysis t unconfirmed -->",
	"# Title\n\n## 验收\n- a\n\n## 分析\nbody\n<!-- pf:auto-analysis t9 unconfirmed -->\n## 历次分析\nold",
	"## 分析\nbody\n## next\n<!-- pf:auto-analysis t1 unconfirmed -->",
	"## 分析\nbody\n# Top\n<!-- pf:auto-analysis t1 unconfirmed -->",
	"## Analysisx\n<!-- pf:auto-analysis t1 unconfirmed -->",
	"##分析\n<!-- pf:auto-analysis t1 unconfirmed -->",
	"## 分析\n<!-- pf:auto-analysis a b unconfirmed -->",
	"## 分析\n<!-- pf:auto-analysis unconfirmed -->",
	"## 分析\n<!-- pf:auto-analysis t1 confirmed -->",
	"## 分析\n<!-- pf:auto-analysis t1 unconfirmed --",
	"## 分析\n<!-- pf:auto-analysis t1 UNCONFIRMED -->",
	"## 分析\nquote: <!-- pf:auto-analysis t1 unconfirmed -->",
	"<!-- pf:auto-analysis t1 unconfirmed -->\n## 分析\nbody",
	"## 分析\n <!-- pf:auto-analysis t1 unconfirmed --> ",
	"## 分析\r\n<!-- pf:auto-analysis t1 unconfirmed -->\r\n",
	"## 分析\n<!-- pf:auto-analysis t1 unconfirmed-->x",
	"## 分析\n### sub\n<!-- pf:auto-analysis t1 unconfirmed -->",
	"## 分析 one\nx\n## 分析 two\n<!-- pf:auto-analysis t1 unconfirmed -->",
	"no section at all <!-- pf:auto-analysis t1 unconfirmed -->",
	"",
}

// v032Fixture answers a populated pre-window-shaped database: the old
// old rows (queued, bound) plus one row of every old status, the
// marker corpus as queued rows (bound and unbound), dependencies of the
// three old kinds and a parked seal.
func v032Fixture(t *testing.T) (string, *sql.DB) {
	t.Helper()
	dataDir, raw := oldSchemaDB(t, true)
	for _, v := range sqlVers {
		if v == sqlVer032 {
			break
		}
		applySQLText(t, raw, loadSQLFileOf(t, v, "upgrade.sql"))
	}
	seq := 100
	add := func(id, status string, bundle any, content any, attrs, waiting string) {
		t.Helper()
		seq++
		var w any
		if waiting != "" {
			w = waiting
		}
		if _, err := raw.Exec(`INSERT INTO work_items(id,seq,project_id,goal,content,status,reporter,bundle_name,attrs,waiting_on,created_at,updated_at)
			VALUES(?1,?2,'p-old',?3,?4,?5,'u-old',?6,?7,?8,'2026-12-01T00:00:00Z',?9)`,
			id, seq, "row "+id, content, status, bundle, attrs, w, fmt.Sprintf("2026-12-02T00:00:%02dZ", seq%60)); err != nil {
			t.Fatalf("fixture %s: %v", id, err)
		}
	}
	add("wi_v32_blocked", "blocked", "develop", nil, `{"blocked_seal":{"head":"abc","machine":"m1"},"keep":1}`, "owner")
	add("wi_v32_wrapped", "wrapped", "develop", nil, `{}`, "")
	add("wi_v32_running", "running", "develop", nil, `{}`, "")
	add("wi_v32_paused", "paused", "develop", nil, `{}`, "")
	add("wi_v32_failed", "failed", "develop", nil, `{}`, "")
	add("wi_v32_canceled", "canceled", nil, nil, `{}`, "")
	add("wi_v32_unbound", "queued", nil, "plain", `{}`, "")
	add("wi_v32_emptybundle", "queued", "", nil, `{}`, "")
	add("wi_v32_depwait", "queued", "develop", nil, `{}`, "dependency:x#1")
	add("wi_v32_ownerwait", "queued", "develop", "## 分析\n<!-- pf:auto-analysis t unconfirmed -->", `{}`, "owner")
	for i, c := range v032MarkerCorpus {
		add(fmt.Sprintf("wi_v32_mb%02d", i), "queued", "develop", c, `{}`, "")
		add(fmt.Sprintf("wi_v32_mu%02d", i), "queued", nil, c, `{}`, "")
	}
	for _, d := range [][3]string{
		{"wi_v32_wrapped", "wi_v32_unbound", "blocks"},
		{"wi_v32_failed", "wi_v32_unbound", "supersedes"},
		{"wi_v32_running", "wi_v32_paused", "related"},
	} {
		if _, err := raw.Exec(`INSERT INTO wi_dependencies(blocking_wi_id,blocked_wi_id,kind,created_at)
			VALUES(?1,?2,?3,'2026-12-01T00:00:00Z')`, d[0], d[1], d[2]); err != nil {
			t.Fatalf("fixture dependency %v: %v", d, err)
		}
	}
	return dataDir, raw
}

// v032Probe answers probe.sql's final statement.
func v032Probe(t *testing.T, db *sql.DB) int {
	t.Helper()
	stmts := upgradeStatements(loadSQLFileOf(t, sqlVer032, "probe.sql"))
	var v int
	if err := db.QueryRow(stmts[len(stmts)-1]).Scan(&v); err != nil {
		t.Fatalf("probe: %v", err)
	}
	return v
}

// v032Row is one work item row, every column but source as text.
type v032Row map[string]any

// v032Rows answers every work item row by id.
func v032Rows(t *testing.T, db *sql.DB) map[string]v032Row {
	t.Helper()
	rows, err := db.Query(`SELECT * FROM work_items`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	cols, _ := rows.Columns()
	out := map[string]v032Row{}
	for rows.Next() {
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			t.Fatal(err)
		}
		r := v032Row{}
		for i, c := range cols {
			if b, ok := vals[i].([]byte); ok {
				vals[i] = string(b)
			}
			r[c] = vals[i]
		}
		out[r["id"].(string)] = r
	}
	return out
}

// v032Deps answers every dependency row as "blocking|blocked|kind".
func v032Deps(t *testing.T, db *sql.DB) []string {
	t.Helper()
	rows, err := db.Query(`SELECT blocking_wi_id || '|' || blocked_wi_id || '|' || kind FROM wi_dependencies ORDER BY 1`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	return out
}

func v032Attrs(t *testing.T, raw any) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(raw.(string)), &m); err != nil {
		t.Fatalf("attrs %v: %v", raw, err)
	}
	return m
}

var (
	v032AnalysisHeading = regexp.MustCompile(`(?i)^##\s+(?:analysis\b|分析)`)
	v032Marker          = regexp.MustCompile(`^<!--\s*pf:auto-analysis\s+\S+\s+unconfirmed\s*-->`)
)

// v032Unconfirmed is the rule the shipped SQL was written to: content's
// first analysis section carries an unconfirmed marker line.
func v032Unconfirmed(content string) bool {
	inAnalysis := false
	for _, line := range strings.Split(content, "\n") {
		text := strings.TrimSpace(line)
		switch {
		case !inAnalysis:
			inAnalysis = v032AnalysisHeading.MatchString(text)
		case strings.HasPrefix(text, "# ") || strings.HasPrefix(text, "## "):
			return false
		case v032Marker.MatchString(text):
			return true
		}
	}
	return false
}

// v032Want answers the status and waiting_on the upgrade gives an old row.
func v032Want(r v032Row) (string, any) {
	status, _ := r["status"].(string)
	content, _ := r["content"].(string)
	bundle, _ := r["bundle_name"].(string)
	switch status {
	case "queued":
		if v032Unconfirmed(content) {
			if r["waiting_on"] == nil {
				return "needs_owner", "owner"
			}
			return "needs_owner", r["waiting_on"]
		}
		if bundle != "" {
			return "ready", r["waiting_on"]
		}
		return "draft", r["waiting_on"]
	case "blocked":
		return "parked", r["waiting_on"]
	case "wrapped":
		return "done", r["waiting_on"]
	}
	return status, r["waiting_on"]
}

// v032CheckUpgraded asserts the upgraded rows against the old ones.
func v032CheckUpgraded(t *testing.T, db *sql.DB, before map[string]v032Row, beforeDeps []string) {
	t.Helper()
	after := v032Rows(t, db)
	if len(after) != len(before) {
		t.Fatalf("%d rows after the upgrade, %d before", len(after), len(before))
	}
	marked := 0
	for id, old := range before {
		got := after[id]
		status, waiting := v032Want(old)
		if got["status"] != status || !reflect.DeepEqual(got["waiting_on"], waiting) {
			t.Errorf("%s (content %q): status %v waiting_on %v, want %s %v", id, old["content"], got["status"], got["waiting_on"], status, waiting)
		}
		if status == "needs_owner" {
			marked++
		}
		if got["source"] != "human" {
			t.Errorf("%s: source %v, want human", id, got["source"])
		}
		for c, v := range old {
			if c == "status" || c == "waiting_on" || c == "attrs" {
				continue
			}
			if !reflect.DeepEqual(got[c], v) {
				t.Errorf("%s.%s changed: %v -> %v", id, c, v, got[c])
			}
		}
		oa, ga := v032Attrs(t, old["attrs"]), v032Attrs(t, got["attrs"])
		if seal, ok := oa["blocked_seal"]; ok {
			oa["parked_seal"] = seal
			delete(oa, "blocked_seal")
		}
		if !reflect.DeepEqual(oa, ga) {
			t.Errorf("%s attrs %v, want %v", id, ga, oa)
		}
	}
	if marked < 10 {
		t.Fatalf("only %d rows judged unconfirmed: the corpus no longer exercises the split", marked)
	}
	if got := v032Deps(t, db); !reflect.DeepEqual(got, beforeDeps) {
		t.Fatalf("dependencies %v, want %v", got, beforeDeps)
	}
	if v032Probe(t, db) != 0 {
		t.Fatal("probe after the upgrade is not 0")
	}
	if _, err := db.Exec(`UPDATE work_items SET status='queued' WHERE id='wi_v32_unbound'`); err == nil {
		t.Fatal("an old status word is still accepted after the upgrade")
	}
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN
		('idx_wi_status','idx_wi_assignee','idx_wi_waiting_on','idx_wi_parent','idx_wi_milestone','idx_dep_blocked')`).Scan(&n); err != nil || n != 6 {
		t.Fatalf("%d of the six indexes after the upgrade (%v)", n, err)
	}
}

func TestV032UpgradeRollbackRoundTrip(t *testing.T) {
	_, raw := v032Fixture(t)
	before, beforeDeps := v032Rows(t, raw), v032Deps(t, raw)
	if v032Probe(t, raw) == 0 {
		t.Fatal("probe on the v0.3.1 store answers applied")
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer032, "upgrade.sql"))
	v032CheckUpgraded(t, raw, before, beforeDeps)
	upgraded := v032Rows(t, raw)

	// a new-kind edge, then the rollback: the exact old rows back, the
	// new-kind edge gone
	if _, err := raw.Exec(`INSERT INTO wi_dependencies(blocking_wi_id,blocked_wi_id,kind,created_at)
		VALUES('wi_v32_wrapped','wi_v32_failed','fixes','2026-12-03T00:00:00Z')`); err != nil {
		t.Fatalf("a fixes edge after the upgrade: %v", err)
	}
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer032, "rollback.sql"))
	back := v032Rows(t, raw)
	for id, old := range before {
		got := back[id]
		for c, v := range old {
			if c == "attrs" {
				if !reflect.DeepEqual(v032Attrs(t, v), v032Attrs(t, got[c])) {
					t.Errorf("%s attrs after the rollback %v, want %v", id, got[c], v)
				}
				continue
			}
			if c == "waiting_on" && id == "wi_v32_ownerwait" {
				// the documented loss: a needs_owner row's owner wait is
				// cleared, as the upgrade cannot tell it from its own
				if got[c] != nil {
					t.Errorf("%s.waiting_on after the rollback %v, want cleared", id, got[c])
				}
				continue
			}
			if !reflect.DeepEqual(got[c], v) {
				t.Errorf("%s.%s after the rollback %v, want %v", id, c, got[c], v)
			}
		}
		if _, has := got["source"]; has {
			t.Fatalf("%s: the source column survived the rollback", id)
		}
	}
	if got := v032Deps(t, raw); !reflect.DeepEqual(got, beforeDeps) {
		t.Fatalf("dependencies after the rollback %v, want %v", got, beforeDeps)
	}
	if v032Probe(t, raw) == 0 {
		t.Fatal("probe after the rollback answers applied")
	}

	// the second upgrade gives the first one's rows
	applySQLText(t, raw, loadSQLFileOf(t, sqlVer032, "upgrade.sql"))
	if again := v032Rows(t, raw); !reflect.DeepEqual(again, upgraded) {
		t.Fatal("the second upgrade differs from the first")
	}
}

// The Go executor (pf aihub migrate's) applies the version as one
// transaction to the same result and skips it once applied.
func TestV032GoExecutor(t *testing.T) {
	dataDir, raw := v032Fixture(t)
	before, beforeDeps := v032Rows(t, raw), v032Deps(t, raw)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	v, err := LoadSQLVersion(os.DirFS(filepath.Join(repoRoot(t), "deploy", "sql")), sqlVer032)
	if err != nil {
		t.Fatal(err)
	}
	if applied, err := MigrateVersion(dataDir, v); err != nil || !applied {
		t.Fatalf("migrate: applied %v, %v", applied, err)
	}
	if applied, err := MigrateVersion(dataDir, v); err != nil || applied {
		t.Fatalf("a second migrate: applied %v, %v (want skipped)", applied, err)
	}
	db, err := OpenMigration(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	v032CheckUpgraded(t, db, before, beforeDeps)
}

// A rebuilt table that breaks a foreign key fails the whole transaction.
func TestV032ForeignKeyCheckFailsTheWindow(t *testing.T) {
	_, raw := v032Fixture(t)
	if _, err := raw.Exec(`INSERT INTO wi_dependencies(blocking_wi_id,blocked_wi_id,kind,created_at)
		VALUES('wi_gone','wi_v32_unbound','blocks','2026-12-01T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	tx, err := raw.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	_, err = tx.Exec(loadSQLFileOf(t, sqlVer032, "upgrade.sql"))
	if err == nil || !strings.Contains(err.Error(), "CHECK constraint failed") {
		t.Fatalf("an orphaned dependency must fail the upgrade: %v", err)
	}
}
