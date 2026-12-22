// carries: apps/pf/src/verbs/exec/verbs_daemon.ts, packages/workitem/src/verbs/submit/ops.ts, packages/execution/src/station/laneclaim.ts

package test

// submit_default_workflow_e2e_test.go: an unbound work item in preparation
// takes its workflow at an ordinary `pf submit` — the ticket's own workflow
// first, the project's default_workflow next, then the built-in develop —
// and is then actually claimed on that lane.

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
		Project: v1Project, Goal: goal, Content: strPtr(v1AcceptanceContent),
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

func TestSubmitResolvesDefaultWorkflowAndClaims(t *testing.T) {
	inst := newV1Install(t)
	d := newSessionDaemon(t, inst)
	d.start()
	microPin := showInstalled(t, d, "micro").Pin

	// Ticket names the workflow: it wins over the project's binding.
	setFixtureProject(t, d, map[string]any{"default_workflow": "develop"})
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project: v1Project, Goal: "ticket names micro", Content: strPtr(v1AcceptanceContent), BundleName: strPtr(vehicleLane),
	})
	if err != nil {
		t.Fatal(err)
	}
	raw = handOver(t, inst.client, raw)
	var named struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &named); err != nil || named.ID == "" {
		t.Fatalf("create named work item answer: %v (%s)", err, raw)
	}
	inst.trackWI(named.ID)
	t.Cleanup(func() { killOrphans(named.ID) })
	inst.setPlan(t, named.ID, envelopeMicro())
	prepareSessionPlan(t, inst, named.ID)
	d.pf(t, "submit", named.ID)
	inst.waitWIStatus(t, named.ID, "done", 180*time.Second)
	if got := inst.sessionOf(t, named.ID); got.Fingerprint == "" || got.Machine != d.machineID {
		t.Fatalf("ticket-named workflow claim on %s: %+v", named.ID, got)
	}
	checkLaneRun(t, d, named.ID, microPin, "fix", "review")

	// Project binds micro: an unbound draft binds it and runs it.
	setFixtureProject(t, d, map[string]any{"default_workflow": "micro"})
	bound := submitDefaultUnbound(t, inst, "project binds micro")
	inst.setPlan(t, bound, envelopeMicro())
	prepareSessionPlan(t, inst, bound)
	d.pf(t, "submit", bound)
	inst.waitWIStatus(t, bound, "done", 180*time.Second)
	item, err := inst.client.GetWorkItem(bound)
	if err != nil || item.BundleName == nil || *item.BundleName != "micro" {
		t.Fatalf("project-bound ticket bundle %v: %v", item, err)
	}
	checkLaneRun(t, d, bound, microPin, "fix", "review")

	// No project default: the built-in develop is bound and claimed.
	setFixtureProject(t, d, map[string]any{})
	fallback := submitDefaultUnbound(t, inst, "defaults to develop")
	inst.setPlan(t, fallback, []map[string]any{
		{"do": "envelope", "id": "build", "outcome": "completed", "ms": 60000},
	})
	prepareSessionPlan(t, inst, fallback)
	d.pf(t, "submit", fallback)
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
	stdout, stderr, code := w503PfRun(t, d, "submit", untouched)
	if code == 0 || !strings.Contains(stderr, "ghost") {
		t.Fatalf("unavailable project workflow: exit %d stdout %q stderr %q", code, stdout, stderr)
	}
	item, err = inst.client.GetWorkItem(untouched)
	if err != nil || (item.BundleName != nil && *item.BundleName != "") || item.Status != "draft" {
		t.Fatalf("refused ticket changed: bundle %v status %q (%v)", item.BundleName, item.Status, err)
	}
}
