package server

// w286_project_selfservice_test.go — polyforge#286, project management
// phase one, the HTTP face, over six identities: a global admin, a
// project maintainer, a writer, a viewer, a non-member and a machine
// user's key (a writer member).
//
//   - GET /api/v1/me answers every key its own identity (and the key's
//     project scope);
//   - GET /api/v1/users/search answers an admin or a human maintainer of
//     an active project only (a machine maintainer, a maintainer of
//     deactivated projects only: AUTH-403), human users only, id +
//     display name + type only;
//   - POST /api/v1/projects admits an admin and any human user's
//     unscoped key, and the creator becomes the project's maintainer; a
//     machine key or a scoped key is AUTH-403 and creates nothing;
//   - the project read (members with display names) answers every
//     member, the membership writes (add, set role, remove) a maintainer
//     or an admin only; the last maintainer is neither removed nor
//     demoted (CORE-409 LAST_MAINTAINER).

import (
	"encoding/json"
	"net/http"
	"net/url"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// w286Who is one test identity: its user id and key.
type w286Who struct {
	name, id, key string
}

// w286Identities seeds the six identities on project alpha (newSrvEnv's
// project, created by the admin): the admin (root), a maintainer, a
// writer, a viewer, a non-member and a machine user (writer member). The
// admin then leaves alpha, so the maintainer is its one maintainer and
// the admin acts by its global role alone.
func w286Identities(t *testing.T, e *srvEnv) map[string]w286Who {
	t.Helper()
	alpha := e.adminProjectID(t, "alpha")
	out := map[string]w286Who{"admin": {"admin", e.adminID, e.key}}
	for _, s := range []struct{ name, kind, role string }{
		{"maintainer", "human", "maintainer"},
		{"writer", "human", "writer"},
		{"viewer", "human", "viewer"},
		{"outsider", "human", ""},
		{"machine", "machine", "writer"},
	} {
		email := s.name + "@example.com"
		if s.kind == "machine" {
			email = ""
		}
		u, err := e.admin.CreateUser("w286-"+s.name, email, "writer", s.kind)
		if err != nil {
			t.Fatal(err)
		}
		k, err := e.admin.CreateAPIKey(u.ID, s.name, "")
		if err != nil {
			t.Fatal(err)
		}
		if s.role != "" {
			if err := e.admin.AddMember(alpha, u.ID, s.role); err != nil {
				t.Fatal(err)
			}
		}
		out[s.name] = w286Who{s.name, u.ID, k.Plain}
	}
	if _, err := e.admin.PatchProject(alpha, core.ProjectPatchRequest{RemoveMembers: &[]string{e.adminID}}); err != nil {
		t.Fatal(err)
	}
	return out
}

// w286Order is the identity order every matrix row walks.
var w286Order = []string{"admin", "maintainer", "writer", "viewer", "outsider", "machine"}

func w286Reason(raw []byte) string {
	var env struct {
		Extra struct {
			Reason string `json:"reason"`
		} `json:"extra"`
	}
	_ = json.Unmarshal(raw, &env)
	return env.Extra.Reason
}

func TestW286MeAnswersEveryKey(t *testing.T) {
	e := newSrvEnv(t)
	ids := w286Identities(t, e)
	for _, who := range w286Order {
		var me map[string]string
		code, raw := e.do(t, "GET", "/api/v1/me", ids[who].key, nil, &me)
		if code != http.StatusOK {
			t.Fatalf("%s: %d %s", who, code, raw)
		}
		wantType, wantRole, wantName := "human", "writer", "w286-"+who
		switch who {
		case "machine":
			wantType = "machine"
		case "admin":
			wantRole, wantName = "admin", "root"
		}
		want := map[string]string{"id": ids[who].id, "display_name": wantName, "user_type": wantType, "role": wantRole}
		if !reflect.DeepEqual(me, want) {
			t.Fatalf("%s: me = %v, want %v (no email, no scope for an unscoped key)", who, me, want)
		}
	}
	// A scoped key names its project; no key is AUTH-401.
	alpha := e.adminProjectID(t, "alpha")
	scoped, err := e.admin.CreateAPIKey(ids["viewer"].id, "scoped", alpha)
	if err != nil {
		t.Fatal(err)
	}
	var me api.Me
	if code, raw := e.do(t, "GET", "/api/v1/me", scoped.Plain, nil, &me); code != http.StatusOK || me.ProjectScope != alpha || me.ID != ids["viewer"].id {
		t.Fatalf("scoped key: %d %s, want project_scope %s", code, raw, alpha)
	}
	if code, _ := e.do(t, "GET", "/api/v1/me", "", nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("no key: %d, want 401", code)
	}
}

func TestW286UserSearchGate(t *testing.T) {
	e := newSrvEnv(t)
	ids := w286Identities(t, e)
	path := "/api/v1/users/search?" + url.Values{"q": {"w286-"}}.Encode()
	allowed := map[string]bool{"admin": true, "maintainer": true}
	for _, who := range w286Order {
		var l struct {
			Items []map[string]string `json:"items"`
			Total int                 `json:"total"`
		}
		code, raw := e.do(t, "GET", path, ids[who].key, nil, &l)
		if !allowed[who] {
			if code != http.StatusForbidden || !strings.Contains(string(raw), api.ErrAuthForbidden) {
				t.Fatalf("%s: %d %s, want 403 %s", who, code, raw, api.ErrAuthForbidden)
			}
			continue
		}
		if code != http.StatusOK {
			t.Fatalf("%s: %d %s", who, code, raw)
		}
		// human users only (the machine user is left out), and each row
		// carries exactly id, display_name and user_type.
		var names []string
		for _, row := range l.Items {
			if len(row) != 3 || row["id"] == "" || row["user_type"] != "human" {
				t.Fatalf("%s: row %v, want exactly {id, display_name, user_type} of a human", who, row)
			}
			names = append(names, row["display_name"])
		}
		want := []string{"w286-maintainer", "w286-outsider", "w286-viewer", "w286-writer"}
		if !reflect.DeepEqual(names, want) || l.Total != len(want) {
			t.Fatalf("%s: names %v total %d, want %v", who, names, l.Total, want)
		}
		if strings.Contains(string(raw), "@example.com") {
			t.Fatalf("%s: the search leaks an email: %s", who, raw)
		}
	}
	// A blank text is CORE-400.
	if code, raw := e.do(t, "GET", "/api/v1/users/search?q=+", e.key, nil, nil); code != http.StatusBadRequest {
		t.Fatalf("blank search: %d %s, want 400", code, raw)
	}
	// A maintainer's key scoped to a project it does not maintain is
	// refused; scoped to the one it maintains, admitted.
	if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "other"}, e.adminID); err != nil {
		t.Fatal(err)
	}
	elsewhere, err := e.admin.CreateAPIKey(ids["maintainer"].id, "elsewhere", e.adminProjectID(t, "other"))
	if err != nil {
		t.Fatal(err)
	}
	if code, raw := e.do(t, "GET", path, elsewhere.Plain, nil, nil); code != http.StatusForbidden {
		t.Fatalf("maintainer key scoped elsewhere: %d %s, want 403", code, raw)
	}
	here, err := e.admin.CreateAPIKey(ids["maintainer"].id, "here", e.adminProjectID(t, "alpha"))
	if err != nil {
		t.Fatal(err)
	}
	if code, raw := e.do(t, "GET", path, here.Plain, nil, nil); code != http.StatusOK {
		t.Fatalf("maintainer key scoped to its project: %d %s, want 200", code, raw)
	}
	// The maintainer must be a human user: a machine user made maintainer
	// of the active project alpha is still refused.
	if err := e.admin.AddMember(e.adminProjectID(t, "alpha"), ids["machine"].id, "maintainer"); err != nil {
		t.Fatal(err)
	}
	if code, raw := e.do(t, "GET", path, ids["machine"].key, nil, nil); code != http.StatusForbidden ||
		!strings.Contains(string(raw), api.ErrAuthForbidden) {
		t.Fatalf("machine maintainer: %d %s, want 403 %s", code, raw, api.ErrAuthForbidden)
	}
	// The maintained project must be active: the viewer, maintainer of
	// parked alone, searches while parked is active, is refused once it
	// is deactivated, and searches again once it is restored.
	if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "parked"}, ids["viewer"].id); err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct {
		name string
		act  func() (*api.Project, error)
		want int
	}{
		{"active", nil, http.StatusOK},
		{"deactivated", func() (*api.Project, error) { return e.admin.DeactivateProject("parked") }, http.StatusForbidden},
		{"restored", func() (*api.Project, error) { return e.admin.RestoreProject("parked") }, http.StatusOK},
	} {
		if step.act != nil {
			if _, err := step.act(); err != nil {
				t.Fatalf("%s: %v", step.name, err)
			}
		}
		if code, raw := e.do(t, "GET", path, ids["viewer"].key, nil, nil); code != step.want {
			t.Fatalf("maintainer of a %s project only: %d %s, want %d", step.name, code, raw, step.want)
		}
	}
}

func TestW286CreateProjectGate(t *testing.T) {
	e := newSrvEnv(t)
	ids := w286Identities(t, e)
	for _, who := range w286Order {
		name := "w286-" + who
		var p api.Project
		code, raw := e.do(t, "POST", "/api/v1/projects", ids[who].key, map[string]string{"name": name, "description": who + "'s"}, &p)
		if who == "machine" {
			if code != http.StatusForbidden || !strings.Contains(string(raw), api.ErrAuthForbidden) {
				t.Fatalf("machine create: %d %s, want 403", code, raw)
			}
			if _, err := e.admin.GetProject(name); err == nil {
				t.Fatal("the refused machine create left a project behind")
			}
			continue
		}
		if code != http.StatusCreated {
			t.Fatalf("%s create: %d %s", who, code, raw)
		}
		if len(p.Members) != 1 || p.Members[0].UserID != ids[who].id || p.Members[0].Role != "maintainer" ||
			p.Members[0].DisplayName == "" || p.Members[0].UserType != "human" || p.Description != who+"'s" {
			t.Fatalf("%s create: %+v, want the creator as the one maintainer", who, p)
		}
	}
	// A human user's project-scoped key cannot create (the scope narrows,
	// it never grants a new project).
	scoped, err := e.admin.CreateAPIKey(ids["writer"].id, "scoped", e.adminProjectID(t, "alpha"))
	if err != nil {
		t.Fatal(err)
	}
	if code, raw := e.do(t, "POST", "/api/v1/projects", scoped.Plain, map[string]string{"name": "w286-scoped"}, nil); code != http.StatusForbidden {
		t.Fatalf("scoped create: %d %s, want 403", code, raw)
	}
	// The creator manages its own project from the start: the outsider
	// (a member of nothing before) adds the writer, and may now search.
	if code, raw := e.do(t, "PATCH", "/api/v1/projects/w286-outsider", ids["outsider"].key,
		map[string]any{"members": []map[string]string{{"user_id": ids["writer"].id, "role": "writer"}}}, nil); code != http.StatusOK {
		t.Fatalf("creator adds a member: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/users/search?q=w286", ids["outsider"].key, nil, nil); code != http.StatusOK {
		t.Fatalf("creator searches users: %d %s", code, raw)
	}
	// A taken name is CORE-409 for anyone.
	if code, _ := e.do(t, "POST", "/api/v1/projects", ids["viewer"].key, map[string]string{"name": "alpha"}, nil); code != http.StatusConflict {
		t.Fatalf("taken name: %d, want 409", code)
	}
}

func TestW286MemberManagementMatrix(t *testing.T) {
	e := newSrvEnv(t)
	ids := w286Identities(t, e)
	target, err := e.admin.CreateUser("w286-target", "target@example.com", "writer", "human")
	if err != nil {
		t.Fatal(err)
	}
	patch := func(key string, body map[string]any) (int, []byte) {
		return e.do(t, "PATCH", "/api/v1/projects/alpha", key, body, nil)
	}
	add := map[string]any{"members": []map[string]string{{"user_id": target.ID, "role": "writer"}}}
	setRole := map[string]any{"members": []map[string]string{{"user_id": target.ID, "role": "viewer"}}}
	remove := map[string]any{"remove_members": []string{target.ID}}
	for _, who := range w286Order {
		manager := who == "admin" || who == "maintainer"
		// the read: every member (display names and types included); the
		// non-member gets the concealed 404.
		var p api.Project
		code, raw := e.do(t, "GET", "/api/v1/projects/alpha", ids[who].key, nil, &p)
		switch {
		case who == "outsider":
			if code != http.StatusNotFound {
				t.Fatalf("outsider read: %d %s, want the concealed 404", code, raw)
			}
		case code != http.StatusOK:
			t.Fatalf("%s read: %d %s", who, code, raw)
		default:
			got := map[string]string{}
			for _, m := range p.Members {
				got[m.DisplayName] = m.UserType + "/" + m.Role
			}
			want := map[string]string{"w286-maintainer": "human/maintainer", "w286-writer": "human/writer",
				"w286-viewer": "human/viewer", "w286-machine": "machine/writer"}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("%s read members %v, want %v", who, got, want)
			}
		}
		// the writes: add, set role, remove.
		for _, step := range []struct {
			label string
			body  map[string]any
		}{{"add", add}, {"set role", setRole}, {"remove", remove}} {
			code, raw := patch(ids[who].key, step.body)
			if manager && code != http.StatusOK {
				t.Fatalf("%s %s: %d %s", who, step.label, code, raw)
			}
			if !manager && (code != http.StatusForbidden || !strings.Contains(string(raw), api.ErrAuthForbidden)) {
				t.Fatalf("%s %s: %d %s, want 403", who, step.label, code, raw)
			}
		}
	}
	// Nothing a refused caller sent stuck: the target is not a member.
	if role, err := e.srv.memberRole(e.adminProjectID(t, "alpha"), target.ID); err != nil || role != "" {
		t.Fatalf("target role after the matrix = %q (%v), want none", role, err)
	}
}

func TestW286LastMaintainerOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	ids := w286Identities(t, e)
	maint := ids["maintainer"]
	for _, tc := range []struct {
		label, key string
		body       map[string]any
	}{
		{"the maintainer removes itself", maint.key, map[string]any{"remove_members": []string{maint.id}}},
		{"the maintainer demotes itself", maint.key, map[string]any{"members": []map[string]string{{"user_id": maint.id, "role": "writer"}}}},
		{"an admin removes it", e.key, map[string]any{"remove_members": []string{maint.id}}},
		{"an admin demotes it", e.key, map[string]any{"members": []map[string]string{{"user_id": maint.id, "role": "viewer"}}}},
	} {
		code, raw := e.do(t, "PATCH", "/api/v1/projects/alpha", tc.key, tc.body, nil)
		if code != http.StatusConflict || w286Reason(raw) != "LAST_MAINTAINER" {
			t.Fatalf("%s: %d %s, want 409 LAST_MAINTAINER", tc.label, code, raw)
		}
	}
	// Promote the writer first; then the old maintainer may step down.
	if code, raw := e.do(t, "PATCH", "/api/v1/projects/alpha", maint.key,
		map[string]any{"members": []map[string]string{{"user_id": ids["writer"].id, "role": "maintainer"}}}, nil); code != http.StatusOK {
		t.Fatalf("promote the writer: %d %s", code, raw)
	}
	var p api.Project
	if code, raw := e.do(t, "PATCH", "/api/v1/projects/alpha", maint.key,
		map[string]any{"remove_members": []string{maint.id}}, &p); code != http.StatusOK {
		t.Fatalf("step down: %d %s", code, raw)
	}
	var maintainers []string
	for _, m := range p.Members {
		if m.Role == "maintainer" {
			maintainers = append(maintainers, m.DisplayName)
		}
	}
	sort.Strings(maintainers)
	if !reflect.DeepEqual(maintainers, []string{"w286-writer"}) {
		t.Fatalf("maintainers after the step-down = %v", maintainers)
	}
}

// TestW286AdminOnboardsAHumanUser: the onboarding the CLI drives — the
// admin creates a human user with its email (`pf users create --email`),
// mints its api key (`pf api-keys create --user`), and the key works at
// once: GET /api/v1/me answers the new user, and it may create its own
// project. A human without an email is CORE-400; neither door is open to
// a non-admin.
func TestW286AdminOnboardsAHumanUser(t *testing.T) {
	e := newSrvEnv(t)
	var u api.User
	if code, raw := e.do(t, "POST", "/api/v1/users", e.key,
		map[string]string{"display_name": "Li Si", "email": "lisi@example.com"}, &u); code != http.StatusCreated || u.UserType != "human" || u.Role != "writer" {
		t.Fatalf("create the human user: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/users", e.key, map[string]string{"display_name": "no mail"}, nil); code != http.StatusBadRequest {
		t.Fatalf("a human without an email: %d %s, want 400", code, raw)
	}
	var issued struct {
		Plain string `json:"plain"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/api-keys", e.key, map[string]string{"user_id": u.ID, "name": "lisi"}, &issued); code != http.StatusCreated || issued.Plain == "" {
		t.Fatalf("mint the key: %d %s", code, raw)
	}
	var me api.Me
	if code, raw := e.do(t, "GET", "/api/v1/me", issued.Plain, nil, &me); code != http.StatusOK || me.ID != u.ID || me.DisplayName != "Li Si" || me.UserType != "human" {
		t.Fatalf("the new key's identity: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/projects", issued.Plain, map[string]string{"name": "lisi-own"}, nil); code != http.StatusCreated {
		t.Fatalf("the new user creates its project: %d %s", code, raw)
	}
	// Only an admin onboards: the new user can neither create users nor
	// mint keys (its own included).
	if code, _ := e.do(t, "POST", "/api/v1/users", issued.Plain, map[string]string{"display_name": "x", "email": "x@example.com"}, nil); code != http.StatusForbidden {
		t.Fatalf("a non-admin creates a user: %d, want 403", code)
	}
	if code, _ := e.do(t, "POST", "/api/v1/api-keys", issued.Plain, map[string]string{"user_id": u.ID}, nil); code != http.StatusForbidden {
		t.Fatalf("a non-admin mints its own key: %d, want 403", code)
	}
}
