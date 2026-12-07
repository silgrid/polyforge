package test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

// w157: a work item that declares a repo inventory clones ONLY the
// declared repos. The project carries two task repos (demo and
// skypilot, the production shape that motivated polyforge#157); the
// ticket declares demo by name only. A real aihub, a real daemon, a
// real submit: the capsule's repos/ holds demo and no skypilot.
func TestW157ClaimClonesOnlyDeclaredRepos(t *testing.T) {
	demo, skypilot := newTaskRemote(t), newTaskRemote(t)
	inst := newV1InstallRepos(t, []api.ProjectRepo{
		{Name: "demo", URL: demo.url},
		{Name: "skypilot", URL: skypilot.url},
	})
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project:       v1Project,
		Goal:          "w157: only the declared repo is cloned",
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

	d := newV1Daemon(t, inst)
	d.start()
	d.pf(t, "submit", wi)
	inst.waitWIStatus(t, wi, "done", 180*time.Second)

	repos := filepath.Join(d.capsuleDir(wi), "repos")
	if _, err := os.Stat(filepath.Join(repos, "demo", ".git")); err != nil {
		t.Fatalf("the declared repo was not cloned: %v", err)
	}
	if _, err := os.Stat(filepath.Join(repos, "skypilot")); !os.IsNotExist(err) {
		t.Fatalf("an undeclared project repo was cloned (repos/skypilot: %v)", err)
	}
}
