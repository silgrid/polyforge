package aihub

// snapshot copies the database by VACUUM INTO, hard-links what is never rewritten
// in place and copies the rest, all under S.partial, fsynced and then renamed: a
// snapshot directory that exists is whole.
//
// restore checks the snapshot before D is touched, builds D.restore, then renames D
// to Q (kept, never deleted) and D.restore to D under the swap lock. After a crash
// at any point the same command finishes it. An opener that finds D gone and
// D.restore present is refused, never handed a new empty store.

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
	snapshotManifestFile = "manifest.json"
	snapshotFormat       = 1
	dbFile               = "aihub.db"
	restoreSuffix        = ".restore"
)

// These belong to the live database, not to the VACUUM INTO copy.
var snapshotSkip = map[string]bool{
	"service.lock":      true,
	runningFile:         true,
	dbFile:              true,
	dbFile + "-wal":     true,
	dbFile + "-shm":     true,
	dbFile + "-journal": true,
}

// immutableGitObjectRe matches a loose object or a pack's files. git never rewrites
// one in place (it writes a new file and renames, or unlinks), so a hard link is a
// true copy.
var immutableGitObjectRe = regexp.MustCompile(`^git/.+/objects/(?:[0-9a-f]{2}/[0-9a-f]{38,62}|pack/pack-[0-9a-f]{40,64}\.(?:pack|idx|rev|bitmap|mtimes))$`)

// chatImageRe: core writes a chat image under another name, renames it into place
// and never rewrites it, so a hard link is a true copy of it too.
var chatImageRe = regexp.MustCompile(`^chat-images/img_[0-9A-Za-z]+$`)

type snapshotManifest struct {
	Format    int    `json:"format"`
	CreatedAt string `json:"created_at"`
	PFVersion string `json:"pf_version"`
	Source    string `json:"source"`
	// Schema is null when the store had no schema.json.
	Schema []string `json:"schema"`
	DB     struct {
		Size      int64  `json:"size"`
		SHA256    string `json:"sha256"`
		Integrity string `json:"integrity"`
	} `json:"db"`
	Tables map[string]int64 `json:"tables"`
	Files  struct {
		Linked int `json:"linked"`
		Copied int `json:"copied"`
	} `json:"files"`
}

func defineSnapshotFlags(fset *flag.FlagSet) (dataDir, out *string) {
	dataDir = fset.String("data-dir", "/var/lib/polyforge/aihub", "AIHub data directory")
	out = fset.String("out", "", "the snapshot directory to create (required; must not exist)")
	return dataDir, out
}

func defineRestoreFlags(fset *flag.FlagSet) (dataDir, from, aside *string) {
	dataDir = fset.String("data-dir", "/var/lib/polyforge/aihub", "AIHub data directory")
	from = fset.String("from", "", "the snapshot directory to restore (required; kept as it is)")
	aside = fset.String("aside", "", "where the current data dir is moved aside (required; must not exist; never deleted)")
	return dataDir, from, aside
}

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

func within(p, dir string) bool {
	return p == dir || strings.HasPrefix(p, dir+string(filepath.Separator))
}

// exists does not follow a symlink.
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

	// A read-write connection, so a WAL left by a killed server is recovered and its
	// committed frames carried.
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

	linked, copied, err := replicateTree(dataDir, partial, func(rel string) bool {
		return !strings.Contains(rel, "/") && snapshotSkip[rel]
	})
	if err != nil {
		return nil, err
	}
	m.Files.Linked, m.Files.Copied = linked, copied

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

// Restore moves the current data dir aside to aside and answers what it did.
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
		// D moved aside and the crash came before the last rename: a D.restore
		// exists only once it was built whole and fsynced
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
		// the same command after a completed restore
		if done, _ := restoredFrom(dataDir, m); done {
			if ok, _ := exists(built); !ok {
				return fmt.Sprintf("already restored: %s is the snapshot %s, the earlier data dir is at %s", dataDir, from, aside), nil
			}
		}
		return "", fmt.Errorf("--aside %s exists — name a new place for the current data dir (an aside is never overwritten)", aside)
	}
	// a snapshot newer than this binary is refused before D is touched: the start
	// gate would refuse the restored store anyway, with D already moved aside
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

	// a D.restore left by an earlier crash is rebuilt, never trusted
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
	// D.restore's own lock: once it is D, no server starts on it before this run ends
	releaseBuilt, err := lockDataDir(built)
	if err != nil {
		return "", err
	}
	defer releaseBuilt()

	// under the swap lock: no opener finds D gone between the two renames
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

// snapshotNewer answers the manifest's schema versions this binary does not embed.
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

func swapIn(dataDir string, renames func() error) error {
	release, err := lockSwap(dataDir)
	if err != nil {
		return err
	}
	defer release()
	return renames()
}

// restoredFrom answers whether dataDir's database is the snapshot's, untouched
// since: no WAL beside it and the manifest's digest.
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

// vacuumInto: dst must not exist.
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

// checkDB requires integrity_check to answer exactly "ok". The row counts skip
// SQLite's own tables and memory_fts's shadow tables, as the deploy's probe does.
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

// replicateTree: skip(rel) leaves an entry out (rel is slash-separated). A hard
// link across file systems falls back to a copy, and a copy keeps its mode (a key file
// stays 0600). A file type other than regular, directory or symlink refuses.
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

// syncTree fsyncs directories only: files were fsynced as they were written, and a
// hard link's entry is the directory's.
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

// sameDevice refuses two file systems: a rename between them cannot be atomic.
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
