package testenv

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestFingerprintDetectsEveryChange(t *testing.T) {
	dir := t.TempDir()
	paths := []string{filepath.Join(dir, ".gitconfig"), filepath.Join(dir, "git", "config")}
	absent := fingerprint(paths)
	if !bytes.Equal(absent, fingerprint(paths)) {
		t.Fatal("fingerprint is not stable")
	}
	if err := os.WriteFile(paths[0], []byte("[user]\n\tname = a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	created := fingerprint(paths)
	if bytes.Equal(absent, created) {
		t.Fatal("creating a guarded file went unnoticed")
	}
	if err := os.WriteFile(paths[0], []byte("[user]\n\tname = b\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(created, fingerprint(paths)) {
		t.Fatal("editing a guarded file went unnoticed")
	}
	if err := os.Remove(paths[0]); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(absent, fingerprint(paths)) {
		t.Fatal("restoring the absent state must restore the fingerprint")
	}
}

func TestMainIsolatesGitConfig(t *testing.T) {
	gc := os.Getenv("GIT_CONFIG_GLOBAL")
	if gc == "" || filepath.Dir(gc) != os.Getenv("HOME") {
		t.Fatalf("GIT_CONFIG_GLOBAL=%q is not the scratch home's (HOME=%q)", gc, os.Getenv("HOME"))
	}
	raw, err := os.ReadFile(gc)
	if err != nil || !bytes.Contains(raw, []byte(TestGitEmail)) {
		t.Fatalf("scratch config lacks the test identity: %q, %v", raw, err)
	}
	if os.Getenv("GIT_CONFIG_NOSYSTEM") != "1" {
		t.Fatal("the system git config must be off")
	}
}

// A detached gc or maintenance would outlive the test that ran the command.
func TestMainTurnsOffAutomaticGitHousekeeping(t *testing.T) {
	for key, want := range map[string]string{"gc.auto": "0", "maintenance.auto": "false"} {
		out, err := exec.Command("git", "config", "--global", "--get", key).Output()
		if got := strings.TrimSpace(string(out)); err != nil || got != want {
			t.Fatalf("git config --global %s = %q (%v), want %q", key, got, err, want)
		}
	}
}

func TestMainIsolatesTmpdir(t *testing.T) {
	tmp := os.TempDir()
	if filepath.Dir(tmp) != "/tmp" || len(filepath.Base(tmp)) != 6 || !strings.HasPrefix(filepath.Base(tmp), "pf") {
		t.Fatalf("TMPDIR=%q is not the run's private /tmp/pfXXXX dir", tmp)
	}
}

func TestLeftoversListsEntries(t *testing.T) {
	dir := t.TempDir()
	if got, err := leftovers(dir, 2); got != nil || err != nil {
		t.Fatalf("empty dir: %v %v", got, err)
	}
	for _, n := range []string{"c", "a", "b"} {
		if err := os.WriteFile(filepath.Join(dir, n), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if got, _ := leftovers(dir, 5); strings.Join(got, ",") != "a,b,c" {
		t.Fatalf("leftovers = %q, want a,b,c", got)
	}
	if got, _ := leftovers(dir, 2); strings.Join(got, ",") != "a,b,... and 1 more" {
		t.Fatalf("capped leftovers = %q", got)
	}
	if _, err := leftovers(filepath.Join(dir, "gone"), 2); err == nil {
		t.Fatal("a missing dir must be an error, not a clean pass")
	}
}

func TestNullDeviceGuard(t *testing.T) {
	standIn := filepath.Join(t.TempDir(), "null")
	if err := os.WriteFile(standIn, []byte("bash: line 1: x: command not found\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := nullDeviceErr(standIn); err == nil {
		t.Error("a regular file holding text passed as the null device")
	}
	if err := nullDeviceErr(filepath.Join(t.TempDir(), "missing")); err == nil {
		t.Error("a missing path passed as the null device")
	}
	if err := nullDeviceErr(os.DevNull); err != nil {
		t.Errorf("the real null device %s was refused: %v", os.DevNull, err)
	}
}

// capsuleChild marks a fresh process whose Main has isolated the environment.
const capsuleChild = "TESTENV_CAPSULE_CHILD"

// stationLive carries the state directory the fresh process was started with.
const (
	stationChild = "TESTENV_STATION_CHILD"
	stationLive  = "TESTENV_STATION_LIVE"
)

// This binary is already isolated, so isolation is proven on a fresh process started with
// PF_CAPSULE set and without the isolated-env marker.
func TestMainIsolatesPFCapsule(t *testing.T) {
	if os.Getenv(capsuleChild) == "1" {
		if got, ok := os.LookupEnv("PF_CAPSULE"); ok {
			t.Fatalf("PF_CAPSULE=%q survived Main's isolation; a verify-scope run would take the step's capsule target branch as the test's diff base", got)
		}
		return
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, "-test.run=^TestMainIsolatesPFCapsule$")
	cmd.Env = append(envWithout(os.Environ(), activeEnv), capsuleChild+"=1", "PF_CAPSULE="+t.TempDir())
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("a test binary started with PF_CAPSULE set: %v\n%s", err, out)
	}
}

func TestMainIsolatesStationState(t *testing.T) {
	if os.Getenv(stationChild) == "1" {
		live := os.Getenv(stationLive)
		state := os.Getenv("PF_STATION_STATE")
		if state == "" || state == live || !strings.HasPrefix(state, os.Getenv("HOME")+string(os.PathSeparator)) {
			t.Fatalf("PF_STATION_STATE=%q after Main, want a directory under the throwaway HOME %q (the machine's was %q)", state, os.Getenv("HOME"), live)
		}
		for _, kv := range os.Environ() {
			if k, _, _ := strings.Cut(kv, "="); strings.HasPrefix(k, "PF_STATION_") && k != "PF_STATION_STATE" {
				t.Errorf("%s survived Main's isolation", kv)
			}
		}
		return
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	live := t.TempDir()
	cmd := exec.Command(exe, "-test.run=^TestMainIsolatesStationState$")
	cmd.Env = append(envWithout(os.Environ(), activeEnv), stationChild+"=1", stationLive+"="+live,
		"PF_STATION_STATE="+live, "PF_STATION_PF="+filepath.Join(live, "pf"), "PF_STATION_WEB="+live)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("a test binary started with the machine's station settings: %v\n%s", err, out)
	}
}

func envWithout(env []string, names ...string) []string {
	var keep []string
	for _, kv := range env {
		drop := false
		for _, n := range names {
			if strings.HasPrefix(kv, n+"=") {
				drop = true
			}
		}
		if !drop {
			keep = append(keep, kv)
		}
	}
	return keep
}

func TestMain(m *testing.M) { Main(m) }
