package core

// The Go executor of one deploy/sql/<version>/ directory. It must keep the
// semantics of .polyforge/deploy.sh's runner:
//   - foreign_keys OFF, which a table rebuild's DROP needs, and no Core DDL;
//   - probe.sql's last statement answers one integer: 0 = applied, positive =
//     apply, anything else refuses;
//   - upgrade.sql is ONE transaction (BEGIN IMMEDIATE), inside which the probe
//     must then answer 0 and each table's row count must have changed by
//     exactly its expected_deltas entry, else nothing commits.

import (
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

type SQLVersion struct {
	// Name is the version (vX.Y.Z).
	Name    string
	Probe   string
	Upgrade string
	// ExpectedDeltas is "" when the version declares none.
	ExpectedDeltas string
}

func LoadSQLVersion(fsys fs.FS, name string) (SQLVersion, error) {
	v := SQLVersion{Name: name}
	for _, f := range []struct {
		file string
		dst  *string
		opt  bool
	}{{"probe.sql", &v.Probe, false}, {"upgrade.sql", &v.Upgrade, false}, {"expected_deltas", &v.ExpectedDeltas, true}} {
		raw, err := fs.ReadFile(fsys, name+"/"+f.file)
		if err != nil {
			if f.opt && errors.Is(err, fs.ErrNotExist) {
				continue
			}
			return v, fmt.Errorf("deploy/sql/%s/%s: %w", name, f.file, err)
		}
		*f.dst = string(raw)
	}
	return v, nil
}

// expectedDeltaRe must stay deploy.sh's expected_deltas_sum grammar.
var expectedDeltaRe = regexp.MustCompile(`^([A-Za-z_][A-Za-z0-9_]*)[ \t]*:[ \t]*([+-]?[0-9]+)$`)

// ParseExpectedDeltas ignores blank lines and # comments and sums a table named
// twice.
func ParseExpectedDeltas(text string) (map[string]int64, error) {
	out := map[string]int64{}
	for i, raw := range strings.Split(text, "\n") {
		line := raw
		if j := strings.IndexByte(line, '#'); j >= 0 {
			line = line[:j]
		}
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		m := expectedDeltaRe.FindStringSubmatch(line)
		if m == nil {
			return nil, fmt.Errorf("expected_deltas line %d is malformed (one 'table: signed-delta' per line): %s", i+1, raw)
		}
		d, err := strconv.ParseInt(m[2], 10, 64)
		if err != nil {
			return nil, fmt.Errorf("expected_deltas line %d: %v", i+1, err)
		}
		out[m[1]] += d
	}
	return out, nil
}

// OpenMigration opens an existing store as the deploy runner does: a migration
// never creates one.
func OpenMigration(dataDir string) (*sql.DB, error) {
	path := filepath.Join(dataDir, "aihub.db")
	if _, err := os.Stat(path); err != nil {
		return nil, fmt.Errorf("core: migration: %w", err)
	}
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=foreign_keys(0)&_pragma=busy_timeout(30000)&_pragma=synchronous(FULL)&_txlock=immediate")
	if err != nil {
		return nil, fmt.Errorf("core: migration: open: %w", err)
	}
	db.SetMaxOpenConns(1)
	return db, nil
}

type sqlQueryer interface {
	QueryRow(query string, args ...any) *sql.Row
}

// ProbeSQLVersion errs on any answer but a non-negative integer, as deploy.sh
// refuses it.
func ProbeSQLVersion(q sqlQueryer, v SQLVersion) (int64, error) {
	var val any
	if err := q.QueryRow(v.Probe).Scan(&val); err != nil {
		return 0, fmt.Errorf("probe of %s: %w", v.Name, err)
	}
	n, ok := val.(int64)
	if !ok || n < 0 {
		return 0, fmt.Errorf("probe of %s answered %v — refusing (0 = applied, a positive count = apply)", v.Name, val)
	}
	return n, nil
}

// What a failed MigrateVersion proved (errors.Is). ErrVersionAbsent: the
// transaction rolled back, the store does not carry the version.
// ErrCommitUnknown: SQLite does not promise that a failed COMMIT left nothing
// durable, and a script that commits itself makes it err with its change in
// place, so only a later probe can tell. An error wrapping neither came before
// the probe answered: nothing touched the store.
var (
	ErrVersionAbsent = errors.New("the version is absent from the store")
	ErrCommitUnknown = errors.New("the commit's outcome is unknown")
)

// outcomeError's text is the cause's alone.
type outcomeError struct {
	cause, outcome error
}

func (e *outcomeError) Error() string   { return e.cause.Error() }
func (e *outcomeError) Unwrap() []error { return []error{e.cause, e.outcome} }

// MigrateVersion answers whether upgrade.sql ran (false: the version is
// present). An error commits nothing unless it wraps ErrCommitUnknown.
func MigrateVersion(dataDir string, v SQLVersion) (applied bool, err error) {
	deltas, err := ParseExpectedDeltas(v.ExpectedDeltas)
	if err != nil {
		return false, fmt.Errorf("%s: %w", v.Name, err)
	}
	db, err := OpenMigration(dataDir)
	if err != nil {
		return false, err
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		return false, fmt.Errorf("%s: begin: %w", v.Name, err)
	}
	defer tx.Rollback()
	n, err := ProbeSQLVersion(tx, v)
	if err != nil {
		return false, err
	}
	if n == 0 {
		return false, nil
	}
	// The probe found the version absent: a failure from here to the commit
	// rolls back and leaves it absent.
	defer func() {
		if err != nil && !errors.Is(err, ErrCommitUnknown) {
			err = &outcomeError{cause: err, outcome: ErrVersionAbsent}
		}
	}()
	before, err := tableCounts(tx, deltas)
	if err != nil {
		return false, fmt.Errorf("%s: expected_deltas before upgrade.sql: %w", v.Name, err)
	}
	if _, err := tx.Exec(v.Upgrade); err != nil {
		return false, fmt.Errorf("%s: upgrade.sql failed (its transaction rolled back, nothing of it applied): %w", v.Name, err)
	}
	if n, err := ProbeSQLVersion(tx, v); err != nil {
		return false, err
	} else if n != 0 {
		return false, fmt.Errorf("%s: the probe answers %d after upgrade.sql, not 0 — refusing (rolled back, nothing applied)", v.Name, n)
	}
	after, err := tableCounts(tx, deltas)
	if err != nil {
		return false, fmt.Errorf("%s: expected_deltas after upgrade.sql: %w", v.Name, err)
	}
	for table, want := range deltas {
		if got := after[table] - before[table]; got != want {
			return false, fmt.Errorf("%s: table %s changed by %d rows, expected_deltas declares %d — refusing (rolled back, nothing applied)", v.Name, table, got, want)
		}
	}
	if err := tx.Commit(); err != nil {
		return false, &outcomeError{cause: fmt.Errorf("%s: commit: %w", v.Name, err), outcome: ErrCommitUnknown}
	}
	return true, nil
}

// tableCounts errs on a declared table that does not exist, as deploy.sh does.
func tableCounts(q sqlQueryer, deltas map[string]int64) (map[string]int64, error) {
	out := map[string]int64{}
	for table := range deltas {
		var exists int
		if err := q.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1`, table).Scan(&exists); err != nil {
			return nil, err
		}
		if exists == 0 {
			return nil, fmt.Errorf("declared table %s does not exist", table)
		}
		var n int64
		// expectedDeltaRe allows only identifier characters in the name.
		if err := q.QueryRow(`SELECT COUNT(*) FROM "` + table + `"`).Scan(&n); err != nil {
			return nil, err
		}
		out[table] = n
	}
	return out, nil
}
