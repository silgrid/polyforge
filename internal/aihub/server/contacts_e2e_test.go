package server

import (
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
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

func TestAihubMemberContactsIncludeCaller(t *testing.T) {
	e := newSrvEnv(t)
	project, err := e.admin.GetProject("alpha")
	if err != nil {
		t.Fatalf("project: %v", err)
	}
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
	code, raw, answer := readContacts(t, e, memberKey.Plain, "alpha", "")
	if want := map[string]any{e.adminID: "root", mate.ID: ""}; code != http.StatusOK || !reflect.DeepEqual(contactNames(t, answer), want) {
		t.Fatalf("member read by name: %d %s, want %v", code, raw, want)
	}
	if code, raw, _ := readContacts(t, e, adminKey.Plain, "alpha", ""); code != http.StatusOK || !strings.Contains(string(raw), `"contacts":[]`) {
		t.Fatalf("an admin outside the project: %d %s, want no contacts", code, raw)
	}
	if code, raw, _ := readContacts(t, e, e.key, "nope", ""); code != http.StatusNotFound {
		t.Fatalf("unknown project: %d %s", code, raw)
	}
}

func (h mailHost) contacts(t *testing.T, project, query string) map[string]any {
	t.Helper()
	code, raw, answer := readContacts(t, h.e, h.key, project, query)
	if code != http.StatusOK {
		t.Fatalf("contacts of %s: %d %s", project, code, raw)
	}
	return contactNames(t, answer)
}

func TestContactsAreWhomALetterReaches(t *testing.T) {
	t.Run("an admin outside the project", func(t *testing.T) {
		e, _, bob := mailPeople(t)
		carol, _ := memberUser(t, e, "carol", "writer")
		machine, err := e.admin.CreateUser("machine", "", "writer", "machine")
		if err != nil {
			t.Fatal(err)
		}
		ada, err := e.admin.CreateUser("ada", "ada@example.com", "admin", "human")
		if err != nil {
			t.Fatal(err)
		}
		key, err := e.admin.CreateAPIKey(ada.ID, "ada", "")
		if err != nil {
			t.Fatal(err)
		}
		admin := newMailHost(t, e, ada.ID, key.Plain, "m-ada")
		admin.reports(t, "s-ada")
		reaches := func(when string, want map[string]any) {
			t.Helper()
			if got := admin.contacts(t, "alpha", ""); !reflect.DeepEqual(got, want) {
				t.Fatalf("%s the contacts are %v, want %v", when, got, want)
			}
			for _, person := range []string{bob.user, carol} {
				if _, listed := want[person]; listed {
					admin.writes(t, "agent:s-ada", person, when)
				} else {
					admin.refused(t, api.ErrAuthForbidden, "POST", letterPath, letterTo("agent:s-ada", person, when))
				}
			}
		}
		reaches("with no shared project", map[string]any{})
		if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, ada.ID); err != nil {
			t.Fatal(err)
		}
		for _, m := range [][2]string{{"beta", bob.user}, {"beta", machine.ID}, {"alpha", machine.ID}} {
			if err := e.admin.AddMember(e.adminProjectID(t, m[0]), m[1], "writer"); err != nil {
				t.Fatal(err)
			}
		}
		reaches("with bob in beta", map[string]any{bob.user: "bob"})
		if _, err := e.admin.DeactivateProject("alpha"); err != nil {
			t.Fatal(err)
		}
		reaches("with alpha deactivated and beta active", map[string]any{bob.user: "bob"})
	})
	t.Run("a member who asks for their own row", func(t *testing.T) {
		e, alice, bob := mailPeople(t)
		if got, want := alice.contacts(t, "alpha", "?include_caller=true"), (map[string]any{e.adminID: "root", alice.user: "alice", bob.user: "bob"}); !reflect.DeepEqual(got, want) {
			t.Fatalf("contacts = %v, want %v", got, want)
		}
		if _, err := e.admin.DeactivateProject("alpha"); err != nil {
			t.Fatal(err)
		}
		if got, want := alice.contacts(t, "alpha", "?include_caller=true"), (map[string]any{alice.user: "alice"}); !reflect.DeepEqual(got, want) {
			t.Fatalf("contacts of the deactivated project = %v, want %v", got, want)
		}
	})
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

	code, raw, _ := readContacts(t, e, outsiderKey.Plain, project.ID, "")
	if code != http.StatusNotFound {
		t.Fatalf("non-member read: %d %s", code, raw)
	}
	for _, leak := range []string{member.ID, "Member Mia", "contacts", "count"} {
		if strings.Contains(string(raw), leak) {
			t.Fatalf("the non-member refusal leaks %q: %s", leak, raw)
		}
	}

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
