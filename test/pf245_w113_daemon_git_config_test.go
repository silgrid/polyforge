package test

// A w113 daemon has its own HOME, yet its git must read the test run's global config, which rewrites the forge-shaped repo URLs
// (leaseableProjectRepos) to local repositories; otherwise its clone dials https://forge.invalid.

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestDaemonGitSeesLeaseableURLs(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	bare := filepath.Join(t.TempDir(), "demo.git")
	if out, err := exec.Command("git", "init", "-q", "--bare", "-b", "main", bare).CombinedOutput(); err != nil {
		t.Fatalf("git init --bare: %v\n%s", err, out)
	}
	got := leaseableProjectRepos(t, []api.ProjectRepo{{Name: "demo", URL: "file://" + bare}})
	home := t.TempDir()
	d := &w113Daemon{home: home, xdg: filepath.Join(home, ".config")}
	if err := os.MkdirAll(d.xdg, 0o755); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("git", "ls-remote", "--get-url", got[0].URL)
	cmd.Env = d.processEnv()
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git ls-remote --get-url %s under the daemon env: %v", got[0].URL, err)
	}
	if want := "file://" + bare; strings.TrimSpace(string(out)) != want {
		t.Fatalf("under the w113 daemon's env %s resolves to %q, want %q: the daemon's git does not read the run's insteadOf mapping", got[0].URL, strings.TrimSpace(string(out)), want)
	}
}
