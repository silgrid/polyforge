package server

// keyhashes_test.go — GET /api/v1/projects/{id}/key-hashes over real
// HTTP: exactly the members' unrevoked key hashes (sorted, deduplicated,
// one per line, nothing else), following membership and revocation, and
// the gate (admin only, key scope applied, unknown project 404).

import (
	"encoding/json"
	"io"
	"net/http"
	"sort"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

func keyHashesGet(t *testing.T, e *srvEnv, project, key string) (int, string, http.Header) {
	t.Helper()
	req, err := http.NewRequest("GET", e.ts.URL+"/api/v1/projects/"+project+"/key-hashes", nil)
	if err != nil {
		t.Fatal(err)
	}
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, string(b), resp.Header
}

func keyHashesUser(t *testing.T, e *srvEnv, name, kind string) string {
	t.Helper()
	email := ""
	if kind == "human" {
		email = name + "@example.com"
	}
	u, err := e.admin.CreateUser(name, email, "writer", kind)
	if err != nil {
		t.Fatalf("user %s: %v", name, err)
	}
	return u.ID
}

func keyHashesKey(t *testing.T, e *srvEnv, user, scope string) *core.IssuedKey {
	t.Helper()
	k, err := e.admin.CreateAPIKey(user, "k", scope)
	if err != nil {
		t.Fatalf("key for %s: %v", user, err)
	}
	return k
}

func keyHashesPatch(t *testing.T, e *srvEnv, req api.ProjectPatchRequest) {
	t.Helper()
	if _, err := e.admin.PatchProject("alpha", req); err != nil {
		t.Fatalf("patch alpha: %v", err)
	}
}

func keyHashesWant(plains ...string) string {
	set := map[string]bool{}
	for _, p := range plains {
		set[core.Sha256Hex(p)] = true
	}
	var hs []string
	for h := range set {
		hs = append(hs, h)
	}
	sort.Strings(hs)
	if len(hs) == 0 {
		return ""
	}
	return strings.Join(hs, "\n") + "\n"
}

func TestProjectKeyHashesListsMembersUnrevokedKeys(t *testing.T) {
	e := newSrvEnv(t)
	if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, e.adminID); err != nil {
		t.Fatalf("beta: %v", err)
	}
	writer := keyHashesUser(t, e, "writer", "human")
	viewer := keyHashesUser(t, e, "viewer", "human")
	bot := keyHashesUser(t, e, "bot", "machine")
	outsider := keyHashesUser(t, e, "outsider", "human")
	members := []api.ProjectMember{{UserID: writer, Role: "writer"}, {UserID: viewer, Role: "viewer"}, {UserID: bot, Role: "writer"}}
	keyHashesPatch(t, e, api.ProjectPatchRequest{Members: &members})

	w1 := keyHashesKey(t, e, writer, "")
	w2 := keyHashesKey(t, e, writer, "")
	wRevoked := keyHashesKey(t, e, writer, "")
	if err := e.admin.RevokeAPIKey(wRevoked.Token.ID); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	vScopedElsewhere := keyHashesKey(t, e, viewer, "beta")
	b1 := keyHashesKey(t, e, bot, "")
	o1 := keyHashesKey(t, e, outsider, "")
	// Two rows with one hash (the same token registered twice) list once.
	if _, err := e.db.Exec(`INSERT INTO api_keys(id, user_id, project_id, name, key_hash, created_at)
		VALUES ('key_dup', ?1, NULL, 'dup', ?2, ?3)`, viewer, core.Sha256Hex(w1.Plain), core.Now()); err != nil {
		t.Fatalf("dup row: %v", err)
	}

	code, body, hdr := keyHashesGet(t, e, "alpha", e.key)
	if code != http.StatusOK {
		t.Fatalf("admin export: %d %s", code, body)
	}
	if ct := hdr.Get("Content-Type"); ct != "text/plain; charset=utf-8" {
		t.Fatalf("content type %q", ct)
	}
	// The root admin created alpha and is its maintainer.
	want := keyHashesWant(e.key, w1.Plain, w2.Plain, vScopedElsewhere.Plain, b1.Plain)
	if body != want {
		t.Fatalf("export:\n%s\nwant:\n%s", body, want)
	}
	for _, plain := range []string{e.key, w1.Plain, w2.Plain, vScopedElsewhere.Plain, b1.Plain, o1.Plain} {
		if strings.Contains(body, plain) {
			t.Fatalf("export carries a plaintext key")
		}
	}
	if strings.Contains(body, core.Sha256Hex(o1.Plain)) || strings.Contains(body, core.Sha256Hex(wRevoked.Plain)) {
		t.Fatalf("export carries a non-member's or a revoked key: %s", body)
	}

	// Membership and revocation are read at each call.
	remove := []string{viewer}
	keyHashesPatch(t, e, api.ProjectPatchRequest{RemoveMembers: &remove})
	if err := e.admin.RevokeAPIKey(w2.Token.ID); err != nil {
		t.Fatalf("revoke w2: %v", err)
	}
	added := []api.ProjectMember{{UserID: outsider, Role: "viewer"}}
	keyHashesPatch(t, e, api.ProjectPatchRequest{Members: &added})
	_, body, _ = keyHashesGet(t, e, "alpha", e.key)
	if want := keyHashesWant(e.key, w1.Plain, b1.Plain, o1.Plain); body != want {
		t.Fatalf("after changes:\n%s\nwant:\n%s", body, want)
	}

	// A project with no member answers an empty body.
	if _, err := e.db.Exec(`DELETE FROM project_members WHERE project_id=(SELECT id FROM projects WHERE name='beta')`); err != nil {
		t.Fatalf("empty beta: %v", err)
	}
	if code, body, _ := keyHashesGet(t, e, "beta", e.key); code != http.StatusOK || body != "" {
		t.Fatalf("empty project: %d %q", code, body)
	}
}

func TestProjectKeyHashesAdminOnly(t *testing.T) {
	e := newSrvEnv(t)
	if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, e.adminID); err != nil {
		t.Fatalf("beta: %v", err)
	}
	maint := keyHashesUser(t, e, "maint", "human")
	members := []api.ProjectMember{{UserID: maint, Role: "maintainer"}}
	keyHashesPatch(t, e, api.ProjectPatchRequest{Members: &members})
	maintKey := keyHashesKey(t, e, maint, "")
	scopedAdmin := keyHashesKey(t, e, e.adminID, "beta")

	cases := []struct {
		name, project, key string
		status             int
		code               string
	}{
		{"no key", "alpha", "", http.StatusUnauthorized, api.ErrAuthUnauthorized},
		{"a maintainer, not an admin", "alpha", maintKey.Plain, http.StatusForbidden, api.ErrAuthForbidden},
		{"an admin key scoped to another project", "alpha", scopedAdmin.Plain, http.StatusForbidden, api.ErrAuthForbidden},
		{"an unknown project", "nope", e.key, http.StatusNotFound, api.ErrCoreNotFound},
	}
	for _, c := range cases {
		status, body, _ := keyHashesGet(t, e, c.project, c.key)
		var env api.Error
		if err := json.Unmarshal([]byte(body), &env); err != nil {
			t.Fatalf("%s: %d %q: %v", c.name, status, body, err)
		}
		if status != c.status || env.Code != c.code {
			t.Fatalf("%s: %d %s, want %d %s", c.name, status, env.Code, c.status, c.code)
		}
	}
	if status, body, _ := keyHashesGet(t, e, "beta", scopedAdmin.Plain); status != http.StatusOK || !strings.Contains(body, core.Sha256Hex(scopedAdmin.Plain)) {
		t.Fatalf("scoped admin on its own project: %d %q", status, body)
	}
}
