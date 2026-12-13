package test

import (
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

// Wrap seals the ticket, but only a delivery step may publish task changes.
func TestWrap(t *testing.T) {
	seed := newTaskRemote(t)
	origin := filepath.Join(shortTmp(t, "pfv1origin"), "demo.git")
	gitRun(t, "", "clone", "--bare", seed.dir, origin)
	inst := newV1InstallRepos(t, []api.ProjectRepo{{Name: "demo", URL: "file://" + origin}})
	wi := inst.newWI(t, "wrap the sealed capsule", []map[string]any{
		{"id": "fix", "run": []string{
			`cd repos/demo && echo fixed >> hello.txt && git -c user.name=fixture -c user.email=fixture@invalid commit -am fix`,
		}},
		{"id": "review"},
	}, nil)
	d := newSessionDaemon(t, inst)
	dir := submitSessionPlan(t, d, wi)
	inst.waitWIStatus(t, wi, "done", 90*time.Second)
	checkSealedSession(t, d, wi, dir, 30*time.Second)

	repoDir := filepath.Join(dir, "repos", "demo")
	sealedHead := strings.TrimSpace(gitRun(t, repoDir, "rev-parse", "HEAD"))
	if sealedHead == "" || sealedHead == seed.head || strings.TrimSpace(gitRun(t, repoDir, "rev-parse", "HEAD^")) != seed.head {
		t.Fatalf("sealed worktree HEAD %q is not the fix on top of %s", sealedHead, seed.head)
	}
	if refs := strings.TrimSpace(gitRun(t, origin, "for-each-ref", "refs/heads/polyforge/")); refs != "" {
		t.Fatalf("origin unexpectedly holds a delivery branch: %s", refs)
	}
	if refs := strings.TrimSpace(gitRun(t, origin, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/")); refs != "refs/heads/main "+seed.head {
		t.Fatalf("wrap changed the origin: %s", refs)
	}
}
