package core

// carries: deploy/sql/*/upgrade.sql, internal/aihub/core/sqltxcontrol_test.go

// sqltxcontrol_test.go — owner 12-05 (polyforge#286 dev.30): no deploy/sql upgrade.sql carries its own transaction
// control. Both executors run a version's whole upgrade.sql inside ONE transaction they open themselves
// (MigrateVersion's BEGIN IMMEDIATE here, deploy.sh's python runner there) and check the probe and expected_deltas
// before they commit. A COMMIT (or BEGIN, END, ROLLBACK, SAVEPOINT, RELEASE) in the script would land part of it
// outside that transaction, so a failure after it no longer means "nothing applied, the version is absent".

import (
	"fmt"
	"io/fs"
	"strings"
	"testing"

	deploysql "github.com/silgrid/polyforge/deploy/sql"
)

// sqlToken is one word (upper-cased) or ";" of a script, outside comments, string literals and quoted identifiers.
type sqlToken struct {
	word string
	line int
}

// sqlTokens scans script into words and statement ends: "--" and "/* */" comments, '…' literals and "…", `…`,
// […] identifiers are skipped (their newlines still counted).
func sqlTokens(script string) []sqlToken {
	var out []sqlToken
	line := 1
	r := []rune(script)
	skipTo := func(i int, end string) int { // the index past end, counting newlines; len(r) when unterminated
		e := []rune(end)
		for ; i < len(r); i++ {
			if r[i] == '\n' {
				line++
			}
			if i+len(e) <= len(r) && string(r[i:i+len(e)]) == end {
				// a doubled quote inside a quoted run is the quote itself, not its end
				if len(e) == 1 && (end == "'" || end == "\"" || end == "`") && i+1 < len(r) && r[i+1] == e[0] {
					i++
					continue
				}
				return i + len(e)
			}
		}
		return len(r)
	}
	for i := 0; i < len(r); {
		c := r[i]
		switch {
		case c == '\n':
			line++
			i++
		case c == '-' && i+1 < len(r) && r[i+1] == '-':
			for i < len(r) && r[i] != '\n' {
				i++
			}
		case c == '/' && i+1 < len(r) && r[i+1] == '*':
			i = skipTo(i+2, "*/")
		case c == '\'' || c == '"' || c == '`':
			i = skipTo(i+1, string(c))
		case c == '[':
			i = skipTo(i+1, "]")
		case c == ';':
			out = append(out, sqlToken{";", line})
			i++
		case c == '_' || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'):
			j := i
			for j < len(r) && (r[j] == '_' || r[j] == '$' || (r[j] >= 'A' && r[j] <= 'Z') || (r[j] >= 'a' && r[j] <= 'z') || (r[j] >= '0' && r[j] <= '9')) {
				j++
			}
			out = append(out, sqlToken{strings.ToUpper(string(r[i:j])), line})
			i = j
		default:
			i++
		}
	}
	return out
}

// sqlTxControl answers, as "line N: <word> …", each statement of script that is SQLite transaction control: one whose
// first word is BEGIN, COMMIT, END, ROLLBACK, SAVEPOINT or RELEASE. A CREATE TRIGGER statement runs to its body's END
// (CASE … END nested), so the body's BEGIN, END and statements are not read as the script's own; RAISE(ROLLBACK, …)
// and ON CONFLICT ROLLBACK sit inside a statement and are not statements.
func sqlTxControl(script string) []string {
	var found []string
	var stmt []sqlToken
	trigger, body, cases := false, false, 0
	flush := func() {
		if len(stmt) > 0 {
			switch w := stmt[0].word; w {
			case "BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE":
				found = append(found, fmt.Sprintf("line %d: %s", stmt[0].line, w))
			}
		}
		stmt, trigger, body, cases = nil, false, false, 0
	}
	for _, tk := range sqlTokens(script) {
		if tk.word == ";" && !body {
			flush()
			continue
		}
		stmt = append(stmt, tk)
		if len(stmt) > 1 && stmt[0].word == "CREATE" && tk.word == "TRIGGER" {
			trigger = true
		}
		if !trigger {
			continue
		}
		switch tk.word {
		case "BEGIN":
			body = true
		case "CASE":
			if body {
				cases++
			}
		case "END":
			if cases > 0 {
				cases--
			} else {
				body = false
			}
		}
	}
	flush()
	return found
}

// TestUpgradeSQLCarriesNoTransactionControl: every embedded deploy/sql/<version>/upgrade.sql leaves the transaction
// to its executor.
func TestUpgradeSQLCarriesNoTransactionControl(t *testing.T) {
	names, err := fs.Glob(deploysql.FS, "v*/upgrade.sql")
	if err != nil || len(names) == 0 {
		t.Fatalf("no deploy/sql/*/upgrade.sql embedded (%v)", err)
	}
	for _, name := range names {
		b, err := fs.ReadFile(deploysql.FS, name)
		if err != nil {
			t.Fatalf("deploy/sql/%s: %v", name, err)
		}
		for _, f := range sqlTxControl(string(b)) {
			t.Errorf("deploy/sql/%s %s: a transaction control statement — the executors (MigrateVersion, deploy.sh) run the whole script in ONE transaction of their own and check its probe and expected_deltas before they commit; a statement that commits or opens a transaction makes a later failure leave part of the version applied", name, f)
		}
	}
	t.Logf("%d upgrade.sql scripts checked", len(names))
}

// TestSQLTxControlReader pins what the reader counts as a transaction statement and what it does not.
func TestSQLTxControlReader(t *testing.T) {
	for _, c := range []struct {
		name, script string
		want         []string
	}{
		{"commit", "CREATE TABLE a (x);\nCOMMIT;\n", []string{"line 2: COMMIT"}},
		{"lower-case begin transaction", "  begin transaction;\nINSERT INTO a VALUES (1);\nend transaction;", []string{"line 1: BEGIN", "line 3: END"}},
		{"begin immediate, rollback to, savepoint, release", "BEGIN IMMEDIATE;\nSAVEPOINT s;\nROLLBACK TO s;\nRELEASE s;\nCommit", []string{"line 1: BEGIN", "line 2: SAVEPOINT", "line 3: ROLLBACK", "line 4: RELEASE", "line 5: COMMIT"}},
		{"after a multi-line comment", "/* one\n two */ ROLLBACK;", []string{"line 2: ROLLBACK"}},
		{"comments", "-- COMMIT;\n/* BEGIN; ROLLBACK; */\nSELECT 1; -- END\n", nil},
		{"literals and quoted identifiers", "INSERT INTO a VALUES ('x; COMMIT;', 'it''s; BEGIN');\nSELECT \"commit\", `end`, [rollback] FROM a;", nil},
		{"words inside a statement", "SELECT CASE WHEN x THEN 1 ELSE 0 END FROM a;\nINSERT OR ROLLBACK INTO a VALUES (1);\nCREATE TABLE b (y UNIQUE ON CONFLICT ROLLBACK);\nUPDATE a SET begin_at = 1, committed = 2;", nil},
		{"a trigger body", "CREATE TRIGGER t AFTER INSERT ON a BEGIN\n  UPDATE b SET y = CASE WHEN new.x THEN 1 END;\n  SELECT RAISE(ROLLBACK, 'no');\nEND;\nCOMMIT;", []string{"line 5: COMMIT"}},
		{"none", "ALTER TABLE a ADD COLUMN z TEXT;\nCREATE INDEX i ON a (z);\n", nil},
	} {
		if got := sqlTxControl(c.script); fmt.Sprint(got) != fmt.Sprint(c.want) {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
}
