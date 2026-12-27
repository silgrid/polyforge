package server

// w30_project_status_route_test.go — the project deactivation doors
// over real HTTP (POST /api/v1/projects/{id}/deactivate and /restore):
// the role matrix (global admin and the project's
// maintainer may; a writer, a viewer, a non-member and a key scoped to
// another project are refused; an unknown project answers CORE-404).

import (
	"net/http"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
)

// w30RouteUser is one principal of the matrix: a user, its project
// role ("" = not a member) and its api key.
type w30RouteUser struct {
	id   string
	role string
	key  string
}

// w30RouteEnv assembles the matrix fixture: project w30 (empty), the
// admin key, a maintainer, a writer, a viewer, a non-member, and a
// maintainer key scoped to the OTHER project (the scope leak).
func w30RouteEnv(t *testing.T) (*srvEnv, map[string]w30RouteUser) {
	t.Helper()
	e := newSrvEnv(t)
	if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "w30"}, e.adminID); err != nil {
		t.Fatalf("create w30: %v", err)
	}
	if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "elsewhere"}, e.adminID); err != nil {
		t.Fatalf("create elsewhere: %v", err)
	}
	w30ID := w30RouteProjectID(t, e, "w30")
	elsewhereID := w30RouteProjectID(t, e, "elsewhere")
	users := map[string]w30RouteUser{}
	for name, role := range map[string]string{
		"w30-maintainer": "maintainer", "w30-writer": "writer", "w30-viewer": "viewer", "w30-outsider": "",
	} {
		u, err := e.admin.CreateUser(name, name+"@w30.invalid", "writer", "human")
		if err != nil {
			t.Fatalf("user %s: %v", name, err)
		}
		issued, err := e.admin.CreateAPIKey(u.ID, name, "")
		if err != nil {
			t.Fatalf("key %s: %v", name, err)
		}
		if role != "" {
			if err := e.admin.AddMember(w30ID, u.ID, role); err != nil {
				t.Fatalf("member %s: %v", name, err)
			}
		}
		users[name] = w30RouteUser{id: u.ID, role: role, key: issued.Plain}
	}
	// The scoped leak: a second maintainer key that may only reach
	// "elsewhere".
	scoped, err := e.admin.CreateAPIKey(users["w30-maintainer"].id, "scoped", elsewhereID)
	if err != nil {
		t.Fatalf("scoped key: %v", err)
	}
	users["scoped-away"] = w30RouteUser{key: scoped.Plain}
	return e, users
}

// w30RouteProjectID answers a project's id through the admin read.
func w30RouteProjectID(t *testing.T, e *srvEnv, name string) string {
	t.Helper()
	p, err := e.admin.GetProject(name)
	if err != nil {
		t.Fatalf("project %s: %v", name, err)
	}
	return p.ID
}

// TestProjectDeactivateRouteAuthz: AC4 — the global admin and the
// project's maintainer may deactivate and restore; a project writer, a
// viewer, a non-member and a key scoped to another project are refused
// AUTH-403; an unknown project answers CORE-404 from both doors. Every
// case starts from the door's own entry state (the admin key resets
// it), so one principal's success cannot answer for the next.
func TestProjectDeactivateRouteAuthz(t *testing.T) {
	e, users := w30RouteEnv(t)
	type want struct {
		who  string
		code int
	}
	for _, door := range []string{"deactivate", "restore"} {
		for _, w := range []want{
			{"admin", http.StatusOK},
			{"w30-maintainer", http.StatusOK},
			{"w30-writer", http.StatusForbidden},
			{"w30-viewer", http.StatusForbidden},
			{"w30-outsider", http.StatusForbidden},
			{"scoped-away", http.StatusForbidden},
		} {
			key := e.key
			if w.who != "admin" {
				key = users[w.who].key
			}
			// Reset to the door's entry state: deactivate ignores a typed
			// conflict, so the admin key converges both directions.
			if door == "deactivate" {
				e.do(t, "POST", "/api/v1/projects/w30/deactivate", e.key, nil, nil)
				e.do(t, "POST", "/api/v1/projects/w30/restore", e.key, nil, nil)
			} else {
				e.do(t, "POST", "/api/v1/projects/w30/deactivate", e.key, nil, nil)
			}
			code, body := e.do(t, "POST", "/api/v1/projects/w30/"+door, key, nil, nil)
			if code != w.code {
				t.Fatalf("%s by %s: %d %s, want %d", door, w.who, code, body, w.code)
			}
			if w.code == http.StatusForbidden && w.who != "scoped-away" && !strings.Contains(string(body), "maintainer") {
				t.Fatalf("%s by %s: refusal %s does not name the required role", door, w.who, body)
			}
		}
		// Unknown project: CORE-404 for the admin key too.
		code, body := e.do(t, "POST", "/api/v1/projects/prj_nope/"+door, e.key, nil, nil)
		if code != http.StatusNotFound {
			t.Fatalf("%s unknown project: %d %s, want 404", door, code, body)
		}
	}
}
