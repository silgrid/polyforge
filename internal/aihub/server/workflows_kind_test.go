package server

// workflows_kind_test.go — schedules in the workflow registry: a schedule
// publishes under its own layout, every read answers one kind (lane
// unless ?kind=schedule) with the kind echoed, a name keeps its kind
// across versions, a schedule installs per project, and a lane's uses of
// a workflow (a lane pin, re-pinning on install) refuse a schedule.

import (
	"net/http"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func regSchedule(tag string) map[string]string {
	return map[string]string{
		"schedule.yaml":    "contract: 1\n# " + tag + "\n",
		"scripts/check.sh": "#!/bin/sh\necho '{}'\n",
	}
}

func schedBody(files map[string]string, base int64) api.WorkflowPublishRequest {
	req := regPublishBody(files, base)
	if base == 0 {
		req.Kind = api.WorkflowKindSchedule
	}
	return req
}

func TestRegistryScheduleKind(t *testing.T) {
	r := newRegEnv(t)
	r.mustPublish(t, r.alice, "demo", regLane("v1"), 0)
	code, body, v1 := r.publish(t, r.alice, "sweep", schedBody(regSchedule("v1"), 0))
	if code != http.StatusCreated || v1.Version != 1 {
		t.Fatalf("publish a schedule: %d %s", code, body)
	}

	// the layouts are the kinds' own
	code, body, _ = r.publish(t, r.alice, "lanesched", schedBody(regLane("x"), 0))
	r.wantErr(t, "a lane's files published as a schedule", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	code, body, _ = r.publish(t, r.alice, "schedlane", regPublishBody(regSchedule("x"), 0))
	r.wantErr(t, "a schedule's files published as a lane", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	bad := schedBody(regSchedule("x"), 0)
	bad.Kind = "cron"
	code, body, _ = r.publish(t, r.alice, "other", bad)
	r.wantErr(t, "an unknown kind", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)

	// a later version keeps the kind: omitted it is the workflow's, named otherwise it is refused
	code, body, v2 := r.publish(t, r.alice, "sweep", regPublishBody(regSchedule("v2"), 1))
	if code != http.StatusCreated || v2.Version != 2 {
		t.Fatalf("a schedule's v2 without kind: %d %s", code, body)
	}
	asLane := regPublishBody(regLane("v3"), 2)
	asLane.Kind = api.WorkflowKindLane
	code, body, _ = r.publish(t, r.alice, "sweep", asLane)
	r.wantErr(t, "a lane version of a schedule", code, body, api.ErrCoreConflict, api.ReasonWorkflowKindMismatch, http.StatusConflict)

	// reads answer one kind, echoed
	var cat api.WorkflowCatalog
	r.do(t, "GET", "/api/v1/workflows", r.bob, nil, &cat)
	if cat.Kind != api.WorkflowKindLane || len(cat.Workflows) != 1 || cat.Workflows[0].Name != "demo" || cat.Workflows[0].Kind != api.WorkflowKindLane {
		t.Fatalf("the default catalog: %+v", cat)
	}
	r.do(t, "GET", "/api/v1/workflows?kind=schedule", r.bob, nil, &cat)
	if cat.Kind != api.WorkflowKindSchedule || len(cat.Workflows) != 1 || cat.Workflows[0].Name != "sweep" || cat.Workflows[0].LatestVersion != 2 {
		t.Fatalf("the schedule catalog: %+v", cat)
	}
	code, body = r.do(t, "GET", "/api/v1/workflows?kind=nope", r.bob, nil, nil)
	r.wantErr(t, "an unknown kind in the catalog", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	var wf api.Workflow
	r.do(t, "GET", "/api/v1/workflows/sweep", r.bob, nil, &wf)
	if wf.Kind != api.WorkflowKindSchedule || len(wf.Versions) != 2 {
		t.Fatalf("the schedule's detail: %+v", wf)
	}

	// a schedule installs per project, a lane for the AIHub; nothing is pinned to a schedule
	code, body, res := r.installSchedule(t, r.maint, "sweep", api.WorkflowInstallRequest{Version: 1})
	if code != http.StatusOK || res.Install.Kind != api.WorkflowKindSchedule || res.Install.Version != 1 || res.Install.ProjectID == "" {
		t.Fatalf("install a schedule: %d %s", code, body)
	}
	if code, body, _ := r.install(t, r.maint, "demo", api.WorkflowInstallRequest{}); code != http.StatusOK {
		t.Fatalf("install the lane: %d %s", code, body)
	}
	code, body, _ = r.installSchedule(t, r.maint, "sweep", api.WorkflowInstallRequest{RepinUnclaimed: true})
	r.wantErr(t, "re-pinning on a schedule's install", code, body, api.ErrCoreConflict, api.ReasonWorkflowKindMismatch, http.StatusConflict)
	code, body, _ = r.installSchedule(t, r.carol, "sweep", api.WorkflowInstallRequest{})
	r.wantErr(t, "a viewer installs a schedule", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	var list api.WorkflowInstallsList
	r.do(t, "GET", "/api/v1/projects/alpha/workflows?kind=schedule", r.carol, nil, &list)
	if list.Kind != api.WorkflowKindSchedule || len(list.Installs) != 1 || list.Installs[0].Name != "sweep" || list.Installs[0].LatestVersion != 2 {
		t.Fatalf("the schedule installs: %+v", list)
	}
	r.do(t, "GET", "/api/v1/lane-installs", r.carol, nil, &list)
	if list.Kind != api.WorkflowKindLane || len(list.Installs) != 1 || list.Installs[0].Name != "demo" {
		t.Fatalf("the lane installs: %+v", list)
	}
	code, body, _ = r.createPinned(t, r.alice, "sweep", publicPin(v1))
	r.wantErr(t, "a work item pinned to a schedule", code, body, api.ErrCoreConflict, api.ReasonWorkflowKindMismatch, http.StatusConflict)
}
