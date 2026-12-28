package server

// End-to-end acceptance for the read-only project member face.
// The HTTP path and the {contacts:[{id,display_name}]} answer are the shape
// fixed by the plan; the spec only names the face. A pre-implementation tree
// answers 404 from the mux, so these are assertion-level reds, not build errors.

import (
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
)

type contactsAnswer struct {
	Contacts []map[string]any `json:"contacts"`
}

func readContacts(t *testing.T, e *srvEnv, key, project, query string) (int, []byte, contactsAnswer) {
	t.Helper()
	code, raw := e.do(t, "GET", "/api/v1/projects/"+project+"/members"+query, key, nil, nil)
	var answer contactsAnswer
	if code == http.StatusOK {
		if err := json.Unmarshal(raw, &answer); err != nil {
			t.Fatalf("contacts answer is not JSON: %s", raw)
		}
	}
	return code, raw, answer
}

// contactNames answers id → display_name; a row carrying anything else fails.
func contactNames(t *testing.T, a contactsAnswer) map[string]any {
	t.Helper()
	out := map[string]any{}
	for _, row := range a.Contacts {
		if len(row) != 2 {
			t.Fatalf("a contact row carries more than id + display_name: %#v", row)
		}
		out[row["id"].(string)] = row["display_name"]
	}
	return out
}

// TestAihubMemberContactsIncludeCaller: only the explicit
// include_caller=true keeps the caller's own row; the default and any
// other value still exclude it, and no machine member appears either way.
func TestAihubMemberContactsIncludeCaller(t *testing.T) {
	e := newSrvEnv(t)
	project, err := e.admin.GetProject("alpha")
	if err != nil {
		t.Fatalf("project: %v", err)
	}
	// Nobody but the caller in the project yet: an empty list, never null.
	if code, raw, _ := readContacts(t, e, e.key, project.ID, ""); code != http.StatusOK || !strings.Contains(string(raw), `"contacts":[]`) {
		t.Fatalf("empty project read: %d %s", code, raw)
	}
	member, err := e.admin.CreateUser("Member Mia", "mia@example.com", "writer", "human")
	if err != nil {
		t.Fatalf("member: %v", err)
	}
	mate, err := e.admin.CreateUser("Mate Mo", "mo@example.com", "writer", "human")
	if err != nil {
		t.Fatalf("mate: %v", err)
	}
	machine, err := e.admin.CreateUser("Machine Max", "", "writer", "machine")
	if err != nil {
		t.Fatalf("machine: %v", err)
	}
	for _, user := range []string{member.ID, mate.ID, machine.ID} {
		if err := e.admin.AddMember(project.ID, user, "writer"); err != nil {
			t.Fatalf("add member %s: %v", user, err)
		}
	}
	memberKey, err := e.admin.CreateAPIKey(member.ID, "member", "")
	if err != nil {
		t.Fatalf("member key: %v", err)
	}
	for _, tc := range []struct {
		query      string
		wantCaller bool
	}{
		{"", false},
		{"?include_caller=false", false},
		{"?include_caller=1", false},
		{"?include_caller=true", true},
	} {
		code, raw, answer := readContacts(t, e, memberKey.Plain, project.ID, tc.query)
		if code != http.StatusOK {
			t.Fatalf("%q read: %d %s", tc.query, code, raw)
		}
		want := map[string]any{e.adminID: "root", mate.ID: "Mate Mo"}
		if tc.wantCaller {
			want[member.ID] = "Member Mia"
		}
		if got := contactNames(t, answer); !reflect.DeepEqual(got, want) {
			t.Fatalf("%q = %v, want %v", tc.query, got, want)
		}
	}
	// A global admin who is no member reads every human member, by project
	// name too, and a blank display name stays blank (never the id).
	admin, err := e.admin.CreateUser("Admin Ada", "ada@example.com", "admin", "human")
	if err != nil {
		t.Fatalf("admin: %v", err)
	}
	adminKey, err := e.admin.CreateAPIKey(admin.ID, "admin", "")
	if err != nil {
		t.Fatalf("admin key: %v", err)
	}
	if _, err := e.db.Exec(`UPDATE users SET display_name='' WHERE id=?1`, mate.ID); err != nil {
		t.Fatal(err)
	}
	code, raw, answer := readContacts(t, e, adminKey.Plain, "alpha", "")
	if want := map[string]any{e.adminID: "root", member.ID: "Member Mia", mate.ID: ""}; code != http.StatusOK || !reflect.DeepEqual(contactNames(t, answer), want) {
		t.Fatalf("admin read by name: %d %s, want %v", code, raw, want)
	}
	if code, raw, _ := readContacts(t, e, e.key, "nope", ""); code != http.StatusNotFound {
		t.Fatalf("unknown project: %d %s", code, raw)
	}
}

func TestAihubMemberContactsRefusals(t *testing.T) {
	e := newSrvEnv(t)
	project, err := e.admin.GetProject("alpha")
	if err != nil {
		t.Fatalf("project: %v", err)
	}
	member, err := e.admin.CreateUser("Member Mia", "mia@example.com", "writer", "human")
	if err != nil {
		t.Fatalf("member: %v", err)
	}
	if err := e.admin.AddMember(project.ID, member.ID, "writer"); err != nil {
		t.Fatalf("add member: %v", err)
	}
	outsider, err := e.admin.CreateUser("Outsider Ola", "ola@example.com", "writer", "human")
	if err != nil {
		t.Fatalf("outsider: %v", err)
	}
	outsiderKey, err := e.admin.CreateAPIKey(outsider.ID, "outsider", "")
	if err != nil {
		t.Fatalf("outsider key: %v", err)
	}
	if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, e.adminID); err != nil {
		t.Fatalf("beta: %v", err)
	}
	scopedKey, err := e.admin.CreateAPIKey(e.adminID, "scoped", "beta")
	if err != nil {
		t.Fatalf("scoped key: %v", err)
	}

	// Neither member nor admin: the existing concealed 404, with no member
	// id, name or count in the refusal.
	code, raw, _ := readContacts(t, e, outsiderKey.Plain, project.ID, "")
	if code != http.StatusNotFound {
		t.Fatalf("non-member read: %d %s", code, raw)
	}
	for _, leak := range []string{member.ID, "Member Mia", "contacts", "count"} {
		if strings.Contains(string(raw), leak) {
			t.Fatalf("the non-member refusal leaks %q: %s", leak, raw)
		}
	}

	// An admin key scoped to another project is refused by the existing
	// project-scope rule and learns nothing about alpha's members.
	code, raw, _ = readContacts(t, e, scopedKey.Plain, project.ID, "")
	if code != http.StatusForbidden {
		t.Fatalf("scoped read: %d %s", code, raw)
	}
	for _, leak := range []string{member.ID, "Member Mia", "contacts"} {
		if strings.Contains(string(raw), leak) {
			t.Fatalf("the scoped refusal leaks %q: %s", leak, raw)
		}
	}
}
