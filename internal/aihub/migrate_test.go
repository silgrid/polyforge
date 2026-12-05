package aihub

// migrate_test.go — polyforge#286 (the host's built-in AIHub, P0 G2):
// `pf aihub migrate`, the store's schema.json and the start gate.
//
//   - a store `pf aihub init` created records exactly the embedded
//     versions at or above v0.3.0; migrate --check answers it up to date
//     and the gate lets the server start;
//   - a pending version: --check lists it (exit 3) and changes nothing,
//     the gate refuses aihub-schema-pending, migrate applies and records
//     it, a re-run applies nothing (idempotent);
//   - a failing version commits nothing and records nothing;
//   - the write-ahead record (AHREV L1): a version is in schema.json,
//     marked applying, before its upgrade.sql runs, and the mark goes
//     with its commit — a migrated store carries no applying; killed at
//     the record (aihub.migrate.intent), a binary that does not embed the
//     version reads the store as newer, one that does lists it pending
//     (--check, the gate) and applies it exactly once; killed after the
//     commit (aihub.migrate.committed), the re-run's probe finds it
//     applied and only drops the mark, the script never runs twice; a
//     pre-applying pf's reader (schema.json's versions only) sees the
//     version in flight;
//   - a failure changes the record only by what the run proved (REVIEW-G):
//     a version its probe found absent, or one the record did not carry
//     and no commit reached, is taken out; a committed version a kill left
//     marked stays marked when the re-run fails before its probe (another
//     process's EXCLUSIVE lock) and the next run records it; a commit that
//     errs keeps the mark;
//   - a store recording a version the binary does not embed is refused
//     aihub-schema-newer by migrate and by the gate, nothing changed;
//   - no schema.json: the gate is off (a deploy.sh-served AIHub starts as
//     before) and migrate refuses; no store: nothing to migrate, nothing
//     created;
//   - a step or task environment is refused.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/fstest"

	deploysql "github.com/silgrid/polyforge/deploy/sql"
	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/crashpoint"
)

// testColumnProbe answers 1 until users carries the column t_note.
const testColumnProbe = `SELECT CASE WHEN (SELECT COUNT(*) FROM pragma_table_info('users') WHERE name='t_note') = 1 THEN 0 ELSE 1 END;
`

// withExtraVersions swaps the embedded tree for the real one plus extra
// version directories (name → file → content) for the test's duration.
func withExtraVersions(t *testing.T, extra map[string]map[string]string) {
	t.Helper()
	m := fstest.MapFS{}
	if err := fs.WalkDir(deploysql.FS, ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		raw, err := fs.ReadFile(deploysql.FS, path)
		if err != nil {
			return err
		}
		m[path] = &fstest.MapFile{Data: raw}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	for v, files := range extra {
		for name, body := range files {
			m[v+"/"+name] = &fstest.MapFile{Data: []byte(body)}
		}
	}
	prev := embeddedSQL
	embeddedSQL = m
	t.Cleanup(func() { embeddedSQL = prev })
}

// migrateRun runs `pf aihub migrate <args>` and answers (exit, stdout, stderr).
func migrateRun(t *testing.T, args ...string) (int, string, string) {
	t.Helper()
	var out, errb bytes.Buffer
	code := migrateMain(args, &out, &errb)
	return code, out.String(), errb.String()
}

// initStore runs `pf aihub init` with the built-in hub's flags into a
// fresh data dir and answers it.
func initStore(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "data")
	keyOut := filepath.Join(t.TempDir(), "key")
	var out, errb bytes.Buffer
	if code := initMain([]string{"--data-dir", dir, "--key-out", keyOut, "--email", "owner@builtin.polyforge.local",
		"--display-name", "Ada Owner", "--role", "admin", "--project", "", "--key-name", "builtin-owner"}, nil, &out, &errb); code != 0 {
		t.Fatalf("init: %d\n%s%s", code, out.String(), errb.String())
	}
	return dir
}

// recordedSchema reads the store's schema.json set.
func recordedSchema(t *testing.T, dir string) []string {
	t.Helper()
	vs, ok, err := readSchema(dir)
	if err != nil || !ok {
		t.Fatalf("schema.json of %s: exists=%v err=%v", dir, ok, err)
	}
	return vs
}

// hasTestColumn answers whether users carries t_note.
func hasTestColumn(t *testing.T, dir string) bool {
	t.Helper()
	db, err := core.OpenMigration(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('users') WHERE name='t_note'`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n == 1
}

// readFile answers a file's bytes, nil when it does not exist.
func readFile(t *testing.T, path string) []byte {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return raw
}

func TestAihubMigrate(t *testing.T) {
	if os.Getenv("PF_AIHUB_CRASH_DIR") != "" {
		t.Skip("the child runs TestAihubCrashChild only")
	}
	embedded, err := embeddedVersions()
	if err != nil {
		t.Fatal(err)
	}
	if len(embedded) == 0 || embedded[0] != "v0.3.0" {
		t.Fatalf("the executor owns the embedded versions from v0.3.0 on, got %v", embedded)
	}
	for _, v := range embedded {
		if k, ok := builtinVersionKey(v); !ok || k[0] < 3 {
			t.Fatalf("%s is below the built-in floor v0.3.0", v)
		}
	}

	t.Run("a store init created records the embedded set and is up to date", func(t *testing.T) {
		dir := initStore(t)
		if got := recordedSchema(t, dir); !reflect.DeepEqual(got, embedded) {
			t.Fatalf("schema.json = %v, want every embedded version from v0.3.0 on: %v", got, embedded)
		}
		if code, out, errb := migrateRun(t, "--data-dir", dir, "--check"); code != 0 || !strings.Contains(out, "up to date") {
			t.Fatalf("--check on a fresh store: %d\n%s%s", code, out, errb)
		}
		if err := schemaGate(dir); err != nil {
			t.Fatalf("the gate must let the server start on a fresh store: %v", err)
		}
	})

	t.Run("a pending version: check lists it, the gate refuses, migrate applies it once", func(t *testing.T) {
		dir := initStore(t)
		withExtraVersions(t, map[string]map[string]string{"v0.9.1": {
			"probe.sql": testColumnProbe, "upgrade.sql": "ALTER TABLE users ADD COLUMN t_note TEXT;\n", "rollback.sql": "SELECT 1;\n"}})
		code, out, _ := migrateRun(t, "--data-dir", dir, "--check")
		if code != migrateExitPending || strings.TrimSpace(out) != "pending v0.9.1" {
			t.Fatalf("--check with v0.9.1 pending: exit %d, out %q; want exit 3 and `pending v0.9.1`", code, out)
		}
		if hasTestColumn(t, dir) || len(recordedSchema(t, dir)) != len(embedded) {
			t.Fatal("--check must change nothing")
		}
		if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-pending") || !strings.Contains(err.Error(), "v0.9.1") {
			t.Fatalf("the gate must refuse a pending version naming it: %v", err)
		}
		code, out, errb := migrateRun(t, "--data-dir", dir)
		if code != 0 || !strings.Contains(out, "applied v0.9.1") {
			t.Fatalf("migrate: %d\n%s%s", code, out, errb)
		}
		if !hasTestColumn(t, dir) {
			t.Fatal("the applied version's change is missing")
		}
		want := append(append([]string(nil), embedded...), "v0.9.1")
		if got := recordedSchema(t, dir); !reflect.DeepEqual(got, want) {
			t.Fatalf("schema.json = %v, want %v", got, want)
		}
		if raw := string(readFile(t, filepath.Join(dir, schemaFile))); strings.Contains(raw, "applying") {
			t.Fatalf("a migrated store's schema.json must carry no applying mark:\n%s", raw)
		}
		if err := schemaGate(dir); err != nil {
			t.Fatalf("the gate must pass once migrated: %v", err)
		}
		if code, out, _ := migrateRun(t, "--data-dir", dir); code != 0 || strings.Contains(out, "applied") {
			t.Fatalf("a re-run must apply nothing: %d %q", code, out)
		}
	})

	t.Run("a failing version commits and records nothing", func(t *testing.T) {
		dir := initStore(t)
		withExtraVersions(t, map[string]map[string]string{"v0.9.1": {
			"probe.sql": testColumnProbe, "upgrade.sql": "ALTER TABLE users ADD COLUMN t_note TEXT;\nINSERT INTO no_such_table VALUES (1);\n", "rollback.sql": "SELECT 1;\n"}})
		code, _, errb := migrateRun(t, "--data-dir", dir)
		if code != 1 || !strings.Contains(errb, "nothing of it applied") {
			t.Fatalf("a failing version must exit 1 naming the rollback: %d %q", code, errb)
		}
		if hasTestColumn(t, dir) || len(recordedSchema(t, dir)) != len(embedded) {
			t.Fatal("a failing version must leave the store and schema.json as they were")
		}
		if raw := string(readFile(t, filepath.Join(dir, schemaFile))); strings.Contains(raw, "applying") || strings.Contains(raw, "v0.9.1") {
			t.Fatalf("a failing version must be taken out of schema.json again:\n%s", raw)
		}
	})

	t.Run("a crash between the commit and schema.json heals on the re-run", func(t *testing.T) {
		dir := initStore(t)
		sqlDir := t.TempDir()
		// ADD COLUMN twice fails: a re-run that executed the script
		// again would refuse
		files := map[string]string{"probe.sql": testColumnProbe, "upgrade.sql": "ALTER TABLE users ADD COLUMN t_note TEXT;\n", "rollback.sql": "SELECT 1;\n"}
		if err := os.MkdirAll(filepath.Join(sqlDir, "v0.9.1"), 0o755); err != nil {
			t.Fatal(err)
		}
		for name, body := range files {
			if err := os.WriteFile(filepath.Join(sqlDir, "v0.9.1", name), []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		crashChild(t, crashMigrateCommitted, "migrate", dir, sqlDir)
		if !hasTestColumn(t, dir) {
			t.Fatal("the child died after the commit: the change must be there")
		}
		if got := recordedSchema(t, dir); got[len(got)-1] != "v0.9.1" || !strings.Contains(string(readFile(t, filepath.Join(dir, schemaFile))), `"applying": "v0.9.1"`) {
			t.Fatalf("the child died after the commit and before the mark went: schema.json must record v0.9.1 marked applying:\n%s", readFile(t, filepath.Join(dir, schemaFile)))
		}
		withExtraVersions(t, map[string]map[string]string{"v0.9.1": files})
		code, out, errb := migrateRun(t, "--data-dir", dir)
		if code != 0 || !strings.Contains(out, "recorded v0.9.1") {
			t.Fatalf("the re-run must record the committed version from its probe: %d\n%s%s", code, out, errb)
		}
		if got := recordedSchema(t, dir); got[len(got)-1] != "v0.9.1" {
			t.Fatalf("schema.json = %v, want v0.9.1 recorded", got)
		}
		if raw := string(readFile(t, filepath.Join(dir, schemaFile))); strings.Contains(raw, "applying") {
			t.Fatalf("the re-run must drop the applying mark:\n%s", raw)
		}
	})

	t.Run("killed after the commit, a re-run that fails before its probe keeps the mark", func(t *testing.T) {
		// REVIEW-G: the failure branch took the version out of schema.json
		// whatever failed — here an EXCLUSIVE lock another process holds
		// fails the re-run's BEGIN before its probe, and the committed
		// v0.9.1 went missing from the record ({"versions": [...]} without it)
		dir := initStore(t)
		files := map[string]string{"probe.sql": testColumnProbe, "upgrade.sql": "ALTER TABLE users ADD COLUMN t_note TEXT;\n", "rollback.sql": "SELECT 1;\n"}
		crashChild(t, crashMigrateCommitted, "migrate", dir, extraSQLDir(t, "v0.9.1", files))
		marked := readFile(t, filepath.Join(dir, schemaFile))
		if !hasTestColumn(t, dir) || !strings.Contains(string(marked), `"applying": "v0.9.1"`) {
			t.Fatalf("the child died after the commit: v0.9.1 must be applied and marked applying:\n%s", marked)
		}
		withExtraVersions(t, map[string]map[string]string{"v0.9.1": files})
		release := lockStore(t, dir)
		code, _, errb := migrateRun(t, "--data-dir", dir)
		release()
		if code != 1 || !strings.Contains(errb, "database is locked") {
			t.Fatalf("a migrate behind another process's EXCLUSIVE lock must fail at its BEGIN: %d %q", code, errb)
		}
		if got := readFile(t, filepath.Join(dir, schemaFile)); !bytes.Equal(got, marked) {
			t.Fatalf("a migrate that failed before its probe must leave schema.json as it found it (v0.9.1 committed, marked applying):\n%s", got)
		}
		code, out, errb := migrateRun(t, "--data-dir", dir)
		if code != 0 || !strings.Contains(out, "recorded v0.9.1") {
			t.Fatalf("the re-run must record the committed version from its probe: %d\n%s%s", code, out, errb)
		}
		want := append(append([]string(nil), embedded...), "v0.9.1")
		if got := recordedSchema(t, dir); !reflect.DeepEqual(got, want) {
			t.Fatalf("schema.json = %v, want %v", got, want)
		}
		if raw := string(readFile(t, filepath.Join(dir, schemaFile))); strings.Contains(raw, "applying") {
			t.Fatalf("the re-run must drop the applying mark:\n%s", raw)
		}
	})

	t.Run("a commit that errs keeps the mark: the version may have committed", func(t *testing.T) {
		// a script that commits itself makes the executor's own commit
		// err although the change is durable — what an fsync failure on
		// the commit frame can do too
		dir := initStore(t)
		files := map[string]string{"probe.sql": testColumnProbe, "upgrade.sql": "ALTER TABLE users ADD COLUMN t_note TEXT;\nCOMMIT;\n", "rollback.sql": "SELECT 1;\n"}
		withExtraVersions(t, map[string]map[string]string{"v0.9.1": files})
		code, _, errb := migrateRun(t, "--data-dir", dir)
		if code != 1 || !strings.Contains(errb, "commit") {
			t.Fatalf("an erring commit must fail the migrate: %d %q", code, errb)
		}
		if !hasTestColumn(t, dir) {
			t.Fatal("the script committed itself: its change must be there")
		}
		if raw := string(readFile(t, filepath.Join(dir, schemaFile))); !strings.Contains(raw, `"applying": "v0.9.1"`) {
			t.Fatalf("a version whose commit erred may be applied: schema.json must keep it marked applying:\n%s", raw)
		}
		files["upgrade.sql"] = "ALTER TABLE users ADD COLUMN t_note TEXT;\n"
		withExtraVersions(t, map[string]map[string]string{"v0.9.1": files})
		if code, out, errb := migrateRun(t, "--data-dir", dir); code != 0 || !strings.Contains(out, "recorded v0.9.1") {
			t.Fatalf("the re-run's probe must find it applied: %d\n%s%s", code, out, errb)
		}
		if raw := string(readFile(t, filepath.Join(dir, schemaFile))); strings.Contains(raw, "applying") {
			t.Fatalf("the re-run must drop the applying mark:\n%s", raw)
		}
	})

	t.Run("a version the record did not carry, failed before its probe, is taken out again", func(t *testing.T) {
		// a malformed expected_deltas fails it before its probe
		dir := initStore(t)
		withExtraVersions(t, map[string]map[string]string{"v0.9.1": {
			"probe.sql": testColumnProbe, "upgrade.sql": "ALTER TABLE users ADD COLUMN t_note TEXT;\n", "expected_deltas": "users -1\n", "rollback.sql": "SELECT 1;\n"}})
		if code, _, errb := migrateRun(t, "--data-dir", dir); code != 1 || !strings.Contains(errb, "malformed") {
			t.Fatalf("a malformed expected_deltas must fail the migrate: %d %q", code, errb)
		}
		if raw := string(readFile(t, filepath.Join(dir, schemaFile))); strings.Contains(raw, "applying") || strings.Contains(raw, "v0.9.1") {
			t.Fatalf("a version the record did not carry must be taken out again:\n%s", raw)
		}
	})

	t.Run("a marked version its probe finds absent and whose script fails is taken out", func(t *testing.T) {
		// marked by a kill before its script ran
		dir := initStore(t)
		good := map[string]string{"probe.sql": testColumnProbe, "upgrade.sql": "ALTER TABLE users ADD COLUMN t_note TEXT;\n", "rollback.sql": "SELECT 1;\n"}
		crashChild(t, crashMigrateIntent, "migrate", dir, extraSQLDir(t, "v0.9.1", good))
		withExtraVersions(t, map[string]map[string]string{"v0.9.1": {
			"probe.sql": testColumnProbe, "upgrade.sql": "ALTER TABLE users ADD COLUMN t_note TEXT;\nINSERT INTO no_such_table VALUES (1);\n", "rollback.sql": "SELECT 1;\n"}})
		if code, _, errb := migrateRun(t, "--data-dir", dir); code != 1 || !strings.Contains(errb, "nothing of it applied") {
			t.Fatalf("a failing script must fail the migrate: %d %q", code, errb)
		}
		if raw := string(readFile(t, filepath.Join(dir, schemaFile))); hasTestColumn(t, dir) || strings.Contains(raw, "applying") || strings.Contains(raw, "v0.9.1") {
			t.Fatalf("a version its probe found absent and whose script rolled back must be taken out:\n%s", raw)
		}
	})

	t.Run("killed at the write-ahead record: an older binary reads a newer store, this one applies it once", func(t *testing.T) {
		dir := initStore(t)
		sqlDir := t.TempDir()
		files := map[string]string{"probe.sql": testColumnProbe, "upgrade.sql": "ALTER TABLE users ADD COLUMN t_note TEXT;\n", "rollback.sql": "SELECT 1;\n"}
		if err := os.MkdirAll(filepath.Join(sqlDir, "v0.9.1"), 0o755); err != nil {
			t.Fatal(err)
		}
		for name, body := range files {
			if err := os.WriteFile(filepath.Join(sqlDir, "v0.9.1", name), []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		crashChild(t, crashMigrateIntent, "migrate", dir, sqlDir)
		if hasTestColumn(t, dir) {
			t.Fatal("the child died before upgrade.sql ran: the change must be absent")
		}
		intent := readFile(t, filepath.Join(dir, schemaFile))
		if got := recordedSchema(t, dir); got[len(got)-1] != "v0.9.1" || !strings.Contains(string(intent), `"applying": "v0.9.1"`) {
			t.Fatalf("the write-ahead record must hold v0.9.1 marked applying before upgrade.sql runs:\n%s", intent)
		}
		// a binary that does not embed v0.9.1 (the real tree alone)
		if code, _, errb := migrateRun(t, "--data-dir", dir, "--check"); code != 1 || !strings.Contains(errb, "aihub-schema-newer") || !strings.Contains(errb, "v0.9.1") {
			t.Fatalf("--check of a binary without v0.9.1: %d %q, want exit 1 aihub-schema-newer naming v0.9.1", code, errb)
		}
		if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-newer") {
			t.Fatalf("the gate of a binary without v0.9.1 must refuse a newer store: %v", err)
		}
		// the binary that embeds it: pending until migrate applies it once
		withExtraVersions(t, map[string]map[string]string{"v0.9.1": files})
		if code, out, _ := migrateRun(t, "--data-dir", dir, "--check"); code != migrateExitPending || strings.TrimSpace(out) != "pending v0.9.1" {
			t.Fatalf("--check with v0.9.1 marked applying: exit %d %q, want exit 3 `pending v0.9.1`", code, out)
		}
		if !bytes.Equal(intent, readFile(t, filepath.Join(dir, schemaFile))) {
			t.Fatal("--check must change nothing")
		}
		if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-pending") || !strings.Contains(err.Error(), "v0.9.1") {
			t.Fatalf("the gate must refuse a version marked applying as pending: %v", err)
		}
		code, out, errb := migrateRun(t, "--data-dir", dir)
		if code != 0 || !strings.Contains(out, "applied v0.9.1") {
			t.Fatalf("the re-run must apply v0.9.1: %d\n%s%s", code, out, errb)
		}
		if !hasTestColumn(t, dir) {
			t.Fatal("v0.9.1's change is missing after the re-run")
		}
		want := append(append([]string(nil), embedded...), "v0.9.1")
		if got := recordedSchema(t, dir); !reflect.DeepEqual(got, want) {
			t.Fatalf("schema.json = %v, want %v", got, want)
		}
		if raw := string(readFile(t, filepath.Join(dir, schemaFile))); strings.Contains(raw, "applying") {
			t.Fatalf("the applied version's mark must be gone:\n%s", raw)
		}
		if code, out, _ := migrateRun(t, "--data-dir", dir); code != 0 || strings.Contains(out, "applied") {
			t.Fatalf("a second re-run must apply nothing: %d %q", code, out)
		}
	})

	t.Run("a pre-applying pf's reader sees the version in flight", func(t *testing.T) {
		// dev.26/27 (af017292, 47681d10) parse schema.json into a struct
		// with versions only (json.Unmarshal ignores applying): the
		// version in flight must be among them, so such a pf answers
		// aihub-schema-newer for a version it does not embed
		dir := initStore(t)
		withExtraVersions(t, map[string]map[string]string{"v0.9.1": {
			"probe.sql": testColumnProbe, "upgrade.sql": "ALTER TABLE users ADD COLUMN t_note TEXT;\n", "rollback.sql": "SELECT 1;\n"}})
		inFlight := append(append([]string(nil), embedded...), "v0.9.1")
		versions, _ := json.Marshal(inFlight)
		raw := []byte(`{"versions":` + string(versions) + `,"applying":"v0.9.1"}` + "\n")
		if err := os.WriteFile(filepath.Join(dir, schemaFile), raw, 0o600); err != nil {
			t.Fatal(err)
		}
		var old struct {
			Versions []string `json:"versions"`
		}
		if err := json.Unmarshal(raw, &old); err != nil || !reflect.DeepEqual(old.Versions, inFlight) {
			t.Fatalf("the versions-only reader: %v %v", old.Versions, err)
		}
		if code, out, _ := migrateRun(t, "--data-dir", dir, "--check"); code != migrateExitPending || strings.TrimSpace(out) != "pending v0.9.1" {
			t.Fatalf("--check of the hand-written record: exit %d %q, want 3 `pending v0.9.1`", code, out)
		}
	})

	t.Run("a store newer than the binary is refused by migrate and the gate", func(t *testing.T) {
		dir := initStore(t)
		if err := writeSchema(dir, append(append([]string(nil), embedded...), "v0.99.0")); err != nil {
			t.Fatal(err)
		}
		before, _ := os.ReadFile(filepath.Join(dir, schemaFile))
		for _, args := range [][]string{{"--data-dir", dir}, {"--data-dir", dir, "--check"}} {
			code, _, errb := migrateRun(t, args...)
			if code != 1 || !strings.Contains(errb, "aihub-schema-newer") || !strings.Contains(errb, "v0.99.0") {
				t.Fatalf("migrate %v on a newer store: %d %q, want exit 1 aihub-schema-newer naming v0.99.0", args, code, errb)
			}
		}
		if after, _ := os.ReadFile(filepath.Join(dir, schemaFile)); !bytes.Equal(before, after) {
			t.Fatal("a refused migrate must leave schema.json as it was")
		}
		if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), "aihub-schema-newer") {
			t.Fatalf("the gate must refuse a newer store: %v", err)
		}
		// init too: it opens the store with this binary's code
		var out, errb bytes.Buffer
		if code := initMain([]string{"--data-dir", dir, "--key-out", filepath.Join(t.TempDir(), "k")}, nil, &out, &errb); code == 0 || !strings.Contains(errb.String(), "aihub-schema-newer") {
			t.Fatalf("init on a newer store must refuse: %d %q", code, errb.String())
		}
	})

	t.Run("no schema.json: the gate is off and migrate refuses; no store: nothing to do", func(t *testing.T) {
		dir := t.TempDir()
		db, err := core.Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		db.Close()
		if err := schemaGate(dir); err != nil {
			t.Fatalf("a store without schema.json (a deploy.sh-served AIHub, the dist store) must start as before: %v", err)
		}
		if code, _, errb := migrateRun(t, "--data-dir", dir); code != 1 || !strings.Contains(errb, "schema.json") {
			t.Fatalf("migrate of a store without schema.json must refuse: %d %q", code, errb)
		}
		if _, err := os.Stat(filepath.Join(dir, schemaFile)); !os.IsNotExist(err) {
			t.Fatal("a refused migrate must write no schema.json")
		}
		missing := filepath.Join(t.TempDir(), "absent")
		if code, out, _ := migrateRun(t, "--data-dir", missing, "--check"); code != 0 || !strings.Contains(out, "nothing to migrate") {
			t.Fatalf("no store: %d %q", code, out)
		}
		if _, err := os.Stat(missing); !os.IsNotExist(err) {
			t.Fatal("migrate of a missing store must create nothing")
		}
	})

	t.Run("init leaves an existing schema.json as it is", func(t *testing.T) {
		dir := initStore(t)
		withExtraVersions(t, map[string]map[string]string{"v0.9.1": {
			"probe.sql": testColumnProbe, "upgrade.sql": "ALTER TABLE users ADD COLUMN t_note TEXT;\n", "rollback.sql": "SELECT 1;\n"}})
		if code, _, _ := migrateRun(t, "--data-dir", dir); code != 0 {
			t.Fatal("migrate")
		}
		before := recordedSchema(t, dir)
		var out, errb bytes.Buffer
		if code := initMain([]string{"--data-dir", dir, "--key-out", filepath.Join(t.TempDir(), "k"), "--email", "owner@builtin.polyforge.local", "--role", "admin", "--project", ""}, nil, &out, &errb); code != 0 {
			t.Fatalf("init re-run: %d %s", code, errb.String())
		}
		if after := recordedSchema(t, dir); !reflect.DeepEqual(before, after) {
			t.Fatalf("init re-run rewrote schema.json: %v -> %v", before, after)
		}
	})
}

// TestAihubUnknownVersionDirectoryFailsClosed: a deploy/sql directory
// name the executor does not classify — neither a v0.x.y (owned from
// v0.3.0 on, deploy.sh's below) nor the retired v2.x line — is an error
// at every reader of the embedded set, never silently skipped: a skipped
// v1.0.0 would be neither applied nor held at the start gate.
func TestAihubUnknownVersionDirectoryFailsClosed(t *testing.T) {
	if _, err := embeddedVersions(); err != nil {
		t.Fatalf("the repo's own deploy/sql must classify: %v", err)
	}
	for _, name := range []string{"v1.0.0", "v0.4.0-rc.1", "v2.21.0", "v3.0.0", "v0.03.0"} {
		t.Run(name, func(t *testing.T) {
			dir := initStore(t)
			withExtraVersions(t, map[string]map[string]string{name: {"probe.sql": "SELECT 0;\n", "upgrade.sql": "SELECT 1;\n"}})
			if _, err := embeddedVersions(); err == nil || !strings.Contains(err.Error(), name) {
				t.Fatalf("embeddedVersions with deploy/sql/%s: %v, want an error naming it", name, err)
			}
			if err := schemaGate(dir); err == nil || !strings.Contains(err.Error(), name) {
				t.Fatalf("the start gate with deploy/sql/%s: %v, want a refusal naming it", name, err)
			}
			if code, out, errb := migrateRun(t, "--data-dir", dir, "--check"); code != 1 || !strings.Contains(errb, name) {
				t.Fatalf("migrate --check with deploy/sql/%s: %d\n%s%s", name, code, out, errb)
			}
		})
	}
}

// TestAihubLocalEntriesRefuseStepEnv: every local store entry refuses a
// step or task environment before it touches anything.
func TestAihubLocalEntriesRefuseStepEnv(t *testing.T) {
	dir := initStore(t)
	snap := filepath.Join(t.TempDir(), "snap")
	if _, err := Snapshot(dir, snap); err != nil {
		t.Fatal(err)
	}
	for _, marker := range []string{"PF_WI_ID", "PF_TASK_ID"} {
		t.Run(marker, func(t *testing.T) {
			t.Setenv(marker, "wi_test")
			for name, run := range map[string]func() (int, string){
				"migrate": func() (int, string) {
					c, _, e := migrateRun(t, "--data-dir", dir, "--check")
					return c, e
				},
				"snapshot": func() (int, string) {
					var o, e bytes.Buffer
					c := snapshotMain([]string{"--data-dir", dir, "--out", filepath.Join(t.TempDir(), "s")}, &o, &e)
					return c, e.String()
				},
				"restore": func() (int, string) {
					var o, e bytes.Buffer
					c := restoreMain([]string{"--data-dir", dir, "--from", snap, "--aside", filepath.Join(t.TempDir(), "q")}, &o, &e)
					return c, e.String()
				},
				"init": func() (int, string) {
					var o, e bytes.Buffer
					c := initMain([]string{"--data-dir", dir, "--key-out", filepath.Join(t.TempDir(), "k")}, nil, &o, &e)
					return c, e.String()
				},
			} {
				code, errb := run()
				if code == 0 || !strings.Contains(errb, marker) {
					t.Fatalf("%s under %s: exit %d %q, want a refusal naming the marker", name, marker, code, errb)
				}
			}
		})
	}
}

// extraSQLDir writes one extra version directory (name → its files) into
// a fresh directory a crash child reads its tree from, and answers it.
func extraSQLDir(t *testing.T, name string, files map[string]string) string {
	t.Helper()
	sqlDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(sqlDir, name), 0o755); err != nil {
		t.Fatal(err)
	}
	for file, body := range files {
		if err := os.WriteFile(filepath.Join(sqlDir, name, file), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return sqlDir
}

// lockStore holds an EXCLUSIVE lock on the store's database from another
// process (the test binary's TestAihubCrashChild, op "lock") until release
// runs: a migrate meanwhile fails at its BEGIN IMMEDIATE (SQLITE_BUSY once
// the executor's busy_timeout ran out), before any probe.
func lockStore(t *testing.T, dir string) (release func()) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestAihubCrashChild$", "-test.count=1")
	cmd.Env = append(os.Environ(), "PF_AIHUB_CRASH_OP=lock", "PF_AIHUB_CRASH_DIR="+dir)
	var errb bytes.Buffer
	cmd.Stderr = &errb
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var once sync.Once
	release = func() {
		once.Do(func() {
			stdin.Close()
			if err := cmd.Wait(); err != nil {
				t.Errorf("the lock holder: %v\n%s", err, errb.String())
			}
		})
	}
	t.Cleanup(release)
	if line, err := bufio.NewReader(stdout).ReadString('\n'); err != nil || line != "locked\n" {
		release()
		t.Fatalf("the lock holder did not take the lock: %q %v", line, err)
	}
	return release
}

// crashChild runs one store entry in a child process that SIGKILLs
// itself at point (PF_CRASH_AT) and asserts it died there. op is
// "migrate" (dir, the extra SQL tree), "snapshot" (dir, out) or
// "restore" (dir, from, aside).
func crashChild(t *testing.T, point, op string, args ...string) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestAihubCrashChild$", "-test.count=1")
	cmd.Env = append(os.Environ(),
		"PF_AIHUB_CRASH_OP="+op,
		"PF_AIHUB_CRASH_DIR="+args[0],
		"PF_AIHUB_CRASH_ARG1="+args[1],
		crashpoint.EnvVar+"="+point,
	)
	if len(args) > 2 {
		cmd.Env = append(cmd.Env, "PF_AIHUB_CRASH_ARG2="+args[2])
	}
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatalf("the child completed instead of dying at %s:\n%s", point, out)
	}
	if ws, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); !ok || !ws.Signaled() || ws.Signal() != syscall.SIGKILL {
		t.Fatalf("the child did not die of the crash point %s: %v\n%s", point, err, out)
	}
}

// TestAihubCrashChild is the child half of the crash tests: it runs the
// entry the crash point kills and never returns normally — except op
// "lock" (lockStore), which holds an EXCLUSIVE lock on the store's
// database until its stdin closes.
func TestAihubCrashChild(t *testing.T) {
	dir := os.Getenv("PF_AIHUB_CRASH_DIR")
	if dir == "" {
		t.Skip("not the crash child")
	}
	arg1, arg2 := os.Getenv("PF_AIHUB_CRASH_ARG1"), os.Getenv("PF_AIHUB_CRASH_ARG2")
	var out, errb bytes.Buffer
	switch os.Getenv("PF_AIHUB_CRASH_OP") {
	case "migrate":
		extra, err := os.ReadDir(arg1)
		if err != nil {
			t.Fatal(err)
		}
		files := map[string]map[string]string{}
		for _, e := range extra {
			files[e.Name()] = map[string]string{}
			entries, _ := os.ReadDir(filepath.Join(arg1, e.Name()))
			for _, f := range entries {
				raw, _ := os.ReadFile(filepath.Join(arg1, e.Name(), f.Name()))
				files[e.Name()][f.Name()] = string(raw)
			}
		}
		withExtraVersions(t, files)
		migrateMain([]string{"--data-dir", dir}, &out, &errb)
	case "snapshot":
		snapshotMain([]string{"--data-dir", dir, "--out", arg1}, &out, &errb)
	case "restore":
		restoreMain([]string{"--data-dir", dir, "--from", arg1, "--aside", arg2}, &out, &errb)
	case "lock":
		db, err := core.OpenMigration(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		ctx := context.Background()
		conn, err := db.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		if _, err := conn.ExecContext(ctx, "BEGIN EXCLUSIVE"); err != nil {
			t.Fatal(err)
		}
		fmt.Fprintln(os.Stdout, "locked")
		_, _ = io.Copy(io.Discard, os.Stdin)
		if _, err := conn.ExecContext(ctx, "ROLLBACK"); err != nil {
			t.Fatal(err)
		}
		return
	}
	t.Fatalf("the crash child completed (no crash at %s):\n%s%s", os.Getenv(crashpoint.EnvVar), out.String(), errb.String())
}
