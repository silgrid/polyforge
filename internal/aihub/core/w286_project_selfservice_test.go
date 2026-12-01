package core

// w286_project_selfservice_test.go — polyforge#286, project management
// phase one, the core half: a project's creator becomes its maintainer
// in the creating transaction; every membership row carries the user's
// display name and type; a patch that would leave a project without a
// maintainer is CORE-409 LAST_MAINTAINER and writes nothing; the user
// search answers human users only, by display-name substring, as
// id + name + type; Me answers the caller's own row.

import (
	"fmt"
	"reflect"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func TestW286CreatorBecomesMaintainer(t *testing.T) {
	env := newEnv(t)
	p, err := env.Admin.CreateProject(CreateProjectRequest{Name: "mine", Description: "d"}, env.UserIDB)
	if err != nil {
		t.Fatal(err)
	}
	want := []api.ProjectMember{{UserID: env.UserIDB, Role: "maintainer", DisplayName: "second", UserType: "human"}}
	if !reflect.DeepEqual(p.Members, want) || p.Description != "d" {
		t.Fatalf("created project = %+v, want the creator as its one maintainer", p)
	}
	// A name conflict writes neither the project nor a member row.
	if _, err := env.Admin.CreateProject(CreateProjectRequest{Name: "mine"}, env.UserID); !IsCode(err, api.ErrCoreConflict) {
		t.Fatalf("duplicate name: %v, want CORE-409", err)
	}
	var n int
	if err := env.DB.QueryRow(`SELECT COUNT(*) FROM project_members WHERE project_id=?1`, p.ID).Scan(&n); err != nil || n != 1 {
		t.Fatalf("member rows after the refused duplicate = %d (%v), want 1", n, err)
	}
	// A creator id that names no user fails the whole create (one
	// transaction): no project row is left behind.
	if _, err := env.Admin.CreateProject(CreateProjectRequest{Name: "orphan"}, "usr_nosuch"); err == nil {
		t.Fatal("create with an unknown creator succeeded")
	}
	if _, err := env.Admin.GetProject("orphan"); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("the failed create left project orphan behind: %v", err)
	}
}

func TestW286MembersCarryDisplayNameAndType(t *testing.T) {
	env := newEnv(t)
	bot, err := env.Admin.CreateUser("build-bot", "", "writer", "machine")
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range []struct{ id, role string }{{env.UserIDB, "writer"}, {bot.ID, "viewer"}, {env.UserID, "maintainer"}} {
		if err := env.Admin.AddMember(env.Project, m.id, m.role); err != nil {
			t.Fatal(err)
		}
	}
	p, err := env.Admin.GetProject("alpha")
	if err != nil {
		t.Fatal(err)
	}
	// ordered by display name: build-bot, root, second
	want := []api.ProjectMember{
		{UserID: bot.ID, Role: "viewer", DisplayName: "build-bot", UserType: "machine"},
		{UserID: env.UserID, Role: "maintainer", DisplayName: "root", UserType: "human"},
		{UserID: env.UserIDB, Role: "writer", DisplayName: "second", UserType: "human"},
	}
	if !reflect.DeepEqual(p.Members, want) {
		t.Fatalf("members = %+v, want %+v", p.Members, want)
	}
}

func TestW286LastMaintainerGuard(t *testing.T) {
	env := newEnv(t)
	third, err := env.Admin.CreateUser("third", "third@example.com", "writer", "human")
	if err != nil {
		t.Fatal(err)
	}
	p, err := env.Admin.CreateProject(CreateProjectRequest{Name: "guarded"}, env.UserIDB)
	if err != nil {
		t.Fatal(err)
	}
	members := func(ms ...api.ProjectMember) *[]api.ProjectMember { return &ms }
	removes := func(ids ...string) *[]string { return &ids }
	roles := func() map[string]string {
		t.Helper()
		got, err := env.Admin.GetProject(p.ID)
		if err != nil {
			t.Fatal(err)
		}
		out := map[string]string{}
		for _, m := range got.Members {
			out[m.UserID] = m.Role
		}
		return out
	}
	refused := func(label string, req ProjectPatchRequest) {
		t.Helper()
		before := roles()
		_, err := env.Admin.PatchProject("guarded", req)
		if !IsCode(err, api.ErrCoreConflict) {
			t.Fatalf("%s: %v, want CORE-409", label, err)
		}
		if reason, _ := w30Reason(t, err); reason != "LAST_MAINTAINER" {
			t.Fatalf("%s: reason %q, want LAST_MAINTAINER", label, reason)
		}
		if after := roles(); !reflect.DeepEqual(after, before) {
			t.Fatalf("%s wrote: %v -> %v", label, before, after)
		}
	}
	refused("remove the last maintainer", ProjectPatchRequest{RemoveMembers: removes(env.UserIDB)})
	refused("demote the last maintainer", ProjectPatchRequest{Members: members(api.ProjectMember{UserID: env.UserIDB, Role: "writer"})})
	refused("demote it while adding a writer", ProjectPatchRequest{Members: members(
		api.ProjectMember{UserID: third.ID, Role: "writer"}, api.ProjectMember{UserID: env.UserIDB, Role: "viewer"})})

	// Handing the role over in one request passes: the project still has
	// a maintainer afterwards.
	if _, err := env.Admin.PatchProject("guarded", ProjectPatchRequest{
		Members: members(api.ProjectMember{UserID: third.ID, Role: "maintainer"}), RemoveMembers: removes(env.UserIDB)}); err != nil {
		t.Fatalf("hand-over: %v", err)
	}
	if got := roles(); !reflect.DeepEqual(got, map[string]string{third.ID: "maintainer"}) {
		t.Fatalf("after the hand-over: %v", got)
	}
	// With two maintainers either one may be demoted or removed.
	if _, err := env.Admin.PatchProject("guarded", ProjectPatchRequest{Members: members(api.ProjectMember{UserID: env.UserIDB, Role: "maintainer"})}); err != nil {
		t.Fatal(err)
	}
	if _, err := env.Admin.PatchProject("guarded", ProjectPatchRequest{Members: members(api.ProjectMember{UserID: third.ID, Role: "writer"})}); err != nil {
		t.Fatalf("demote one of two maintainers: %v", err)
	}
	refused("remove the last maintainer again", ProjectPatchRequest{RemoveMembers: removes(env.UserIDB)})

	// A project that never had a maintainer (created before #286) is not
	// held to it: its writers come and go.
	if err := env.Admin.AddMember(env.Project, env.UserIDB, "writer"); err != nil {
		t.Fatal(err)
	}
	if _, err := env.Admin.PatchProject("alpha", ProjectPatchRequest{RemoveMembers: removes(env.UserIDB)}); err != nil {
		t.Fatalf("maintainer-less project: %v", err)
	}
}

func TestW286SearchUsers(t *testing.T) {
	env := newEnv(t) // root (human), second (human)
	for _, n := range []string{"Zhang San", "zhang si", "张三"} {
		if _, err := env.Admin.CreateUser(n, n+"@example.com", "writer", "human"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := env.Admin.CreateUser("zhang-bot", "", "writer", "machine"); err != nil {
		t.Fatal(err)
	}
	names := func(q string) ([]string, int) {
		t.Helper()
		got, total, err := env.Admin.SearchUsers(q)
		if err != nil {
			t.Fatalf("search %q: %v", q, err)
		}
		out := []string{}
		for _, u := range got {
			if u.UserType != "human" || u.ID == "" {
				t.Fatalf("search %q row %+v: want a human user with its id", q, u)
			}
			out = append(out, u.DisplayName)
		}
		return out, total
	}
	for _, tc := range []struct {
		q    string
		want []string
	}{
		{"ZHANG", []string{"Zhang San", "zhang si"}}, // ASCII case-insensitive, machine left out
		{" san ", []string{"Zhang San"}},             // trimmed
		{"张", []string{"张三"}},
		{"nobody", []string{}},
	} {
		if got, total := names(tc.q); !reflect.DeepEqual(got, tc.want) || total != len(tc.want) {
			t.Fatalf("search %q = %v (total %d), want %v", tc.q, got, total, tc.want)
		}
	}
	if _, _, err := env.Admin.SearchUsers("  "); !IsCode(err, api.ErrCoreBadInput) {
		t.Fatalf("blank search: %v, want CORE-400", err)
	}
	// One page of searchUsersCap rows; total counts every match.
	for i := 0; i < searchUsersCap+3; i++ {
		if _, err := env.Admin.CreateUser(fmt.Sprintf("bulk-%02d", i), fmt.Sprintf("b%d@example.com", i), "writer", "human"); err != nil {
			t.Fatal(err)
		}
	}
	if got, total := names("bulk-"); len(got) != searchUsersCap || total != searchUsersCap+3 || got[0] != "bulk-00" {
		t.Fatalf("capped search: %d rows (first %q), total %d", len(got), got[0], total)
	}
}

func TestW286Me(t *testing.T) {
	env := newEnv(t)
	me, err := env.Admin.Me(env.UserID)
	if err != nil {
		t.Fatal(err)
	}
	if want := (api.Me{ID: env.UserID, DisplayName: "root", UserType: "human", Role: "admin"}); *me != want {
		t.Fatalf("me = %+v, want %+v", *me, want)
	}
	if _, err := env.Admin.Me("usr_nosuch"); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("unknown user: %v, want CORE-404", err)
	}
}
