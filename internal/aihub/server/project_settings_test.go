package server

// project_settings_test.go: project settings over HTTP — GET carries them,
// the list omits settings, and PUT enforces expected_rev and the PATCH gate.

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

func TestProjectSettingsRoutes(t *testing.T) {
	e := newSrvEnv(t)
	ids := w286Identities(t, e)
	var raw map[string]json.RawMessage
	if code, body := e.do(t, "GET", "/api/v1/projects/alpha", ids["viewer"].key, nil, &raw); code != http.StatusOK ||
		string(raw["settings"]) != "{}" || string(raw["settings_rev"]) != "0" {
		t.Fatalf("GET project: %d settings=%s rev=%s %s", code, raw["settings"], raw["settings_rev"], body)
	}
	var list struct {
		Items []map[string]json.RawMessage `json:"items"`
	}
	if code, body := e.do(t, "GET", "/api/v1/projects", ids["viewer"].key, nil, &list); code != http.StatusOK || len(list.Items) != 1 {
		t.Fatalf("member list: %d %s", code, body)
	}
	if _, has := list.Items[0]["settings"]; has || string(list.Items[0]["settings_rev"]) != "0" {
		t.Fatalf("list row settings=%s rev=%s", list.Items[0]["settings"], list.Items[0]["settings_rev"])
	}
	put := func(key string, settings any, rev int) (int, []byte, api.Project) {
		var p api.Project
		code, body := e.do(t, "PUT", "/api/v1/projects/alpha/settings", key, map[string]any{"settings": settings, "expected_rev": rev}, &p)
		return code, body, p
	}
	for _, who := range []string{"writer", "viewer", "outsider", "machine"} {
		if code, body, _ := put(ids[who].key, map[string]any{"x": 1}, 0); code != http.StatusForbidden || !strings.Contains(string(body), api.ErrAuthForbidden) {
			t.Fatalf("%s PUT: %d %s, want 403 %s", who, code, body, api.ErrAuthForbidden)
		}
	}
	other, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "other"}, e.adminID)
	if err != nil {
		t.Fatal(err)
	}
	scoped, err := e.admin.CreateAPIKey(ids["maintainer"].id, "other", other.ID)
	if err != nil {
		t.Fatal(err)
	}
	if code, body, _ := put(scoped.Plain, map[string]any{"x": 1}, 0); code != http.StatusForbidden {
		t.Fatalf("scoped-away PUT: %d %s, want 403", code, body)
	}
	if code, body, p := put(ids["admin"].key, map[string]any{"models": map[string]any{"default": []string{"pi:glm"}}}, 0); code != http.StatusOK || p.SettingsRev != 1 {
		t.Fatalf("admin PUT: %d %s", code, body)
	}
	if code, body, p := put(ids["maintainer"].key, map[string]any{"x": 2}, 1); code != http.StatusOK || p.SettingsRev != 2 || string(p.Settings) != `{"x":2}` {
		t.Fatalf("maintainer PUT: %d %s", code, body)
	}
	if code, body, _ := put(ids["maintainer"].key, map[string]any{"x": 3}, 1); code != http.StatusConflict || !strings.Contains(string(body), api.ErrCoreConflict) {
		t.Fatalf("stale PUT: %d %s, want 409 %s", code, body, api.ErrCoreConflict)
	}
	if code, body, _ := put(ids["maintainer"].key, []int{1}, 2); code != http.StatusBadRequest || !strings.Contains(string(body), api.ErrCoreBadInput) {
		t.Fatalf("non-object PUT: %d %s, want 400 %s", code, body, api.ErrCoreBadInput)
	}
	if code, body, _ := put(ids["maintainer"].key, map[string]any{"x": strings.Repeat("a", 64*1024)}, 2); code != http.StatusRequestEntityTooLarge || !strings.Contains(string(body), api.ErrCoreTooLarge) {
		t.Fatalf("oversized PUT: %d %s, want 413 %s", code, body, api.ErrCoreTooLarge)
	}
	if got, err := e.admin.GetProject("alpha"); err != nil || got.SettingsRev != 2 || string(got.Settings) != `{"x":2}` {
		t.Fatalf("stored settings after refused writes: %+v %v", got, err)
	}
}
