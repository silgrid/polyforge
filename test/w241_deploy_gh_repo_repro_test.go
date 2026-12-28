package test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	w241InternalRepo = "silgrid/polyforge"
	w241PublicRepo   = "silgrid/polyforge"
)

// Without GH_REPO, as the release lane runs it. HOME is the world's temp dir, so no operator deploy.env is read.
func w241RunDryRun(t *testing.T, d *deployWorld, extra ...string) string {
	t.Helper()
	kept := make([]string, 0, len(d.env)+len(extra))
	for _, kv := range d.env {
		if strings.HasPrefix(kv, "GH_REPO=") {
			continue
		}
		kept = append(kept, kv)
	}
	d.env = append(kept, extra...)
	out, err := d.run("", "v2.3.0", "--dry-run", "--confirm", "v2.3.0")
	if err != nil {
		t.Fatalf("dry-run failed: %v\n%s", err, out)
	}
	return out
}

func w241DownloadRepos(t *testing.T, d *deployWorld) []string {
	t.Helper()
	var repos []string
	for _, ln := range strings.Split(d.logOf("log-gh"), "\n") {
		if !strings.HasPrefix(ln, "gh release download ") {
			continue
		}
		f := strings.Fields(ln)
		for i := 0; i+1 < len(f); i++ {
			if f[i] == "-R" {
				repos = append(repos, f[i+1])
			}
		}
	}
	if len(repos) == 0 {
		t.Fatalf("no `gh release download ... -R <repo>` call was logged:\n%s", d.logOf("log-gh"))
	}
	return repos
}

func TestRepositoryDeployGHRepoDefault(t *testing.T) {
	d := newReadyWorld(t)
	w241RunDryRun(t, d)
	for _, r := range w241DownloadRepos(t, d) {
		if r != w241InternalRepo {
			t.Errorf("with GH_REPO unset the release download must use -R %s, got -R %s:\n%s", w241InternalRepo, r, d.logOf("log-gh"))
		}
	}
	// This check only means something in a tree where the two names differ.
	if w241PublicRepo != w241InternalRepo && strings.Contains(d.logOf("log-gh"), "-R "+w241PublicRepo) {
		t.Errorf("a gh call still targets the public mirror %s:\n%s", w241PublicRepo, d.logOf("log-gh"))
	}
	src, err := os.ReadFile(filepath.Join("..", ".polyforge", "deploy.sh"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(src), "#   GH_REPO="+w241InternalRepo+" ") {
		t.Errorf("the deploy.sh header's documented defaults must name GH_REPO=%s", w241InternalRepo)
	}
}

func TestRepositoryDeployGHRepoExplicitOverride(t *testing.T) {
	const fork = "acme/fork"
	d := newReadyWorld(t)
	w241RunDryRun(t, d, "GH_REPO="+fork, "DEPLOY_REMOTE_IS="+fork) // the deployer repo's remote is the fork
	for _, r := range w241DownloadRepos(t, d) {
		if r != fork {
			t.Errorf("an explicit GH_REPO=%s must win, got -R %s:\n%s", fork, r, d.logOf("log-gh"))
		}
	}
	if strings.Contains(d.logOf("log-gh"), w241InternalRepo) {
		t.Errorf("the default %s leaked past an explicit GH_REPO:\n%s", w241InternalRepo, d.logOf("log-gh"))
	}
}
