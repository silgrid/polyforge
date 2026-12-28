package test

// w241_deploy_gh_repo_repro_test.go: a bug repro.
//
// Reported failure: the release lane's deploy step runs
// `.polyforge/deploy.sh <TAG> --confirm <TAG>` with no GH_REPO, and the
// script's documented default was still the public mirror silgrid/polyforge,
// so step 0 died with `gh release download <TAG> -R silgrid/polyforge ->
// release not found` (every release asset is published to the internal repo).
// The fix moves the default to the internal release repo; an explicit GH_REPO
// environment value still wins. The projection follows the
// ruling: the internal literal stays under the existing REWRITE row, which maps
// it back to silgrid/polyforge — never under an EXCLUDE/ALLOWED/OVERRIDE row.
//
// TestRepositoryDeployGHRepoDefault is red on the defective tree (the fake gh log
// carries `-R silgrid/polyforge`, and the header names the public default).

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	// w241InternalRepo is the internal release repo every asset the deployer
	// consumes is published to — the default the script must use.
	w241InternalRepo = "silgrid/polyforge"
	// w241PublicRepo is the public mirror the defective default named.
	w241PublicRepo = "silgrid/polyforge"
)

// w241RunDryRun runs a dry deploy of v2.3.0 with GH_REPO removed from the
// world's environment (the defect's precondition: the release lane passes
// none), then appends extra. HOME is the world's temp dir, so no operator
// deploy.env is read.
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

// w241DownloadRepos returns the -R value of every `gh release download` call
// the fake gh logged.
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

// TestRepositoryDeployGHRepoDefault pins the new default: with GH_REPO unset, the
// release assets are downloaded from the internal repo, never the public
// mirror, and the script header documents the same default.
func TestRepositoryDeployGHRepoDefault(t *testing.T) {
	d := newReadyWorld(t)
	w241RunDryRun(t, d)
	for _, r := range w241DownloadRepos(t, d) {
		if r != w241InternalRepo {
			t.Errorf("with GH_REPO unset the release download must use -R %s, got -R %s:\n%s", w241InternalRepo, r, d.logOf("log-gh"))
		}
	}
	// In the public projection REWRITE maps both constants to the same repo,
	// so this check only means something where they differ.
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

// TestRepositoryDeployGHRepoExplicitOverride pins the preserved ability: an
// explicit GH_REPO still wins over the default.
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
