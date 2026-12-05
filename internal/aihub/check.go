package aihub

// check.go — polyforge#286 dev.31 (the host's built-in AIHub): `pf aihub
// check --data-dir D`, SQLite's PRAGMA quick_check of a stopped store. The
// built-in hub's launcher runs it before it migrates or serves a store whose
// last server did not stop cleanly (a kill -9, a crash, a power loss): a
// damaged store is held stopped (aihub-integrity-failed) instead of being
// migrated or served. The database opens read-write so a WAL a killed
// server left is recovered first, as the server's own open would; the
// check itself changes no row.
//
// Exit codes: 0 the store answered ok; 4 damaged (stderr names
// aihub-integrity-failed and SQLite's first lines); 1 anything else (no
// store, the lock held, a step or task environment); 2 usage.
//
// Reach: a host-boot process only, like init, migrate, snapshot and restore:
// it refuses a step or task environment (PF_WI_ID / PF_TASK_ID), holds the
// server's single-active lock (service.lock) for its whole run — so it never
// runs beside a live server — opens no network listener and reads no
// credential.

import (
	"database/sql"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"modernc.org/sqlite"
)

// checkExitCorrupt is `pf aihub check`'s answer for a damaged store.
const checkExitCorrupt = 4

// checkReportLines bounds how many of quick_check's lines stderr carries.
const checkReportLines = 5

// defineCheckFlags registers `pf aihub check`'s flags.
func defineCheckFlags(fset *flag.FlagSet) (dataDir *string) {
	return fset.String("data-dir", "/var/lib/polyforge/aihub", "AIHub data directory")
}

// checkMain executes `pf aihub check --data-dir D`.
func checkMain(argv []string, stdout, stderr io.Writer) int {
	fset := flag.NewFlagSet("pf aihub check", flag.ContinueOnError)
	fset.SetOutput(stderr)
	dataDir := defineCheckFlags(fset)
	if err := fset.Parse(argv); err != nil {
		return 2
	}
	if fset.NArg() > 0 {
		fmt.Fprintf(stderr, "pf aihub check: unexpected arguments %v\n", fset.Args())
		return 2
	}
	if err := refuseStepEnv("aihub check"); err != nil {
		fmt.Fprintf(stderr, "pf %v\n", err)
		return 1
	}
	db := filepath.Join(*dataDir, dbFile)
	if _, err := os.Lstat(db); errors.Is(err, fs.ErrNotExist) {
		fmt.Fprintf(stderr, "pf aihub check: no store at %s (no %s) — nothing to check\n", *dataDir, dbFile)
		return 1
	} else if err != nil {
		fmt.Fprintf(stderr, "pf aihub check: %v\n", err)
		return 1
	}
	release, err := lockDataDir(*dataDir)
	if err != nil {
		fmt.Fprintf(stderr, "pf aihub check: %v\n", err)
		return 1
	}
	defer release()
	lines, err := quickCheck(db)
	if err != nil {
		if damaged(err) {
			fmt.Fprintf(stderr, "pf aihub check: aihub-integrity-failed: quick_check of %s: %v\n", db, err)
			return checkExitCorrupt
		}
		fmt.Fprintf(stderr, "pf aihub check: %s: %v\n", db, err)
		return 1
	}
	if len(lines) == 1 && lines[0] == "ok" {
		fmt.Fprintf(stdout, "aihub check: %s ok (quick_check)\n", db)
		return 0
	}
	if len(lines) > checkReportLines {
		lines = append(lines[:checkReportLines], fmt.Sprintf("… %d more", len(lines)-checkReportLines))
	}
	fmt.Fprintf(stderr, "pf aihub check: aihub-integrity-failed: quick_check of %s answered: %s\n", db, strings.Join(lines, "; "))
	return checkExitCorrupt
}

// quickCheck runs PRAGMA quick_check on the database at path and answers its
// lines.
func quickCheck(path string) ([]string, error) {
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=busy_timeout(30000)")
	if err != nil {
		return nil, err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	rows, err := db.Query(`PRAGMA quick_check`)
	if err != nil {
		return nil, err
	}
	var lines []string
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			rows.Close()
			return nil, err
		}
		lines = append(lines, line)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return lines, db.Close()
}

// damaged answers whether err is SQLite's own verdict on the file: corrupt
// (SQLITE_CORRUPT) or not a database (SQLITE_NOTADB).
func damaged(err error) bool {
	var se *sqlite.Error
	if !errors.As(err, &se) {
		return false
	}
	switch se.Code() & 0xff {
	case 11, 26: // SQLITE_CORRUPT, SQLITE_NOTADB
		return true
	}
	return false
}
