package aihub

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/git"
	"github.com/silgrid/polyforge/internal/aihub/server"
	"github.com/silgrid/polyforge/internal/common/api"
)

func addUsers(t *testing.T, dir, prefix string, n int) {
	t.Helper()
	db, err := core.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	m := core.NewAdminManager(db)
	for i := 0; i < n; i++ {
		if _, err := m.CreateUser(prefix+string(rune('a'+i)), prefix+string(rune('a'+i))+"@example.com", "writer", "human"); err != nil {
			t.Fatal(err)
		}
	}
}

func countUsers(t *testing.T, dir string) int {
	t.Helper()
	db, err := core.OpenMigration(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func gitFixture(t *testing.T, dir string) (immutable, mutable []string) {
	t.Helper()
	repo := filepath.Join("git", "wi_snap.git")
	immutable = []string{
		filepath.Join(repo, "objects", "ab", strings.Repeat("c", 38)),
		filepath.Join(repo, "objects", "pack", "pack-"+strings.Repeat("d", 40)+".pack"),
		filepath.Join(repo, "objects", "pack", "pack-"+strings.Repeat("d", 40)+".idx"),
	}
	mutable = []string{
		filepath.Join(repo, "HEAD"),
		filepath.Join(repo, "config"),
		filepath.Join(repo, "refs", "heads", "main"),
		filepath.Join("memory", "old.md"),
	}
	for _, rel := range append(append([]string(nil), immutable...), mutable...) {
		p := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("content of "+rel), 0o444); err != nil {
			t.Fatal(err)
		}
	}
	return immutable, mutable
}

func sameFile(t *testing.T, a, b string) bool {
	t.Helper()
	fa, err := os.Stat(a)
	if err != nil {
		t.Fatal(err)
	}
	fb, err := os.Stat(b)
	if err != nil {
		t.Fatal(err)
	}
	return os.SameFile(fa, fb)
}

func TestAihubSnapshot(t *testing.T) {
	if os.Getenv("PF_AIHUB_CRASH_DIR") != "" {
		t.Skip("the child runs TestAihubCrashChild only")
	}

	t.Run("a killed server's WAL frames are carried", func(t *testing.T) {
		dir := initStore(t)
		base := countUsers(t, dir)
		w, err := core.OpenMigration(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer w.Close()
		if _, err := w.Exec(`PRAGMA wal_autocheckpoint=0`); err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{"u_wal1", "u_wal2", "u_wal3"} {
			if _, err := w.Exec(`INSERT INTO users(id, display_name, kind, role, created_at) VALUES (?1, ?1, 'human', 'writer', '2026-12-02T00:00:00Z')`, id); err != nil {
				t.Fatal(err)
			}
		}
		crash := filepath.Join(t.TempDir(), "crash")
		if err := os.Mkdir(crash, 0o750); err != nil {
			t.Fatal(err)
		}
		for _, f := range []string{dbFile, dbFile + "-wal", schemaFile} {
			raw, err := os.ReadFile(filepath.Join(dir, f))
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(crash, f), raw, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if fi, err := os.Stat(filepath.Join(crash, dbFile+"-wal")); err != nil || fi.Size() == 0 {
			t.Fatalf("the crash image must carry a non-empty WAL (%v)", err)
		}
		snap := filepath.Join(t.TempDir(), "snap")
		m, err := Snapshot(crash, snap)
		if err != nil {
			t.Fatal(err)
		}
		if m.Tables["users"] != int64(base+3) || countUsers(t, snap) != base+3 {
			t.Fatalf("the snapshot carries %d users (manifest %d), want %d — the WAL's committed frames", countUsers(t, snap), m.Tables["users"], base+3)
		}
	})

	t.Run("immutable git objects are linked, the rest copied, the manifest whole", func(t *testing.T) {
		dir := initStore(t)
		immutable, mutable := gitFixture(t, dir)
		snap := filepath.Join(t.TempDir(), "snaps", "s1")
		var out, errb bytes.Buffer
		if code := snapshotMain([]string{"--data-dir", dir, "--out", snap}, &out, &errb); code != 0 {
			t.Fatalf("snapshot: %d\n%s%s", code, out.String(), errb.String())
		}
		for _, rel := range immutable {
			if !sameFile(t, filepath.Join(dir, rel), filepath.Join(snap, rel)) {
				t.Fatalf("%s must be a hard link of the store's object", rel)
			}
		}
		for _, rel := range mutable {
			if sameFile(t, filepath.Join(dir, rel), filepath.Join(snap, rel)) {
				t.Fatalf("%s must be a copy, never a link (it is rewritten in place)", rel)
			}
			a, _ := os.ReadFile(filepath.Join(dir, rel))
			b, _ := os.ReadFile(filepath.Join(snap, rel))
			if !bytes.Equal(a, b) {
				t.Fatalf("%s: the copy differs", rel)
			}
		}
		for _, skipped := range []string{"service.lock", dbFile + "-wal", dbFile + "-shm"} {
			if _, err := os.Stat(filepath.Join(snap, skipped)); !os.IsNotExist(err) {
				t.Fatalf("the snapshot must not carry %s", skipped)
			}
		}
		if _, err := os.Stat(snap + ".partial"); !os.IsNotExist(err) {
			t.Fatal("S.partial must be gone once S is published")
		}
		raw, err := os.ReadFile(filepath.Join(snap, snapshotManifestFile))
		if err != nil {
			t.Fatal(err)
		}
		var m snapshotManifest
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatal(err)
		}
		_, sum, _ := fileDigest(filepath.Join(snap, dbFile))
		if m.Format != snapshotFormat || m.DB.Integrity != "ok" || m.DB.SHA256 != sum || m.Tables["users"] != 1 || m.Files.Linked != len(immutable) {
			t.Fatalf("manifest = %+v", m)
		}
		if len(m.Schema) == 0 || m.Schema[0] != "v0.3.0" {
			t.Fatalf("the manifest must carry the store's schema set: %v", m.Schema)
		}
		if code := snapshotMain([]string{"--data-dir", dir, "--out", snap}, &out, &errb); code == 0 {
			t.Fatal("a snapshot over an existing one must refuse")
		}
	})

	t.Run("a damaged database fails the snapshot and leaves none", func(t *testing.T) {
		dir := initStore(t)
		addUsers(t, dir, "bulk", 20)
		f, err := os.OpenFile(filepath.Join(dir, dbFile), os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteAt(bytes.Repeat([]byte{0xA5}, 3*4096), 4096); err != nil {
			t.Fatal(err)
		}
		f.Close()
		snap := filepath.Join(t.TempDir(), "snap")
		_, err = Snapshot(dir, snap)
		if err == nil || !strings.Contains(err.Error(), "aihub-integrity-failed") {
			t.Fatalf("a damaged database must fail the snapshot with aihub-integrity-failed: %v", err)
		}
		for _, p := range []string{snap, snap + ".partial"} {
			if _, err := os.Stat(p); !os.IsNotExist(err) {
				t.Fatalf("a failed snapshot must leave nothing at %s", p)
			}
		}
	})

	t.Run("refused beside a live server's lock", func(t *testing.T) {
		dir := initStore(t)
		release, err := lockDataDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer release()
		if _, err := Snapshot(dir, filepath.Join(t.TempDir(), "s")); err == nil || !strings.Contains(err.Error(), "service.lock") {
			t.Fatalf("snapshot beside the lock: %v", err)
		}
		snap := filepath.Join(t.TempDir(), "s2")
		release()
		if _, err := Snapshot(dir, snap); err != nil {
			t.Fatal(err)
		}
		release2, err := lockDataDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer release2()
		if _, err := Restore(dir, snap, filepath.Join(t.TempDir(), "q")); err == nil || !strings.Contains(err.Error(), "service.lock") {
			t.Fatalf("restore beside the lock: %v", err)
		}
	})

	t.Run("a kill -9 before S is published re-runs cleanly", func(t *testing.T) {
		dir := initStore(t)
		snap := filepath.Join(t.TempDir(), "snap")
		crashChild(t, crashSnapshotSynced, "snapshot", dir, snap)
		if _, err := os.Stat(snap); !os.IsNotExist(err) {
			t.Fatal("the child died before the rename: S must not exist")
		}
		if _, err := os.Stat(snap + ".partial"); err != nil {
			t.Fatalf("the child's S.partial must be left: %v", err)
		}
		if _, err := Snapshot(dir, snap); err != nil {
			t.Fatalf("the re-run: %v", err)
		}
		if _, err := os.Stat(snap + ".partial"); !os.IsNotExist(err) {
			t.Fatal("the re-run must leave no S.partial")
		}
	})
}

type restoreWorld struct {
	dir, snap, aside string
	before, after    int
	immutable        []string
}

func newRestoreWorld(t *testing.T) *restoreWorld {
	t.Helper()
	w := &restoreWorld{dir: initStore(t)}
	addUsers(t, w.dir, "early", 2)
	w.immutable, _ = gitFixture(t, w.dir)
	w.before = countUsers(t, w.dir)
	w.snap = filepath.Join(t.TempDir(), "snapshots", "s1")
	if _, err := Snapshot(w.dir, w.snap); err != nil {
		t.Fatal(err)
	}
	addUsers(t, w.dir, "late", 3)
	w.after = countUsers(t, w.dir)
	w.aside = filepath.Join(filepath.Dir(w.dir), "quarantine", "q1")
	return w
}

func (w *restoreWorld) converged(t *testing.T) {
	t.Helper()
	if n := countUsers(t, w.dir); n != w.before {
		t.Fatalf("restored users = %d, want the snapshot's %d", n, w.before)
	}
	if n := countUsers(t, w.aside); n != w.after {
		t.Fatalf("the aside's users = %d, want the data dir's %d before the restore", n, w.after)
	}
	m, err := readManifest(w.snap)
	if err != nil {
		t.Fatal(err)
	}
	if _, sum, _ := fileDigest(filepath.Join(w.snap, dbFile)); sum != m.DB.SHA256 {
		t.Fatal("the snapshot itself must stay intact (usable again)")
	}
	for _, rel := range w.immutable {
		if !sameFile(t, filepath.Join(w.dir, rel), filepath.Join(w.snap, rel)) {
			t.Fatalf("%s: the restored git object must be a link of the snapshot's", rel)
		}
	}
	if got := recordedSchema(t, w.dir); len(got) == 0 {
		t.Fatal("the restored store must carry the snapshot's schema.json")
	}
	for _, p := range []string{w.dir + ".restore", w.dir + ".restore.partial"} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("%s must not be left behind", p)
		}
	}
	if err := schemaGate(w.dir); err != nil {
		t.Fatalf("the restored store must pass the start gate: %v", err)
	}
}

func TestAihubRestore(t *testing.T) {
	if os.Getenv("PF_AIHUB_CRASH_DIR") != "" {
		t.Skip("the child runs TestAihubCrashChild only")
	}

	t.Run("the snapshot's data comes back, the current dir is kept aside", func(t *testing.T) {
		w := newRestoreWorld(t)
		var out, errb bytes.Buffer
		if code := restoreMain([]string{"--data-dir", w.dir, "--from", w.snap, "--aside", w.aside}, &out, &errb); code != 0 {
			t.Fatalf("restore: %d\n%s%s", code, out.String(), errb.String())
		}
		w.converged(t)
		msg, err := Restore(w.dir, w.snap, w.aside)
		if err != nil || !strings.Contains(msg, "already restored") {
			t.Fatalf("the same command after a completed restore must answer it is done: %q %v", msg, err)
		}
		w.converged(t)
	})

	for _, point := range []string{crashRestoreBuilt, crashRestoreAside, crashRestoreSwapped} {
		t.Run("kill -9 at "+point+" re-enters cleanly", func(t *testing.T) {
			w := newRestoreWorld(t)
			crashChild(t, point, "restore", w.dir, w.snap, w.aside)
			if _, err := Restore(w.dir, w.snap, w.aside); err != nil {
				t.Fatalf("the re-run after the crash at %s: %v", point, err)
			}
			w.converged(t)
		})
	}

	t.Run("a tampered snapshot is refused, nothing moved", func(t *testing.T) {
		w := newRestoreWorld(t)
		f, err := os.OpenFile(filepath.Join(w.snap, dbFile), os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteAt([]byte("tampered"), 200); err != nil {
			t.Fatal(err)
		}
		f.Close()
		_, err = Restore(w.dir, w.snap, w.aside)
		if err == nil || !strings.Contains(err.Error(), "aihub-snapshot-invalid") {
			t.Fatalf("a tampered snapshot must be refused aihub-snapshot-invalid: %v", err)
		}
		if n := countUsers(t, w.dir); n != w.after {
			t.Fatalf("a refused restore must leave the data dir as it was (users %d, want %d)", n, w.after)
		}
		for _, p := range []string{w.aside, w.dir + ".restore", w.dir + ".restore.partial"} {
			if _, err := os.Stat(p); !os.IsNotExist(err) {
				t.Fatalf("a refused restore must leave nothing at %s", p)
			}
		}
	})

	t.Run("a snapshot of a newer schema is refused before the data dir is touched", func(t *testing.T) {
		w := newRestoreWorld(t)
		m, err := readManifest(w.snap)
		if err != nil {
			t.Fatal(err)
		}
		m.Schema = append(append([]string(nil), m.Schema...), "v0.99.0")
		raw, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(w.snap, snapshotManifestFile), raw, 0o600); err != nil {
			t.Fatal(err)
		}
		var out, errb bytes.Buffer
		if code := restoreMain([]string{"--data-dir", w.dir, "--from", w.snap, "--aside", w.aside}, &out, &errb); code != 1 || !strings.Contains(errb.String(), "aihub-schema-newer") {
			t.Fatalf("a newer snapshot: %d %q, want exit 1 with aihub-schema-newer", code, errb.String())
		}
		if n := countUsers(t, w.dir); n != w.after {
			t.Fatalf("a refused restore must leave the data dir as it was (users %d, want %d)", n, w.after)
		}
		for _, p := range []string{w.aside, filepath.Dir(w.aside), w.dir + ".restore", w.dir + ".restore.partial"} {
			if _, err := os.Stat(p); !os.IsNotExist(err) {
				t.Fatalf("a refused restore must leave nothing at %s", p)
			}
		}
	})

	t.Run("a taken aside is refused, nothing moved", func(t *testing.T) {
		w := newRestoreWorld(t)
		if err := os.MkdirAll(w.aside, 0o750); err != nil {
			t.Fatal(err)
		}
		if _, err := Restore(w.dir, w.snap, w.aside); err == nil || !strings.Contains(err.Error(), "--aside") {
			t.Fatalf("an existing aside must be refused: %v", err)
		}
		if n := countUsers(t, w.dir); n != w.after {
			t.Fatal("a refused restore must leave the data dir as it was")
		}
	})

	t.Run("the data dir, the snapshot and the aside must not nest", func(t *testing.T) {
		w := newRestoreWorld(t)
		for _, aside := range []string{filepath.Join(w.dir, "q"), filepath.Join(w.snap, "q")} {
			if _, err := Restore(w.dir, w.snap, aside); err == nil {
				t.Fatalf("--aside %s nests: it must be refused", aside)
			}
		}
		if _, err := Snapshot(w.dir, filepath.Join(w.dir, "snapshots", "x")); err == nil {
			t.Fatal("a snapshot inside the data dir must be refused")
		}
	})
}

func TestSnapshotChatImagesAreLinkedAndReadAfterARestore(t *testing.T) {
	dir := initStore(t)
	addUsers(t, dir, "chat", 2)
	open := func() (*core.MessageManager, *core.AdminManager, func()) {
		db, err := core.Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		m := core.NewMessageManager(db)
		m.DataDir = dir
		return m, core.NewAdminManager(db), func() { db.Close() }
	}
	png := []byte("\x89PNG\r\n\x1a\na screenshot")
	m, admin, done := open()
	users, _, err := admin.ListUsers()
	if err != nil || len(users) != 3 {
		t.Fatalf("users: %d %v", len(users), err)
	}
	from := users[1].ID
	sent, err := m.Send(from, api.SendMessage{To: users[2].ID, Text: "图", Images: []api.SendMessageImage{{Mime: "image/png", Data: png}}})
	if err != nil {
		t.Fatal(err)
	}
	id := sent.Images[0].ID
	done()
	image, half := filepath.Join("chat-images", id), filepath.Join("chat-images", "."+id+".1.tmp")
	if err := os.WriteFile(filepath.Join(dir, half), png[:9], 0o600); err != nil {
		t.Fatal(err)
	}
	snap := filepath.Join(t.TempDir(), "snaps", "s1")
	if _, err := Snapshot(dir, snap); err != nil {
		t.Fatal(err)
	}
	if !sameFile(t, filepath.Join(dir, image), filepath.Join(snap, image)) {
		t.Fatal("the image must be a hard link of the store's file")
	}
	if sameFile(t, filepath.Join(dir, half), filepath.Join(snap, half)) {
		t.Fatal("a half-written image must be a copy")
	}

	m, _, done = open()
	if err := m.DeleteImage(from, sent.ID, id, false); err != nil {
		t.Fatal(err)
	}
	done()
	if _, err := Restore(dir, snap, filepath.Join(filepath.Dir(dir), "aside")); err != nil {
		t.Fatal(err)
	}
	if !sameFile(t, filepath.Join(dir, image), filepath.Join(snap, image)) {
		t.Fatal("the restored image must be a hard link of the snapshot's file")
	}
	m, _, done = open()
	defer done()
	if _, got, err := m.ReadImage(users[2].ID, sent.ID, id, false); err != nil || !bytes.Equal(got, png) {
		t.Fatalf("the image after the restore: %q %v", got, err)
	}
}

// slackStore is a store with a token file and its one user, whose key it returns, bound.
func slackStore(t *testing.T) (dir, key string) {
	t.Helper()
	dir = initStore(t)
	db, err := core.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	admin := core.NewAdminManager(db)
	users, _, err := admin.ListUsers()
	if err != nil {
		t.Fatal(err)
	}
	issued, err := admin.CreateAPIKey(users[0].ID, "slack", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := core.NewSlackManager(db).Bind(users[0].ID, "U1"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, server.SlackFile), []byte(`{"bot_token":"xoxb-secret","app_token":"xapp-secret"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir, issued.Plain
}

func TestSnapshotSlackSkipped(t *testing.T) {
	dir, _ := slackStore(t)
	snap := filepath.Join(t.TempDir(), "snaps", "s1")
	if _, err := Snapshot(dir, snap); err != nil {
		t.Fatal(err)
	}
	if err := filepath.WalkDir(snap, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		raw, err := os.ReadFile(path)
		if bytes.Contains(raw, []byte("-secret")) {
			t.Errorf("%s carries a token", path)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, server.SlackFile)); err != nil {
		t.Fatalf("the store's own token file: %v", err)
	}
}

func TestSnapshotSlackRestore(t *testing.T) {
	dir, key := slackStore(t)
	snap := filepath.Join(t.TempDir(), "snaps", "s1")
	if _, err := Snapshot(dir, snap); err != nil {
		t.Fatal(err)
	}
	if _, err := Restore(dir, snap, filepath.Join(filepath.Dir(dir), "aside")); err != nil {
		t.Fatal(err)
	}
	db, err := core.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	repos, err := git.NewManager(dir, core.NewOwnerManager(db))
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("GET", "/api/v1/slack", nil)
	r.Header.Set("Authorization", "Bearer "+key)
	w := httptest.NewRecorder()
	server.New(db, dir, repos).ServeHTTP(w, r)
	var got api.SlackStatus
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got != (api.SlackStatus{Bound: true}) {
		t.Fatalf("after the restore: %s %v, want bound and not connected", w.Body, err)
	}
}

func TestSnapshotJiraSkipped(t *testing.T) {
	dir := initStore(t)
	kept := filepath.Join(dir, server.JiraFile)
	if err := os.WriteFile(kept, []byte(`{"client_secret":"a-secret","logins":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	snap := filepath.Join(t.TempDir(), "snaps", "s1")
	if _, err := Snapshot(dir, snap); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(snap, server.JiraFile)); !os.IsNotExist(err) {
		t.Fatalf("the snapshot carries the Jira logins: %v", err)
	}
	if _, err := os.Stat(kept); err != nil {
		t.Fatalf("the store's own login file: %v", err)
	}
}

func TestImmutableGitObjectRe(t *testing.T) {
	for rel, want := range map[string]bool{
		"git/wi_a.git/objects/ab/" + strings.Repeat("0", 38):                    true,
		"git/wi_a.git/objects/ab/" + strings.Repeat("0", 62):                    true,
		"git/wi_a.git/objects/pack/pack-" + strings.Repeat("1", 40) + ".pack":   true,
		"git/wi_a.git/objects/pack/pack-" + strings.Repeat("1", 40) + ".idx":    true,
		"git/wi_a.git/objects/pack/pack-" + strings.Repeat("1", 40) + ".rev":    true,
		"git/wi_a.git/objects/pack/pack-" + strings.Repeat("1", 40) + ".bitmap": true,
		"git/wi_a.git/objects/pack/pack-" + strings.Repeat("1", 40) + ".keep":   false,
		"git/wi_a.git/objects/info/packs":                                       false,
		"git/wi_a.git/HEAD":                                                     false,
		"git/wi_a.git/packed-refs":                                              false,
		"memory/ab/" + strings.Repeat("0", 38):                                  false,
		"git/wi_a.git/objects/ab/tmp_obj_123":                                   false,
	} {
		if got := immutableGitObjectRe.MatchString(rel); got != want {
			t.Errorf("%s: linked=%v, want %v", rel, got, want)
		}
	}
}
