package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

// The ticket names only one of the project's two repos, without repeating its URL.
func TestClaimClonesOnlyDeclaredRepos(t *testing.T) {
	demo, skypilot := newTaskRemote(t), newTaskRemote(t)
	inst := newV1InstallRepos(t, []api.ProjectRepo{
		{Name: "demo", URL: demo.url},
		{Name: "skypilot", URL: skypilot.url},
	})
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project:       v1Project,
		Goal:          "only the declared repo is cloned",
		Content:       strPtr(v1AcceptanceContent),
		BundleName:    strPtr(vehicleLane),
		RepoInventory: json.RawMessage(`[{"name":"demo"}]`),
	})
	if err != nil {
		t.Fatalf("create work item: %v", err)
	}
	raw = handOver(t, inst.client, raw)
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &created); err != nil {
		t.Fatalf("create answer: %v (%s)", err, raw)
	}
	wi := created.ID
	inst.trackWI(wi)
	inst.setPlan(t, wi, []map[string]any{
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	})

	d := newSessionDaemon(t, inst)
	dir := submitSessionPlan(t, d, wi)
	repos := filepath.Join(dir, "repos")
	waitUntil(t, 60*time.Second, "the claim never opened the run", func() bool {
		_, err := os.Stat(filepath.Join(dir, "run.json"))
		return err == nil
	})
	if n := strings.Count(string(w22Read(t, d.logPath)), "no local clone under .repo/ for repo(s) demo "); n != 1 {
		t.Fatalf("the claim logged the missing workspace clone %d times, want once", n)
	}
	if _, err := os.Stat(filepath.Join(repos, "demo", ".git")); err != nil {
		t.Fatalf("the declared repo was not cloned: %v", err)
	}
	if head := strings.TrimSpace(gitRun(t, filepath.Join(repos, "demo"), "rev-parse", "HEAD")); head != demo.head {
		t.Fatalf("demo HEAD = %s, want %s", head, demo.head)
	}
	if _, err := os.Stat(filepath.Join(repos, "skypilot")); !os.IsNotExist(err) {
		t.Fatalf("an undeclared project repo was cloned (repos/skypilot: %v)", err)
	}
}
