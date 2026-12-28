package aihub

// Compared as sets, never by a maximum, so a dev or rc binary compares right.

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

const schemaFile = "schema.json"

var builtinSchemaFloor = [2]int{3, 0}

var builtinVersionRe = regexp.MustCompile(`^v0\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)

// The same regex as in .polyforge/deploy.sh and sql_frozen (tools/release/lib/aihub-build.sh).
var retiredVersionRe = regexp.MustCompile(`^v2\.([4-9]|1[0-9]|20)\.(0|[1-9][0-9]*)$`)

type schemaRecord struct {
	Versions []string `json:"versions"`
	Applying string   `json:"applying,omitempty"`
}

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

func sortVersions(vs []string) {
	sort.Slice(vs, func(i, j int) bool {
		a, _ := builtinVersionKey(vs[i])
		b, _ := builtinVersionKey(vs[j])
		return a[0] < b[0] || (a[0] == b[0] && a[1] < b[1])
	})
}

var embeddedSQL fs.FS = deploysql.FS

// Fails on a directory it cannot classify: a skipped version would be neither applied nor held at the start gate.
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

func readSchema(dataDir string) (versions []string, exists bool, err error) {
	rec, exists, err := readSchemaRecord(dataDir)
	return rec.Versions, exists, err
}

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

func writeSchema(dataDir string, versions []string) error {
	return writeSchemaRecord(dataDir, schemaRecord{Versions: versions})
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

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

const stateModelVersion = "v0.3.2"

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

// Before core.Open creates the database, so a killed init never leaves a database without schema.json.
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

func refuseStepEnv(entry string) error {
	for _, marker := range []string{"PF_WI_ID", "PF_TASK_ID"} {
		if os.Getenv(marker) != "" {
			return fmt.Errorf("%s: refused inside a %s environment: the local store entries are the host boot's own, a step or task process never reaches the hub's store through them", entry, marker)
		}
	}
	return nil
}

const (
	crashMigrateIntent    = "aihub.migrate.intent"
	crashMigrateCommitted = "aihub.migrate.committed"
	crashSnapshotSynced   = "aihub.snapshot.synced"
	crashRestoreBuilt     = "aihub.restore.built"
	crashRestoreAside     = "aihub.restore.aside"
	crashRestoreSwapped   = "aihub.restore.swapped"
)

const migrateExitPending = 3

func defineMigrateFlags(fset *flag.FlagSet) (dataDir *string, check *bool) {
	dataDir = fset.String("data-dir", "/var/lib/polyforge/aihub", "AIHub data directory")
	check = fset.Bool("check", false, "list the pending versions and change nothing (exit 3 when any is pending)")
	return dataDir, check
}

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
		if err := writeSchemaRecord(*dataDir, schemaRecord{Versions: append(append([]string(nil), recorded...), name), Applying: name}); err != nil {
			fmt.Fprintf(stderr, "pf aihub migrate: %s not applied: recording it as applying failed: %v\n", name, err)
			return 1
		}
		crashpoint.At(crashMigrateIntent)
		applied, err := core.MigrateVersion(*dataDir, v)
		if err != nil {
			// the version leaves the record only when it is proved absent; one whose commit erred may be applied and
			// stays marked for a re-run's probe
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
