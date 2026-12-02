package aihub

// migrate.go — polyforge#286 (the host's built-in AIHub, P0 G2): the
// embedded schema migrations, the store's recorded schema set
// (<data-dir>/schema.json), the server's start gate, and
// `pf aihub migrate --data-dir D [--check]`.
//
// The model. A store `pf aihub init` created records in schema.json the
// SET of deploy/sql versions it carries; the binary embeds deploy/sql
// (deploy/sql/embed.go). The versions this executor owns are the
// embedded ones at or above builtinSchemaFloor (v0.3.0); the retired
// v2.x directories and the earlier v0.2.x ones stay deploy.sh's alone.
// The store and the binary are compared as sets, never by a maximum:
// a version the store records that the binary does not embed means the
// store is newer than the binary (aihub-schema-newer); an embedded
// version the store does not record is pending. A dev build
// (vX.Y.Z-dev.N, below vX.Y.Z by SemVer) compares right because no
// version number of the binary takes part.
//
// The gate is active only when schema.json exists: a deploy.sh-served
// AIHub (no schema.json) and the dist workstation's store (its first
// boot records none) start exactly as before.
//
// Reach: `pf aihub migrate` is a host-boot process only. It refuses a
// step or task environment (PF_WI_ID / PF_TASK_ID), holds the server's
// single-active lock (service.lock) for its whole run — so it never runs
// beside a live server — opens no network listener and reads or writes
// no credential.

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"

	deploysql "github.com/silgrid/polyforge/deploy/sql"
	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/polyforge/crashpoint"
)

// schemaFile is the store's recorded schema set, beside aihub.db.
const schemaFile = "schema.json"

// builtinSchemaFloor is the first deploy/sql version the embedded
// executor owns (the unified line's v0.3.0: minor 3, patch 0 of major 0).
var builtinSchemaFloor = [2]int{3, 0}

// builtinVersionRe is a deploy/sql directory name the executor owns:
// v0.<minor>.<patch>, strict SemVer spelling (a release tag, never a
// pre-release — the directories are named after the tag that ships them).
var builtinVersionRe = regexp.MustCompile(`^v0\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)

// retiredVersionRe is a deploy/sql directory of the retired internal
// line (v2.4.0 … v2.20.x), deploy.sh's alone; the line takes no new one.
var retiredVersionRe = regexp.MustCompile(`^v2\.([4-9]|1[0-9]|20)\.(0|[1-9][0-9]*)$`)

// schemaRecord is schema.json's shape.
type schemaRecord struct {
	// Versions is the set of deploy/sql versions the store carries,
	// ascending.
	Versions []string `json:"versions"`
}

// builtinVersionKey answers (minor, patch) of a version the executor
// owns, ok=false for any other name.
func builtinVersionKey(name string) (key [2]int, ok bool) {
	m := builtinVersionRe.FindStringSubmatch(name)
	if m == nil {
		return key, false
	}
	minor, _ := strconv.Atoi(m[1])
	patch, _ := strconv.Atoi(m[2])
	key = [2]int{minor, patch}
	if key[0] < builtinSchemaFloor[0] || (key[0] == builtinSchemaFloor[0] && key[1] < builtinSchemaFloor[1]) {
		return key, false
	}
	return key, true
}

// sortVersions orders versions the executor owns ascending (SemVer).
func sortVersions(vs []string) {
	sort.Slice(vs, func(i, j int) bool {
		a, _ := builtinVersionKey(vs[i])
		b, _ := builtinVersionKey(vs[j])
		return a[0] < b[0] || (a[0] == b[0] && a[1] < b[1])
	})
}

// embeddedSQL is the deploy/sql tree the binary carries (a test swaps in
// a tree with extra versions).
var embeddedSQL fs.FS = deploysql.FS

// embeddedVersions answers the embedded deploy/sql versions the executor
// owns, ascending. A directory it cannot classify — neither a
// v0.<minor>.<patch> (owned from the floor on, deploy.sh's below) nor
// the retired v2.x line — is an error, never skipped: a skipped version
// would be neither applied nor held at the start gate.
func embeddedVersions() ([]string, error) {
	entries, err := fs.ReadDir(embeddedSQL, ".")
	if err != nil {
		return nil, fmt.Errorf("read the embedded deploy/sql: %w", err)
	}
	var out []string
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		if _, ok := builtinVersionKey(e.Name()); ok {
			out = append(out, e.Name())
		} else if !builtinVersionRe.MatchString(e.Name()) && !retiredVersionRe.MatchString(e.Name()) {
			return nil, fmt.Errorf("deploy/sql/%s: a version directory this executor cannot classify (it knows v0.<minor>.<patch> and the retired v2.x line) — teach builtinVersionKey the new name before shipping it", e.Name())
		}
	}
	sortVersions(out)
	return out, nil
}

// loadSQLVersion reads one version's files out of fsys: probe.sql and
// upgrade.sql are required, expected_deltas optional.
func loadSQLVersion(fsys fs.FS, name string) (core.SQLVersion, error) {
	v := core.SQLVersion{Name: name}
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

// readSchema answers the store's recorded set; exists=false when the
// store has no schema.json.
func readSchema(dataDir string) (versions []string, exists bool, err error) {
	raw, err := os.ReadFile(filepath.Join(dataDir, schemaFile))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	var rec schemaRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, true, fmt.Errorf("%s: %w", filepath.Join(dataDir, schemaFile), err)
	}
	return rec.Versions, true, nil
}

// writeSchema replaces schema.json atomically: a 0600 temporary file,
// fsync, rename, fsync of the directory.
func writeSchema(dataDir string, versions []string) error {
	seen := map[string]bool{}
	vs := []string{}
	for _, v := range versions {
		if !seen[v] {
			seen[v] = true
			vs = append(vs, v)
		}
	}
	sortVersions(vs)
	raw, err := json.MarshalIndent(schemaRecord{Versions: vs}, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(dataDir, schemaFile), append(raw, '\n'))
}

// writeFileAtomic writes path through a temporary sibling (0600), fsyncs
// it, renames it over path and fsyncs the directory.
func writeFileAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.Remove(tmp); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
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
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	return syncDir(filepath.Dir(path))
}

// syncDir fsyncs a directory (a rename or a new entry in it is durable).
func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// schemaDiff compares the store's recorded set with the embedded one:
// newer = recorded but not embedded, pending = embedded but not
// recorded (both ascending).
func schemaDiff(recorded, embedded []string) (newer, pending []string) {
	rec := map[string]bool{}
	for _, v := range recorded {
		rec[v] = true
	}
	emb := map[string]bool{}
	for _, v := range embedded {
		emb[v] = true
		if !rec[v] {
			pending = append(pending, v)
		}
	}
	for v := range rec {
		if !emb[v] {
			newer = append(newer, v)
		}
	}
	sort.Strings(newer)
	return newer, pending
}

// schemaGate is the start gate of every in-process opener of a store
// (the server, `pf aihub init`), run under the single-active lock and
// before the Core opens the database. No schema.json: no gate (a
// deploy.sh-served AIHub, the dist workstation's store). Otherwise the
// store must carry exactly the embedded versions: one it records that
// this binary does not embed refuses aihub-schema-newer, one this binary
// embeds that it does not record refuses aihub-schema-pending.
func schemaGate(dataDir string) error {
	recorded, exists, err := readSchema(dataDir)
	if err != nil || !exists {
		return err
	}
	embedded, err := embeddedVersions()
	if err != nil {
		return err
	}
	newer, pending := schemaDiff(recorded, embedded)
	if len(newer) > 0 {
		return fmt.Errorf("aihub-schema-newer: the store at %s carries schema version(s) %v this binary does not embed — it is newer than this pf; start the pf that migrated it, or restore the snapshot taken before that migration", dataDir, newer)
	}
	if len(pending) > 0 {
		return fmt.Errorf("aihub-schema-pending: the store at %s has not applied schema version(s) %v this binary embeds — run `pf aihub migrate --data-dir %s` first", dataDir, pending, dataDir)
	}
	return nil
}

// recordNewStoreSchema records a store that has no database yet: its
// schema set is every embedded version (the Core DDL about to create it
// is the current schema, pinned by test). It runs before core.Open
// creates the database, so an init that fails or is killed afterwards
// never leaves a database without schema.json. A schema.json without a
// database describes nothing and is replaced.
func recordNewStoreSchema(dataDir string) error {
	if _, err := os.Stat(filepath.Join(dataDir, dbFile)); err == nil || !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	embedded, err := embeddedVersions()
	if err != nil {
		return err
	}
	return writeSchema(dataDir, embedded)
}

// recordSchemaIfAbsent writes an existing store's schema.json when it
// has none: the embedded versions whose probe answers 0 on the store.
// An existing schema.json is left as it is.
func recordSchemaIfAbsent(dataDir string, db *core.DB) error {
	if _, exists, err := readSchema(dataDir); err != nil || exists {
		return err
	}
	embedded, err := embeddedVersions()
	if err != nil {
		return err
	}
	var present []string
	for _, name := range embedded {
		v, err := loadSQLVersion(embeddedSQL, name)
		if err != nil {
			return err
		}
		n, err := core.ProbeSQLVersion(db, v)
		if err != nil {
			return err
		}
		if n == 0 {
			present = append(present, name)
		}
	}
	return writeSchema(dataDir, present)
}

// refuseStepEnv refuses a step or task environment (the daemon's spawn
// markers) for a local store entry.
func refuseStepEnv(entry string) error {
	for _, marker := range []string{"PF_WI_ID", "PF_TASK_ID"} {
		if os.Getenv(marker) != "" {
			return fmt.Errorf("%s: refused inside a %s environment: the local store entries are the host boot's own, a step or task process never reaches the hub's store through them", entry, marker)
		}
	}
	return nil
}

// The kill -9 points of the store entries (internal/polyforge/crashpoint:
// PF_CRASH_AT names one, the process SIGKILLs itself there), so the
// crash tests assert the real on-disk remains each step can leave.
const (
	crashMigrateCommitted = "aihub.migrate.committed" // a version committed, schema.json not yet written
	crashSnapshotSynced   = "aihub.snapshot.synced"   // S.partial whole and fsynced, not yet renamed to S
	crashRestoreBuilt     = "aihub.restore.built"     // D.restore published, D not yet moved aside
	crashRestoreAside     = "aihub.restore.aside"     // D moved aside to Q, D.restore not yet renamed to D
	crashRestoreSwapped   = "aihub.restore.swapped"   // D.restore renamed to D, the run not yet ended
)

// migrateExitPending is `pf aihub migrate --check`'s answer when versions
// are pending (0: up to date; 1: a refusal or an error; 2: usage).
const migrateExitPending = 3

// defineMigrateFlags registers `pf aihub migrate`'s flags.
func defineMigrateFlags(fset *flag.FlagSet) (dataDir *string, check *bool) {
	dataDir = fset.String("data-dir", "/var/lib/polyforge/aihub", "AIHub data directory")
	check = fset.Bool("check", false, "list the pending versions and change nothing (exit 3 when any is pending)")
	return dataDir, check
}

// migrateMain executes `pf aihub migrate --data-dir D [--check]`.
func migrateMain(argv []string, stdout, stderr io.Writer) int {
	fset := flag.NewFlagSet("pf aihub migrate", flag.ContinueOnError)
	fset.SetOutput(stderr)
	dataDir, check := defineMigrateFlags(fset)
	if err := fset.Parse(argv); err != nil {
		return 2
	}
	if fset.NArg() > 0 {
		fmt.Fprintf(stderr, "pf aihub migrate: unexpected arguments %v\n", fset.Args())
		return 2
	}
	if err := refuseStepEnv("aihub migrate"); err != nil {
		fmt.Fprintf(stderr, "pf %v\n", err)
		return 1
	}
	if _, err := os.Stat(filepath.Join(*dataDir, "aihub.db")); errors.Is(err, fs.ErrNotExist) {
		// no store yet: nothing to migrate (`pf aihub init` creates one
		// at this binary's schema); nothing is created here
		fmt.Fprintf(stdout, "aihub migrate: no store at %s — nothing to migrate\n", *dataDir)
		return 0
	} else if err != nil {
		fmt.Fprintf(stderr, "pf aihub migrate: %v\n", err)
		return 1
	}
	release, err := lockDataDir(*dataDir)
	if err != nil {
		fmt.Fprintf(stderr, "pf aihub migrate: %v\n", err)
		return 1
	}
	defer release()
	recorded, exists, err := readSchema(*dataDir)
	if err != nil {
		fmt.Fprintf(stderr, "pf aihub migrate: %v\n", err)
		return 1
	}
	if !exists {
		fmt.Fprintf(stderr, "pf aihub migrate: %s has no %s — its schema set is unrecorded: only a store `pf aihub init` created is migrated here (a deployed AIHub migrates in .polyforge/deploy.sh's window)\n", *dataDir, schemaFile)
		return 1
	}
	embedded, err := embeddedVersions()
	if err != nil {
		fmt.Fprintf(stderr, "pf aihub migrate: %v\n", err)
		return 1
	}
	newer, pending := schemaDiff(recorded, embedded)
	if len(newer) > 0 {
		fmt.Fprintf(stderr, "pf aihub migrate: aihub-schema-newer: the store carries schema version(s) %v this binary does not embed — nothing changed\n", newer)
		return 1
	}
	if *check {
		if len(pending) == 0 {
			fmt.Fprintln(stdout, "aihub migrate: up to date")
			return 0
		}
		for _, v := range pending {
			fmt.Fprintf(stdout, "pending %s\n", v)
		}
		return migrateExitPending
	}
	for _, name := range pending {
		v, err := loadSQLVersion(embeddedSQL, name)
		if err != nil {
			fmt.Fprintf(stderr, "pf aihub migrate: %v\n", err)
			return 1
		}
		applied, err := core.MigrateVersion(*dataDir, v)
		if err != nil {
			fmt.Fprintf(stderr, "pf aihub migrate: %v\n", err)
			return 1
		}
		crashpoint.At(crashMigrateCommitted)
		recorded = append(recorded, name)
		if err := writeSchema(*dataDir, recorded); err != nil {
			fmt.Fprintf(stderr, "pf aihub migrate: %s committed but recording it failed (a re-run's probe finds it applied): %v\n", name, err)
			return 1
		}
		if applied {
			fmt.Fprintf(stdout, "applied %s\n", name)
		} else {
			fmt.Fprintf(stdout, "recorded %s (its probe answers 0: already present)\n", name)
		}
	}
	fmt.Fprintln(stdout, "aihub migrate: up to date")
	return 0
}
