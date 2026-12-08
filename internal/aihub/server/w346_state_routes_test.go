package server

// carries: internal/aihub/server/server.go, internal/aihub/server/machineface.go, internal/aihub/core/wistatus.go

// w346_state_routes_test.go — the HTTP face of the work-item states: the
// create's source is the station's stamp (a signed create), never the
// body's; filing ready is a schedule's; the preparation door and the
// parked exits over HTTP with their gates; an old status word on the list
// is refused.

import (
	"net/http"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestW346SourceIsTheStationsStamp(t *testing.T) {
	e := newSrvEnv(t)
	var wi api.WorkItem
	// unsigned: whatever the body says, human
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]any{"project": "alpha", "goal": "body says ai", "source": "ai"}, &wi); code != http.StatusCreated || wi.Source != api.SourceHuman || wi.Status != api.StatusDraft {
		t.Fatalf("an unsigned create: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]any{"project": "alpha", "goal": "body says ready", "source": "butler", "status": "ready", "bundle_name": "integrate"}, nil); code != http.StatusBadRequest {
		t.Fatalf("an unsigned ready create: %d %s", code, raw)
	}
	var adminID string
	if err := e.db.QueryRow(`SELECT id FROM users WHERE display_name='root'`).Scan(&adminID); err != nil {
		t.Fatal(err)
	}
	priv, _ := signedMachineFor(t, e, "m-w346", adminID)
	code, raw := e.doSigned(t, "POST", "/api/v1/work-items", e.key, "m-w346", priv, 0,
		map[string]any{"project": "alpha", "goal": "a session's ticket", "source": "ai"})
	if code != http.StatusCreated || !containsAll(raw, `"source":"ai"`, `"status":"draft"`) {
		t.Fatalf("a signed ai create: %d %s", code, raw)
	}
	code, raw = e.doSigned(t, "POST", "/api/v1/work-items", e.key, "m-w346", priv, 0,
		map[string]any{"project": "alpha", "goal": "batch", "source": "butler", "status": "ready", "bundle_name": "integrate"})
	if code != http.StatusCreated || !containsAll(raw, `"source":"butler"`, `"status":"ready"`) {
		t.Fatalf("a signed butler create: %d %s", code, raw)
	}
	code, raw = e.doSigned(t, "POST", "/api/v1/work-items", e.key, "m-w346", priv, 0,
		map[string]any{"project": "alpha", "goal": "batch", "source": "schedule:integrate", "status": "ready", "bundle_name": "integrate"})
	if code != http.StatusBadRequest {
		t.Fatalf("a signed create naming a schedule: %d %s", code, raw)
	}
	code, raw = e.doSigned(t, "POST", "/api/v1/work-items", e.key, "m-w346", priv, 0,
		map[string]any{"project": "alpha", "goal": "g", "source": "robot"})
	if code != http.StatusBadRequest {
		t.Fatalf("a signed create with a bad source: %d %s", code, raw)
	}
	// a machine another user operates does not stamp for this key
	otherID, otherKey := memberUser(t, e, "w346-other", "writer")
	_ = otherID
	code, raw = e.doSigned(t, "POST", "/api/v1/work-items", otherKey, "m-w346", priv, 0,
		map[string]any{"project": "alpha", "goal": "g", "source": "ai"})
	if code != http.StatusForbidden {
		t.Fatalf("a stamp from a machine the caller does not operate: %d %s", code, raw)
	}
	var page struct {
		Items []api.WorkItem `json:"items"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items?project=alpha&source=butler", e.key, nil, &page); code != 200 || len(page.Items) != 1 {
		t.Fatalf("source=butler: %d %s", code, raw)
	}
	for _, q := range []string{"status=queued", "status=blocked", "status=wrapped", "source=robot"} {
		if code, raw := e.do(t, "GET", "/api/v1/work-items?"+q, e.key, nil, nil); code != http.StatusBadRequest {
			t.Fatalf("%s: %d %s", q, code, raw)
		}
	}
}

func TestW346TransitionAndResumeParkedRoutes(t *testing.T) {
	e := newSrvEnv(t)
	var wi api.WorkItem
	if code, raw := e.doRaw(t, "POST", "/api/v1/work-items", e.key,
		map[string]any{"project": "alpha", "goal": "prep", "bundle_name": "demo-bundle"}, &wi); code != http.StatusCreated || wi.Status != api.StatusDraft {
		t.Fatalf("create: %d %s", code, raw)
	}
	_, viewerKey := memberUser(t, e, "w346-viewer", "viewer")
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/transition", viewerKey,
		map[string]any{"from": "draft", "to": "ready"}, nil); code != http.StatusForbidden {
		t.Fatalf("a viewer's transition: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/transition", e.key,
		map[string]any{"from": "draft", "to": "ready", "extra": 1}, nil); code != http.StatusBadRequest {
		t.Fatalf("an unknown body field: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/transition", e.key,
		map[string]any{"from": "draft", "to": "running"}, nil); code != http.StatusConflict {
		t.Fatalf("an illegal pair: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/transition", e.key,
		map[string]any{"from": "draft", "to": "ready"}, &wi); code != 200 || wi.Status != api.StatusReady {
		t.Fatalf("draft to ready: %d %s", code, raw)
	}
	secret := "w346-resume-secret-0000000000000"
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/claim", e.key,
		map[string]string{"session_id": secret}, nil); code != 200 {
		t.Fatalf("claim: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/session-end", e.key,
		map[string]string{"session_id": secret, "status": "parked", "head_sha": "abc"}, nil); code != 200 {
		t.Fatalf("park: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/resume-blocked", e.key, map[string]any{}, nil); code != http.StatusNotFound && code != http.StatusMethodNotAllowed {
		t.Fatalf("the old door must be gone: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/resume-parked", e.key,
		map[string]any{"to": "draft"}, &wi); code != 200 || wi.Status != api.StatusDraft {
		t.Fatalf("parked to draft: %d %s", code, raw)
	}
	if _, has := wi.Attrs["parked_seal"]; has {
		t.Fatalf("a new direction clears the seal: %v", wi.Attrs)
	}
}

func containsAll(raw []byte, subs ...string) bool {
	for _, s := range subs {
		if !strings.Contains(string(raw), s) {
			return false
		}
	}
	return true
}
