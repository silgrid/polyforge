package cli

// w286_projects_members_test.go — polyforge#286, project management
// phase one, the CLI face: `pf whoami` (GET /api/v1/me), `pf users
// search <text>` (GET /api/v1/users/search), `pf projects create
// --description`, and `pf projects members list|add|set-role|remove`.
// --json is the server body for every verb but `members list`, whose
// --json is the project's membership rows in the {items, total} list
// envelope; set-role refuses a non-member before any write; every new
// verb is refused inside a workflow step.

import (
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

const w286Project = `{"id":"prj_1","name":"alpha","description":"","status":"active","repos":[],` +
	`"members":[{"user_id":"usr_b","role":"writer","display_name":"build-bot","user_type":"machine"},` +
	`{"user_id":"usr_z","role":"maintainer","display_name":"Zhang San","user_type":"human"}],` +
	`"created_at":"t","updated_at":"t"}`

func w286Fake(t *testing.T) (*reqRecorder, map[string]string) {
	t.Helper()
	rec := &reqRecorder{}
	srv := newFakeAihub(t, rec, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/v1/me":
			io.WriteString(w, `{"id":"usr_z","display_name":"Zhang San","user_type":"human","role":"writer"}`)
		case r.URL.Path == "/api/v1/users" && r.Method == "POST":
			w.WriteHeader(http.StatusCreated)
			io.WriteString(w, `{"id":"usr_n","display_name":"Li Si","email":"lisi@example.com","role":"writer","user_type":"human","api_tokens":[],"created_at":"t"}`)
		case r.URL.Path == "/api/v1/users/search":
			io.WriteString(w, `{"items":[{"id":"usr_z","display_name":"Zhang San","user_type":"human"}],"total":3}`)
		case r.URL.Path == "/api/v1/projects" && r.Method == "POST":
			w.WriteHeader(http.StatusCreated)
			io.WriteString(w, w286Project)
		case strings.HasPrefix(r.URL.Path, "/api/v1/projects/"):
			io.WriteString(w, w286Project)
		default:
			w.WriteHeader(http.StatusNotFound)
			io.WriteString(w, `{"code":"HTTP-404","detail":"no route"}`)
		}
	})
	return rec, map[string]string{"PF_SERVER": srv.URL}
}

func TestW286Whoami(t *testing.T) {
	rec, env := w286Fake(t)
	code, stdout, stderr := runPf(t, env, "whoami")
	if code != 0 || stdout != "Zhang San (usr_z): human user, global role writer, unscoped key\n" {
		t.Fatalf("whoami: %d %q %q", code, stdout, stderr)
	}
	if got := rec.last(); got.Method != "GET" || got.Path != "/api/v1/me" {
		t.Fatalf("whoami request = %s %s", got.Method, got.Path)
	}
	code, stdout, _ = runPf(t, env, "--json", "whoami")
	if code != 0 || strings.TrimSpace(stdout) != `{"id":"usr_z","display_name":"Zhang San","user_type":"human","role":"writer"}` {
		t.Fatalf("whoami --json: %d %q (want the server body)", code, stdout)
	}
	if code, _, stderr := runPf(t, env, "whoami", "extra"); code != 1 || !strings.Contains(stderr, "whoami: no arguments") {
		t.Fatalf("whoami with an argument: %d %q", code, stderr)
	}
}

func TestW286UsersSearch(t *testing.T) {
	rec, env := w286Fake(t)
	code, stdout, stderr := runPf(t, env, "users", "search", "Zhang S")
	if code != 0 || !strings.Contains(stdout, "usr_z") || !strings.Contains(stdout, "Zhang San") ||
		!strings.Contains(stdout, "showing 1 of 3 matches") {
		t.Fatalf("users search: %d %q %q", code, stdout, stderr)
	}
	if got := rec.last(); got.Method != "GET" || got.Path != "/api/v1/users/search?q=Zhang+S" {
		t.Fatalf("users search request = %s %s", got.Method, got.Path)
	}
	code, stdout, _ = runPf(t, env, "--json", "users", "search", "zhang")
	if code != 0 || strings.TrimSpace(stdout) != `{"items":[{"id":"usr_z","display_name":"Zhang San","user_type":"human"}],"total":3}` {
		t.Fatalf("users search --json: %d %q", code, stdout)
	}
	n := len(rec.all())
	for _, args := range [][]string{{"users", "search"}, {"users", "search", " "}, {"users", "search", "a", "b"}} {
		if code, _, stderr := runPf(t, env, args...); code != 1 || !strings.Contains(stderr, "users search: expected exactly one non-blank search text") {
			t.Fatalf("%v: %d %q", args, code, stderr)
		}
	}
	if len(rec.all()) != n {
		t.Fatal("a refused search reached aihub")
	}
}

// TestW286UsersCreateEmail: `pf users create --email` carries the email
// a human user needs (the server refuses a human without one, CORE-400);
// a machine user is created without the key.
func TestW286UsersCreateEmail(t *testing.T) {
	rec, env := w286Fake(t)
	code, stdout, stderr := runPf(t, env, "users", "create", "--display-name", "Li Si", "--email", "lisi@example.com")
	if code != 0 || stdout != "created user usr_n (human, writer)\n" {
		t.Fatalf("users create --email: %d %q %q", code, stdout, stderr)
	}
	if got := rec.last(); got.Method != "POST" || got.Path != "/api/v1/users" ||
		got.Body != `{"display_name":"Li Si","email":"lisi@example.com","user_type":"human","role":"writer"}` {
		t.Fatalf("users create --email = %s %s %s", got.Method, got.Path, got.Body)
	}
	if code, _, stderr := runPf(t, env, "users", "create", "--display-name", "bot", "--user-type", "machine"); code != 0 {
		t.Fatalf("machine users create: %d %s", code, stderr)
	}
	if got := rec.last(); strings.Contains(got.Body, "email") {
		t.Fatalf("a machine create carries no email key: %s", got.Body)
	}
}

func TestW286ProjectsCreateWithDescription(t *testing.T) {
	rec, env := w286Fake(t)
	if code, _, stderr := runPf(t, env, "projects", "create", "--name", "alpha", "--description", "the alpha line"); code != 0 {
		t.Fatalf("projects create: %d %s", code, stderr)
	}
	if got := rec.last(); got.Method != "POST" || got.Path != "/api/v1/projects" || got.Body != `{"name":"alpha","description":"the alpha line"}` {
		t.Fatalf("projects create = %s %s %s", got.Method, got.Path, got.Body)
	}
}

func TestW286MembersList(t *testing.T) {
	rec, env := w286Fake(t)
	code, stdout, stderr := runPf(t, env, "projects", "members", "list", "alpha")
	if code != 0 {
		t.Fatalf("members list: %d %s", code, stderr)
	}
	lines := strings.Split(strings.TrimSpace(stdout), "\n")
	if len(lines) != 4 || !strings.HasPrefix(lines[0], "USER ID") ||
		!strings.Contains(lines[2], "usr_b") || !strings.Contains(lines[2], "machine") || !strings.Contains(lines[2], "build-bot") ||
		!strings.Contains(lines[3], "maintainer") || !strings.Contains(lines[3], "Zhang San") {
		t.Fatalf("members list human output:\n%s", stdout)
	}
	if got := rec.last(); got.Method != "GET" || got.Path != "/api/v1/projects/alpha" {
		t.Fatalf("members list request = %s %s", got.Method, got.Path)
	}
	code, stdout, _ = runPf(t, env, "--json", "projects", "members", "list", "alpha")
	var l api.ListResponse[api.ProjectMember]
	if code != 0 || json.Unmarshal([]byte(stdout), &l) != nil {
		t.Fatalf("members list --json: %d %q", code, stdout)
	}
	want := []api.ProjectMember{
		{UserID: "usr_b", Role: "writer", DisplayName: "build-bot", UserType: "machine"},
		{UserID: "usr_z", Role: "maintainer", DisplayName: "Zhang San", UserType: "human"},
	}
	if !reflect.DeepEqual(l.Items, want) || l.Total != 2 || strings.Contains(stdout, `"name"`) {
		t.Fatalf("members list --json = %s, want the {items, total} envelope of the members", stdout)
	}
}

func TestW286MembersSetRole(t *testing.T) {
	rec, env := w286Fake(t)
	code, stdout, stderr := runPf(t, env, "projects", "members", "set-role", "alpha", "--user", "usr_b", "--role", "maintainer")
	if code != 0 || stdout != "member usr_b on alpha is now maintainer\n" {
		t.Fatalf("set-role: %d %q %q", code, stdout, stderr)
	}
	all := rec.all()
	if len(all) != 2 || all[0].Method != "GET" || all[1].Method != "PATCH" || all[1].Path != "/api/v1/projects/alpha" ||
		all[1].Body != `{"members":[{"user_id":"usr_b","role":"maintainer"}]}` {
		t.Fatalf("set-role requests = %+v", all)
	}
	// A non-member is refused after the read, before any write.
	n := len(rec.all())
	code, _, stderr = runPf(t, env, "projects", "members", "set-role", "alpha", "--user", "usr_nobody", "--role", "viewer")
	if code != 1 || !strings.Contains(stderr, "usr_nobody is not a member of alpha") {
		t.Fatalf("set-role on a non-member: %d %q", code, stderr)
	}
	for _, r := range rec.all()[n:] {
		if r.Method != "GET" {
			t.Fatalf("a refused set-role wrote: %s %s", r.Method, r.Path)
		}
	}
	// --role is required (no silent default) and must be a project role.
	for _, args := range [][]string{
		{"projects", "members", "set-role", "alpha", "--user", "usr_b"},
		{"projects", "members", "set-role", "alpha", "--user", "usr_b", "--role", "owner"},
	} {
		if code, _, stderr := runPf(t, env, args...); code != 1 || !strings.Contains(stderr, "projects members set-role:") {
			t.Fatalf("%v: %d %q", args, code, stderr)
		}
	}
}

func TestW286VerbsAreRefusedInsideAStep(t *testing.T) {
	rec, env := w286Fake(t)
	env["PF_WI_ID"], env["PF_DAEMON_ID"], env["PF_DAEMON_SOCKET"] = "wi_st", "m-test", "/nonexistent.sock"
	for _, args := range [][]string{
		{"whoami"},
		{"users", "search", "zhang"},
		{"projects", "create", "--name", "x"},
		{"projects", "members", "list", "alpha"},
		{"projects", "members", "set-role", "alpha", "--user", "usr_b", "--role", "viewer"},
	} {
		if code, _, stderr := runPf(t, env, args...); code != 1 || !strings.Contains(stderr, "DAEMON-403") {
			t.Fatalf("%v must be refused inside a step with DAEMON-403: exit %d %q", args, code, stderr)
		}
	}
	if n := len(rec.all()); n != 0 {
		t.Fatalf("a refused verb reached aihub (%d requests)", n)
	}
}
