package aihub

import (
	"bufio"
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestNativeHubProcess(t *testing.T) {
	if len(os.Args) < 3 || os.Args[2] != "--" {
		return
	}
	os.Exit(Main(os.Args[3:], nil, os.Stdout, os.Stderr))
}

func launchHub(t *testing.T, dir, mode string) (*exec.Cmd, io.Reader) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestNativeHubProcess$", "--", "--data-dir", dir, "--listen", "127.0.0.1:0")
	cmd.Env = append(os.Environ(), "PF_AIHUB_BUILTIN="+mode)
	log, err := cmd.StderrPipe()
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cancel()
		if cmd.ProcessState == nil {
			_ = cmd.Wait()
		}
	})
	return cmd, log
}

func awaitHubListening(t *testing.T, log *bufio.Scanner) string {
	t.Helper()
	var output strings.Builder
	for log.Scan() {
		output.WriteString(log.Text() + "\n")
		if strings.Contains(log.Text(), "aihub: listening on") {
			return output.String()
		}
	}
	t.Fatalf("hub did not listen: %v\n%s", log.Err(), output.String())
	return ""
}

func writeRunningMarker(t *testing.T, dir string) string {
	t.Helper()
	marker := filepath.Join(dir, "running.json")
	if err := os.WriteFile(marker, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return marker
}

func stopHub(t *testing.T, cmd *exec.Cmd, log *bufio.Scanner) {
	t.Helper()
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	for log.Scan() {
		t.Log(log.Text())
	}
	if err := cmd.Wait(); err != nil {
		t.Fatalf("stop: %v", err)
	}
}

func TestNativeHubFirstStartAndCleanRestart(t *testing.T) {
	dir := initStore(t)
	marker := filepath.Join(dir, "running.json")
	for range 2 {
		cmd, stderr := launchHub(t, dir, "1")
		log := bufio.NewScanner(stderr)
		if out := awaitHubListening(t, log); strings.Contains(out, "aihub-check-ok") {
			t.Fatalf("a clean start ran quick_check:\n%s", out)
		}
		fi, err := os.Stat(marker)
		if err != nil || fi.Mode().Perm() != 0o600 {
			t.Fatalf("running marker: %v, want a 0600 file", err)
		}
		if code, _, errb := checkRun(t, "--data-dir", dir); code != 1 || !strings.Contains(errb, "service.lock") {
			t.Fatalf("the running server did not hold the store lock: %d %s", code, errb)
		}
		stopHub(t, cmd, log)
		if _, err := os.Stat(marker); !os.IsNotExist(err) {
			t.Fatalf("clean stop left the marker: %v", err)
		}
		if _, err := os.Stat(filepath.Join(dir, dbFile+"-wal")); !os.IsNotExist(err) {
			t.Fatalf("clean stop left the SQLite WAL open: %v", err)
		}
	}
}

func TestNativeHubUncleanRestartChecksBeforeListening(t *testing.T) {
	dir := initStore(t)
	marker := writeRunningMarker(t, dir)
	cmd, stderr := launchHub(t, dir, "1")
	log := bufio.NewScanner(stderr)
	if out := awaitHubListening(t, log); !strings.Contains(out, "aihub-check-ok") {
		t.Fatalf("unclean restart did not check the store before listening:\n%s", out)
	}
	stopHub(t, cmd, log)
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("clean stop left the marker: %v", err)
	}
}

func TestNativeHubUncleanRestartRefusesDamage(t *testing.T) {
	dir := initStore(t)
	marker := writeRunningMarker(t, dir)
	if err := os.WriteFile(filepath.Join(dir, dbFile), []byte(strings.Repeat("not a database\n", 300)), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd, log := launchHub(t, dir, "1")
	out, err := io.ReadAll(log)
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err == nil || !strings.Contains(string(out), "aihub-integrity-failed") || strings.Contains(string(out), "aihub: listening on") {
		t.Fatalf("damaged startup: %v\n%s", err, out)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("startup refusal cleared the marker: %v", err)
	}
}

func TestNativeHubDoesNotCheckLockedStore(t *testing.T) {
	dir := initStore(t)
	writeRunningMarker(t, dir)
	release, err := lockDataDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	cmd, log := launchHub(t, dir, "1")
	out, err := io.ReadAll(log)
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err == nil || !strings.Contains(string(out), "service.lock") || strings.Contains(string(out), "aihub-check-") {
		t.Fatalf("locked store: %v\n%s", err, out)
	}
}

func TestNativeHubRequiresInitializedStore(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	cmd, log := launchHub(t, dir, "1")
	out, err := io.ReadAll(log)
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err == nil || !strings.Contains(string(out), "requires a store initialized by pf aihub init") {
		t.Fatalf("uninitialized store: %v\n%s", err, out)
	}
	for _, name := range []string{dbFile, "running.json", bootstrapKeyFile} {
		if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Fatalf("uninitialized store created %s: %v", name, err)
		}
	}
}

func TestNativeHubRejectsDatabaseAlias(t *testing.T) {
	dir := initStore(t)
	db := filepath.Join(dir, dbFile)
	other := filepath.Join(t.TempDir(), dbFile)
	if err := os.Rename(db, other); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(other, db); err != nil {
		t.Fatal(err)
	}
	cmd, log := launchHub(t, dir, "1")
	out, err := io.ReadAll(log)
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err == nil || !strings.Contains(string(out), "not a regular file") {
		t.Fatalf("aliased database: %v\n%s", err, out)
	}
}

func TestHubWithoutNativeUnitLeavesMarkerAlone(t *testing.T) {
	dir := initStore(t)
	if err := os.Remove(filepath.Join(dir, schemaFile)); err != nil {
		t.Fatal(err)
	}
	marker := writeRunningMarker(t, dir)
	cmd, stderr := launchHub(t, dir, "")
	log := bufio.NewScanner(stderr)
	if out := awaitHubListening(t, log); strings.Contains(out, "aihub-check-ok") {
		t.Fatalf("without native opt-in, quick_check ran:\n%s", out)
	}
	stopHub(t, cmd, log)
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("without native opt-in, the marker was touched: %v", err)
	}
}

func TestHubSnapshotDoesNotCarryRunningMarker(t *testing.T) {
	dir := initStore(t)
	marker := writeRunningMarker(t, dir)
	out := filepath.Join(t.TempDir(), "snapshot")
	if _, err := Snapshot(dir, out); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(out, filepath.Base(marker))); !os.IsNotExist(err) {
		t.Fatalf("snapshot carried the running marker: %v", err)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("snapshot cleared the source marker: %v", err)
	}
	writeRunningMarker(t, out)
	aside := filepath.Join(filepath.Dir(dir), "aside")
	if _, err := Restore(dir, out, aside); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("restored store inherited a marker: %v", err)
	}
	if _, err := os.Stat(filepath.Join(aside, filepath.Base(marker))); err != nil {
		t.Fatalf("marker did not stay with the old store: %v", err)
	}
}

func TestNativeHubCheckDeadlineAllowsStartup(t *testing.T) {
	dir := initStore(t)
	marker := writeRunningMarker(t, dir)
	release, err := lockDataDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if err := markBuiltInRun(dir, 0); err != nil {
		t.Fatalf("deadline should not refuse startup: %v", err)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("deadline cleared the marker: %v", err)
	}
}
