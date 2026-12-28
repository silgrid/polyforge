// carries: test/submit_placement_acceptance_test.go

package test

import (
	"encoding/json"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

const placementMachine = "m-place"

// placementRepos never appear in a work item's goal, so an assertion on a name cannot be met by the submitted slug.
var placementRepos = [2]string{"placera", "placerb"}

func placementInstall(t *testing.T) *v1Install {
	t.Helper()
	ra, rb := newTaskRemote(t), newTaskRemote(t)
	return newV1InstallRepos(t, []api.ProjectRepo{
		{Name: placementRepos[0], URL: ra.url},
		{Name: placementRepos[1], URL: rb.url},
	})
}

// placementNewWI: inventory, when non-nil, is the work item's frozen repo_inventory.
func placementNewWI(t *testing.T, inst *v1Install, goal string, inventory json.RawMessage) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project:       v1Project,
		Goal:          goal,
		Content:       strPtr(v1AcceptanceContent),
		BundleName:    strPtr(vehicleLane),
		RepoInventory: inventory,
	})
	if err != nil {
		t.Fatalf("placement: create work item: %v", err)
	}
	raw = handOver(t, inst.client, raw)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil {
		t.Fatalf("placement: create work item answer: %v (%s)", err, raw)
	}
	inst.setPlan(t, wi.ID, envelopeVehicle())
	prepareSessionPlan(t, inst, wi.ID)
	inst.trackWI(wi.ID)
	return wi.ID
}

func placementStation(t *testing.T, inst *v1Install) *v1Daemon {
	t.Helper()
	return newSessionDaemon(t, inst, optMachineID(placementMachine))
}

func placementSubmitJSON(t *testing.T, d *v1Daemon, wi string) w503SubmitAnswer {
	t.Helper()
	out := d.pf(t, "--json", "submit", wi)
	var a w503SubmitAnswer
	if err := json.Unmarshal([]byte(w113JSONDocOf(out)), &a); err != nil {
		t.Fatalf("placement: submit --json answer undecodable: %v (%q)", err, out)
	}
	if a.State != "queued" || a.QueuedReason == "" || a.WorkItemID != wi || a.MachineID != d.machineID || a.CapsulePath != submitCapsule(d, wi) {
		t.Fatalf("wrong queued placement for %s: %+v", wi, a)
	}
	return a
}

func placementSameSet(got, want []string) bool {
	if len(got) != len(want) {
		return false
	}
	g, w := append([]string{}, got...), append([]string{}, want...)
	sort.Strings(g)
	sort.Strings(w)
	for i := range g {
		if g[i] != w[i] {
			return false
		}
	}
	return true
}

func TestSubmitPlacementAcceptedSubmitStatesPlacementHumanAndJSON(t *testing.T) {
	inst := placementInstall(t)
	d := placementStation(t, inst)
	d.start()
	for _, name := range placementRepos {
		w198Clone(t, d.workspace, name, "main")
	}

	wiH := placementNewWI(t, inst, "placement accepted submit states the placement", nil)
	out := d.pf(t, "submit", wiH)
	if !strings.Contains(out, placementMachine) {
		t.Fatalf("human output must state the target machine %q alongside today's acceptance line (got %q)", placementMachine, out)
	}
	assertQueuedTarget(t, d, wiH, out)
	if capH := submitCapsule(d, wiH); !strings.Contains(out, capH) {
		t.Fatalf("human output must state the workspace / capsule landing path %q (got %q)", capH, out)
	}

	wiJ := placementNewWI(t, inst, "placement json answer carries the placement", nil)
	a := placementSubmitJSON(t, d, wiJ)
	if !a.Accepted || a.WorkItemID == "" {
		t.Fatalf("submit --json must stay accepted: %+v", a)
	}
	if a.MachineID != placementMachine {
		t.Fatalf("submit --json machine_id %q, want %q (the old {accepted, work_item_id}-only shape is replaced in place)", a.MachineID, placementMachine)
	}
	if capJ := submitCapsule(d, wiJ); a.CapsulePath != capJ {
		t.Fatalf("submit --json capsule_path %q, want the claim's own landing path %q", a.CapsulePath, capJ)
	}
	if len(a.MissingRepos) != 0 {
		t.Fatalf("all clones present: missing_repos must be empty, got %v", a.MissingRepos)
	}

	for _, wi := range []string{wiH, wiJ} {
		assertSubmitClaim(t, d, wi, time.Now().Add(90*time.Second))
	}
}

// A declared repo_inventory is the exact check set; without one every repo of the project is checked.
func TestSubmitPlacementCloneSetDeclaredInventoryElseAllProjectRepos(t *testing.T) {
	inst := placementInstall(t)
	d := placementStation(t, inst)
	d.start()
	// The mapped workspace carries no clone at all.

	wiInv := placementNewWI(t, inst, "placement declared inventory is the exact check set",
		json.RawMessage(`[{"name":"`+placementRepos[0]+`"}]`))
	a := placementSubmitJSON(t, d, wiInv)
	if !a.Accepted {
		t.Fatalf("the submit must stay accepted: %+v", a)
	}
	if !placementSameSet(a.MissingRepos, placementRepos[:1]) {
		t.Fatalf("declared inventory: missing_repos %v, want exactly [%s] — the undeclared %s is not checked", a.MissingRepos, placementRepos[0], placementRepos[1])
	}

	wiAll := placementNewWI(t, inst, "placement no inventory checks every project repo", nil)
	b := placementSubmitJSON(t, d, wiAll)
	if !b.Accepted {
		t.Fatalf("the submit must stay accepted: %+v", b)
	}
	if !placementSameSet(b.MissingRepos, placementRepos[:]) {
		t.Fatalf("no inventory: missing_repos %v, want every project repo %v", b.MissingRepos, placementRepos)
	}
	deadline := time.Now().Add(30 * time.Second)
	for _, wi := range []string{wiInv, wiAll} {
		assertSubmitClaim(t, d, wi, deadline)
	}
}
