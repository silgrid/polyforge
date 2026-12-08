package server

// workflows_publish_admin_test.go — the deployment switch that keeps the
// registry's publishes to the admins (Server.PublishAdminOnly, set from
// PF_AIHUB_REGISTRY_PUBLISH=admin): unset, every human user's unscoped key
// publishes as before; set, any other key gets a typed AUTH-403 for a new
// name and a later version alike, while reads and deletes stay as they are.

import (
	"net/http"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestRegistryPublishAdminOnlySwitch(t *testing.T) {
	r := newRegEnv(t)
	// unset: a writer publishes, as before
	r.mustPublish(t, r.alice, "demo", regLane("v1"), 0)

	r.srv.PublishAdminOnly = true
	code, body, _ := r.publish(t, r.alice, "fresh", regPublishBody(regLane("x"), 0))
	r.wantErr(t, "a writer's new name", code, body, api.ErrAuthForbidden, api.ReasonRegistryPublishAdmin, http.StatusForbidden)
	code, body, _ = r.publish(t, r.alice, "demo", regPublishBody(regLane("v2"), 1))
	r.wantErr(t, "the original publisher's next version", code, body, api.ErrAuthForbidden, api.ReasonRegistryPublishAdmin, http.StatusForbidden)
	withInstall := regPublishBody(regLane("m"), 0)
	withInstall.Install = true
	code, body, _ = r.publish(t, r.maint, "maintained", withInstall)
	r.wantErr(t, "a maintainer's install publish", code, body, api.ErrAuthForbidden, api.ReasonRegistryPublishAdmin, http.StatusForbidden)
	sched := regPublishBody(map[string]string{"schedule.yaml": "contract: 1\n"}, 0)
	sched.Kind = api.WorkflowKindSchedule
	code, body, _ = r.publish(t, r.alice, "nightly", sched)
	r.wantErr(t, "a writer's schedule", code, body, api.ErrAuthForbidden, api.ReasonRegistryPublishAdmin, http.StatusForbidden)

	// the admin publishes a new name and its next version
	v1 := r.mustPublish(t, r.key, "official", regLane("o1"), 0)
	v2 := r.mustPublish(t, r.key, "official", regLane("o2"), v1.Version)
	if v2.Version != 2 {
		t.Fatalf("admin's next version: v%d", v2.Version)
	}
	// a machine user's key stays refused for what it is, not for the switch
	code, body, _ = r.publish(t, r.machine, "mach", regPublishBody(regLane("m"), 0))
	r.wantErr(t, "a machine user's key", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)

	// reads and the publisher's own delete are untouched
	var wf api.Workflow
	if code, body := r.do(t, "GET", "/api/v1/workflows/official", r.bob, nil, &wf); code != http.StatusOK || wf.LatestVersion != 2 {
		t.Fatalf("a writer's read: %d %s", code, body)
	}
	if code, body := r.do(t, "DELETE", "/api/v1/workflows/demo", r.alice, nil, nil); code != http.StatusOK {
		t.Fatalf("the publisher's delete: %d %s", code, body)
	}

	// unset again: the writer publishes again
	r.srv.PublishAdminOnly = false
	r.mustPublish(t, r.alice, "fresh", regLane("x"), 0)
}
