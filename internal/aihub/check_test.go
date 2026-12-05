package aihub

// check_test.go — polyforge#286 dev.31: `pf aihub check`, the quick_check
// the built-in AIHub's launcher runs before it migrates or serves a store
// whose server did not stop cleanly. A sound store answers 0; a damaged one
// 4 with aihub-integrity-failed on stderr; a held lock, a missing store and a
// step or task environment answer 1 — and the check changes no data.

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func checkRun(t *testing.T, args ...string) (int, string, string) {
	t.Helper()
	var out, errb bytes.Buffer
	code := checkMain(args, &out, &errb)
	return code, out.String(), errb.String()
}

func TestAihubCheck(t *testing.T) {
	t.Run("a sound store answers 0", func(t *testing.T) {
		dir := initStore(t)
		addUsers(t, dir, "bulk", 5)
		if code, out, errb := checkRun(t, "--data-dir", dir); code != 0 || !strings.Contains(out, "ok") {
			t.Fatalf("check: %d %q %q, want 0 and ok", code, out, errb)
		}
		if n := countUsers(t, dir); n < 5 {
			t.Fatalf("the check must change nothing (users %d)", n)
		}
	})

	t.Run("a damaged store answers 4 with aihub-integrity-failed", func(t *testing.T) {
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
		code, out, errb := checkRun(t, "--data-dir", dir)
		if code != checkExitCorrupt || !strings.Contains(errb, "aihub-integrity-failed") {
			t.Fatalf("check of a damaged store: %d %q %q, want %d with aihub-integrity-failed", code, out, errb, checkExitCorrupt)
		}
	})

	t.Run("a held lock answers 1", func(t *testing.T) {
		dir := initStore(t)
		release, err := lockDataDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer release()
		if code, _, errb := checkRun(t, "--data-dir", dir); code != 1 || !strings.Contains(errb, "service.lock") {
			t.Fatalf("check beside a live server: %d %q, want 1 naming the lock", code, errb)
		}
	})

	t.Run("no store answers 1 and creates none", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "data")
		if code, _, errb := checkRun(t, "--data-dir", dir); code != 1 || !strings.Contains(errb, "no store") {
			t.Fatalf("check without a store: %d %q", code, errb)
		}
		if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Fatalf("the check must create no data dir: %v", err)
		}
	})

	for _, marker := range []string{"PF_WI_ID", "PF_TASK_ID"} {
		t.Run("a "+marker+" environment is refused", func(t *testing.T) {
			dir := initStore(t)
			t.Setenv(marker, "x")
			if code, _, errb := checkRun(t, "--data-dir", dir); code != 1 || !strings.Contains(errb, "refused inside a "+marker) {
				t.Fatalf("check in a step environment: %d %q", code, errb)
			}
		})
	}

	t.Run("unexpected arguments are a usage error", func(t *testing.T) {
		if code, _, _ := checkRun(t, "extra"); code != 2 {
			t.Fatalf("check extra: %d, want 2", code)
		}
	})
}
