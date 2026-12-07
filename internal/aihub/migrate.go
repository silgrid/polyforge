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
// version the store does not record is pending. A dev or rc build
// (vX.Y.Z-dev.N, vX.Y.Z-rc.N, below vX.Y.Z by SemVer) compares right
// because no version number of the binary takes part.
//
// The record is written ahead (AHREV L1): before a version's upgrade.sql
// runs it joins the recorded set marked "applying", and the mark goes
// once it committed. A failed version is taken out again only when it
// cannot be in the store — its probe found it absent and nothing
// committed, or the record did not carry it before the run and the run
// reached no commit; a version an earlier run left marked, or one whose
// commit erred, stays marked. A kill in between leaves the version
// recorded and marked: this binary reads it pending (--check, the gate)
// until a migrate's probe settles it, and a pf that does not embed the
// version refuses the store as newer, so an applied version is never
// missing from the record. A pf that predates the mark (an earlier
// v0.3.0 dev build reads the versions alone) and embeds the marked version
// reads it applied — reachable for v0.3.0 only, the one version those
// builds embed; accepted 2026-12-03.
//
// The gate is active only when schema.json exists: a deploy.sh-served
// AIHub (no schema.json) and a store a first boot initialized before
// v0.3.0 (it recorded none) start exactly as before.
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
	"github.com/silgrid/polyforge/internal/common/atomicfile"
	"github.com/silgrid/polyforge/internal/common/crashpoint"
)

// schemaFile is the store's recorded schema set, beside aihub.db.
const schemaFile = "schema.json"

// builtinSchemaFloor is the first deploy/sql version the embedded
// executor owns (v0.3.0: minor 3, patch 0 of major 0).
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
	// ascending — the one Applying names included.
	Versions []string `json:"versions"`
	// Applying is the write-ahead mark: the version a migrate recorded
	// before running its upgrade.sql and has not yet seen commit; "" (the
	// key omitted) when none is in flight.
	Applying string `json:"applying,omitempty"`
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

// readSchemaRecord answers the store's schema.json; exists=false when
// the store has none.
func readSchemaRecord(dataDir string) (rec schemaRecord, exists bool, err error) {
	raw, err := os.ReadFile(filepath.Join(dataDir, schemaFile))
	if errors.Is(err, fs.ErrNotExist) {
		return rec, false, nil
	}
	if err != nil {
		return rec, false, err
	}
	if err := json.Unmarshal(raw, &rec); err != nil {
		return rec, true, fmt.Errorf("%s: %w", filepath.Join(dataDir, schemaFile), err)
	}
	return rec, true, nil
}

// readSchema answers the store's recorded set — a version in flight
// included; exists=false when the store has no schema.json.
func readSchema(dataDir string) (versions []string, exists bool, err error) {
	rec, exists, err := readSchemaRecord(dataDir)
	return rec.Versions, exists, err
}

// writeSchemaRecord replaces schema.json (0600) atomically, its versions
// deduplicated and ascending.
func writeSchemaRecord(dataDir string, rec schemaRecord) error {
	seen := map[string]bool{}
	vs := []string{}
	for _, v := range rec.Versions {
		if !seen[v] {
			seen[v] = true
			vs = append(vs, v)
		}
	}
	sortVersions(vs)
	raw, err := json.MarshalIndent(schemaRecord{Versions: vs, Applying: rec.Applying}, "", "  ")
	if err != nil {
		return err
	}
	return atomicfile.Write(filepath.Join(dataDir, schemaFile), append(raw, '\n'), 0o600)
}

// writeSchema records versions with no version in flight.
func writeSchema(dataDir string, versions []string) error {
	return writeSchemaRecord(dataDir, schemaRecord{Versions: versions})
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

// schemaDiff compares the store's record with the embedded set: newer =
// recorded (a version in flight included) but not embedded, pending =
// embedded but not recorded, or recorded marked applying — its commit is
// unconfirmed until a migrate's probe settles it (both ascending).
func schemaDiff(record schemaRecord, embedded []string) (newer, pending []string) {
	rec := map[string]bool{}
	for _, v := range record.Versions {
		rec[v] = true
	}
	if record.Applying != "" {
		rec[record.Applying] = true
	}
	emb := map[string]bool{}
	for _, v := range embedded {
		emb[v] = true
		if !rec[v] || v == record.Applying {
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
// deploy.sh-served AIHub, a store a pre-v0.3.0 first boot initialized).
// Otherwise the
// store must carry exactly the embedded versions: one it records that
// this binary does not embed refuses aihub-schema-newer, one this binary
// embeds that it does not record — or records marked applying — refuses
// aihub-schema-pending.
func schemaGate(dataDir string) error {
	record, exists, err := readSchemaRecord(dataDir)
	if err != nil || !exists {
		return err
	}
	embedded, err := embeddedVersions()
	if err != nil {
		return err
	}
	newer, pending := schemaDiff(record, embedded)
	if len(newer) > 0 {
		return fmt.Errorf("aihub-schema-newer: the store at %s carries schema version(s) %v this binary does not embed — it is newer than this pf; start the pf that migrated it, or restore the snapshot taken before that migration", dataDir, newer)
	}
	if len(pending) > 0 {
		return fmt.Errorf("aihub-schema-pending: the store at %s has not applied schema version(s) %v this binary embeds — run `pf aihub migrate --data-dir %s` first", dataDir, pending, dataDir)
	}
	return nil
}

// stateModelVersion is the deploy/sql version that rebuilds work_items for
// the work-item main states; a binary that reads them cannot run on a
// store without it.
const stateModelVersion = "v0.3.2"

// sharedStoreGate is the start gate of a store without schema.json (a
// deploy.sh-served AIHub): schemaGate does not judge it, so its
// stateModelVersion probe does — a store the deploy window has not
// migrated is refused before the Core opens it, instead of answering
// statuses its CHECK cannot hold. A store with no database yet passes
// (the Core DDL creates the current schema).
func sharedStoreGate(dataDir string) error {
	if _, exists, err := readSchemaRecord(dataDir); err != nil || exists {
		return err
	}
	if _, err := os.Stat(filepath.Join(dataDir, dbFile)); errors.Is(err, fs.ErrNotExist) {
		return nil
	} else if err != nil {
		return err
	}
	v, err := core.LoadSQLVersion(embeddedSQL, stateModelVersion)
	if err != nil {
		return err
	}
	db, err := core.OpenMigration(dataDir)
	if err != nil {
		return err
	}
	defer db.Close()
	n, err := core.ProbeSQLVersion(db, v)
	if err != nil {
		return err
	}
	if n != 0 {
		return fmt.Errorf("aihub-schema-pending: the store at %s has not applied deploy/sql/%s (the work-item states) — apply it in the deploy window first", dataDir, stateModelVersion)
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
		v, err := core.LoadSQLVersion(embeddedSQL, name)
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

// The kill -9 points of the store entries (internal/common/crashpoint:
// PF_CRASH_AT names one, the process SIGKILLs itself there), so the
// crash tests assert the real on-disk remains each step can leave.
const (
	crashMigrateIntent    = "aihub.migrate.intent"    // the write-ahead record (the version marked applying) written, upgrade.sql not yet run
	crashMigrateCommitted = "aihub.migrate.committed" // a version committed, its applying mark not yet dropped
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
	if _, err := os.Stat(filepath.Join(*dataDir, dbFile)); errors.Is(err, fs.ErrNotExist) {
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
	record, exists, err := readSchemaRecord(*dataDir)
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
	newer, pending := schemaDiff(record, embedded)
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
	// the versions recorded as applied: the one in flight (pending above)
	// is settled by its probe below
	var recorded []string
	for _, v := range record.Versions {
		if v != record.Applying {
			recorded = append(recorded, v)
		}
	}
	for _, name := range pending {
		v, err := core.LoadSQLVersion(embeddedSQL, name)
		if err != nil {
			fmt.Fprintf(stderr, "pf aihub migrate: %v\n", err)
			return 1
		}
		// write ahead: the version joins the record, marked applying,
		// before its upgrade.sql runs
		if err := writeSchemaRecord(*dataDir, schemaRecord{Versions: append(append([]string(nil), recorded...), name), Applying: name}); err != nil {
			fmt.Fprintf(stderr, "pf aihub migrate: %s not applied: recording it as applying failed: %v\n", name, err)
			return 1
		}
		crashpoint.At(crashMigrateIntent)
		applied, err := core.MigrateVersion(*dataDir, v)
		if err != nil {
			// the record changes only by what this run proved: the version
			// leaves it when its probe found it absent, or when the record
			// did not carry it before this run and this run reached no
			// commit; a version an earlier run marked (it may have
			// committed before a kill) and one whose commit erred stay
			// marked for a re-run's probe
			if !errors.Is(err, core.ErrVersionAbsent) && (name == record.Applying || errors.Is(err, core.ErrCommitUnknown)) {
				fmt.Fprintf(stderr, "pf aihub migrate: %v (%s stays marked applying in %s: it may be applied — a re-run's probe settles it)\n", err, name, schemaFile)
				return 1
			}
			if werr := writeSchema(*dataDir, recorded); werr != nil {
				fmt.Fprintf(stderr, "pf aihub migrate: %v; taking %s out of %s again failed (it stays marked applying, a re-run's probe settles it): %v\n", err, name, schemaFile, werr)
				return 1
			}
			fmt.Fprintf(stderr, "pf aihub migrate: %v\n", err)
			return 1
		}
		crashpoint.At(crashMigrateCommitted)
		recorded = append(recorded, name)
		if err := writeSchema(*dataDir, recorded); err != nil {
			fmt.Fprintf(stderr, "pf aihub migrate: %s committed but dropping its applying mark failed (a re-run's probe finds it applied): %v\n", name, err)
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
