package aihub

import (
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/testenv"
)

// TestMain isolates HOME/XDG/POLYFORGE_* so no test can touch the real install.
func TestMain(m *testing.M) { testenv.Main(m) }

// TestRegisteredFlagsCarryNoHTTPBoundKnobs: the flag set
// is exactly the seven production flags — nothing can change the HTTP
// server's header deadline, idle timeout or header size, which are
// constants in internal/aihub/server.
func TestRegisteredFlagsCarryNoHTTPBoundKnobs(t *testing.T) {
	fs := flag.NewFlagSet("aihub", flag.ContinueOnError)
	DefineFlags(fs)
	var names []string
	fs.VisitAll(func(f *flag.Flag) { names = append(names, f.Name) })
	sort.Strings(names)
	want := []string{"backup-keep", "data-dir", "feedback-project", "git-janitor-period", "listen", "machines-stale-after", "version"}
	if strings.Join(names, ",") != strings.Join(want, ",") {
		t.Fatalf("aihub flags = %v, want exactly %v (the HTTP pressure bounds are constants, not flags)", names, want)
	}
}

// TestBackupKeepBelowOneIsAUsageError: --backup-keep defaults to 3, and
// a count below one (no snapshot kept, not even the newest) is refused
// exit 2 before the data dir is locked or anything is created.
func TestBackupKeepBelowOneIsAUsageError(t *testing.T) {
	fs := flag.NewFlagSet("aihub", flag.ContinueOnError)
	fl := DefineFlags(fs)
	if fl.backupKeep != 3 || fs.Lookup("backup-keep").DefValue != "3" {
		t.Fatalf("--backup-keep default = %d (%q), want 3", fl.backupKeep, fs.Lookup("backup-keep").DefValue)
	}
	for _, v := range []string{"0", "-1"} {
		dir := filepath.Join(t.TempDir(), "store")
		var out, errb strings.Builder
		if code := Main([]string{"--data-dir", dir, "--backup-keep", v}, nil, &out, &errb); code != 2 || !strings.Contains(errb.String(), "--backup-keep must be at least 1") {
			t.Fatalf("--backup-keep %s: exit %d, stderr %q; want 2 and the refusal", v, code, errb.String())
		}
		if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Fatalf("--backup-keep %s: the data dir was created (%v)", v, err)
		}
	}
}

// TestBootstrapAdminKeyFile pins repo review 2026-10-16 V-10: a fresh
// install writes the bootstrap key to <data-dir>/bootstrap-admin.key
// (0600) and the key authenticates; an already-seeded database writes
// nothing.
func TestBootstrapAdminKeyFile(t *testing.T) {
	dir := t.TempDir()
	db, err := core.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	path := bootstrapAdmin(db, dir)
	if path != filepath.Join(dir, "bootstrap-admin.key") {
		t.Fatalf("key file = %q", path)
	}
	fi, err := os.Stat(path)
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("key file mode = %v (%v), want 0600", fi.Mode().Perm(), err)
	}
	raw, _ := os.ReadFile(path)
	key := strings.TrimSpace(string(raw))
	sum := sha256.Sum256([]byte(key))
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM api_keys WHERE user_id='usr_root' AND key_hash=?1`, hex.EncodeToString(sum[:])).Scan(&n); err != nil || n != 1 {
		t.Fatalf("the key in the file does not match the seeded key (%d, %v)", n, err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if again := bootstrapAdmin(db, dir); again != "" {
		t.Fatalf("second bootstrap on a seeded db = %q, want nothing", again)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("second bootstrap wrote a key file (%v)", err)
	}
}
