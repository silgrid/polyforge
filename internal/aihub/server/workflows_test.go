package server

// workflows_test.go — the AIHub workflow registry's HTTP face
// (polyforge#286 dev.31 REG-HUB): publish (the limits, the layout, the
// hash check, version monotonicity, the base lock), the identity gates
// (a human user's unscoped key publishes, a machine user and a
// project-scoped key do not, only the original publisher adds a version,
// the publisher or an admin deletes), the tombstone, installs with the
// repin of unclaimed work items, the work item's lane_pin (create, PATCH
// in the R2 window, frozen at the first claim, the first claim's
// backfill, the explicit repin of a blocked work item), and the routes'
// absence on a store without deploy/sql/v0.3.1. The AIHub-wide lane
// installs' own rules are in workflows_lanes_test.go.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// regArchive encodes files as a registry archive (the TS codec's format)
// and answers it with its content hash.
func regArchive(files map[string]string) ([]byte, string) {
	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	var b bytes.Buffer
	for _, p := range paths {
		fmt.Fprintf(&b, "%d:%s\x00%d:", len(p), p, len(files[p]))
		b.WriteString(files[p])
	}
	return b.Bytes(), core.WorkflowArchiveHash(b.Bytes())
}

// regLane is a minimal lane directory; tag makes its content distinct.
func regLane(tag string) map[string]string {
	return map[string]string{
		"workflow.yaml":  "contract: 1\n# " + tag + "\n",
		"steps/build.md": "# build " + tag + "\n",
	}
}

// regPublishBody is a publish of files on base.
func regPublishBody(files map[string]string, base int64) api.WorkflowPublishRequest {
	archive, hash := regArchive(files)
	return api.WorkflowPublishRequest{Base: base, Contract: 1, BuiltAgainst: "v0.3.0-dev.31", ContentHash: hash,
		PolicySummary: json.RawMessage(`{"steps":{"build":{"network":"default"}}}`), Archive: archive}
}

// regEnv is the server env plus the registry's actors: alice and bob
// (human project writers, unscoped keys), alice's key scoped to alpha, a
// machine user, and carol (a human viewer of alpha).
type regEnv struct {
	*srvEnv
	alice, bob, aliceScoped, machine, carol string
	// maint maintains alpha: an installer of lanes.
	maint, maintID string
	aliceID, bobID string
}

func newRegEnv(t *testing.T) *regEnv {
	t.Helper()
	e := newSrvEnv(t)
	r := &regEnv{srvEnv: e}
	alphaID := e.adminProjectID(t, "alpha")
	mk := func(name, kind, role, scope string) (string, string) {
		u, err := e.admin.CreateUser(name, name+"@example.com", "writer", kind)
		if err != nil {
			t.Fatal(err)
		}
		k, err := e.admin.CreateAPIKey(u.ID, name, scope)
		if err != nil {
			t.Fatal(err)
		}
		if role != "" {
			if err := e.admin.AddMember(alphaID, u.ID, role); err != nil {
				t.Fatal(err)
			}
		}
		return u.ID, k.Plain
	}
	r.aliceID, r.alice = mk("alice", "human", "writer", "")
	r.bobID, r.bob = mk("bob", "human", "writer", "")
	_, r.machine = mk("mach", "machine", "writer", "")
	_, r.carol = mk("carol", "human", "viewer", "")
	r.maintID, r.maint = mk("maint", "human", "maintainer", "")
	k, err := e.admin.CreateAPIKey(r.aliceID, "alice-alpha", alphaID)
	if err != nil {
		t.Fatal(err)
	}
	r.aliceScoped = k.Plain
	return r
}

// reasonOf answers an error envelope's code and extra.reason.
func reasonOf(body []byte) (string, string) {
	var ae api.Error
	_ = json.Unmarshal(body, &ae)
	var extra struct {
		Reason string `json:"reason"`
	}
	_ = json.Unmarshal(ae.Extra, &extra)
	return ae.Code, extra.Reason
}

func (r *regEnv) wantErr(t *testing.T, what string, status int, body []byte, code, reason string, want int) {
	t.Helper()
	gotCode, gotReason := reasonOf(body)
	if status != want || gotCode != code || gotReason != reason {
		t.Fatalf("%s: %d %s %q, want %d %s %q\n%s", what, status, gotCode, gotReason, want, code, reason, body)
	}
}

func (r *regEnv) publish(t *testing.T, key, name string, req api.WorkflowPublishRequest) (int, []byte, api.WorkflowVersion) {
	t.Helper()
	var v api.WorkflowVersion
	code, body := r.do(t, "POST", "/api/v1/workflows/"+name+"/versions", key, req, &v)
	return code, body, v
}

func (r *regEnv) mustPublish(t *testing.T, key, name string, files map[string]string, base int64) api.WorkflowVersion {
	t.Helper()
	code, body, v := r.publish(t, key, name, regPublishBody(files, base))
	if code != http.StatusCreated {
		t.Fatalf("publish %s base %d: %d %s", name, base, code, body)
	}
	return v
}

// install installs the lane name for the whole AIHub.
func (r *regEnv) install(t *testing.T, key, name string, req api.WorkflowInstallRequest) (int, []byte, api.WorkflowInstallResult) {
	t.Helper()
	var res api.WorkflowInstallResult
	code, body := r.do(t, "PUT", "/api/v1/lane-installs/"+name, key, req, &res)
	return code, body, res
}

// installSchedule installs the schedule name in alpha.
func (r *regEnv) installSchedule(t *testing.T, key, name string, req api.WorkflowInstallRequest) (int, []byte, api.WorkflowInstallResult) {
	t.Helper()
	var res api.WorkflowInstallResult
	code, body := r.do(t, "PUT", "/api/v1/projects/alpha/workflows/"+name, key, req, &res)
	return code, body, res
}

// createPinned files a work item on bundle with pin (nil: none).
func (r *regEnv) createPinned(t *testing.T, key, bundle string, pin *api.LanePin) (int, []byte, api.WorkItem) {
	t.Helper()
	body := map[string]any{"project": "alpha", "goal": "pinned " + bundle, "bundle_name": bundle}
	if pin != nil {
		body["lane_pin"] = pin
	}
	var wi api.WorkItem
	code, raw := r.do(t, "POST", "/api/v1/work-items", key, body, &wi)
	return code, raw, wi
}

func (r *regEnv) getWI(t *testing.T, id string) api.WorkItem {
	t.Helper()
	var wi api.WorkItem
	if code, body := r.do(t, "GET", "/api/v1/work-items/"+id, r.key, nil, &wi); code != http.StatusOK {
		t.Fatalf("get %s: %d %s", id, code, body)
	}
	return wi
}

func publicPin(v api.WorkflowVersion) *api.LanePin {
	return &api.LanePin{Source: api.LaneSourcePublic, Name: v.Name, Version: v.Version, Hash: v.ContentHash}
}

func TestRegistryPublishReadAndLock(t *testing.T) {
	r := newRegEnv(t)
	derived := "builtin:develop@v0.3.0-dev.31#sha256:" + strings.Repeat("a", 64)
	req := regPublishBody(regLane("v1"), 0)
	req.DerivedFrom = &derived
	code, body, v1 := r.publish(t, r.alice, "demo", req)
	if code != http.StatusCreated || v1.Version != 1 || v1.ContentHash != req.ContentHash || len(v1.Files) != 2 || v1.Size == 0 {
		t.Fatalf("first publish: %d %+v %s", code, v1, body)
	}
	if v1.Files[0].Path != "steps/build.md" || v1.Files[1].Path != "workflow.yaml" || len(v1.Files[0].SHA256) != 64 {
		t.Fatalf("manifest: %+v", v1.Files)
	}

	// any key reads: the catalog, the workflow, the version, the archive
	for _, key := range []string{r.bob, r.machine, r.aliceScoped, r.carol} {
		var cat api.WorkflowCatalog
		if code, body := r.do(t, "GET", "/api/v1/workflows", key, nil, &cat); code != http.StatusOK || len(cat.Workflows) != 1 ||
			cat.Workflows[0].Name != "demo" || cat.Workflows[0].Latest == nil || cat.Workflows[0].Latest.Version != 1 ||
			cat.Workflows[0].PublisherUserID != r.aliceID || cat.Workflows[0].PublisherName != "alice" ||
			cat.Workflows[0].DerivedFrom == nil || *cat.Workflows[0].DerivedFrom != derived {
			t.Fatalf("catalog: %d %+v %s", code, cat, body)
		}
	}
	resp, err := http.DefaultClient.Do(func() *http.Request {
		q, _ := http.NewRequest("GET", r.ts.URL+"/api/v1/workflow-archives/"+strings.TrimPrefix(v1.ContentHash, "sha256:"), nil)
		q.Header.Set("Authorization", "Bearer "+r.machine)
		return q
	}())
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "application/octet-stream" || !bytes.Equal(raw, req.Archive) {
		t.Fatalf("archive by hash: %d %q %d bytes", resp.StatusCode, resp.Header.Get("Content-Type"), len(raw))
	}
	if code, _ := r.do(t, "GET", "/api/v1/workflow-archives/"+strings.Repeat("0", 64), r.bob, nil, nil); code != http.StatusNotFound {
		t.Fatalf("unknown archive: %d", code)
	}
	if code, _ := r.do(t, "GET", "/api/v1/workflow-archives/xyz", r.bob, nil, nil); code != http.StatusBadRequest {
		t.Fatalf("malformed archive hash: %d", code)
	}

	// a new version: base = the newest, monotonic
	v2 := r.mustPublish(t, r.alice, "demo", regLane("v2"), 1)
	if v2.Version != 2 {
		t.Fatalf("second publish answered v%d", v2.Version)
	}
	code, body, _ = r.publish(t, r.alice, "demo", regPublishBody(regLane("v3"), 1))
	r.wantErr(t, "a stale base", code, body, api.ErrCoreConflict, api.ReasonWorkflowBaseStale, http.StatusConflict)
	code, body, _ = r.publish(t, r.alice, "demo", regPublishBody(regLane("v1"), 2))
	r.wantErr(t, "content equal to v1", code, body, api.ErrCoreConflict, api.ReasonWorkflowSameContent, http.StatusConflict)
	code, body, _ = r.publish(t, r.bob, "demo", regPublishBody(regLane("bob"), 0))
	r.wantErr(t, "base 0 on a taken name", code, body, api.ErrCoreConflict, api.ReasonWorkflowNameTaken, http.StatusConflict)
	code, body, _ = r.publish(t, r.alice, "nosuch", regPublishBody(regLane("x"), 1))
	r.wantErr(t, "base 1 on an unknown name", code, body, api.ErrCoreNotFound, "", http.StatusNotFound)
	withDerived := regPublishBody(regLane("v3"), 2)
	withDerived.DerivedFrom = &derived
	code, body, _ = r.publish(t, r.alice, "demo", withDerived)
	r.wantErr(t, "derived_from on a later version", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)

	var wf api.Workflow
	if code, body := r.do(t, "GET", "/api/v1/workflows/demo", r.bob, nil, &wf); code != http.StatusOK || wf.LatestVersion != 2 ||
		len(wf.Versions) != 2 || wf.Versions[0].Version != 1 || wf.Versions[1].Version != 2 || wf.Latest.Version != 2 || wf.Versions[0].Files != nil {
		t.Fatalf("workflow detail: %d %+v %s", code, wf, body)
	}
	// versions are immutable: v1 reads as it was published
	var again api.WorkflowVersion
	if code, body := r.do(t, "GET", "/api/v1/workflows/demo/versions/1", r.bob, nil, &again); code != http.StatusOK ||
		again.ContentHash != v1.ContentHash || again.PublishedAt != v1.PublishedAt || len(again.Files) != 2 ||
		string(again.PolicySummary) != `{"steps":{"build":{"network":"default"}}}` {
		t.Fatalf("v1 after later publishes: %d %+v %s", code, again, body)
	}
	for _, p := range []string{"/api/v1/workflows/demo/versions/0", "/api/v1/workflows/demo/versions/x"} {
		if code, _ := r.do(t, "GET", p, r.bob, nil, nil); code != http.StatusBadRequest {
			t.Fatalf("%s: %d, want 400", p, code)
		}
	}
	if code, _ := r.do(t, "GET", "/api/v1/workflows/demo/versions/9", r.bob, nil, nil); code != http.StatusNotFound {
		t.Fatalf("an unknown version: %d", code)
	}
	if code, _ := r.do(t, "GET", "/api/v1/workflows/nosuch", r.bob, nil, nil); code != http.StatusNotFound {
		t.Fatalf("an unknown workflow: %d", code)
	}
}

func TestRegistryPublishRefusesBadArchives(t *testing.T) {
	r := newRegEnv(t)
	big := strings.Repeat("x", api.WorkflowMaxFileBytes)
	many := regLane("many")
	for i := 0; i < api.WorkflowMaxFiles; i++ {
		many[fmt.Sprintf("steps/s%03d.md", i)] = ""
	}
	fat := regLane("fat")
	for i := 0; i < 4; i++ {
		fat[fmt.Sprintf("skills/k%d.md", i)] = big
	}
	oneBig := regLane("onebig")
	oneBig["skills/big.md"] = big + "x"
	outside := regLane("outside")
	outside["_shared/x.md"] = "x"
	nested := regLane("nested")
	nested["steps/sub/x.md"] = "x"
	noYAML := map[string]string{"steps/build.md": "x"}
	for _, c := range []struct {
		what  string
		files map[string]string
		want  int
		code  string
	}{
		{"201 files", many, http.StatusRequestEntityTooLarge, api.ErrCoreTooLarge},
		{"one file over 256 KiB", oneBig, http.StatusRequestEntityTooLarge, api.ErrCoreTooLarge},
		{"over 1 MiB in all", fat, http.StatusRequestEntityTooLarge, api.ErrCoreTooLarge},
		{"a path outside the layout", outside, http.StatusBadRequest, api.ErrCoreBadInput},
		{"a nested step", nested, http.StatusBadRequest, api.ErrCoreBadInput},
		{"no workflow.yaml", noYAML, http.StatusBadRequest, api.ErrCoreBadInput},
	} {
		code, body, _ := r.publish(t, r.alice, "bad", regPublishBody(c.files, 0))
		r.wantErr(t, c.what, code, body, c.code, "", c.want)
	}
	// limits at the edge pass: 200 files, a 256 KiB file
	edge := regLane("edge")
	for i := 0; i < api.WorkflowMaxFiles-3; i++ {
		edge[fmt.Sprintf("steps/s%03d.md", i)] = ""
	}
	edge["skills/big.md"] = big
	r.mustPublish(t, r.alice, "edge", edge, 0)

	req := regPublishBody(regLane("hash"), 0)
	req.ContentHash = "sha256:" + strings.Repeat("b", 64)
	code, body, _ := r.publish(t, r.alice, "hashy", req)
	r.wantErr(t, "a hash mismatch", code, body, api.ErrCoreBadInput, api.ReasonWorkflowHashMismatch, http.StatusBadRequest)
	malformed := regPublishBody(regLane("m"), 0)
	malformed.Archive = append(malformed.Archive, '9')
	malformed.ContentHash = core.WorkflowArchiveHash(malformed.Archive)
	code, body, _ = r.publish(t, r.alice, "malformed", malformed)
	r.wantErr(t, "a malformed archive", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	for _, name := range []string{"Demo", "1demo", "demo_x", strings.Repeat("a", 41)} {
		code, body, _ := r.publish(t, r.alice, name, regPublishBody(regLane(name), 0))
		r.wantErr(t, "name "+name, code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	}
	notObject := regPublishBody(regLane("p"), 0)
	notObject.PolicySummary = json.RawMessage(`[1]`)
	code, body, _ = r.publish(t, r.alice, "policy", notObject)
	r.wantErr(t, "a policy summary that is no object", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
}

func TestRegistryIdentityGates(t *testing.T) {
	r := newRegEnv(t)
	code, body, _ := r.publish(t, r.machine, "mach", regPublishBody(regLane("m"), 0))
	r.wantErr(t, "a machine user publishes", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, body, _ = r.publish(t, r.aliceScoped, "scoped", regPublishBody(regLane("s"), 0))
	r.wantErr(t, "a project-scoped key publishes", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)

	r.mustPublish(t, r.alice, "demo", regLane("v1"), 0)
	code, body, _ = r.publish(t, r.bob, "demo", regPublishBody(regLane("bob"), 1))
	r.wantErr(t, "another user's new version", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, body, _ = r.publish(t, r.key, "demo", regPublishBody(regLane("admin"), 1))
	r.wantErr(t, "an admin's new version of another's workflow", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, body, _ = r.publish(t, r.aliceScoped, "demo", regPublishBody(regLane("v2"), 1))
	r.wantErr(t, "the publisher's own project-scoped key", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)

	code, body = r.do(t, "DELETE", "/api/v1/workflows/demo", r.bob, nil, nil)
	r.wantErr(t, "another user deletes", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, body = r.do(t, "DELETE", "/api/v1/workflows/demo", r.aliceScoped, nil, nil)
	r.wantErr(t, "a project-scoped key deletes", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, body = r.do(t, "DELETE", "/api/v1/workflows/demo", r.machine, nil, nil)
	r.wantErr(t, "a machine user deletes", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	var wf api.Workflow
	if code, body := r.do(t, "DELETE", "/api/v1/workflows/demo", r.alice, nil, &wf); code != http.StatusOK || wf.Status != api.WorkflowDeleted ||
		wf.DeletedBy == nil || *wf.DeletedBy != r.aliceID {
		t.Fatalf("the publisher deletes: %d %+v %s", code, wf, body)
	}
	r.mustPublish(t, r.bob, "bobs", regLane("b"), 0)
	if code, body := r.do(t, "DELETE", "/api/v1/workflows/bobs", r.key, nil, &wf); code != http.StatusOK || wf.Status != api.WorkflowDeleted ||
		*wf.DeletedBy != r.adminID {
		t.Fatalf("an admin deletes: %d %+v %s", code, wf, body)
	}
	if code, _ := r.do(t, "GET", "/api/v1/workflows", "", nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("no key: %d, want 401", code)
	}
}

func TestRegistryTombstone(t *testing.T) {
	r := newRegEnv(t)
	r.mustPublish(t, r.alice, "demo", regLane("v1"), 0)
	v2 := r.mustPublish(t, r.alice, "demo", regLane("v2"), 1)
	if code, body, _ := r.install(t, r.maint, "demo", api.WorkflowInstallRequest{}); code != http.StatusOK {
		t.Fatalf("install: %d %s", code, body)
	}
	code, body, pinned := r.createPinned(t, r.alice, "demo", publicPin(v2))
	if code != http.StatusCreated {
		t.Fatalf("create pinned: %d %s", code, body)
	}

	var first, second api.Workflow
	if code, body := r.do(t, "DELETE", "/api/v1/workflows/demo", r.key, nil, &first); code != http.StatusOK || first.Status != api.WorkflowDeleted {
		t.Fatalf("delete: %d %s", code, body)
	}
	if code, body := r.do(t, "DELETE", "/api/v1/workflows/demo", r.alice, nil, &second); code != http.StatusOK || *second.DeletedAt != *first.DeletedAt {
		t.Fatalf("a repeated delete answers the tombstone as it stands: %d %s", code, body)
	}
	var cat api.WorkflowCatalog
	r.do(t, "GET", "/api/v1/workflows", r.bob, nil, &cat)
	if len(cat.Workflows) != 0 {
		t.Fatalf("the catalog lists a tombstone: %+v", cat)
	}
	r.do(t, "GET", "/api/v1/workflows?include_deleted=1", r.bob, nil, &cat)
	if len(cat.Workflows) != 1 || cat.Workflows[0].Status != api.WorkflowDeleted {
		t.Fatalf("include_deleted=1: %+v", cat)
	}
	if code, _ := r.do(t, "GET", "/api/v1/workflows?include_deleted=yes", r.bob, nil, nil); code != http.StatusBadRequest {
		t.Fatalf("include_deleted=yes: %d", code)
	}
	// every version stays readable; the pinned work item keeps its pin
	if code, _ := r.do(t, "GET", "/api/v1/workflows/demo/versions/2", r.bob, nil, nil); code != http.StatusOK {
		t.Fatalf("a tombstone's version: %d", code)
	}
	if code, _ := r.do(t, "GET", "/api/v1/workflow-archives/"+strings.TrimPrefix(v2.ContentHash, "sha256:"), r.bob, nil, nil); code != http.StatusOK {
		t.Fatalf("a tombstone's archive: %d", code)
	}
	if got := r.getWI(t, pinned.ID); got.LanePin == nil || *got.LanePin != *publicPin(v2) {
		t.Fatalf("the pinned work item after the delete: %+v", got.LanePin)
	}
	var list api.WorkflowInstallsList
	r.do(t, "GET", "/api/v1/lane-installs", r.carol, nil, &list)
	if len(list.Installs) != 1 || list.Installs[0].Status != api.WorkflowDeleted {
		t.Fatalf("the install of a tombstone: %+v", list)
	}
	// no new install, no new pin, no new version, the name never reused
	code, body, _ = r.install(t, r.maint, "demo", api.WorkflowInstallRequest{Version: 1})
	r.wantErr(t, "install a tombstone", code, body, api.ErrCoreConflict, api.ReasonWorkflowDeleted, http.StatusConflict)
	code, body, _ = r.createPinned(t, r.alice, "demo", publicPin(v2))
	r.wantErr(t, "pin a tombstone", code, body, api.ErrCoreConflict, api.ReasonWorkflowDeleted, http.StatusConflict)
	code, body, _ = r.publish(t, r.alice, "demo", regPublishBody(regLane("v3"), 2))
	r.wantErr(t, "a version of a tombstone", code, body, api.ErrCoreConflict, api.ReasonWorkflowDeleted, http.StatusConflict)
	code, body, _ = r.publish(t, r.bob, "demo", regPublishBody(regLane("new"), 0))
	r.wantErr(t, "reuse a tombstone's name", code, body, api.ErrCoreConflict, api.ReasonWorkflowNameTaken, http.StatusConflict)
}

func TestRegistryInstallsAndRepinUnclaimed(t *testing.T) {
	r := newRegEnv(t)
	v1 := r.mustPublish(t, r.alice, "demo", regLane("v1"), 0)
	code, body, res := r.install(t, r.maint, "demo", api.WorkflowInstallRequest{Version: 1})
	if code != http.StatusOK || res.Install.Version != 1 || res.Install.LatestVersion != 1 || res.Install.ContentHash != v1.ContentHash ||
		res.Install.Status != api.WorkflowActive || len(res.Repinned) != 0 {
		t.Fatalf("install v1: %d %+v %s", code, res, body)
	}
	code, body, _ = r.install(t, r.carol, "demo", api.WorkflowInstallRequest{})
	r.wantErr(t, "a viewer installs", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, body, _ = r.install(t, r.maint, "demo", api.WorkflowInstallRequest{Version: 7})
	r.wantErr(t, "an unknown version", code, body, api.ErrCoreNotFound, "", http.StatusNotFound)
	code, body, _ = r.install(t, r.maint, "nosuch", api.WorkflowInstallRequest{})
	r.wantErr(t, "an unknown workflow", code, body, api.ErrCoreNotFound, "", http.StatusNotFound)

	// work items on v1: unclaimed ones in each preparation status (ready,
	// draft, needs_owner), one claimed, one on a builtin lane
	_, _, queued := r.createPinned(t, r.alice, "demo", publicPin(v1))
	_, _, drafted := r.createPinned(t, r.alice, "demo", publicPin(v1))
	_, _, asking := r.createPinned(t, r.alice, "demo", publicPin(v1))
	for wi, to := range map[string]string{drafted.ID: api.StatusDraft, asking.ID: api.StatusNeedsOwner} {
		if code, body := r.do(t, "POST", "/api/v1/work-items/"+wi+"/transition", r.key,
			api.TransitionRequest{From: api.StatusReady, To: to}, nil); code != http.StatusOK {
			t.Fatalf("to %s: %d %s", to, code, body)
		}
	}
	_, _, claimed := r.createPinned(t, r.alice, "demo", publicPin(v1))
	_, _, builtin := r.createPinned(t, r.alice, "develop", &api.LanePin{Source: api.LaneSourceBuiltin, Name: "develop"})
	if code, body := r.do(t, "POST", "/api/v1/work-items/"+claimed.ID+"/claim", r.key,
		map[string]string{"session_id": "s-claimed", "machine_id": "m1"}, nil); code != http.StatusOK {
		t.Fatalf("claim: %d %s", code, body)
	}
	v2 := r.mustPublish(t, r.alice, "demo", regLane("v2"), 1)
	var list api.WorkflowInstallsList
	r.do(t, "GET", "/api/v1/lane-installs", r.carol, nil, &list)
	if len(list.Installs) != 1 || list.Installs[0].Version != 1 || list.Installs[0].LatestVersion != 2 {
		t.Fatalf("a newer version shows: %+v", list)
	}
	code, body, res = r.install(t, r.maint, "demo", api.WorkflowInstallRequest{RepinUnclaimed: true})
	repinned := map[string]bool{}
	for _, id := range res.Repinned {
		repinned[id] = true
	}
	if code != http.StatusOK || res.Install.Version != 2 || len(res.Repinned) != 3 || !repinned[queued.ID] || !repinned[drafted.ID] || !repinned[asking.ID] {
		t.Fatalf("upgrade with repin (every never-claimed work item in preparation): %d %+v %s", code, res, body)
	}
	if got := r.getWI(t, queued.ID); got.LanePin == nil || *got.LanePin != *publicPin(v2) {
		t.Fatalf("the unclaimed work item's pin: %+v", got.LanePin)
	}
	if got := r.getWI(t, claimed.ID); *got.LanePin != *publicPin(v1) {
		t.Fatalf("a claimed work item was re-pinned: %+v", got.LanePin)
	}
	if got := r.getWI(t, builtin.ID); got.LanePin.Source != api.LaneSourceBuiltin {
		t.Fatalf("a builtin pin moved: %+v", got.LanePin)
	}
	var withEvents struct {
		Attrs struct {
			Events []struct {
				Type    string          `json:"type"`
				Actor   string          `json:"actor"`
				Payload json.RawMessage `json:"payload"`
			} `json:"events"`
		} `json:"attrs"`
	}
	r.do(t, "GET", "/api/v1/work-items/"+queued.ID+"?include=events", r.key, nil, &withEvents)
	last := withEvents.Attrs.Events[len(withEvents.Attrs.Events)-1]
	if last.Type != "lane_repinned" || last.Actor != r.maintID || !strings.Contains(string(last.Payload), `"by":"install"`) ||
		!strings.Contains(string(last.Payload), `"version":1`) || !strings.Contains(string(last.Payload), `"version":2`) {
		t.Fatalf("the repin event: %+v", last)
	}
	// back to v1 without repin: nothing moves; a pin must be the install
	code, body, res = r.install(t, r.maint, "demo", api.WorkflowInstallRequest{Version: 1})
	if code != http.StatusOK || len(res.Repinned) != 0 || r.getWI(t, queued.ID).LanePin.Version != 2 {
		t.Fatalf("a move without repin: %d %+v %s", code, res, body)
	}
	code, body, _ = r.createPinned(t, r.alice, "demo", publicPin(v2))
	r.wantErr(t, "a pin that is not the install", code, body, api.ErrCoreConflict, api.ReasonWorkflowNotInstalled, http.StatusConflict)

	var removed api.WorkflowInstall
	if code, body := r.do(t, "DELETE", "/api/v1/lane-installs/demo", r.maint, nil, &removed); code != http.StatusOK || removed.Version != 1 {
		t.Fatalf("uninstall: %d %s", code, body)
	}
	code, body = r.do(t, "DELETE", "/api/v1/lane-installs/demo", r.maint, nil, nil)
	r.wantErr(t, "uninstall again", code, body, api.ErrCoreNotFound, "", http.StatusNotFound)
	code, body, _ = r.createPinned(t, r.alice, "demo", publicPin(v1))
	r.wantErr(t, "pin an uninstalled workflow", code, body, api.ErrCoreConflict, api.ReasonWorkflowNotInstalled, http.StatusConflict)
	code, body = r.do(t, "GET", "/api/v1/projects/nosuch/workflows?kind=schedule", r.bob, nil, nil)
	r.wantErr(t, "an unknown project", code, body, api.ErrCoreNotFound, "", http.StatusNotFound)
}

func TestLanePinShapesPatchFreezeAndBackfill(t *testing.T) {
	r := newRegEnv(t)
	v1 := r.mustPublish(t, r.alice, "demo", regLane("v1"), 0)
	r.install(t, r.maint, "demo", api.WorkflowInstallRequest{})
	hash := "sha256:" + strings.Repeat("c", 64)
	for _, c := range []struct {
		what   string
		bundle string
		pin    api.LanePin
	}{
		{"a builtin pin with a version", "develop", api.LanePin{Source: "builtin", Name: "develop", Version: 1}},
		{"a workspace pin without a hash", "mine", api.LanePin{Source: "workspace", Name: "mine"}},
		{"a public pin without a version", "demo", api.LanePin{Source: "public", Name: "demo", Hash: v1.ContentHash}},
		{"an unknown source", "demo", api.LanePin{Source: "cloud", Name: "demo"}},
		{"a pin naming another lane", "develop", api.LanePin{Source: "builtin", Name: "integrate"}},
	} {
		code, body, _ := r.createPinned(t, r.alice, c.bundle, &c.pin)
		r.wantErr(t, c.what, code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	}
	code, body := r.do(t, "POST", "/api/v1/work-items", r.alice,
		map[string]any{"project": "alpha", "goal": "no bundle", "lane_pin": api.LanePin{Source: "builtin", Name: "develop"}}, nil)
	r.wantErr(t, "a pin without a bundle", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	unknown := &api.LanePin{Source: "public", Name: "nosuch", Version: 1, Hash: hash}
	code, body, _ = r.createPinned(t, r.alice, "nosuch", unknown)
	r.wantErr(t, "a public pin naming an unknown workflow", code, body, api.ErrCoreConflict, api.ReasonWorkflowNotInstalled, http.StatusConflict)
	wrongHash := publicPin(v1)
	wrongHash.Hash = hash
	code, body, _ = r.createPinned(t, r.alice, "demo", wrongHash)
	r.wantErr(t, "a public pin with another hash", code, body, api.ErrCoreConflict, "", http.StatusConflict)
	code, body, ws := r.createPinned(t, r.alice, "mine", &api.LanePin{Source: "workspace", Name: "mine", Hash: hash})
	if code != http.StatusCreated || ws.LanePin == nil || ws.LanePin.Hash != hash {
		t.Fatalf("a workspace pin: %d %s", code, body)
	}

	// PATCH inside the R2 window: pin, rename (the pin goes), unpin
	_, _, wi := r.createPinned(t, r.alice, "develop", &api.LanePin{Source: "builtin", Name: "develop"})
	patch := func(fields map[string]any) (int, []byte, api.WorkItem) {
		var out api.WorkItem
		code, body := r.do(t, "PATCH", "/api/v1/work-items/"+wi.ID, r.alice, fields, &out)
		return code, body, out
	}
	code, body, got := patch(map[string]any{"bundle_name": "demo", "lane_pin": publicPin(v1)})
	if code != http.StatusOK || got.LanePin == nil || *got.LanePin != *publicPin(v1) {
		t.Fatalf("rebind with a pin: %d %s", code, body)
	}
	code, body, got = patch(map[string]any{"bundle_name": "develop"})
	if code != http.StatusOK || got.LanePin != nil {
		t.Fatalf("a rename without a pin keeps the old lane's pin: %d %s", code, body)
	}
	code, body, got = patch(map[string]any{"lane_pin": api.LanePin{Source: "builtin", Name: "develop"}})
	if code != http.StatusOK || got.LanePin == nil {
		t.Fatalf("pin the current bundle: %d %s", code, body)
	}
	code, body, _ = patch(map[string]any{"lane_pin": api.LanePin{Source: "builtin", Name: "demo"}})
	r.wantErr(t, "a pin naming another lane", code, body, api.ErrCoreBadInput, "", http.StatusBadRequest)
	code, body, got = patch(map[string]any{"bundle_name": "develop"})
	if code != http.StatusOK || got.LanePin == nil {
		t.Fatalf("the same bundle again drops the pin: %d %s", code, body)
	}
	code, body, got = patch(map[string]any{"lane_pin": nil})
	if code != http.StatusOK || got.LanePin != nil {
		t.Fatalf("unpin: %d %s", code, body)
	}

	// the first claim backfills an empty pin; afterwards it is frozen
	claim := func(id, session string, pin *api.LanePin) (int, []byte) {
		body := map[string]any{"session_id": session, "machine_id": "m1"}
		if pin != nil {
			body["lane_pin"] = pin
		}
		return r.do(t, "POST", "/api/v1/work-items/"+id+"/claim", r.key, body, nil)
	}
	_, _, bare := r.createPinned(t, r.alice, "demo", nil)
	if code, body := claim(bare.ID, "s-bad", &api.LanePin{Source: "public", Name: "demo", Version: 1, Hash: hash}); code != http.StatusConflict {
		t.Fatalf("a first claim with a bad pin: %d %s", code, body)
	}
	// a pin naming an unknown workflow on a claim: 409, never the claim
	// route's missing-work-item 404
	_, _, typo := r.createPinned(t, r.alice, "typo", nil)
	code, body = claim(typo.ID, "s-typo", &api.LanePin{Source: "public", Name: "typo", Version: 1, Hash: hash})
	r.wantErr(t, "a first claim pinning an unknown workflow", code, body, api.ErrCoreConflict, api.ReasonWorkflowNotInstalled, http.StatusConflict)
	if got := r.getWI(t, bare.ID); got.Status != api.StatusReady || got.LanePin != nil {
		t.Fatalf("a refused claim wrote: %+v", got)
	}
	if code, body := claim(bare.ID, "s-bare", publicPin(v1)); code != http.StatusOK {
		t.Fatalf("a first claim with a pin: %d %s", code, body)
	}
	if got := r.getWI(t, bare.ID); got.LanePin == nil || *got.LanePin != *publicPin(v1) {
		t.Fatalf("the backfilled pin: %+v", got.LanePin)
	}
	code, body = r.do(t, "PATCH", "/api/v1/work-items/"+bare.ID, r.alice, map[string]any{"lane_pin": nil}, nil)
	r.wantErr(t, "a pin after the first claim", code, body, api.ErrCoreBadInput, "IMMUTABLE", http.StatusBadRequest)
	if !strings.Contains(string(body), "lane_pin") {
		t.Fatalf("the frozen-pin refusal does not name lane_pin: %s", body)
	}

	// a work item claimed first without a pin is never backfilled later
	_, _, late := r.createPinned(t, r.alice, "demo", nil)
	if code, body := claim(late.ID, "s-late-1", nil); code != http.StatusOK {
		t.Fatalf("claim: %d %s", code, body)
	}
	if code, body := r.do(t, "POST", "/api/v1/work-items/"+late.ID+"/force-end-session", r.key,
		map[string]string{"reason": "test"}, nil); code != http.StatusOK {
		t.Fatalf("force-end: %d %s", code, body)
	}
	if code, body := claim(late.ID, "s-late-2", publicPin(v1)); code != http.StatusOK {
		t.Fatalf("re-claim: %d %s", code, body)
	}
	if got := r.getWI(t, late.ID); got.LanePin != nil {
		t.Fatalf("a later claim backfilled: %+v", got.LanePin)
	}
}

func TestRepinOnlyABlockedPublicPin(t *testing.T) {
	r := newRegEnv(t)
	v1 := r.mustPublish(t, r.alice, "demo", regLane("v1"), 0)
	r.mustPublish(t, r.alice, "demo", regLane("v2"), 1)
	r.install(t, r.maint, "demo", api.WorkflowInstallRequest{Version: 1})
	_, _, wi := r.createPinned(t, r.alice, "demo", publicPin(v1))
	repin := func(id string, v int64) (int, []byte, api.WorkItem) {
		var out api.WorkItem
		code, body := r.do(t, "POST", "/api/v1/work-items/"+id+"/repin", r.alice, api.LaneRepinRequest{Version: v}, &out)
		return code, body, out
	}
	code, body, _ := repin(wi.ID, 2)
	r.wantErr(t, "repin a queued work item", code, body, api.ErrCoreConflict, api.ReasonWorkItemNotParked, http.StatusConflict)
	if code, body := r.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/claim", r.key,
		map[string]string{"session_id": "s-repin", "machine_id": "m1"}, nil); code != http.StatusOK {
		t.Fatalf("claim: %d %s", code, body)
	}
	code, body, _ = repin(wi.ID, 2)
	r.wantErr(t, "repin a running work item", code, body, api.ErrCoreConflict, api.ReasonWorkItemNotParked, http.StatusConflict)
	if code, body := r.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/session-end", r.key,
		map[string]string{"session_id": "s-repin", "status": "parked"}, nil); code != http.StatusOK {
		t.Fatalf("session-end blocked: %d %s", code, body)
	}
	code, body, _ = repin(wi.ID, 9)
	r.wantErr(t, "repin to an unknown version", code, body, api.ErrCoreNotFound, "", http.StatusNotFound)
	code, body, _ = repin(wi.ID, 1)
	r.wantErr(t, "repin to the same version", code, body, api.ErrCoreConflict, "", http.StatusConflict)
	code, body = r.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/repin", r.carol, api.LaneRepinRequest{Version: 2}, nil)
	r.wantErr(t, "a viewer repins", code, body, api.ErrAuthForbidden, "", http.StatusForbidden)
	code, body, got := repin(wi.ID, 2)
	if code != http.StatusOK || got.LanePin == nil || got.LanePin.Version != 2 || got.Status != api.StatusParked {
		t.Fatalf("repin a blocked work item: %d %s", code, body)
	}
	var withEvents struct {
		Attrs struct {
			Events []struct {
				Type    string          `json:"type"`
				Actor   string          `json:"actor"`
				Payload json.RawMessage `json:"payload"`
			} `json:"events"`
		} `json:"attrs"`
	}
	r.do(t, "GET", "/api/v1/work-items/"+wi.ID+"?include=events", r.key, nil, &withEvents)
	evs := withEvents.Attrs.Events
	last := evs[len(evs)-1]
	var lp struct {
		From api.LanePin `json:"from"`
		To   api.LanePin `json:"to"`
		By   string      `json:"by"`
	}
	_ = json.Unmarshal(last.Payload, &lp)
	if last.Type != "lane_repinned" || last.Actor != r.aliceID || lp.By != "repin" ||
		lp.From != *publicPin(v1) || lp.To != *got.LanePin {
		t.Fatalf("the repin event: %+v %s", last, last.Payload)
	}
	// a builtin pin is never re-pinned
	_, _, b := r.createPinned(t, r.alice, "develop", &api.LanePin{Source: "builtin", Name: "develop"})
	r.do(t, "POST", "/api/v1/work-items/"+b.ID+"/claim", r.key, map[string]string{"session_id": "s-b", "machine_id": "m1"}, nil)
	r.do(t, "POST", "/api/v1/work-items/"+b.ID+"/session-end", r.key, map[string]string{"session_id": "s-b", "status": "parked"}, nil)
	code, body, _ = repin(b.ID, 2)
	r.wantErr(t, "repin a builtin pin", code, body, api.ErrCoreConflict, "", http.StatusConflict)
}

// TestRegistryAbsentWithoutTheSchema: on a store without deploy/sql/v0.3.1
// (the three tables Open creates, no lane_pin column) the registry routes
// answer exactly what an unknown route answers — the router's plain-text
// 404 an AIHub before the registry gives — and the work-item paths keep
// working without lane_pin.
func TestRegistryAbsentWithoutTheSchema(t *testing.T) {
	dataDir := t.TempDir()
	db, err := core.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`ALTER TABLE work_items DROP COLUMN lane_pin`); err != nil {
		t.Fatal(err)
	}
	db.Close()
	db, err = core.Open(filepath.Clean(dataDir))
	if err != nil {
		t.Fatalf("Open on a store without v0.3.1: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	if db.RegistryPresent() {
		t.Fatal("the registry is on without the lane_pin column")
	}
	e := newSrvEnvWithDB(t, dataDir, db)
	raw := func(method, path string, body any) (int, string, string) {
		var rdr io.Reader = http.NoBody
		if body != nil {
			b, _ := json.Marshal(body)
			rdr = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, e.ts.URL+path, rdr)
		req.Header.Set("Authorization", "Bearer "+e.key)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, resp.Header.Get("Content-Type"), string(b)
	}
	wantCode, wantType, wantBody := raw("GET", "/api/v1/no-such-route", nil)
	if wantCode != http.StatusNotFound || !strings.HasPrefix(wantType, "text/plain") {
		t.Fatalf("the router's own 404: %d %q %q", wantCode, wantType, wantBody)
	}
	var created api.WorkItem
	code, body := e.do(t, "POST", "/api/v1/work-items", e.key, map[string]any{"project": "alpha", "goal": "g",
		"bundle_name": "develop", "lane_pin": api.LanePin{Source: "builtin", Name: "develop"}}, &created)
	if code != http.StatusCreated || created.LanePin != nil {
		t.Fatalf("create with a lane_pin: %d %s", code, body)
	}
	for _, c := range []struct{ method, path string }{
		{"GET", "/api/v1/workflows"}, {"GET", "/api/v1/workflows/demo"}, {"GET", "/api/v1/workflows/demo/versions/1"},
		{"GET", "/api/v1/workflow-archives/" + strings.Repeat("a", 64)}, {"POST", "/api/v1/workflows/demo/versions"},
		{"DELETE", "/api/v1/workflows/demo"}, {"GET", "/api/v1/projects/alpha/workflows"},
		{"PUT", "/api/v1/projects/alpha/workflows/demo"}, {"DELETE", "/api/v1/projects/alpha/workflows/demo"},
		{"GET", "/api/v1/lane-installs"}, {"PUT", "/api/v1/lane-installs/demo"}, {"DELETE", "/api/v1/lane-installs/demo"},
		{"POST", "/api/v1/work-items/" + created.ID + "/repin"},
		{"GET", "/api/v1/market"}, {"PUT", "/api/v1/market"}, {"GET", "/api/v1/market/workflows"}, {"GET", "/api/v1/market/workflows/demo"},
		{"GET", "/api/v1/market/workflows/demo/versions/1"}, {"GET", "/api/v1/market/archives/" + strings.Repeat("a", 64)},
	} {
		code, typ, b := raw(c.method, c.path, map[string]any{})
		if code != wantCode || typ != wantType || b != wantBody {
			t.Errorf("%s %s: %d %q %q, want the router's %d %q %q", c.method, c.path, code, typ, b, wantCode, wantType, wantBody)
		}
	}
	if code, body := e.do(t, "GET", "/api/v1/work-items/"+created.ID, e.key, nil, nil); code != http.StatusOK || strings.Contains(string(body), "lane_pin") {
		t.Fatalf("read: %d %s", code, body)
	}
	if code, body := e.do(t, "GET", "/api/v1/work-items?project=alpha", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("list: %d %s", code, body)
	}
	code, body = e.do(t, "PATCH", "/api/v1/work-items/"+created.ID, e.key, map[string]any{"lane_pin": nil}, nil)
	if code != http.StatusBadRequest || !strings.Contains(string(body), `field \"lane_pin\" is not patchable`) {
		t.Fatalf("PATCH lane_pin: %d %s", code, body)
	}
	if code, body := e.do(t, "POST", "/api/v1/work-items/"+created.ID+"/claim", e.key,
		map[string]any{"session_id": "s-absent", "machine_id": "m1", "lane_pin": api.LanePin{Source: "builtin", Name: "develop"}}, nil); code != http.StatusOK {
		t.Fatalf("claim with a lane_pin: %d %s", code, body)
	}
}

// TestProjectDeleteTakesItsInstalls: a project hard delete removes the
// project's schedule installs (the foreign key would refuse it
// otherwise); the workflows and the AIHub's lane installs stay.
func TestProjectDeleteTakesItsInstalls(t *testing.T) {
	r := newRegEnv(t)
	r.mustPublish(t, r.alice, "demo", regLane("v1"), 0)
	if code, body, _ := r.publish(t, r.alice, "sweep", schedBody(regSchedule("v1"), 0)); code != http.StatusCreated {
		t.Fatalf("publish the schedule: %d %s", code, body)
	}
	if _, err := r.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, r.adminID); err != nil {
		t.Fatal(err)
	}
	if code, body := r.do(t, "PUT", "/api/v1/projects/beta/workflows/sweep", r.key, api.WorkflowInstallRequest{}, nil); code != http.StatusOK {
		t.Fatalf("install the schedule in beta: %d %s", code, body)
	}
	if code, body, _ := r.install(t, r.key, "demo", api.WorkflowInstallRequest{}); code != http.StatusOK {
		t.Fatalf("install the lane: %d %s", code, body)
	}
	// the scope an older store left on a workflow is released, not deleted
	if _, err := r.db.Exec(`UPDATE workflows SET project_id=(SELECT id FROM projects WHERE name='beta') WHERE name='demo'`); err != nil {
		t.Fatal(err)
	}
	if code, body := r.do(t, "DELETE", "/api/v1/projects/beta", r.key, nil, nil); code != http.StatusOK {
		t.Fatalf("delete beta: %d %s", code, body)
	}
	var n int
	if err := r.db.QueryRow(`SELECT COUNT(*) FROM workflow_installs`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("installs left after the project delete: %d %v", n, err)
	}
	if err := r.db.QueryRow(`SELECT COUNT(*) FROM lane_installs`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("the lane install after the project delete: %d %v", n, err)
	}
	if code, _ := r.do(t, "GET", "/api/v1/workflows/demo", r.bob, nil, nil); code != http.StatusOK {
		t.Fatalf("the workflow after the project delete: %d", code)
	}
	if err := r.db.QueryRow(`SELECT COUNT(*) FROM workflows WHERE project_id IS NOT NULL`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("a workflow still names the deleted project: %d %v", n, err)
	}
}
