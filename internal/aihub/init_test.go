package aihub

// init_test.go: the local init entry `pf aihub init`. TestAihubInit:
// the plaintext lands in the 0600 --key-out file and matches the store's
// unrevoked key; a step or task environment is refused; a retry
// reissues (Q2) without duplicating the user; the bootstrap-admin key
// file is neither read nor written; the entry refuses beside a live
// server's lock; the plaintext never reaches stdout.
//
// TestAihubInitIdentityFlags: the defaults are exactly the dist
// workstation's identity (writer, project workstation, the fixed key
// name); the built-in hub's flags create an admin with no project,
// found again by its email; every init records schema.json (one path:
// no caller opts out).

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
)

// initRun runs `pf aihub init --data-dir D --key-out K` and answers
// (exit, stdout, stderr).
func initRun(t *testing.T, dataDir, keyOut string) (int, string, string) {
	t.Helper()
	var out, errb bytes.Buffer
	code := initMain([]string{"--data-dir", dataDir, "--key-out", keyOut}, nil, &out, &errb)
	return code, out.String(), errb.String()
}

// initStoreKeys reads the unrevoked key hashes of the store's one user.
func initStoreKeys(t *testing.T, dataDir string) map[string]string {
	t.Helper()
	db, err := core.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	rows, err := db.Query(`SELECT key_hash, name FROM api_keys WHERE revoked_at IS NULL`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var hash, name string
		if err := rows.Scan(&hash, &name); err != nil {
			t.Fatal(err)
		}
		out[hash] = name
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestAihubInit(t *testing.T) {
	t.Run("the plaintext lands in the 0600 key file and matches the store", func(t *testing.T) {
		dir := t.TempDir()
		keyOut := filepath.Join(t.TempDir(), "init.key")
		code, out, errb := initRun(t, dir, keyOut)
		if code != 0 {
			t.Fatalf("pf aihub init on an empty store must exit 0 (code %d):\n%s%s", code, out, errb)
		}
		fi, err := os.Stat(keyOut)
		if err != nil || fi.Mode().Perm() != 0o600 {
			t.Fatalf("the key file's mode = %v (%v), want 0600", fi.Mode().Perm(), err)
		}
		raw, err := os.ReadFile(keyOut)
		if err != nil {
			t.Fatal(err)
		}
		key := strings.TrimSpace(string(raw))
		if key == "" {
			t.Fatal("the key file must carry the plaintext")
		}
		keys := initStoreKeys(t, dir)
		if _, ok := keys[core.Sha256Hex(key)]; !ok {
			t.Fatalf("the key file's plaintext must match the store's unrevoked key (store has %v)", keys)
		}
		// the plaintext is a credential: it must never reach stdout or
		// the diagnostics
		if strings.Contains(out, key) || strings.Contains(errb, key) {
			t.Fatal("the issued plaintext must never reach stdout or stderr")
		}
	})

	t.Run("a step or task environment is refused", func(t *testing.T) {
		for _, marker := range []string{"PF_WI_ID", "PF_TASK_ID"} {
			t.Setenv(marker, "wi_test")
			dir := t.TempDir()
			keyOut := filepath.Join(t.TempDir(), "init.key")
			code, _, errb := initRun(t, dir, keyOut)
			if code == 0 {
				t.Fatalf("%s set: the init entry must refuse to run (it is the workstation boot's own entry, never a step's)", marker)
			}
			if !strings.Contains(errb, marker) {
				t.Fatalf("the refusal must name the marker %s: %q", marker, errb)
			}
			if _, err := os.Stat(filepath.Join(dir, "aihub.db")); !os.IsNotExist(err) {
				t.Fatalf("a refused run must open no store: %v", err)
			}
			t.Setenv(marker, "")
		}
	})

	t.Run("a retry reissues the key without duplicating the user", func(t *testing.T) {
		dir := t.TempDir()
		key1 := filepath.Join(t.TempDir(), "init.key")
		if code, out, errb := initRun(t, dir, key1); code != 0 {
			t.Fatalf("first run: %d:\n%s%s", code, out, errb)
		}
		first, err := os.ReadFile(key1)
		if err != nil {
			t.Fatal(err)
		}
		key2 := filepath.Join(t.TempDir(), "init-2.key")
		if code, out, errb := initRun(t, dir, key2); code != 0 {
			t.Fatalf("retry: %d:\n%s%s", code, out, errb)
		}
		second, err := os.ReadFile(key2)
		if err != nil {
			t.Fatal(err)
		}
		if strings.TrimSpace(string(first)) == strings.TrimSpace(string(second)) {
			t.Fatal("a retry must issue a fresh key (the lost plaintext is unrecoverable, Q2)")
		}
		db, err := core.Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var users, revoked int
		if err := db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&users); err != nil || users != 1 {
			t.Fatalf("users = %d (%v), want exactly 1 — a retry must find, never duplicate", users, err)
		}
		if err := db.QueryRow(`SELECT COUNT(*) FROM api_keys WHERE revoked_at IS NOT NULL`).Scan(&revoked); err != nil || revoked != 1 {
			t.Fatalf("revoked = %d (%v), want 1 — the retry must revoke the same-named key (Q2)", revoked, err)
		}
	})

	t.Run("bootstrap-admin.key is neither read nor written", func(t *testing.T) {
		dir := t.TempDir()
		// a decoy from an unrelated earlier action: the entry must not
		// consume or touch it
		decoy := filepath.Join(dir, "bootstrap-admin.key")
		if err := os.WriteFile(decoy, []byte("decoy-not-a-real-key\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		keyOut := filepath.Join(t.TempDir(), "init.key")
		if code, out, errb := initRun(t, dir, keyOut); code != 0 {
			t.Fatalf("init: %d:\n%s%s", code, out, errb)
		}
		raw, err := os.ReadFile(decoy)
		if err != nil || string(raw) != "decoy-not-a-real-key\n" {
			t.Fatalf("bootstrap-admin.key must stay untouched (got %q, %v)", raw, err)
		}
		key, err := os.ReadFile(keyOut)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(key), "decoy") {
			t.Fatal("the issued key must be fresh, never read from bootstrap-admin.key")
		}
	})

	t.Run("refuses beside a live server's lock", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatal(err)
		}
		f, err := os.OpenFile(filepath.Join(dir, "service.lock"), os.O_CREATE|os.O_RDWR, 0o640)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
			t.Fatal(err)
		}
		defer syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		keyOut := filepath.Join(t.TempDir(), "init.key")
		code, _, errb := initRun(t, dir, keyOut)
		if code == 0 {
			t.Fatal("the entry must refuse while the server holds the single-active lock")
		}
		if !strings.Contains(errb, "service.lock") {
			t.Fatalf("the refusal must name the lock: %q", errb)
		}
	})

	t.Run("no --key-out refuses before anything is written", func(t *testing.T) {
		dir := t.TempDir()
		var out, errb bytes.Buffer
		code := initMain([]string{"--data-dir", dir}, nil, &out, &errb)
		if code == 0 {
			t.Fatal("without --key-out the plaintext has nowhere to go — the entry must refuse")
		}
		if !strings.Contains(errb.String(), "--key-out") {
			t.Fatalf("the refusal must name --key-out: %q", errb.String())
		}
		if _, err := os.Stat(filepath.Join(dir, "aihub.db")); !os.IsNotExist(err) {
			t.Fatalf("the refusal must happen before the store is opened: %v", err)
		}
	})
}

// initIdentity reads the store's one user, its unrevoked key names and
// its project memberships.
func initIdentity(t *testing.T, dataDir string) (role, name, email string, keys, memberships []string) {
	t.Helper()
	db, err := core.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var id string
	if err := db.QueryRow(`SELECT id, role, display_name, email FROM users`).Scan(&id, &role, &name, &email); err != nil {
		t.Fatalf("the store must carry exactly one user: %v", err)
	}
	for q, out := range map[string]*[]string{
		`SELECT name FROM api_keys WHERE user_id=?1 AND revoked_at IS NULL ORDER BY name`:                                          &keys,
		`SELECT p.name || ':' || m.role FROM project_members m JOIN projects p ON p.id=m.project_id WHERE m.user_id=?1 ORDER BY 1`: &memberships,
	} {
		rows, err := db.Query(q, id)
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			var v string
			if err := rows.Scan(&v); err != nil {
				t.Fatal(err)
			}
			*out = append(*out, v)
		}
		rows.Close()
	}
	return role, name, email, keys, memberships
}

func TestAihubInitIdentityFlags(t *testing.T) {
	t.Run("the defaults are the dist workstation's identity", func(t *testing.T) {
		dir := t.TempDir()
		if code, out, errb := initRun(t, dir, filepath.Join(t.TempDir(), "k")); code != 0 {
			t.Fatalf("init: %d\n%s%s", code, out, errb)
		}
		role, name, email, keys, members := initIdentity(t, dir)
		if role != "writer" || name != InitUserDisplayName || email != InitUserEmail ||
			strings.Join(keys, ",") != InitKeyName || strings.Join(members, ",") != InitProjectName+":maintainer" {
			t.Fatalf("identity = role %s, name %s, email %s, keys %v, memberships %v — want the dist workstation's", role, name, email, keys, members)
		}
		// the default run records every embedded version, and the store
		// passes the migrate check and the server's start gate
		embedded, _ := embeddedVersions()
		if got := recordedSchema(t, dir); strings.Join(got, ",") != strings.Join(embedded, ",") {
			t.Fatalf("schema.json = %v, want %v", got, embedded)
		}
		if code, out, errb := migrateRun(t, "--data-dir", dir, "--check"); code != 0 {
			t.Fatalf("migrate --check after the default init: %d\n%s%s", code, out, errb)
		}
		if err := schemaGate(dir); err != nil {
			t.Fatalf("the start gate must pass on the default init's store: %v", err)
		}
	})

	t.Run("the built-in hub's flags: an admin, no project, found again by its email", func(t *testing.T) {
		dir := t.TempDir()
		args := func(display string) []string {
			return []string{"--data-dir", dir, "--key-out", filepath.Join(t.TempDir(), "k"), "--email", "owner@builtin.polyforge.local",
				"--display-name", display, "--role", "admin", "--project", "", "--key-name", "builtin-owner"}
		}
		var out, errb bytes.Buffer
		if code := initMain(args("Ada Owner"), nil, &out, &errb); code != 0 {
			t.Fatalf("init: %d\n%s%s", code, out.String(), errb.String())
		}
		role, name, email, keys, members := initIdentity(t, dir)
		if role != "admin" || name != "Ada Owner" || email != "owner@builtin.polyforge.local" || strings.Join(keys, ",") != "builtin-owner" || len(members) != 0 {
			t.Fatalf("identity = role %s, name %s, email %s, keys %v, memberships %v", role, name, email, keys, members)
		}
		db, err := core.Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		var projects int
		_ = db.QueryRow(`SELECT COUNT(*) FROM projects`).Scan(&projects)
		db.Close()
		if projects != 0 {
			t.Fatalf("an empty --project must create no project (found %d)", projects)
		}
		// the schema set: every embedded version the binary carries
		embedded, _ := embeddedVersions()
		got, ok, err := readSchema(dir)
		if err != nil || !ok || strings.Join(got, ",") != strings.Join(embedded, ",") {
			t.Fatalf("schema.json = %v (exists %v, %v), want %v", got, ok, err, embedded)
		}
		fi, err := os.Stat(filepath.Join(dir, schemaFile))
		if err != nil || fi.Mode().Perm() != 0o600 {
			t.Fatalf("schema.json mode = %v (%v), want 0600", fi.Mode().Perm(), err)
		}
		// a re-run (a renamed owner) finds the same user; the same-named
		// key is revoked and reissued
		out.Reset()
		errb.Reset()
		if code := initMain(args("Renamed"), nil, &out, &errb); code != 0 {
			t.Fatalf("re-run: %d\n%s%s", code, out.String(), errb.String())
		}
		if !strings.Contains(out.String(), "already there") {
			t.Fatalf("the re-run must report the found user: %q", out.String())
		}
		if _, name, _, keys, _ := initIdentity(t, dir); name != "Ada Owner" || len(keys) != 1 {
			t.Fatalf("the re-run must keep the one user and one live key: name %s keys %v", name, keys)
		}
	})

	t.Run("a --key-out in a missing directory is refused before anything is written", func(t *testing.T) {
		dir := t.TempDir()
		var out, errb bytes.Buffer
		if code := initMain([]string{"--data-dir", dir, "--key-out", filepath.Join(t.TempDir(), "absent", "k")}, nil, &out, &errb); code != 2 || !strings.Contains(errb.String(), "--key-out") {
			t.Fatalf("a missing key directory: %d %q, want exit 2 naming --key-out", code, errb.String())
		}
		if _, err := os.Stat(filepath.Join(dir, "aihub.db")); !os.IsNotExist(err) {
			t.Fatalf("the refusal must open no store: %v", err)
		}
	})

	t.Run("a bad --role is refused before the store is opened", func(t *testing.T) {
		dir := t.TempDir()
		var out, errb bytes.Buffer
		if code := initMain([]string{"--data-dir", dir, "--key-out", filepath.Join(t.TempDir(), "k"), "--role", "owner"}, nil, &out, &errb); code != 2 || !strings.Contains(errb.String(), "--role") {
			t.Fatalf("--role owner: %d %q, want exit 2 naming --role", code, errb.String())
		}
		if _, err := os.Stat(filepath.Join(dir, "aihub.db")); !os.IsNotExist(err) {
			t.Fatalf("a refused --role must open no store: %v", err)
		}
	})

	t.Run("a failed init on a new store leaves its schema set recorded", func(t *testing.T) {
		// the identity transaction fails after core.Open created the
		// database: the store must still carry schema.json, or every later
		// `migrate --check` refuses it as unrecorded
		dir := t.TempDir()
		var out, errb bytes.Buffer
		if code := initMain([]string{"--data-dir", dir, "--key-out", filepath.Join(t.TempDir(), "k"), "--project", "Bad Name"}, nil, &out, &errb); code != 1 {
			t.Fatalf("init --project 'Bad Name': %d %q, want exit 1", code, errb.String())
		}
		if _, err := os.Stat(filepath.Join(dir, dbFile)); err != nil {
			t.Fatalf("the failed init must have opened the store: %v", err)
		}
		if code, out, errb := migrateRun(t, "--data-dir", dir, "--check"); code != 0 {
			t.Fatalf("migrate --check after a failed init: %d\n%s%s", code, out, errb)
		}
	})

	t.Run("an orphan schema.json without a database is replaced by the embedded set", func(t *testing.T) {
		// a killed init can leave schema.json before core.Open created the
		// database; a pf with another embedded set must still initialize
		dir := t.TempDir()
		if err := writeSchema(dir, []string{"v0.99.0"}); err != nil {
			t.Fatal(err)
		}
		if code, out, errb := initRun(t, dir, filepath.Join(t.TempDir(), "k")); code != 0 {
			t.Fatalf("init over an orphan schema.json: %d\n%s%s", code, out, errb)
		}
		embedded, _ := embeddedVersions()
		if got := recordedSchema(t, dir); strings.Join(got, ",") != strings.Join(embedded, ",") {
			t.Fatalf("schema.json = %v, want %v", got, embedded)
		}
	})
}

// TestAihubInitUserID — the built-in AIHub's delete: `--user-id` keeps the administrator's id across a new empty
// store. Absent by its email, the user is created with exactly that id;
// found with the same id, it is the plain re-run; found with another id
// (or the id taken by another email), the init is refused
// aihub-identity-mismatch with nothing written — a Cell never changes
// its user in place, so a new id would strand the daemon's binding.
func TestAihubInitUserID(t *testing.T) {
	args := func(dir, email, id string) []string {
		return []string{"--data-dir", dir, "--key-out", filepath.Join(t.TempDir(), "k"), "--email", email,
			"--display-name", "Ada Owner", "--role", "admin", "--project", "", "--key-name", "builtin-owner", "--user-id", id}
	}
	userOf := func(t *testing.T, dir, email string) string {
		t.Helper()
		db, err := core.Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var id string
		if err := db.QueryRow(`SELECT id FROM users WHERE email=?1`, email).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}

	t.Run("a new store creates the user with the given id, a re-run finds it", func(t *testing.T) {
		dir := t.TempDir()
		var out, errb bytes.Buffer
		if code := initMain(args(dir, "owner@builtin.polyforge.local", "usr_Kept0123"), nil, &out, &errb); code != 0 {
			t.Fatalf("init --user-id: %d\n%s%s", code, out.String(), errb.String())
		}
		if got := userOf(t, dir, "owner@builtin.polyforge.local"); got != "usr_Kept0123" {
			t.Fatalf("the created user's id = %s, want usr_Kept0123", got)
		}
		if !strings.Contains(out.String(), "created the user usr_Kept0123") {
			t.Fatalf("stdout must name the created user: %q", out.String())
		}
		out.Reset()
		errb.Reset()
		if code := initMain(args(dir, "owner@builtin.polyforge.local", "usr_Kept0123"), nil, &out, &errb); code != 0 || !strings.Contains(out.String(), "already there") {
			t.Fatalf("the re-run with the same id: %d %q %q", code, out.String(), errb.String())
		}
		if _, _, _, keys, _ := initIdentity(t, dir); len(keys) != 1 {
			t.Fatalf("one live key after the re-run, got %v", keys)
		}
	})

	t.Run("a user found with another id is refused, nothing written", func(t *testing.T) {
		dir := t.TempDir()
		var out, errb bytes.Buffer
		if code := initMain(args(dir, "owner@builtin.polyforge.local", "usr_First0001"), nil, &out, &errb); code != 0 {
			t.Fatalf("init: %d\n%s%s", code, out.String(), errb.String())
		}
		before := initStoreKeys(t, dir)
		out.Reset()
		errb.Reset()
		if code := initMain(args(dir, "owner@builtin.polyforge.local", "usr_Other0002"), nil, &out, &errb); code != 1 || !strings.Contains(errb.String(), "aihub-identity-mismatch") {
			t.Fatalf("a different id: %d %q, want exit 1 with aihub-identity-mismatch", code, errb.String())
		}
		after := initStoreKeys(t, dir)
		if len(after) != len(before) {
			t.Fatalf("the refused init must leave the keys as they were: %v → %v", before, after)
		}
		for hash := range before {
			if _, ok := after[hash]; !ok {
				t.Fatal("the refused init revoked the live key")
			}
		}
	})

	t.Run("an id another email holds is refused", func(t *testing.T) {
		dir := t.TempDir()
		var out, errb bytes.Buffer
		if code := initMain(args(dir, "someone@example.test", "usr_Taken0001"), nil, &out, &errb); code != 0 {
			t.Fatalf("init: %d\n%s%s", code, out.String(), errb.String())
		}
		errb.Reset()
		if code := initMain(args(dir, "owner@builtin.polyforge.local", "usr_Taken0001"), nil, &out, &errb); code != 1 || !strings.Contains(errb.String(), "aihub-identity-mismatch") {
			t.Fatalf("a taken id: %d %q, want exit 1 with aihub-identity-mismatch", code, errb.String())
		}
	})

	t.Run("a malformed id is a usage error before the store is opened", func(t *testing.T) {
		dir := t.TempDir()
		var out, errb bytes.Buffer
		if code := initMain(args(dir, "owner@builtin.polyforge.local", "root"), nil, &out, &errb); code != 2 || !strings.Contains(errb.String(), "--user-id") {
			t.Fatalf("--user-id root: %d %q, want exit 2 naming --user-id", code, errb.String())
		}
		if _, err := os.Stat(filepath.Join(dir, dbFile)); !os.IsNotExist(err) {
			t.Fatalf("a refused --user-id must open no store: %v", err)
		}
	})
}

// TestAihubInitEnsureAdmin: the role-only form (`pf aihub init --role admin`,
// no --key-out and no --user-id) sets an existing user's role by email, keeps
// keys, users, projects and memberships as they are, repeats idempotently,
// and writes nothing when the database or user is absent.
func TestAihubInitEnsureAdmin(t *testing.T) {
	t.Run("a writer becomes admin with keys and identity intact, and a repeat is the same", func(t *testing.T) {
		dir := t.TempDir()
		keyOut := filepath.Join(t.TempDir(), "init.key")
		if code, out, errb := initRun(t, dir, keyOut); code != 0 {
			t.Fatalf("seed writer store: %d\n%s%s", code, out, errb)
		}
		plain, err := os.ReadFile(keyOut)
		if err != nil {
			t.Fatal(err)
		}
		role, name, email, keys, members := initIdentity(t, dir)
		if role != "writer" || name != InitUserDisplayName || email != InitUserEmail || strings.Join(keys, ",") != InitKeyName || strings.Join(members, ",") != InitProjectName+":maintainer" {
			t.Fatalf("seed identity = role %s, name %s, email %s, keys %v, memberships %v", role, name, email, keys, members)
		}
		hashBefore := core.Sha256Hex(strings.TrimSpace(string(plain)))
		var keysBefore, projectsBefore, usersBefore int
		db, err := core.Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		_ = db.QueryRow(`SELECT COUNT(*) FROM api_keys WHERE user_id=(SELECT id FROM users WHERE email=?1) AND revoked_at IS NULL`, InitUserEmail).Scan(&keysBefore)
		_ = db.QueryRow(`SELECT COUNT(*) FROM projects`).Scan(&projectsBefore)
		_ = db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&usersBefore)
		db.Close()
		var out, errb bytes.Buffer
		for run := 1; run <= 2; run++ {
			out.Reset()
			errb.Reset()
			if code := initMain([]string{"--data-dir", dir, "--role", "admin"}, nil, &out, &errb); code != 0 {
				t.Fatalf("ensure run %d: exit %d %s%s", run, code, out.String(), errb.String())
			}
			role, name, email, keys, members = initIdentity(t, dir)
			if role != "admin" || name != InitUserDisplayName || email != InitUserEmail || strings.Join(keys, ",") != InitKeyName || strings.Join(members, ",") != InitProjectName+":maintainer" {
				t.Fatalf("ensure run %d identity = role %s, name %s, email %s, keys %v, memberships %v", run, role, name, email, keys, members)
			}
			db, err := core.Open(dir)
			if err != nil {
				t.Fatal(err)
			}
			var users, projects, keysLive int
			var matched int
			_ = db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&users)
			_ = db.QueryRow(`SELECT COUNT(*) FROM projects`).Scan(&projects)
			_ = db.QueryRow(`SELECT COUNT(*) FROM api_keys WHERE key_hash=?1 AND revoked_at IS NULL`, hashBefore).Scan(&matched)
			_ = db.QueryRow(`SELECT COUNT(*) FROM api_keys WHERE user_id=(SELECT id FROM users WHERE email=?1) AND revoked_at IS NULL`, InitUserEmail).Scan(&keysLive)
			db.Close()
			if users != usersBefore || projects != projectsBefore || keysLive != keysBefore || matched != 1 {
				t.Fatalf("ensure run %d changed counts: users=%d/%d projects=%d/%d live keys=%d/%d old key matched=%d", run, users, usersBefore, projects, projectsBefore, keysLive, keysBefore, matched)
			}
		}
	})

	t.Run("a missing user or an empty data dir is a no-op and writes nothing", func(t *testing.T) {
		empty := t.TempDir()
		var out, errb bytes.Buffer
		if code := initMain([]string{"--data-dir", empty, "--role", "admin"}, nil, &out, &errb); code != 0 {
			t.Fatalf("ensure on empty dir: exit %d %s%s", code, out.String(), errb.String())
		}
		entries, err := os.ReadDir(empty)
		if err != nil || len(entries) != 0 {
			t.Fatalf("ensure on empty dir wrote %v (%v), want nothing", entries, err)
		}

		dir := t.TempDir()
		var o, e bytes.Buffer
		if code := initMain([]string{"--data-dir", dir, "--key-out", filepath.Join(t.TempDir(), "k"), "--email", "other@polyforge.local", "--role", "writer"}, nil, &o, &e); code != 0 {
			t.Fatalf("seed other user: %d %s%s", code, o.String(), e.String())
		}
		keysBefore := initStoreKeys(t, dir)
		o.Reset()
		e.Reset()
		if code := initMain([]string{"--data-dir", dir, "--role", "admin"}, nil, &o, &e); code != 0 {
			t.Fatalf("ensure with missing default email: exit %d %s%s", code, o.String(), e.String())
		}
		keysAfter := initStoreKeys(t, dir)
		if len(keysAfter) != len(keysBefore) {
			t.Fatalf("keys changed: %v -> %v", keysBefore, keysAfter)
		}
		for hash := range keysBefore {
			if _, ok := keysAfter[hash]; !ok {
				t.Fatal("ensure with missing user revoked or replaced a key")
			}
		}
		db, err := core.Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var role, email string
		if err := db.QueryRow(`SELECT role, email FROM users`).Scan(&role, &email); err != nil || role != "writer" || email != "other@polyforge.local" {
			t.Fatalf("user = (%q, %q, %v), want the other writer untouched", role, email, err)
		}
		var users int
		_ = db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&users)
		if users != 1 {
			t.Fatalf("users = %d, want 1 — ensure must not create the default user", users)
		}
	})
}
