package server

// workflows_scope_test.go — the workflow registry's scope (polyforge#286
// dev.31, owner 12-05): a workflow is published global or into one
// project; a project workflow is visible only to that project's readers
// (members of any role, a global admin — not a key scoped to another
// project) and answers anyone else exactly what an unknown name answers;
// publishing into a project needs the project write right (a human user's
// unscoped key) and installs it there; a project workflow installs in its
// own project only; its delete is also open to that project's
// maintainer; the original publisher widens it to global (never back);
// a project hard delete takes its project workflows.

import (
	"net/http"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// scopeEnv adds to regEnv: mallory (a human writer of project beta, no
// member of alpha), pmaint (alpha's maintainer) and alice's key scoped to
// beta.
type scopeEnv struct {
	*regEnv
	mallory, pmaint, aliceBeta string
}

func newScopeEnv(t *testing.T) *scopeEnv {
	t.Helper()
	r := newRegEnv(t)
	e := &scopeEnv{regEnv: r}
	beta, err := r.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, r.adminID)
	if err != nil {
		t.Fatal(err)
	}
	alphaID := r.adminProjectID(t, "alpha")
	mk := func(name, project, role string) string {
		u, err := r.admin.CreateUser(name, name+"@example.com", "writer", "human")
		if err != nil {
			t.Fatal(err)
		}
		k, err := r.admin.CreateAPIKey(u.ID, name, "")
		if err != nil {
			t.Fatal(err)
		}
		if err := r.admin.AddMember(project, u.ID, role); err != nil {
			t.Fatal(err)
		}
		return k.Plain
	}
	e.mallory = mk("mallory", beta.ID, "writer")
	e.pmaint = mk("pmaint", alphaID, "maintainer")
	k, err := r.admin.CreateAPIKey(r.aliceID, "alice-beta", beta.ID)
	if err != nil {
		t.Fatal(err)
	}
	e.aliceBeta = k.Plain
	return e
}

// projectBody is a base-0 publish of files into project.
func projectBody(files map[string]string, project string) api.WorkflowPublishRequest {
	req := regPublishBody(files, 0)
	req.Scope, req.Project = api.WorkflowScopeProject, project
	return req
}

func (e *scopeEnv) publishInto(t *testing.T, key, name, project string, files map[string]string) api.WorkflowVersion {
	t.Helper()
	code, body, v := e.publish(t, key, name, projectBody(files, project))
	if code != http.StatusCreated {
		t.Fatalf("publish %s into %s: %d %s", name, project, code, body)
	}
	return v
}

func (e *scopeEnv) workflow(t *testing.T, key, name string) (int, api.Workflow) {
	t.Helper()
	var wf api.Workflow
	code, _ := e.do(t, "GET", "/api/v1/workflows/"+name, key, nil, &wf)
	return code, wf
}

func (e *scopeEnv) catalogNames(t *testing.T, key, query string) []string {
	t.Helper()
	var cat api.WorkflowCatalog
	if code, body := e.do(t, "GET", "/api/v1/workflows"+query, key, nil, &cat); code != http.StatusOK {
		t.Fatalf("catalog: %d %s", code, body)
	}
	var out []string
	for _, w := range cat.Workflows {
		out = append(out, w.Name)
	}
	return out
}

func TestScopePublishGates(t *testing.T) {
	e := newScopeEnv(t)
	noScope := regPublishBody(regLane("a"), 0)
	noScope.Scope = ""
	badScope := regPublishBody(regLane("a"), 0)
	badScope.Scope = "team"
	noProject := projectBody(regLane("a"), "")
	globalWithProject := regPublishBody(regLane("a"), 0)
	globalWithProject.Project = "alpha"
	for what, req := range map[string]api.WorkflowPublishRequest{
		"no scope (no implicit global)": noScope, "an unknown scope": badScope,
		"scope project without a project": noProject, "scope global naming a project": globalWithProject,
	} {
		code, body, _ := e.publish(t, e.alice, "scoped", req)
		e.wantErr(t, what, code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	}
	for what, key := range map[string]string{
		"a viewer of the project": e.carol, "a human who is no member": e.mallory,
		"a machine user writing the project": e.machine, "a key scoped to the project": e.aliceScoped,
	} {
		code, body, _ := e.publish(t, key, "scoped", projectBody(regLane("a"), "alpha"))
		e.wantErr(t, "publish into alpha by "+what, code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	}
	code, body, _ := e.publish(t, e.alice, "scoped", projectBody(regLane("a"), "nosuch"))
	e.wantErr(t, "publish into an unknown project", code, body, api.ErrCoreNotFound, "", http.StatusNotFound)

	// a project publish: the workflow belongs to alpha and is installed there
	e.publishInto(t, e.alice, "scoped", "alpha", regLane("v1"))
	code, wf := e.workflow(t, e.alice, "scoped")
	if code != http.StatusOK || wf.Scope != api.WorkflowScopeProject || wf.ProjectName != "alpha" || wf.ProjectID != e.adminProjectID(t, "alpha") {
		t.Fatalf("the project workflow: %d %+v", code, wf)
	}
	var list api.WorkflowInstallsList
	e.do(t, "GET", "/api/v1/projects/alpha/workflows", e.carol, nil, &list)
	if len(list.Installs) != 1 || list.Installs[0].Name != "scoped" || list.Installs[0].Version != 1 || list.Installs[0].InstalledBy != e.aliceID {
		t.Fatalf("the project publish's install: %+v", list)
	}
	// a global publish: any human user's unscoped key, no install
	e.mustPublish(t, e.mallory, "open", regLane("o"), 0)
	if code, wf := e.workflow(t, e.alice, "open"); code != http.StatusOK || wf.Scope != api.WorkflowScopeGlobal || wf.ProjectID != "" {
		t.Fatalf("the global workflow: %d %+v", code, wf)
	}

	// a later version inherits the scope; a different one is refused
	e.mustPublish(t, e.alice, "scoped", regLane("v2"), 1)
	sameScope := regPublishBody(regLane("v3"), 2)
	sameScope.Scope, sameScope.Project = api.WorkflowScopeProject, "alpha"
	if code, body, v := e.publish(t, e.alice, "scoped", sameScope); code != http.StatusCreated || v.Version != 3 {
		t.Fatalf("a later version naming its own scope: %d %s", code, body)
	}
	toGlobal := regPublishBody(regLane("v4"), 3)
	toGlobal.Scope = api.WorkflowScopeGlobal
	code, body, _ = e.publish(t, e.alice, "scoped", toGlobal)
	e.wantErr(t, "a later version naming another scope", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	toBeta := regPublishBody(regLane("v4"), 3)
	toBeta.Project = "beta"
	code, body, _ = e.publish(t, e.alice, "scoped", toBeta)
	e.wantErr(t, "a later version naming another project", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	code, body, _ = e.publish(t, e.bob, "scoped", regPublishBody(regLane("bob"), 3))
	e.wantErr(t, "another writer of the project adds a version", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, body, _ = e.publish(t, e.key, "scoped", regPublishBody(regLane("adm"), 3))
	e.wantErr(t, "an admin adds a version", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, body, _ = e.publish(t, e.mallory, "scoped", regPublishBody(regLane("mal"), 3))
	e.wantErr(t, "a version by one who cannot see it", code, body, api.ErrCoreNotFound, "", http.StatusNotFound)
	// the name is unique across the AIHub: a hidden one still holds it
	code, body, _ = e.publish(t, e.mallory, "scoped", regPublishBody(regLane("mine"), 0))
	e.wantErr(t, "a base-0 publish of a hidden workflow's name", code, body, api.ErrCoreConflict, api.ReasonWorkflowNameTaken, http.StatusConflict)
}

// TestScopeVisibility: three readers of alpha (a writer, a viewer, an
// admin) see a project workflow of alpha; a non-member and a key scoped
// to another project get, on every route, the byte-identical answer the
// name got before it existed.
func TestScopeVisibility(t *testing.T) {
	e := newScopeEnv(t)
	secretFiles := regLane("secret")
	_, secretHash := regArchive(secretFiles)
	hex := strings.TrimPrefix(secretHash, "sha256:")
	type call struct{ method, path string }
	calls := []call{
		{"GET", "/api/v1/workflows/secret"}, {"GET", "/api/v1/workflows/secret/versions/1"},
		{"GET", "/api/v1/workflow-archives/" + hex}, {"DELETE", "/api/v1/workflows/secret"},
		{"POST", "/api/v1/workflows/secret/widen"}, {"PUT", "/api/v1/projects/beta/workflows/secret"},
	}
	versionBody := regPublishBody(regLane("v2"), 1)
	outsiders := map[string]string{"a non-member": e.mallory, "a key scoped to another project": e.aliceBeta}
	answer := func(key string, c call) string {
		var body any = map[string]any{}
		code, raw := e.do(t, c.method, c.path, key, body, nil)
		return http.StatusText(code) + " " + string(raw)
	}
	before := map[string]string{}
	for who, key := range outsiders {
		for _, c := range calls {
			before[who+c.method+c.path] = answer(key, c)
		}
		code, raw, _ := e.publish(t, key, "secret", versionBody)
		before[who+"publish"] = http.StatusText(code) + " " + string(raw)
	}
	e.publishInto(t, e.alice, "secret", "alpha", secretFiles)
	e.mustPublish(t, e.mallory, "open", regLane("open"), 0)

	for who, key := range outsiders {
		for _, c := range calls {
			// the same answer as before the name existed; a read is the
			// unknown name's 404 (a write may be refused earlier, by the key
			// itself, identically before and after)
			if got := answer(key, c); got != before[who+c.method+c.path] || (c.method == "GET" && !strings.HasPrefix(got, "Not Found")) {
				t.Errorf("%s %s %s: %q, want the unknown name's %q", who, c.method, c.path, got, before[who+c.method+c.path])
			}
		}
		code, raw, _ := e.publish(t, key, "secret", versionBody)
		if got := http.StatusText(code) + " " + string(raw); got != before[who+"publish"] {
			t.Errorf("%s publishes a version: %q, want %q", who, got, before[who+"publish"])
		}
		if got := e.catalogNames(t, key, "?include_deleted=1"); len(got) != 1 || got[0] != "open" {
			t.Errorf("%s's catalog: %v, want only the global one", who, got)
		}
	}
	for who, key := range map[string]string{"a writer": e.bob, "a viewer": e.carol, "an admin": e.key, "a machine member": e.machine} {
		if got := e.catalogNames(t, key, ""); len(got) != 2 || got[0] != "open" || got[1] != "secret" {
			t.Errorf("%s's catalog: %v", who, got)
		}
		if code, wf := e.workflow(t, key, "secret"); code != http.StatusOK || wf.ProjectName != "alpha" {
			t.Errorf("%s reads the project workflow: %d", who, code)
		}
		if code, _ := e.do(t, "GET", "/api/v1/workflows/secret/versions/1", key, nil, nil); code != http.StatusOK {
			t.Errorf("%s reads its version: %d", who, code)
		}
		if code, _ := e.do(t, "GET", "/api/v1/workflow-archives/"+hex, key, nil, nil); code != http.StatusOK {
			t.Errorf("%s fetches its archive: %d", who, code)
		}
	}
}

func TestScopeDeleteAndWiden(t *testing.T) {
	e := newScopeEnv(t)
	for _, n := range []string{"p1", "p2", "p3", "p4"} {
		e.publishInto(t, e.alice, n, "alpha", regLane(n))
	}
	code, body := e.do(t, "DELETE", "/api/v1/workflows/p1", e.bob, nil, nil)
	e.wantErr(t, "a writer of the project deletes", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, body = e.do(t, "DELETE", "/api/v1/workflows/p1", e.mallory, nil, nil)
	e.wantErr(t, "one who cannot see it deletes", code, body, api.ErrCoreNotFound, "", http.StatusNotFound)
	for name, key := range map[string]string{"p1": e.pmaint, "p2": e.key, "p3": e.alice} {
		var wf api.Workflow
		if code, body := e.do(t, "DELETE", "/api/v1/workflows/"+name, key, nil, &wf); code != http.StatusOK || wf.Status != api.WorkflowDeleted {
			t.Fatalf("delete %s (the maintainer, an admin, the publisher): %d %s", name, code, body)
		}
	}
	code, body = e.do(t, "POST", "/api/v1/workflows/p1/widen", e.alice, map[string]any{}, nil)
	e.wantErr(t, "widen a tombstone", code, body, api.ErrCoreConflict, api.ReasonWorkflowDeleted, http.StatusConflict)

	// widen: the original publisher only; never narrowed; global rules after
	code, body = e.do(t, "POST", "/api/v1/workflows/p4/widen", e.bob, map[string]any{}, nil)
	e.wantErr(t, "another writer widens", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, body = e.do(t, "POST", "/api/v1/workflows/p4/widen", e.key, map[string]any{}, nil)
	e.wantErr(t, "an admin widens", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, body = e.do(t, "POST", "/api/v1/workflows/p4/widen", e.mallory, map[string]any{}, nil)
	e.wantErr(t, "one who cannot see it widens", code, body, api.ErrCoreNotFound, "", http.StatusNotFound)
	code, body = e.do(t, "POST", "/api/v1/workflows/p4/widen", e.aliceScoped, map[string]any{}, nil)
	e.wantErr(t, "the publisher's project-scoped key widens", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	for i := 0; i < 2; i++ {
		var wf api.Workflow
		if code, body := e.do(t, "POST", "/api/v1/workflows/p4/widen", e.alice, map[string]any{}, &wf); code != http.StatusOK ||
			wf.Scope != api.WorkflowScopeGlobal || wf.ProjectID != "" || wf.ProjectName != "" {
			t.Fatalf("widen %d: %d %s", i, code, body)
		}
	}
	if code, wf := e.workflow(t, e.mallory, "p4"); code != http.StatusOK || wf.Scope != api.WorkflowScopeGlobal {
		t.Fatalf("a widened workflow, read by a non-member: %d", code)
	}
	code, body = e.do(t, "DELETE", "/api/v1/workflows/p4", e.pmaint, nil, nil)
	e.wantErr(t, "the project maintainer deletes a widened workflow", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	if code, body := e.do(t, "PUT", "/api/v1/projects/beta/workflows/p4", e.key, api.WorkflowInstallRequest{}, nil); code != http.StatusOK {
		t.Fatalf("install a widened workflow elsewhere: %d %s", code, body)
	}
	var list api.WorkflowInstallsList
	e.do(t, "GET", "/api/v1/projects/alpha/workflows", e.carol, nil, &list)
	found := false
	for _, in := range list.Installs {
		found = found || in.Name == "p4"
	}
	if !found {
		t.Fatalf("the widened workflow lost its install in alpha: %+v", list)
	}
	var wf api.Workflow
	if code, _ := e.do(t, "POST", "/api/v1/workflows/open-one/widen", e.alice, map[string]any{}, nil); code != http.StatusNotFound {
		t.Fatalf("widen an unknown name: %d", code)
	}
	e.mustPublish(t, e.alice, "open-one", regLane("g"), 0)
	if code, body := e.do(t, "POST", "/api/v1/workflows/open-one/widen", e.alice, map[string]any{}, &wf); code != http.StatusOK || wf.Scope != api.WorkflowScopeGlobal {
		t.Fatalf("widen a global workflow answers it as it stands: %d %s", code, body)
	}
}

func TestScopeInstallsInItsOwnProjectOnly(t *testing.T) {
	e := newScopeEnv(t)
	v1 := e.publishInto(t, e.alice, "pi", "alpha", regLane("pi"))
	code, body, _ := e.install(t, e.bob, "pi", api.WorkflowInstallRequest{})
	e.wantErr(t, "a writer of alpha installs it there", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, body, _ = e.install(t, e.pmaint, "pi", api.WorkflowInstallRequest{})
	if code != http.StatusOK {
		t.Fatalf("a maintainer of alpha re-installs it there: %d %s", code, body)
	}
	code, raw := e.do(t, "PUT", "/api/v1/projects/beta/workflows/pi", e.key, api.WorkflowInstallRequest{}, nil)
	e.wantErr(t, "install into another project by one who sees it", code, raw, api.ErrCoreConflict, api.ReasonWorkflowProjectScoped, http.StatusConflict)
	code, raw = e.do(t, "PUT", "/api/v1/projects/beta/workflows/pi", e.mallory, api.WorkflowInstallRequest{}, nil)
	e.wantErr(t, "install by a writer of the other project", code, raw, api.ErrAuthForbidden, "", http.StatusForbidden)
	bm, err := e.admin.CreateUser("bmaint", "bmaint@example.com", "writer", "human")
	if err != nil {
		t.Fatal(err)
	}
	bk, err := e.admin.CreateAPIKey(bm.ID, "bmaint", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := e.admin.AddMember(e.adminProjectID(t, "beta"), bm.ID, "maintainer"); err != nil {
		t.Fatal(err)
	}
	code, raw = e.do(t, "PUT", "/api/v1/projects/beta/workflows/pi", bk.Plain, api.WorkflowInstallRequest{}, nil)
	e.wantErr(t, "install into another project by one who cannot see it", code, raw, api.ErrCoreNotFound, "", http.StatusNotFound)
	if code, raw, wi := e.createPinned(t, e.alice, "pi", publicPin(v1)); code != http.StatusCreated || wi.LanePin == nil {
		t.Fatalf("pin the project workflow in its project: %d %s", code, raw)
	}
}

func TestScopeProjectDeleteTakesItsWorkflows(t *testing.T) {
	e := newScopeEnv(t)
	gamma, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "gamma"}, e.adminID)
	if err != nil {
		t.Fatal(err)
	}
	if err := e.admin.AddMember(gamma.ID, e.aliceID, "writer"); err != nil {
		t.Fatal(err)
	}
	e.publishInto(t, e.alice, "gw", "gamma", regLane("gw"))
	e.mustPublish(t, e.alice, "gw", regLane("gw2"), 1)
	e.publishInto(t, e.alice, "gwide", "gamma", regLane("gwide"))
	if code, body := e.do(t, "POST", "/api/v1/workflows/gwide/widen", e.alice, map[string]any{}, nil); code != http.StatusOK {
		t.Fatalf("widen: %d %s", code, body)
	}
	if code, body := e.do(t, "DELETE", "/api/v1/projects/gamma", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("delete gamma: %d %s", code, body)
	}
	if code, _ := e.workflow(t, e.key, "gw"); code != http.StatusNotFound {
		t.Fatalf("gamma's project workflow after the delete: %d", code)
	}
	var n int
	if err := e.db.QueryRow(`SELECT COUNT(*) FROM workflow_versions WHERE name='gw'`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("its versions after the delete: %d %v", n, err)
	}
	if code, wf := e.workflow(t, e.mallory, "gwide"); code != http.StatusOK || wf.Scope != api.WorkflowScopeGlobal {
		t.Fatalf("the widened one after the delete: %d", code)
	}
	e.mustPublish(t, e.bob, "gw", regLane("again"), 0)
}
