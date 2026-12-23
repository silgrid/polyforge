// carries: packages/execution/src/review/*, apps/pf/src/verbs/file/*, packages/workitem/src/verbs/submit/ops.ts, packages/execution/src/station/laneclaim.ts

package test

// submit_default_workflow_e2e_test.go: a passed plan review binds an
// unbound ticket's workflow — the ticket's own workflow first, the
// project's default_workflow next, then the built-in develop — and the
// submit after it is claimed on that lane.

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

func submitDefaultUnbound(t *testing.T, inst *v1Install, goal string) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project: v1Project, Goal: goal, Content: strPtr(reviewableContent("1 个（core）")),
	})
	if err != nil {
		t.Fatalf("create unbound work item: %v", err)
	}
	var wi struct {
		ID         string  `json:"id"`
		Status     string  `json:"status"`
		BundleName *string `json:"bundle_name"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil || wi.ID == "" || wi.Status != "draft" || (wi.BundleName != nil && *wi.BundleName != "") {
		t.Fatalf("create unbound work item answer: %v (%s)", err, raw)
	}
	inst.trackWI(wi.ID)
	t.Cleanup(func() { killOrphans(wi.ID) })
	return wi.ID
}

func TestReviewBindsTheDefaultWorkflowAndClaims(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	d.start()
	vehiclePin := showInstalled(t, d, vehicleLane).Pin

	// Ticket names the workflow: it wins over the project's binding.
	setFixtureProject(t, d, map[string]any{"default_workflow": "develop"})
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project: v1Project, Goal: "ticket names vehicle", Content: strPtr(reviewableContent("1 个（core）")), BundleName: strPtr(vehicleLane),
	})
	if err != nil {
		t.Fatal(err)
	}
	var named struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &named); err != nil || named.ID == "" {
		t.Fatalf("create named work item answer: %v (%s)", err, raw)
	}
	inst.trackWI(named.ID)
	t.Cleanup(func() { killOrphans(named.ID) })
	inst.setPlan(t, named.ID, envelopeVehicle())
	prepareSessionPlan(t, inst, named.ID)
	dPf(t, d, 0, "file", "review", named.ID, "--content", reviewPassed)
	dPf(t, d, 0, "submit", named.ID)
	inst.waitWIStatus(t, named.ID, "done", 180*time.Second)
	checkLaneRun(t, d, named.ID, vehiclePin, "fix", "review")

	// Project binds vehicle: an unbound draft binds it and runs it.
	setFixtureProject(t, d, map[string]any{"default_workflow": vehicleLane})
	bound := submitDefaultUnbound(t, inst, "project binds vehicle")
	inst.setPlan(t, bound, envelopeVehicle())
	prepareSessionPlan(t, inst, bound)
	dPf(t, d, 0, "file", "review", bound, "--content", reviewPassed)
	dPf(t, d, 0, "submit", bound)
	inst.waitWIStatus(t, bound, "done", 180*time.Second)
	item, err := inst.client.GetWorkItem(bound)
	if err != nil || item.BundleName == nil || *item.BundleName != vehicleLane {
		t.Fatalf("project-bound ticket bundle %v: %v", item, err)
	}
	checkLaneRun(t, d, bound, vehiclePin, "fix", "review")

	// No project default: the built-in develop is bound and claimed.
	setFixtureProject(t, d, map[string]any{})
	fallback := submitDefaultUnbound(t, inst, "defaults to develop")
	inst.setPlan(t, fallback, []map[string]any{
		{"do": "envelope", "id": "build", "outcome": "completed", "ms": 60000},
	})
	prepareSessionPlan(t, inst, fallback)
	dPf(t, d, 0, "file", "review", fallback, "--content", reviewPassed)
	dPf(t, d, 0, "submit", fallback)
	waitUntil(t, 90*time.Second, "develop claim of "+fallback, func() bool {
		return inst.wiStatus(t, fallback) == "running" && pf468Claimer(t, inst, fallback) == d.machineID
	})
	view := w140View(t, inst, fallback)
	if view["bundle_name"] != "develop" || view["lane_pin"] == nil {
		t.Fatalf("fallback ticket after claim: bundle %v lane_pin %v", view["bundle_name"], view["lane_pin"])
	}

	// A project binding this host does not have refuses and leaves the ticket untouched.
	setFixtureProject(t, d, map[string]any{"default_workflow": "ghost"})
	untouched := submitDefaultUnbound(t, inst, "unknown project workflow")
	code, stdout, stderr := pfAs(t, d, "file", "review", untouched, "--content", reviewPassed)
	if code == 0 || !strings.Contains(stderr, "ghost") {
		t.Fatalf("unavailable project workflow: exit %d stdout %q stderr %q", code, stdout, stderr)
	}
	item, err = inst.client.GetWorkItem(untouched)
	if err != nil || (item.BundleName != nil && *item.BundleName != "") || item.Status != "draft" {
		t.Fatalf("refused ticket changed: bundle %v status %q (%v)", item.BundleName, item.Status, err)
	}
}
