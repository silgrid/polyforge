package test

// w74_workitem_authz_acceptance_test.go: the e2e acceptance suite for
// (aihub work-item authorization gaps), authored BEFORE `code`
// against artifacts/spec.md only. Every scenario drives the shipped aihub
// binary as a real process over real HTTP with real users, API keys, project
// memberships, work items, sessions and machine rows; no implementation
// internal and no symbol the pre-implementation tree lacks is referenced, so
// every baseline red is assertion-level, never build-level.
//
// Scenario document: artifacts/e2e-scenarios.md (W74-S1..W74-S7).

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

type w74Signer struct {
	machine string
	priv    ed25519.PrivateKey
}

func w74JSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func w74Raw(t *testing.T, inst *v1Install, key, method, path string, body []byte, signer *w74Signer) (int, string) {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		rdr = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, inst.url+path, rdr)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+key)
	if len(body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	if signer != nil {
		ts := time.Now().Unix()
		req.Header.Set("X-PF-Machine-ID", signer.machine)
		req.Header.Set("X-PF-Timestamp", fmt.Sprint(ts))
		req.Header.Set("X-PF-Signature", w57Sign(method, path, body, ts, signer.machine, signer.priv))
	}
	resp, err := (&http.Client{Timeout: 30 * time.Second}).Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, string(raw)
}

func w74Send(t *testing.T, inst *v1Install, key, ref, suffix, method string, body []byte, signer *w74Signer) (int, string) {
	t.Helper()
	return w74Raw(t, inst, key, method, "/api/v1/work-items/"+url.PathEscape(ref)+suffix, body, signer)
}

func w74Norm(body, ref string) string { return strings.ReplaceAll(body, ref, "<ref>") }

// w74Concealed compares one route's answer for an existing work item with its
// answer for a missing reference: 404 CORE-404 and the same body modulo the
// reference, with no work-item state or holder data.
func w74Concealed(t *testing.T, inst *v1Install, key, ref, missing, name, method, suffix string, body []byte, signer *w74Signer) {
	t.Helper()
	sm, bm := w74Send(t, inst, key, missing, suffix, method, body, signer)
	if sm != http.StatusNotFound || !strings.Contains(bm, api.ErrCoreNotFound) {
		t.Errorf("%s: missing reference answered %d %s, want 404 %s", name, sm, bm, api.ErrCoreNotFound)
	}
	se, be := w74Send(t, inst, key, ref, suffix, method, body, signer)
	if se != sm || w74Norm(be, ref) != w74Norm(bm, missing) {
		t.Errorf("%s: existing answered %d %s; missing answered %d %s", name, se, be, sm, bm)
	}
	for _, leak := range []string{`"session_fingerprint"`, `"status":"running"`, `"holder_machine"`} {
		if strings.Contains(be, leak) {
			t.Errorf("%s: concealed answer leaked %s: %s", name, leak, be)
		}
	}
}

func w74Project(t *testing.T, inst *v1Install, name string) string {
	t.Helper()
	raw, err := inst.client.CreateProject(aihubclient.ProjectCreateRequest{Name: name})
	if err != nil {
		t.Fatalf("create project %s: %v", name, err)
	}
	var p struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &p); err != nil || p.ID == "" {
		t.Fatalf("project %s answer: %v (%s)", name, err, raw)
	}
	return p.ID
}

func w74Member(t *testing.T, inst *v1Install, project, userID, role string) {
	t.Helper()
	members := []api.ProjectMember{{UserID: userID, Role: role}}
	if _, err := inst.client.PatchProject(project, aihubclient.ProjectPatchRequest{Members: &members}); err != nil {
		t.Fatalf("add %s as %s of %s: %v", userID, role, project, err)
	}
}

func w74User(t *testing.T, inst *v1Install, name, role, memberRole string) (string, string) {
	t.Helper()
	id, _, key := w57User(t, inst, name, role, memberRole)
	return id, key
}

func w74ScopedKey(t *testing.T, inst *v1Install, userID, projectID string) string {
	t.Helper()
	raw, err := inst.client.CreateApiKey(aihubclient.ApiKeyCreateRequest{UserID: userID, ProjectID: &projectID})
	if err != nil {
		t.Fatalf("mint scoped key: %v", err)
	}
	var key struct {
		Plain string `json:"plain"`
	}
	if err := json.Unmarshal(raw, &key); err != nil || key.Plain == "" {
		t.Fatalf("scoped key answer: %v (%s)", err, raw)
	}
	return key.Plain
}

func w74NewWI(t *testing.T, inst *v1Install, c *aihubclient.Client, project, goal string, bundle *string) string {
	t.Helper()
	raw, err := c.CreateWorkItem(aihubclient.CreateWorkItemRequest{Project: project, Goal: goal, BundleName: bundle})
	if err != nil {
		t.Fatalf("create work item %q: %v", goal, err)
	}
	raw = handOver(t, c, raw)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil || wi.ID == "" {
		t.Fatalf("work item answer: %v (%s)", err, raw)
	}
	inst.trackWI(wi.ID)
	return wi.ID
}

// ---------------------------------------------------------------------------
// W74-S3: an API key scoped to another project gets the missing-work-item
// answer on work-item routes, while its own project routes stay unchanged.

func TestScopedKeyConcealsWorkItemsOnly(t *testing.T) {
	inst := newV1Install(t)
	wi := w74NewWI(t, inst, inst.client, v1Project, "w74 scoped key", strPtr("autopilot"))
	scopeID := w74Project(t, inst, "w74-scope")
	userID, _ := w74User(t, inst, "w74-scoped", "writer", "")
	w74Member(t, inst, "w74-scope", userID, "writer")
	key := w74ScopedKey(t, inst, userID, scopeID)
	pub, priv := w57Key(t, 0x75)
	if ans := w57Register(t, inst, key, "w74-scoped-machine", priv, pub); ans.Status != http.StatusOK {
		t.Fatalf("scoped-key machine registration: %s", ans)
	}
	signer := &w74Signer{machine: "w74-scoped-machine", priv: priv}
	missing := "wi_w74_missing_scope"
	w74Concealed(t, inst, key, wi, missing, "get", "GET", "", nil, nil)
	w74Concealed(t, inst, key, wi, missing, "progress-query", "POST", "/progress-query",
		w74JSON(t, map[string]any{}), signer)
	// The body-addressed reference conceals too (A1): a
	// memory in the key's own project attributed to the foreign work item
	// answers exactly as one attributed to a missing reference.
	remember := func(ref string) (int, string) {
		return w74Raw(t, inst, key, "POST", "/api/v1/memories", w74JSON(t, map[string]any{
			"project": "w74-scope", "type": "fact.note", "visibility": "project",
			"content": "w74 scoped attribution probe", "work_item_id": ref,
		}), nil)
	}
	sm, bm := remember(missing)
	se, be := remember(wi)
	if sm != http.StatusNotFound || !strings.Contains(bm, api.ErrCoreNotFound) ||
		se != sm || w74Norm(be, wi) != w74Norm(bm, missing) {
		t.Errorf("memory work_item_id: existing answered %d %s; missing answered %d %s", se, be, sm, bm)
	}
	if st, body := w74Raw(t, inst, key, "GET", "/api/v1/projects/w74-scope", nil, nil); st != http.StatusOK {
		t.Fatalf("scoped key lost its own project route: %d %s", st, body)
	}
}
