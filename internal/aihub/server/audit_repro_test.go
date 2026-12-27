package server

// Regression tests for the audit items B5 / B11 / B12:
// memory search honors project=, non-member memory
// reads answer 404, and dependency reads surface DB errors as 5xx.

import (
	"net/http"
	"testing"
)

// projectIDOfName resolves a project name to its id via the DB.
func projectIDOfName(t *testing.T, e *srvEnv, name string) string {
	t.Helper()
	var id string
	if err := e.db.QueryRow(`SELECT id FROM projects WHERE name=?1`, name).Scan(&id); err != nil {
		t.Fatalf("resolve project %q: %v", name, err)
	}
	return id
}

// B11: a non-member reading a memory must get 404, not 403 — the object
// must not be revealed to exist. Before the fix memReadAllowed answered
// MEM-403 for non-members.
func TestReproB11NonMemberMemoryReadIs404(t *testing.T) {
	e := newSrvEnv(t)

	var created struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/memories", e.key, map[string]any{
		"project": "alpha", "type": "experience.debug", "visibility": "project",
		"content": "non member read repro",
	}, &created); code != http.StatusCreated || created.ID == "" {
		t.Fatalf("create memory: %d %s", code, raw)
	}

	// A writer with no membership in alpha.
	outsider, _ := e.admin.CreateUser("stranger", "stranger@example.com", "writer", "human")
	okeyIssued, _ := e.admin.CreateAPIKey(outsider.ID, "o", "")

	code, raw := e.do(t, "GET", "/api/v1/memories/"+created.ID, okeyIssued.Plain, nil, nil)
	if code != http.StatusNotFound {
		t.Fatalf("B11: non-member memory read returned %d (%s), want 404 (object existence must not leak)", code, raw)
	}
}

// B12: a database error while resolving a work item's dependencies must
// surface as a typed 5xx error, not an empty 200 list.
func TestReproB12DepsDBErrorReturns5xx(t *testing.T) {
	e := newSrvEnv(t)

	var created map[string]any
	code, raw := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]string{"project": "alpha", "goal": "b12 deps error repro"}, &created)
	if code != http.StatusCreated {
		t.Fatalf("create WI: %d %s", code, raw)
	}
	id, _ := created["id"].(string)
	if id == "" {
		t.Fatalf("create WI: no id in %s", raw)
	}

	// Sanity: the healthy deps view answers 200.
	if code, raw := e.do(t, "GET", "/api/v1/work-items/"+id+"/dependencies", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("healthy deps: %d %s", code, raw)
	}

	// Break exactly the dependency query: drop the table it reads.
	if _, err := e.db.Exec(`DROP TABLE wi_dependencies`); err != nil {
		t.Fatalf("drop wi_dependencies: %v", err)
	}

	code, raw = e.do(t, "GET", "/api/v1/work-items/"+id+"/dependencies", e.key, nil, nil)
	if code < 500 {
		t.Fatalf("B12: dependency query hit a database error but answered %d with body %s, want a typed 5xx error", code, raw)
	}
}
