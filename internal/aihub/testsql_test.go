//go:build aihub_testsql

package aihub

// testsql_test.go — the built-in AIHub's data-safety round trip with the
// aihub_testsql tag (polyforge#286; run it with
// `GOWORK=off go test -tags aihub_testsql ./internal/aihub/...`). Hub A is
// cmd/aihub built without the tag, hub B the same tree built with it
// (testsql.go: one version more). On a store A created, with data:
//
//   - A's store records no test version (the default build carries none);
//   - A has nothing pending; B has testSQLVersion pending;
//   - snapshot, then B migrates: the version is applied and recorded, the
//     existing rows untouched;
//   - rolled back to A: migrate, --check, init and the server all refuse
//     the store aihub-schema-newer, and it stays as B left it;
//   - the snapshot restored (by A): A finds the store up to date, its
//     schema and rows those of before the upgrade (a logical dump), and B
//     finds the version pending again.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
)

// buildHub builds cmd/aihub into dir/name with exactly tags ("" = the
// default build; on the command line it overrides any -tags in GOFLAGS).
func buildHub(t *testing.T, dir, name, tags string) string {
	t.Helper()
	bin := filepath.Join(dir, name)
	build := exec.Command("go", "build", "-tags="+tags, "-o", bin, "./cmd/aihub")
	build.Dir = filepath.Join("..", "..")
	build.Env = append(os.Environ(), "GOWORK=off")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build -tags=%q ./cmd/aihub: %v\n%s", tags, err, out)
	}
	return bin
}

// hubRun runs a hub binary with a bare environment (a temporary HOME, no
// step or task marker) and answers (exit, stdout, stderr); a run past the
// deadline is killed and fails the test.
func hubRun(t *testing.T, bin string, args ...string) (int, string, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + t.TempDir()}
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	err := cmd.Run()
	if ctx.Err() != nil {
		t.Fatalf("%s %v: still running after 60 s (killed)\n%s%s", filepath.Base(bin), args, out.String(), errb.String())
	}
	code := 0
	if err != nil {
		exit, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("%s %v: %v", filepath.Base(bin), args, err)
		}
		code = exit.ExitCode()
	}
	return code, out.String(), errb.String()
}

// storeDump answers the sha256 of a logical dump of the store's database:
// every schema object, then every table's rows, sorted — equal for equal
// schema and data whatever the file's page layout.
func storeDump(t *testing.T, dir string) string {
	t.Helper()
	db, err := core.OpenMigration(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var b strings.Builder
	rows, err := db.Query(`SELECT type, name, COALESCE(sql, '') FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`)
	if err != nil {
		t.Fatal(err)
	}
	var tables []string
	for rows.Next() {
		var typ, name, text string
		if err := rows.Scan(&typ, &name, &text); err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(&b, "%s %s %s\n", typ, name, text)
		if typ == "table" {
			tables = append(tables, name)
		}
	}
	if err := rows.Close(); err != nil {
		t.Fatal(err)
	}
	for _, name := range tables {
		r, err := db.Query(`SELECT * FROM "` + name + `"`)
		if err != nil {
			t.Fatalf("dump %s: %v", name, err)
		}
		cols, err := r.Columns()
		if err != nil {
			t.Fatal(err)
		}
		var lines []string
		for r.Next() {
			vals := make([]any, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			if err := r.Scan(ptrs...); err != nil {
				t.Fatal(err)
			}
			lines = append(lines, fmt.Sprintf("%#v", vals))
		}
		if err := r.Close(); err != nil {
			t.Fatal(err)
		}
		sort.Strings(lines)
		fmt.Fprintf(&b, "%s %d\n%s\n", name, len(lines), strings.Join(lines, "\n"))
	}
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:])
}

// hasTestSQLMarker answers whether the store carries testSQLVersion's table.
func hasTestSQLMarker(t *testing.T, dir string) bool {
	t.Helper()
	db, err := core.OpenMigration(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'aihub_testsql_marker'`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n == 1
}

func TestAihubTestSQLRollback(t *testing.T) {
	if os.Getenv("PF_AIHUB_CRASH_DIR") != "" {
		t.Skip("the child runs TestAihubCrashChild only")
	}
	if testing.Short() {
		t.Skip("build+exec integration test")
	}
	bins := t.TempDir()
	hubA := buildHub(t, bins, "aihub-a", "")
	hubB := buildHub(t, bins, "aihub-b", "aihub_testsql")

	root := t.TempDir()
	data := filepath.Join(root, "data")
	snap := filepath.Join(root, "snapshots", "s1")
	aside := filepath.Join(root, "quarantine", "q1")
	initArgs := []string{"init", "--data-dir", data, "--key-out", filepath.Join(root, "key"), "--email", "owner@builtin.polyforge.local",
		"--display-name", "Ada Owner", "--role", "admin", "--project", "", "--key-name", "builtin-owner"}
	if code, out, errb := hubRun(t, hubA, initArgs...); code != 0 {
		t.Fatalf("A init: %d\n%s%s", code, out, errb)
	}
	addUsers(t, data, "early", 3)
	before := storeDump(t, data)
	beforeSchema := recordedSchema(t, data)
	beforeUsers := countUsers(t, data)
	for _, v := range beforeSchema {
		if v == testSQLVersion {
			t.Fatalf("the default build A must not embed %s: its store records %v", testSQLVersion, beforeSchema)
		}
	}

	// A has nothing to apply; B has exactly its one version more.
	if code, out, errb := hubRun(t, hubA, "migrate", "--data-dir", data, "--check"); code != 0 || !strings.Contains(out, "up to date") {
		t.Fatalf("A migrate --check on its own store: %d %q %q, want 0 up to date", code, out, errb)
	}
	if code, out, errb := hubRun(t, hubB, "migrate", "--data-dir", data, "--check"); code != migrateExitPending || out != "pending "+testSQLVersion+"\n" {
		t.Fatalf("B migrate --check on A's store: %d %q %q, want %d and pending %s alone", code, out, errb, migrateExitPending, testSQLVersion)
	}

	// The upgrade: snapshot first, then B migrates.
	if code, out, errb := hubRun(t, hubB, "snapshot", "--data-dir", data, "--out", snap); code != 0 {
		t.Fatalf("B snapshot: %d\n%s%s", code, out, errb)
	}
	if code, out, errb := hubRun(t, hubB, "migrate", "--data-dir", data); code != 0 || !strings.Contains(out, "applied "+testSQLVersion) {
		t.Fatalf("B migrate: %d %q %q, want 0 and applied %s", code, out, errb, testSQLVersion)
	}
	if got := recordedSchema(t, data); len(got) != len(beforeSchema)+1 || got[len(got)-1] != testSQLVersion {
		t.Fatalf("after B's migrate schema.json = %v, want %v and %s", got, beforeSchema, testSQLVersion)
	}
	if !hasTestSQLMarker(t, data) || countUsers(t, data) != beforeUsers {
		t.Fatalf("B's migrate must add its table and keep the rows (users %d, want %d)", countUsers(t, data), beforeUsers)
	}
	if code, out, errb := hubRun(t, hubB, "migrate", "--data-dir", data, "--check"); code != 0 {
		t.Fatalf("B migrate --check after its migrate: %d %q %q, want 0", code, out, errb)
	}

	// Rolled back to A: every opener refuses the newer store and changes nothing.
	migrated := storeDump(t, data)
	migratedRecord := readFile(t, filepath.Join(data, schemaFile))
	refusals := [][]string{
		{"migrate", "--data-dir", data},
		{"migrate", "--data-dir", data, "--check"},
		initArgs,
		{"--data-dir", data, "--listen", "127.0.0.1:0"},
	}
	for _, args := range refusals {
		code, out, errb := hubRun(t, hubA, args...)
		if code != 1 || !strings.Contains(errb, "aihub-schema-newer") || !strings.Contains(errb, testSQLVersion) {
			t.Fatalf("A %v on B's store: %d %q %q, want exit 1 aihub-schema-newer naming %s", args, code, out, errb, testSQLVersion)
		}
		if storeDump(t, data) != migrated || !bytes.Equal(readFile(t, filepath.Join(data, schemaFile)), migratedRecord) {
			t.Fatalf("A %v must leave B's store as it was", args)
		}
	}

	// The rollback: A restores the snapshot taken before the upgrade.
	if code, out, errb := hubRun(t, hubA, "restore", "--data-dir", data, "--from", snap, "--aside", aside); code != 0 {
		t.Fatalf("A restore: %d\n%s%s", code, out, errb)
	}
	if got := storeDump(t, data); got != before {
		t.Fatal("the restored store's schema and rows must be those of before the upgrade")
	}
	if got := recordedSchema(t, data); strings.Join(got, " ") != strings.Join(beforeSchema, " ") {
		t.Fatalf("the restored schema.json = %v, want %v", got, beforeSchema)
	}
	if hasTestSQLMarker(t, data) || !hasTestSQLMarker(t, aside) {
		t.Fatal("the marker table must be gone from the restored store and kept in the aside")
	}
	if code, out, errb := hubRun(t, hubA, "migrate", "--data-dir", data, "--check"); code != 0 || !strings.Contains(out, "up to date") {
		t.Fatalf("A migrate --check after the restore: %d %q %q, want 0 up to date", code, out, errb)
	}
	if code, out, errb := hubRun(t, hubB, "migrate", "--data-dir", data, "--check"); code != migrateExitPending || out != "pending "+testSQLVersion+"\n" {
		t.Fatalf("B migrate --check after the restore: %d %q %q, want %d and pending %s again", code, out, errb, migrateExitPending, testSQLVersion)
	}
}
