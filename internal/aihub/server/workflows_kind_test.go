package server

// workflows_kind_test.go — the registry keeps lanes only: a publish or a
// catalog read naming another kind is CORE-400, the per-project install
// routes are gone, and a workflow a store keeps from the retired schedule
// kind is out of the catalog, takes no new version, no lane install and
// no lane pin, while its rows stay as they were.

import (
	"net/http"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestRegistryKeepsLanesOnly(t *testing.T) {
	r := newRegEnv(t)
	r.mustPublish(t, r.alice, "demo", regLane("v1"), 0)

	sched := regPublishBody(map[string]string{"schedule.yaml": "contract: 1\n"}, 0)
	sched.Kind = "schedule"
	code, body, _ := r.publish(t, r.alice, "sweep", sched)
	r.wantErr(t, "a schedule publish", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	code, body = r.do(t, "GET", "/api/v1/workflows?kind=schedule", r.bob, nil, nil)
	r.wantErr(t, "the schedule catalog", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	for _, m := range []string{"GET", "PUT", "DELETE"} {
		path := "/api/v1/projects/alpha/workflows"
		if m != "GET" {
			path += "/sweep"
		}
		if code, body := r.do(t, m, path, r.maint, map[string]any{}, nil); code != http.StatusNotFound && code != http.StatusMethodNotAllowed {
			t.Fatalf("%s %s: %d %s, want the route gone", m, path, code, body)
		}
	}

	// a workflow an earlier AIHub published as a schedule, as the store keeps it
	v := r.mustPublish(t, r.alice, "oldsweep", regLane("old"), 0)
	if _, err := r.db.Exec(`INSERT INTO workflow_kinds(name, kind) VALUES ('oldsweep','schedule')`); err != nil {
		t.Fatal(err)
	}
	var cat api.WorkflowCatalog
	r.do(t, "GET", "/api/v1/workflows", r.bob, nil, &cat)
	if cat.Kind != api.WorkflowKindLane || len(cat.Workflows) != 1 || cat.Workflows[0].Name != "demo" {
		t.Fatalf("the catalog lists a retired schedule: %+v", cat)
	}
	code, body, _ = r.publish(t, r.alice, "oldsweep", regPublishBody(regLane("next"), v.Version))
	r.wantErr(t, "a new version of a retired schedule", code, body, api.ErrCoreConflict, api.ReasonWorkflowKindMismatch, http.StatusConflict)
	code, body, _ = r.install(t, r.maint, "oldsweep", api.WorkflowInstallRequest{})
	r.wantErr(t, "a lane install of a retired schedule", code, body, api.ErrCoreConflict, api.ReasonWorkflowKindMismatch, http.StatusConflict)
	code, body, _ = r.createPinned(t, r.alice, "oldsweep", publicPin(v))
	r.wantErr(t, "a work item pinned to a retired schedule", code, body, api.ErrCoreConflict, api.ReasonWorkflowKindMismatch, http.StatusConflict)
	var n int
	if err := r.db.QueryRow(`SELECT COUNT(*) FROM workflow_versions WHERE name='oldsweep'`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("the retired schedule's versions: %d %v", n, err)
	}
}
