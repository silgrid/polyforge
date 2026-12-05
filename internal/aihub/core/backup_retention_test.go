package core

// backup_retention_test.go — the database snapshot retention
// (polyforge#286 dev.30 AIHUBMAINT): after Backup's VACUUM INTO has
// written a new backups/aihub-<time>.db, the snapshots it names that way
// beyond the newest BackupKeep (default 3) are removed — the one just
// written always stays; every other file under backups/ is left alone,
// and a failed write removes nothing.

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// backupNames lists backups/ (files and directories), sorted.
func backupNames(t *testing.T, dataDir string) []string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(dataDir, "backups"))
	if err != nil {
		t.Fatalf("read backups: %v", err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	return names
}

// plantBackups creates the given entries under backups/: a name ending
// in "/" is a directory, any other an (empty) file.
func plantBackups(t *testing.T, dataDir string, names ...string) {
	t.Helper()
	dir := filepath.Join(dataDir, "backups")
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatal(err)
	}
	for _, n := range names {
		p := filepath.Join(dir, strings.TrimSuffix(n, "/"))
		var err error
		if strings.HasSuffix(n, "/") {
			err = os.Mkdir(p, 0o750)
		} else {
			err = os.WriteFile(p, []byte("planted\n"), 0o640)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
}

func sortedCopy(in ...string) []string {
	out := append([]string(nil), in...)
	sort.Strings(out)
	return out
}

// TestBackupKeepsTheNewestThreeAndNothingElseMoves: five snapshots in a
// row leave exactly the newest three of the aihub-<time>.db snapshots —
// the two older planted ones (a 10-22 pair, as on a long-running server)
// go once three newer exist — while every file the rule does not name
// (another name, another suffix, a directory) stays.
func TestBackupKeepsTheNewestThreeAndNothingElseMoves(t *testing.T) {
	dir := t.TempDir()
	db, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	m := NewAdminManager(db)

	old := []string{"aihub-2026-10-22T03_04_05.123Z.db", "aihub-2026-10-22T04_00_00Z.db"}
	foreign := []string{
		"notes.txt",
		"aihub-manual.db",                    // not a time
		"aihub-2026-10-22T05_00_00Z.db.gz",   // another suffix
		"other-2026-10-22T05_00_00Z.db",      // another prefix
		"aihub-2019-01-01T00_00_00Z.db/",     // a directory, not a snapshot file
		"aihub-2026-10-22T06_00_00Z.db-wal",  // not the snapshot itself
		"aihub-2026-10-22T06_00_00+08_00.db", // not the UTC name Backup writes
	}
	plantBackups(t, dir, append(append([]string{}, old...), foreign...)...)
	foreignNames := make([]string, len(foreign))
	for i, f := range foreign {
		foreignNames[i] = strings.TrimSuffix(f, "/")
	}

	var made []string
	for i := 0; i < 5; i++ {
		name, err := m.Backup(dir)
		if err != nil {
			t.Fatalf("backup %d: %v", i+1, err)
		}
		made = append(made, name)
		if i == 0 {
			// one new + the two old: three, nothing over the bound yet
			if got, want := backupNames(t, dir), sortedCopy(append(append([]string{name}, old...), foreignNames...)...); strings.Join(got, ",") != strings.Join(want, ",") {
				t.Fatalf("after the first snapshot backups/ = %v, want %v (three snapshots are within the bound)", got, want)
			}
		}
	}
	want := sortedCopy(append(append([]string{}, made[2:]...), foreignNames...)...)
	if got := backupNames(t, dir); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("after five snapshots backups/ = %v, want the newest three %v plus every other file", got, made[2:])
	}
}

// TestBackupFailedWriteRemovesNothing: a snapshot whose write fails
// leaves backups/ exactly as it was, however many snapshots it holds.
func TestBackupFailedWriteRemovesNothing(t *testing.T) {
	dir := t.TempDir()
	db, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	m := NewAdminManager(db)
	planted := []string{
		"aihub-2026-10-20T00_00_00Z.db", "aihub-2026-10-21T00_00_00Z.db",
		"aihub-2026-10-22T00_00_00Z.db", "aihub-2026-10-23T00_00_00Z.db",
		"aihub-2026-10-24T00_00_00Z.db",
	}
	plantBackups(t, dir, planted...)
	db.Close() // the VACUUM INTO cannot run: the write fails
	if name, err := m.Backup(dir); err == nil {
		t.Fatalf("backup on a closed database answered %q, want an error", name)
	}
	if got := backupNames(t, dir); strings.Join(got, ",") != strings.Join(sortedCopy(planted...), ",") {
		t.Fatalf("a failed snapshot changed backups/: %v, want %v", got, planted)
	}
}

// TestBackupKeepIsTheConfiguredCountAndTheNewSnapshotStays: BackupKeep
// sets the count; the snapshot just written always stays, even when a
// planted name carries a later time (a clock set back) — with a count of
// one it is the only snapshot left.
func TestBackupKeepIsTheConfiguredCountAndTheNewSnapshotStays(t *testing.T) {
	dir := t.TempDir()
	db, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	m := NewAdminManager(db)

	m.BackupKeep = 2
	plantBackups(t, dir, "aihub-2099-01-01T00_00_00Z.db", "aihub-2026-10-22T00_00_00Z.db")
	name, err := m.Backup(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := backupNames(t, dir), sortedCopy(name, "aihub-2099-01-01T00_00_00Z.db"); strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("keep 2: backups/ = %v, want %v (the new one and the newest other)", got, want)
	}

	m.BackupKeep = 1
	name, err = m.Backup(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got := backupNames(t, dir); strings.Join(got, ",") != name {
		t.Fatalf("keep 1: backups/ = %v, want only the snapshot just written %s", got, name)
	}
}
