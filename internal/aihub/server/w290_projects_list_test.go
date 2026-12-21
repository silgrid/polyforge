package server

// w290_projects_list_test.go — GET /api/v1/projects is open
// to every key and answers the caller's readable projects — an unscoped
// admin key every project, any other key the projects its user is a member
// of (any role), a project-scoped key (an admin's too) at most its own
// project, an outsider an empty page, no key AUTH-401. The deactivated
// default and the whole-project row shape stay.

import (
	"net/http"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

type w290List struct {
	Items []api.Project `json:"items"`
	Total int           `json:"total"`
}

func (l w290List) names() []string {
	out := []string{}
	for _, p := range l.Items {
		out = append(out, p.Name)
	}
	sort.Strings(out)
	return out
}

// w290UserKey creates a writer-role human user and an api key for it
// (scope "" = unscoped).
func w290UserKey(t *testing.T, e *srvEnv, name, scope string) (string, string) {
	t.Helper()
	u, err := e.admin.CreateUser(name, name+"@example.com", "writer", "human")
	if err != nil {
		t.Fatal(err)
	}
	k, err := e.admin.CreateAPIKey(u.ID, name, scope)
	if err != nil {
		t.Fatal(err)
	}
	return u.ID, k.Plain
}

func TestProjectsListByCaller(t *testing.T) {
	e := newSrvEnv(t) // alpha
	for _, n := range []string{"beta", "gamma", "delta"} {
		if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: n, Description: n + " desc"}, e.adminID); err != nil {
			t.Fatal(err)
		}
	}
	alpha, gamma := e.adminProjectID(t, "alpha"), e.adminProjectID(t, "gamma")
	memberID, memberKey := w290UserKey(t, e, "member", "")
	if err := e.admin.AddMember(alpha, memberID, "writer"); err != nil {
		t.Fatal(err)
	}
	if err := e.admin.AddMember(gamma, memberID, "maintainer"); err != nil {
		t.Fatal(err)
	}
	_, outsiderKey := w290UserKey(t, e, "outsider", "")
	scopedID, scopedKey := w290UserKey(t, e, "scoped", alpha)
	for _, p := range []string{alpha, gamma} {
		if err := e.admin.AddMember(p, scopedID, "viewer"); err != nil {
			t.Fatal(err)
		}
	}
	scopedAdmin, err := e.admin.CreateAPIKey(e.adminID, "scoped-admin", e.adminProjectID(t, "beta"))
	if err != nil {
		t.Fatal(err)
	}
	if code, body := e.do(t, "POST", "/api/v1/projects/gamma/deactivate", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("deactivate gamma: %d %s", code, body)
	}

	for _, tc := range []struct {
		name      string
		key       string
		path      string
		wantNames []string
		wantTotal int
	}{
		{"admin, default", e.key, "/api/v1/projects", []string{"alpha", "beta", "delta"}, 4},
		{"admin, deactivated included", e.key, "/api/v1/projects?include_deactivated=1", []string{"alpha", "beta", "delta", "gamma"}, 4},
		{"member, default", memberKey, "/api/v1/projects", []string{"alpha"}, 2},
		{"member, deactivated included", memberKey, "/api/v1/projects?include_deactivated=1", []string{"alpha", "gamma"}, 2},
		{"outsider", outsiderKey, "/api/v1/projects?include_deactivated=1", []string{}, 0},
		{"member key scoped to alpha", scopedKey, "/api/v1/projects?include_deactivated=1", []string{"alpha"}, 1},
		// the scope binds an admin's key too (readableProjects), the same
		// rule the project read and the console's picker apply
		{"admin key scoped to beta", scopedAdmin.Plain, "/api/v1/projects?include_deactivated=1", []string{"beta"}, 1},
	} {
		var l w290List
		code, body := e.do(t, "GET", tc.path, tc.key, nil, &l)
		if code != http.StatusOK {
			t.Fatalf("%s: %d %s", tc.name, code, body)
		}
		if got := l.names(); !reflect.DeepEqual(got, tc.wantNames) || l.Total != tc.wantTotal {
			t.Fatalf("%s: names %v total %d, want %v total %d (%s)", tc.name, got, l.Total, tc.wantNames, tc.wantTotal, body)
		}
		if l.Items == nil {
			t.Fatalf("%s: items is null, want [] (%s)", tc.name, body)
		}
	}

	// The member's rows are the whole project except settings, the same body
	// GET /api/v1/projects/{id} answers: description, status and the
	// membership rows with roles (the caller's own role among them).
	var l w290List
	if code, body := e.do(t, "GET", "/api/v1/projects?include_deactivated=1", memberKey, nil, &l); code != http.StatusOK {
		t.Fatalf("member list: %d %s", code, body)
	}
	roles := map[string]string{}
	for i := range l.Items {
		p := l.Items[i]
		var one api.Project
		if code, body := e.do(t, "GET", "/api/v1/projects/"+p.Name, memberKey, nil, &one); code != http.StatusOK {
			t.Fatalf("member get %s: %d %s", p.Name, code, body)
		}
		if p.Settings != nil || string(one.Settings) != "{}" {
			t.Fatalf("list row %s settings = %s, project read = %s", p.Name, p.Settings, one.Settings)
		}
		p.Settings = one.Settings
		l.Items[i] = p
		if !reflect.DeepEqual(one, p) {
			t.Fatalf("list row %+v differs from the project read %+v", p, one)
		}
		for _, m := range p.Members {
			if m.UserID == memberID {
				roles[p.Name] = m.Role
			}
		}
	}
	if want := map[string]string{"alpha": "writer", "gamma": "maintainer"}; !reflect.DeepEqual(roles, want) {
		t.Fatalf("the member's roles = %v, want %v", roles, want)
	}
	for _, p := range l.Items {
		if p.Name == "gamma" && (p.Description != "gamma desc" || p.Status != api.ProjectStatusDeactivated) {
			t.Fatalf("the gamma row = %+v, want its description and the deactivated status", p)
		}
	}

	// No key: the shared AUTH-401, nothing listed.
	code, body := e.do(t, "GET", "/api/v1/projects", "", nil, nil)
	if code != http.StatusUnauthorized || !strings.Contains(string(body), api.ErrAuthUnauthorized) {
		t.Fatalf("unauthenticated list: %d %s, want 401 %s", code, body, api.ErrAuthUnauthorized)
	}
	// A wrong key is the same 401.
	if code, body := e.do(t, "GET", "/api/v1/projects", "pf_not_a_key", nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("wrong-key list: %d %s, want 401", code, body)
	}
}
