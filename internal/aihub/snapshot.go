package aihub

// snapshot.go — `pf aihub snapshot --data-dir D --out S` and
// `pf aihub restore --data-dir D --from S --aside Q`, the host runtime's
// safety net around a schema migration (snapshot → migrate → start →
// commit, or restore).
//
// snapshot: the database is copied by VACUUM INTO (a consistent copy that
// carries the WAL's committed frames), the copy passes integrity_check and
// its per-table row counts go into manifest.json; the bare repos' immutable
// git objects (loose objects, pack/idx/rev/bitmap/mtimes) and the files of
// the chat images are hard-linked, every other file is copied. Everything is written under S.partial,
// fsynced, and renamed to S — a snapshot directory that exists is whole.
//
// restore: the snapshot is checked (manifest, its schema set against the
// embedded one — a newer one refuses aihub-schema-newer before D is
// touched —, the copied database's sha256, integrity_check, the row
// counts), D.restore is built from it
// under D.restore.partial (S itself is kept, usable again), then D is
// renamed to Q (kept aside, never deleted) and D.restore to D. A crash
// at any point re-enters cleanly with the same command: a D.restore
// built before D moved aside is rebuilt; D gone and D.restore present
// finishes the last rename; a restore that completed answers so.
// The renames run under the swap lock (lockSwap, main.go) every opener
// takes while it finds or creates D, so no opener sees D gone between
// them; one that finds D gone with D.restore present (a restore killed
// between them) is refused aihub-restore-interrupted, never handed a
// new empty store at D (review G-3).
//
// Reach: both are host-boot processes only. They refuse a step or task
// environment (PF_WI_ID / PF_TASK_ID), hold the server's single-active
// lock (service.lock) for their whole run — so neither runs beside a live
// server — open no network listener and print no credential (a key file
// in the data dir is copied with its 0600 mode, never read).

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/silgrid/polyforge/internal/common/crashpoint"
	"github.com/silgrid/polyforge/internal/version"
)

const (
	// snapshotManifestFile is the snapshot's manifest, at its top level.
	snapshotManifestFile = "manifest.json"
	// snapshotFormat is the manifest's format number.
	snapshotFormat = 1
	// dbFile is the store's database file name.
	dbFile = "aihub.db"
	// restoreSuffix names restore's built store beside D: D.restore.
	restoreSuffix = ".restore"
)

// These files belong to the live database, not the VACUUM INTO copy.
var snapshotSkip = map[string]bool{
	"service.lock":      true,
	runningFile:         true,
	dbFile:              true,
	dbFile + "-wal":     true,
	dbFile + "-shm":     true,
	dbFile + "-journal": true,
}

// immutableGitObjectRe matches a bare repo's immutable object file under
// git/ (a slash path relative to the data dir): a loose object, or a
// pack's .pack/.idx/.rev/.bitmap/.mtimes. git never rewrites one in place
// (it writes a new file and renames, or unlinks), so a hard link is a
// true copy.
var immutableGitObjectRe = regexp.MustCompile(`^git/.+/objects/(?:[0-9a-f]{2}/[0-9a-f]{38,62}|pack/pack-[0-9a-f]{40,64}\.(?:pack|idx|rev|bitmap|mtimes))$`)

// chatImageRe matches the file of a chat image (core/messaging_images.go),
// which is written under another name, renamed into place and never
// rewritten: a hard link is a true copy of it too.
var chatImageRe = regexp.MustCompile(`^chat-images/img_[0-9A-Za-z]+$`)

// snapshotManifest is manifest.json.
type snapshotManifest struct {
	Format    int    `json:"format"`
	CreatedAt string `json:"created_at"`
	// PFVersion is the pf that took the snapshot.
	PFVersion string `json:"pf_version"`
	// Source is the data dir the snapshot was taken from.
	Source string `json:"source"`
	// Schema is the store's recorded schema set (schema.json), null when
	// the store had none.
	Schema []string `json:"schema"`
	DB     struct {
		Size      int64  `json:"size"`
		SHA256    string `json:"sha256"`
		Integrity string `json:"integrity"`
	} `json:"db"`
	// Tables is every table's row count in the copied database.
	Tables map[string]int64 `json:"tables"`
	Files  struct {
		Linked int `json:"linked"`
		Copied int `json:"copied"`
	} `json:"files"`
}

// defineSnapshotFlags registers `pf aihub snapshot`'s flags.
func defineSnapshotFlags(fset *flag.FlagSet) (dataDir, out *string) {
	dataDir = fset.String("data-dir", "/var/lib/polyforge/aihub", "AIHub data directory")
	out = fset.String("out", "", "the snapshot directory to create (required; must not exist)")
	return dataDir, out
}

// defineRestoreFlags registers `pf aihub restore`'s flags.
func defineRestoreFlags(fset *flag.FlagSet) (dataDir, from, aside *string) {
	dataDir = fset.String("data-dir", "/var/lib/polyforge/aihub", "AIHub data directory")
	from = fset.String("from", "", "the snapshot directory to restore (required; kept as it is)")
	aside = fset.String("aside", "", "where the current data dir is moved aside (required; must not exist; never deleted)")
	return dataDir, from, aside
}

// snapshotMain executes `pf aihub snapshot --data-dir D --out S`.
func snapshotMain(argv []string, stdout, stderr io.Writer) int {
	fset := flag.NewFlagSet("pf aihub snapshot", flag.ContinueOnError)
	fset.SetOutput(stderr)
	dataDir, out := defineSnapshotFlags(fset)
	if err := fset.Parse(argv); err != nil {
		return 2
	}
	if fset.NArg() > 0 || *out == "" {
		fmt.Fprintln(stderr, "pf aihub snapshot: usage: pf aihub snapshot --data-dir D --out S")
		return 2
	}
	m, err := Snapshot(*dataDir, *out)
	if err != nil {
		fmt.Fprintf(stderr, "pf aihub snapshot: %v\n", err)
		return 1
	}
	fmt.Fprintf(stdout, "aihub snapshot: %s (database %d bytes, integrity ok, %d tables; %d git objects and chat images linked, %d files copied)\n",
		*out, m.DB.Size, len(m.Tables), m.Files.Linked, m.Files.Copied)
	return 0
}

// restoreMain executes `pf aihub restore --data-dir D --from S --aside Q`.
func restoreMain(argv []string, stdout, stderr io.Writer) int {
	fset := flag.NewFlagSet("pf aihub restore", flag.ContinueOnError)
	fset.SetOutput(stderr)
	dataDir, from, aside := defineRestoreFlags(fset)
	if err := fset.Parse(argv); err != nil {
		return 2
	}
	if fset.NArg() > 0 || *from == "" || *aside == "" {
		fmt.Fprintln(stderr, "pf aihub restore: usage: pf aihub restore --data-dir D --from S --aside Q")
		return 2
	}
	msg, err := Restore(*dataDir, *from, *aside)
	if err != nil {
		fmt.Fprintf(stderr, "pf aihub restore: %v\n", err)
		return 1
	}
	fmt.Fprintf(stdout, "aihub restore: %s\n", msg)
	return 0
}

// absPaths resolves paths to absolute, cleaned ones.
func absPaths(paths ...*string) error {
	for _, p := range paths {
		a, err := filepath.Abs(*p)
		if err != nil {
			return err
		}
		*p = a
	}
	return nil
}

// within answers whether p is dir or inside it.
func within(p, dir string) bool {
	return p == dir || strings.HasPrefix(p, dir+string(filepath.Separator))
}

// exists answers whether path exists (lstat).
func exists(path string) (bool, error) {
	_, err := os.Lstat(path)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	return false, err
}

// Snapshot takes a snapshot of the store at dataDir into out.
func Snapshot(dataDir, out string) (*snapshotManifest, error) {
	if err := refuseStepEnv("aihub snapshot"); err != nil {
		return nil, err
	}
	if err := absPaths(&dataDir, &out); err != nil {
		return nil, err
	}
	if within(out, dataDir) || within(dataDir, out) {
		return nil, fmt.Errorf("--out %s and --data-dir %s must not contain one another", out, dataDir)
	}
	if ok, err := exists(filepath.Join(dataDir, dbFile)); err != nil {
		return nil, err
	} else if !ok {
		return nil, fmt.Errorf("no store at %s (no %s)", dataDir, dbFile)
	}
	if ok, err := exists(out); err != nil {
		return nil, err
	} else if ok {
		return nil, fmt.Errorf("%s exists — a snapshot is never written over another", out)
	}
	release, err := lockDataDir(dataDir)
	if err != nil {
		return nil, err
	}
	defer release()

	partial := out + ".partial"
	if err := os.RemoveAll(partial); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(out), 0o750); err != nil {
		return nil, err
	}
	if err := os.Mkdir(partial, 0o750); err != nil {
		return nil, err
	}
	published := false
	defer func() {
		if !published {
			_ = os.RemoveAll(partial) // a failed snapshot leaves no half tree
		}
	}()
	m := &snapshotManifest{Format: snapshotFormat, CreatedAt: time.Now().UTC().Format(time.RFC3339Nano), PFVersion: version.Version, Source: dataDir}
	schema, hasSchema, err := readSchema(dataDir)
	if err != nil {
		return nil, err
	}
	if hasSchema {
		m.Schema = schema
	}

	// 1. the database: VACUUM INTO on a read-write connection (a WAL
	//    left by a killed server is recovered, its committed frames
	//    carried), then the copy's integrity and row counts
	copyDB := filepath.Join(partial, dbFile)
	if err := vacuumInto(filepath.Join(dataDir, dbFile), copyDB); err != nil {
		return nil, err
	}
	tables, err := checkDB(copyDB)
	if err != nil {
		return nil, err
	}
	m.Tables = tables
	m.DB.Integrity = "ok"
	if m.DB.Size, m.DB.SHA256, err = fileDigest(copyDB); err != nil {
		return nil, err
	}

	// 2. every other file: immutable git objects and chat images linked, the rest copied
	linked, copied, err := replicateTree(dataDir, partial, func(rel string) bool {
		return !strings.Contains(rel, "/") && snapshotSkip[rel]
	})
	if err != nil {
		return nil, err
	}
	m.Files.Linked, m.Files.Copied = linked, copied

	// 3. the manifest, fsync, and the rename that publishes S
	raw, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := writeSynced(filepath.Join(partial, snapshotManifestFile), append(raw, '\n'), 0o600); err != nil {
		return nil, err
	}
	if err := syncTree(partial); err != nil {
		return nil, err
	}
	crashpoint.At(crashSnapshotSynced)
	if err := os.Rename(partial, out); err != nil {
		return nil, err
	}
	published = true
	if err := syncDir(filepath.Dir(out)); err != nil {
		return nil, err
	}
	return m, nil
}

// Restore restores the snapshot from into dataDir, moving the current
// data dir aside to aside, and answers what it did.
func Restore(dataDir, from, aside string) (string, error) {
	if err := refuseStepEnv("aihub restore"); err != nil {
		return "", err
	}
	if err := absPaths(&dataDir, &from, &aside); err != nil {
		return "", err
	}
	for _, p := range [][2]string{{from, "--from"}, {aside, "--aside"}} {
		if within(p[0], dataDir) || within(dataDir, p[0]) {
			return "", fmt.Errorf("%s %s and --data-dir %s must not contain one another", p[1], p[0], dataDir)
		}
	}
	if within(aside, from) || within(from, aside) {
		return "", fmt.Errorf("--aside %s and --from %s must not contain one another", aside, from)
	}
	m, err := readManifest(from)
	if err != nil {
		return "", err
	}
	building, built := dataDir+restoreSuffix+".partial", dataDir+restoreSuffix

	haveD, err := exists(dataDir)
	if err != nil {
		return "", err
	}
	if !haveD {
		// D moved aside and the crash came before the last rename: a
		// D.restore exists only once it was built whole and fsynced
		ok, err := exists(built)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", fmt.Errorf("%s does not exist and no %s is left to finish — restore swaps an existing data dir", dataDir, built)
		}
		release, err := lockDataDir(built)
		if err != nil {
			return "", err
		}
		defer release()
		if err := swapIn(dataDir, func() error {
			if err := os.Rename(built, dataDir); err != nil {
				return err
			}
			return syncDir(filepath.Dir(dataDir))
		}); err != nil {
			return "", err
		}
		return fmt.Sprintf("finished an interrupted restore: %s renamed to %s (the earlier data dir stays where that run moved it)", built, dataDir), nil
	}

	release, err := lockDataDir(dataDir)
	if err != nil {
		return "", err
	}
	defer release()
	if ok, err := exists(aside); err != nil {
		return "", err
	} else if ok {
		// the same command after a completed restore: D is the snapshot's
		// database untouched since (no WAL, the same digest)
		if done, _ := restoredFrom(dataDir, m); done {
			if ok, _ := exists(built); !ok {
				return fmt.Sprintf("already restored: %s is the snapshot %s, the earlier data dir is at %s", dataDir, from, aside), nil
			}
		}
		return "", fmt.Errorf("--aside %s exists — name a new place for the current data dir (an aside is never overwritten)", aside)
	}
	// a snapshot this binary could not serve — its
	// manifest records a schema version this binary does not embed — is
	// refused before D is touched (the server's start gate would refuse
	// the restored store anyway, with D already moved aside)
	if newer, err := snapshotNewer(m); err != nil {
		return "", err
	} else if len(newer) > 0 {
		return "", fmt.Errorf("aihub-schema-newer: the snapshot %s records schema version(s) %v this binary does not embed — it comes from a newer pf; nothing changed", from, newer)
	}
	if err := os.MkdirAll(filepath.Dir(aside), 0o750); err != nil {
		return "", err
	}
	if err := sameDevice(filepath.Dir(dataDir), filepath.Dir(aside)); err != nil {
		return "", err
	}
	fi, err := os.Stat(dataDir)
	if err != nil {
		return "", err
	}

	// 1. D.restore from the snapshot (a leftover from an earlier crash
	//    before D moved aside is rebuilt, never trusted)
	for _, p := range []string{building, built} {
		if err := os.RemoveAll(p); err != nil {
			return "", err
		}
	}
	if err := os.Mkdir(building, fi.Mode().Perm()); err != nil {
		return "", err
	}
	published := false
	defer func() {
		if !published {
			_ = os.RemoveAll(building) // a failed build leaves no half tree
		}
	}()
	if err := os.Chmod(building, fi.Mode().Perm()); err != nil {
		return "", err
	}
	if err := copyFile(filepath.Join(from, dbFile), filepath.Join(building, dbFile)); err != nil {
		return "", err
	}
	if err := verifySnapshotDB(filepath.Join(building, dbFile), m); err != nil {
		return "", err
	}
	if _, _, err := replicateTree(from, building, func(rel string) bool {
		return rel == snapshotManifestFile || rel == dbFile || rel == runningFile
	}); err != nil {
		return "", err
	}
	if err := syncTree(building); err != nil {
		return "", err
	}
	if err := os.Rename(building, built); err != nil {
		return "", err
	}
	published = true
	if err := syncDir(filepath.Dir(built)); err != nil {
		return "", err
	}
	crashpoint.At(crashRestoreBuilt)
	// D.restore's own lock: once it is D, no server starts on it before
	// this run ends
	releaseBuilt, err := lockDataDir(built)
	if err != nil {
		return "", err
	}
	defer releaseBuilt()

	// 2. D aside, D.restore in — under the swap lock: no opener finds
	//    D gone between the two renames
	if err := swapIn(dataDir, func() error {
		if err := os.Rename(dataDir, aside); err != nil {
			return err
		}
		if err := syncDir(filepath.Dir(aside)); err != nil {
			return err
		}
		if err := syncDir(filepath.Dir(dataDir)); err != nil {
			return err
		}
		crashpoint.At(crashRestoreAside)
		if err := os.Rename(built, dataDir); err != nil {
			return err
		}
		return syncDir(filepath.Dir(dataDir))
	}); err != nil {
		return "", err
	}
	crashpoint.At(crashRestoreSwapped)
	return fmt.Sprintf("%s is the snapshot %s; the earlier data dir is at %s (kept)", dataDir, from, aside), nil
}

// snapshotNewer answers the schema versions a snapshot's manifest records
// that this binary does not embed (none for a store without schema.json).
func snapshotNewer(m *snapshotManifest) ([]string, error) {
	if m.Schema == nil {
		return nil, nil
	}
	embedded, err := embeddedVersions()
	if err != nil {
		return nil, err
	}
	newer, _ := schemaDiff(schemaRecord{Versions: m.Schema}, embedded)
	return newer, nil
}

// swapIn runs restore's renames into dataDir under its swap lock.
func swapIn(dataDir string, renames func() error) error {
	release, err := lockSwap(dataDir)
	if err != nil {
		return err
	}
	defer release()
	return renames()
}

// restoredFrom answers whether dataDir's database is the snapshot's,
// untouched since: no WAL beside it and the manifest's digest.
func restoredFrom(dataDir string, m *snapshotManifest) (bool, error) {
	if ok, err := exists(filepath.Join(dataDir, dbFile+"-wal")); err != nil || ok {
		return false, err
	}
	_, sum, err := fileDigest(filepath.Join(dataDir, dbFile))
	if err != nil {
		return false, err
	}
	return sum == m.DB.SHA256, nil
}

// readManifest reads and checks a snapshot's manifest.
func readManifest(from string) (*snapshotManifest, error) {
	raw, err := os.ReadFile(filepath.Join(from, snapshotManifestFile))
	if err != nil {
		return nil, fmt.Errorf("aihub-snapshot-invalid: %s is no snapshot: %w", from, err)
	}
	var m snapshotManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("aihub-snapshot-invalid: %s: %w", filepath.Join(from, snapshotManifestFile), err)
	}
	if m.Format != snapshotFormat || m.DB.SHA256 == "" || m.Tables == nil {
		return nil, fmt.Errorf("aihub-snapshot-invalid: %s: format %d, want %d with a database digest and row counts", filepath.Join(from, snapshotManifestFile), m.Format, snapshotFormat)
	}
	return &m, nil
}

// verifySnapshotDB checks a copy of the snapshot's database against its
// manifest: the digest, integrity_check and every row count.
func verifySnapshotDB(path string, m *snapshotManifest) error {
	if _, sum, err := fileDigest(path); err != nil {
		return err
	} else if sum != m.DB.SHA256 {
		return fmt.Errorf("aihub-snapshot-invalid: the snapshot's database digest %s differs from its manifest's %s", sum, m.DB.SHA256)
	}
	tables, err := checkDB(path)
	if err != nil {
		return err
	}
	for t, n := range m.Tables {
		if tables[t] != n {
			return fmt.Errorf("aihub-snapshot-invalid: table %s has %d rows, the manifest says %d", t, tables[t], n)
		}
	}
	if len(tables) != len(m.Tables) {
		return fmt.Errorf("aihub-snapshot-invalid: %d tables, the manifest lists %d", len(tables), len(m.Tables))
	}
	return nil
}

// vacuumInto copies the database at src to dst (which must not exist).
func vacuumInto(src, dst string) error {
	db, err := sql.Open("sqlite", "file:"+src+"?_pragma=busy_timeout(30000)")
	if err != nil {
		return err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`VACUUM INTO ?1`, dst); err != nil {
		return fmt.Errorf("aihub-integrity-failed: VACUUM INTO of %s: %w", src, err)
	}
	return db.Close()
}

// checkDB runs integrity_check on the database at path (which must
// answer exactly "ok") and answers every table's row count — every
// table but SQLite's own and the memory_fts index's shadow tables (the
// deploy's own probe skips the same).
func checkDB(path string) (map[string]int64, error) {
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=busy_timeout(30000)")
	if err != nil {
		return nil, err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	rows, err := db.Query(`PRAGMA integrity_check`)
	if err != nil {
		return nil, fmt.Errorf("aihub-integrity-failed: %s: %w", path, err)
	}
	var res []string
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			rows.Close()
			return nil, fmt.Errorf("aihub-integrity-failed: %s: %w", path, err)
		}
		res = append(res, line)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if len(res) != 1 || res[0] != "ok" {
		return nil, fmt.Errorf("aihub-integrity-failed: integrity_check of %s answered %q", path, strings.Join(res, "; "))
	}
	names, err := db.Query(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite\_%' ESCAPE '\' AND name NOT LIKE 'memory\_fts%' ESCAPE '\' ORDER BY name`)
	if err != nil {
		return nil, err
	}
	var tables []string
	for names.Next() {
		var n string
		if err := names.Scan(&n); err != nil {
			names.Close()
			return nil, err
		}
		tables = append(tables, n)
	}
	if err := names.Close(); err != nil {
		return nil, err
	}
	out := map[string]int64{}
	for _, t := range tables {
		var n int64
		if err := db.QueryRow(`SELECT COUNT(*) FROM "` + strings.ReplaceAll(t, `"`, `""`) + `"`).Scan(&n); err != nil {
			return nil, err
		}
		out[t] = n
	}
	return out, db.Close()
}

// fileDigest answers a file's size and sha256 (hex).
func fileDigest(path string) (int64, string, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, "", err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return 0, "", err
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}

// replicateTree recreates src's tree under dst (which exists): skip(rel)
// leaves an entry out (rel is slash-separated, relative to src); an
// immutable git object or a chat image is hard-linked (copied across file
// systems), every other regular file copied with its mode, a symlink
// recreated.
// Any other file type refuses.
func replicateTree(src, dst string, skip func(rel string) bool) (linked, copied int, err error) {
	err = filepath.WalkDir(src, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		rel = filepath.ToSlash(rel)
		if skip(rel) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		target := filepath.Join(dst, filepath.FromSlash(rel))
		info, err := d.Info()
		if err != nil {
			return err
		}
		switch {
		case d.IsDir():
			if err := os.Mkdir(target, info.Mode().Perm()); err != nil {
				return err
			}
			return os.Chmod(target, info.Mode().Perm())
		case d.Type()&fs.ModeSymlink != 0:
			link, err := os.Readlink(path)
			if err != nil {
				return err
			}
			copied++
			return os.Symlink(link, target)
		case d.Type().IsRegular():
			if immutableGitObjectRe.MatchString(rel) || chatImageRe.MatchString(rel) {
				err := os.Link(path, target)
				if err == nil {
					linked++
					return nil
				}
				if !errors.Is(err, syscall.EXDEV) {
					return err
				}
			}
			copied++
			return copyFile(path, target)
		default:
			return fmt.Errorf("%s: a %v is neither a directory, a regular file nor a symlink", path, d.Type())
		}
	})
	return linked, copied, err
}

// copyFile copies a regular file with its mode, fsynced.
func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	fi, err := in.Stat()
	if err != nil {
		return err
	}
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, fi.Mode().Perm())
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	if err := out.Chmod(fi.Mode().Perm()); err != nil {
		out.Close()
		return err
	}
	if err := out.Sync(); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// writeSynced writes a new file, fsynced.
func writeSynced(path string, data []byte, perm os.FileMode) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

// syncTree fsyncs every directory under root (files were fsynced as they
// were written; a hard link's entry is the directory's).
func syncTree(root string) error {
	return filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return syncDir(path)
		}
		return nil
	})
}

// sameDevice refuses two directories on different file systems (a
// rename between them cannot be atomic).
func sameDevice(a, b string) error {
	var sa, sb syscall.Stat_t
	if err := syscall.Stat(a, &sa); err != nil {
		return err
	}
	if err := syscall.Stat(b, &sb); err != nil {
		return err
	}
	if sa.Dev != sb.Dev {
		return fmt.Errorf("%s and %s are on different file systems — the aside must be renamed into place atomically", a, b)
	}
	return nil
}
