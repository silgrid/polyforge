package server

// workflows_lanes_test.go — lanes installed for the whole AIHub: one
// install serves every project's new work items; installing, upgrading
// and uninstalling a lane takes an admin or the maintainer of any project
// (with an unscoped key); an upgrade's re-pin moves unclaimed work items
// in every project for an admin and in the maintained ones only for a
// maintainer; a first publish may install the new lane under the same
// gate; every workflow is visible to every key; a project installs
// schedules only.

import (
	"net/http"
	"slices"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// laneEnv adds to regEnv a project beta with mallory (its writer), bmaint
// (its maintainer) and alice (its writer too), nobody (a human member of
// no project) and maint's key scoped to alpha.
type laneEnv struct {
	*regEnv
	mallory, bmaint, nobody, maintScoped string
}

func newLaneEnv(t *testing.T) *laneEnv {
	t.Helper()
	r := newRegEnv(t)
	e := &laneEnv{regEnv: r}
	beta, err := r.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, r.adminID)
	if err != nil {
		t.Fatal(err)
	}
	mk := func(name, role string) string {
		u, err := r.admin.CreateUser(name, name+"@example.com", "writer", "human")
		if err != nil {
			t.Fatal(err)
		}
		k, err := r.admin.CreateAPIKey(u.ID, name, "")
		if err != nil {
			t.Fatal(err)
		}
		if role != "" {
			if err := r.admin.AddMember(beta.ID, u.ID, role); err != nil {
				t.Fatal(err)
			}
		}
		return k.Plain
	}
	e.mallory = mk("mallory", "writer")
	e.bmaint = mk("bmaint", "maintainer")
	e.nobody = mk("nobody", "")
	if err := r.admin.AddMember(beta.ID, r.aliceID, "writer"); err != nil {
		t.Fatal(err)
	}
	k, err := r.admin.CreateAPIKey(r.maintID, "maint-alpha", r.adminProjectID(t, "alpha"))
	if err != nil {
		t.Fatal(err)
	}
	e.maintScoped = k.Plain
	return e
}

// mustPublishSchedule publishes files as alice's new schedule.
func (e *laneEnv) mustPublishSchedule(t *testing.T, name string, files map[string]string) api.WorkflowVersion {
	t.Helper()
	code, body, v := e.publish(t, e.alice, name, schedBody(files, 0))
	if code != http.StatusCreated {
		t.Fatalf("publish schedule %s: %d %s", name, code, body)
	}
	return v
}

func (e *laneEnv) createIn(t *testing.T, project, bundle string, pin *api.LanePin) (int, []byte, api.WorkItem) {
	t.Helper()
	var wi api.WorkItem
	code, raw := e.do(t, "POST", "/api/v1/work-items", e.alice,
		map[string]any{"project": project, "goal": "pinned " + bundle, "bundle_name": bundle, "lane_pin": pin}, &wi)
	return code, raw, wi
}

func TestLaneInstallServesEveryProject(t *testing.T) {
	e := newLaneEnv(t)
	v1 := e.mustPublish(t, e.alice, "demo", regLane("v1"), 0)
	for _, project := range []string{"alpha", "beta"} {
		code, body, _ := e.createIn(t, project, "demo", publicPin(v1))
		e.wantErr(t, "a pin before the install in "+project, code, body, api.ErrCoreConflict, api.ReasonWorkflowNotInstalled, http.StatusConflict)
	}
	code, body, res := e.install(t, e.maint, "demo", api.WorkflowInstallRequest{})
	if code != http.StatusOK || res.Install.Version != 1 || res.Install.ProjectID != "" || res.Install.Kind != api.WorkflowKindLane {
		t.Fatalf("alpha's maintainer installs the lane: %d %s", code, body)
	}
	for _, project := range []string{"alpha", "beta"} {
		code, body, wi := e.createIn(t, project, "demo", publicPin(v1))
		if code != http.StatusCreated || wi.LanePin == nil || *wi.LanePin != *publicPin(v1) {
			t.Fatalf("a pin after the one install in %s: %d %s", project, code, body)
		}
		if code, body := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/claim", e.key,
			map[string]string{"session_id": "s-" + project, "machine_id": "m1"}, nil); code != http.StatusOK {
			t.Fatalf("claim in %s: %d %s", project, code, body)
		}
	}
	for _, key := range []string{e.mallory, e.nobody, e.machine, e.aliceScoped, e.carol} {
		var list api.WorkflowInstallsList
		if code, body := e.do(t, "GET", "/api/v1/lane-installs", key, nil, &list); code != http.StatusOK || list.Kind != api.WorkflowKindLane ||
			len(list.Installs) != 1 || list.Installs[0].Name != "demo" || list.Installs[0].ContentHash != v1.ContentHash {
			t.Fatalf("any key reads the lane installs: %d %s", code, body)
		}
	}
	var removed api.WorkflowInstall
	if code, body := e.do(t, "DELETE", "/api/v1/lane-installs/demo", e.bmaint, nil, &removed); code != http.StatusOK || removed.Name != "demo" {
		t.Fatalf("beta's maintainer uninstalls it: %d %s", code, body)
	}
	code, body = e.do(t, "DELETE", "/api/v1/lane-installs/demo", e.bmaint, nil, nil)
	e.wantErr(t, "uninstall again", code, body, api.ErrCoreNotFound, "", http.StatusNotFound)
	code, body, _ = e.createIn(t, "beta", "demo", publicPin(v1))
	e.wantErr(t, "a pin after the uninstall", code, body, api.ErrCoreConflict, api.ReasonWorkflowNotInstalled, http.StatusConflict)
}

func TestLaneInstallGate(t *testing.T) {
	e := newLaneEnv(t)
	e.mustPublish(t, e.alice, "demo", regLane("v1"), 0)
	for _, c := range []struct {
		who  string
		key  string
		want int
	}{
		{"a global admin", e.key, http.StatusOK},
		{"alpha's maintainer", e.maint, http.StatusOK},
		{"beta's maintainer", e.bmaint, http.StatusOK},
		{"a writer", e.alice, http.StatusForbidden},
		{"a writer of beta only", e.mallory, http.StatusForbidden},
		{"a viewer", e.carol, http.StatusForbidden},
		{"a member of no project", e.nobody, http.StatusForbidden},
		{"a machine user", e.machine, http.StatusForbidden},
		{"a maintainer's key scoped to alpha", e.maintScoped, http.StatusForbidden},
	} {
		code, body, _ := e.install(t, c.key, "demo", api.WorkflowInstallRequest{})
		if code != c.want {
			t.Errorf("%s installs: %d %s, want %d", c.who, code, body, c.want)
		}
		if c.want == http.StatusForbidden {
			if gotCode, _ := reasonOf(body); gotCode != api.ErrAuthForbidden {
				t.Errorf("%s installs: %s, want %s", c.who, gotCode, api.ErrAuthForbidden)
			}
			if code, body := e.do(t, "DELETE", "/api/v1/lane-installs/demo", c.key, nil, nil); code != http.StatusForbidden {
				t.Errorf("%s uninstalls: %d %s, want 403", c.who, code, body)
			}
		}
	}
	if code, _ := e.do(t, "GET", "/api/v1/lane-installs", "", nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("no key reads the installs: %d, want 401", code)
	}
}

func TestLaneInstallRepinsWhereTheInstallerMaintains(t *testing.T) {
	e := newLaneEnv(t)
	v1 := e.mustPublish(t, e.alice, "demo", regLane("v1"), 0)
	e.install(t, e.key, "demo", api.WorkflowInstallRequest{})
	_, _, inAlpha := e.createIn(t, "alpha", "demo", publicPin(v1))
	_, _, inBeta := e.createIn(t, "beta", "demo", publicPin(v1))
	v2 := e.mustPublish(t, e.alice, "demo", regLane("v2"), 1)
	code, body, res := e.install(t, e.maint, "demo", api.WorkflowInstallRequest{RepinUnclaimed: true})
	if code != http.StatusOK || res.Install.Version != 2 || !slices.Equal(res.Repinned, []string{inAlpha.ID}) {
		t.Fatalf("alpha's maintainer upgrades with repin: %d %+v %s", code, res, body)
	}
	if got := e.getWI(t, inBeta.ID).LanePin; *got != *publicPin(v1) {
		t.Fatalf("a maintainer of alpha moved beta's work item: %+v", got)
	}
	e.install(t, e.key, "demo", api.WorkflowInstallRequest{Version: 1})
	code, body, res = e.install(t, e.key, "demo", api.WorkflowInstallRequest{Version: 2, RepinUnclaimed: true})
	if code != http.StatusOK || !slices.Equal(res.Repinned, []string{inBeta.ID}) {
		t.Fatalf("an admin upgrades with repin: %d %+v %s", code, res, body)
	}
	if got := e.getWI(t, inBeta.ID).LanePin; *got != *publicPin(v2) {
		t.Fatalf("beta's work item after the admin's repin: %+v", got)
	}
}

func TestPublishWithInstall(t *testing.T) {
	e := newLaneEnv(t)
	withInstall := func(tag string) api.WorkflowPublishRequest {
		req := regPublishBody(regLane(tag), 0)
		req.Install = true
		return req
	}
	code, body, _ := e.publish(t, e.alice, "demo", withInstall("a"))
	e.wantErr(t, "a writer publishes with install", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	if code, _ := e.do(t, "GET", "/api/v1/workflows/demo", e.bob, nil, nil); code != http.StatusNotFound {
		t.Fatalf("a refused publish with install wrote the name: %d", code)
	}
	code, body, v1 := e.publish(t, e.maint, "demo", withInstall("m"))
	if code != http.StatusCreated || v1.Version != 1 {
		t.Fatalf("a maintainer publishes with install: %d %s", code, body)
	}
	var list api.WorkflowInstallsList
	if e.do(t, "GET", "/api/v1/lane-installs", e.bob, nil, &list); len(list.Installs) != 1 || list.Installs[0].Version != 1 ||
		list.Installs[0].InstalledBy != e.maintID {
		t.Fatalf("the install a first publish wrote: %+v", list)
	}
	later := regPublishBody(regLane("m2"), 1)
	later.Install = true
	code, body, _ = e.publish(t, e.maint, "demo", later)
	e.wantErr(t, "install on a later version", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	sched := schedBody(regSchedule("s"), 0)
	sched.Install = true
	code, body, _ = e.publish(t, e.maint, "sweep", sched)
	e.wantErr(t, "install on a schedule", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
}

func TestRegistryHasNoScope(t *testing.T) {
	e := newLaneEnv(t)
	e.mustPublish(t, e.alice, "demo", regLane("v1"), 0)
	for _, key := range []string{e.mallory, e.nobody, e.machine, e.maintScoped} {
		var cat api.WorkflowCatalog
		if code, body := e.do(t, "GET", "/api/v1/workflows", key, nil, &cat); code != http.StatusOK || len(cat.Workflows) != 1 {
			t.Fatalf("every key sees every workflow: %d %s", code, body)
		}
	}
	scoped := map[string]any{"base": 0, "scope": "project", "project": "alpha"}
	req := regPublishBody(regLane("s"), 0)
	scoped["contract"], scoped["content_hash"], scoped["archive"] = req.Contract, req.ContentHash, req.Archive
	code, body := e.do(t, "POST", "/api/v1/workflows/scoped/versions", e.alice, scoped, nil)
	e.wantErr(t, "a publish naming a scope", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	if code, _ := e.do(t, "POST", "/api/v1/workflows/demo/widen", e.alice, map[string]any{}, nil); code != http.StatusNotFound {
		t.Fatalf("the widen route: %d, want 404", code)
	}
}

func TestProjectsInstallSchedulesOnly(t *testing.T) {
	e := newLaneEnv(t)
	e.mustPublish(t, e.alice, "demo", regLane("v1"), 0)
	e.mustPublishSchedule(t, "sweep", regSchedule("v1"))
	code, body := e.do(t, "PUT", "/api/v1/projects/alpha/workflows/demo", e.maint, api.WorkflowInstallRequest{}, nil)
	e.wantErr(t, "a lane installed into one project", code, body, api.ErrCoreConflict, api.ReasonWorkflowKindMismatch, http.StatusConflict)
	code, body, _ = e.install(t, e.maint, "sweep", api.WorkflowInstallRequest{})
	e.wantErr(t, "a schedule installed for the whole AIHub", code, body, api.ErrCoreConflict, api.ReasonWorkflowKindMismatch, http.StatusConflict)
	code, body = e.do(t, "GET", "/api/v1/projects/alpha/workflows", e.carol, nil, nil)
	e.wantErr(t, "a project's lane installs", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
}
