package core

// w290_projects_list_test.go — polyforge#290: ListProjects narrows to the
// readable-project set the server hands it (nil = every project, a set =
// exactly those ids, an empty set = nothing); the deactivated filter
// applies inside the set and the total counts the whole set, deactivated
// projects included.

import (
	"reflect"
	"sort"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func w290Names(items []api.Project) []string {
	out := make([]string, 0, len(items))
	for _, p := range items {
		out = append(out, p.Name)
	}
	sort.Strings(out)
	return out
}

func TestW290ListProjectsReadableSet(t *testing.T) {
	env := newEnv(t) // alpha
	beta, err := env.Admin.CreateProject(CreateProjectRequest{Name: "beta"}, "")
	if err != nil {
		t.Fatal(err)
	}
	gamma, err := env.Admin.CreateProject(CreateProjectRequest{Name: "gamma", Description: "the parked one"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if err := env.Admin.AddMember(env.Project, env.UserIDB, "writer"); err != nil {
		t.Fatal(err)
	}
	if err := env.Admin.AddMember(gamma.ID, env.UserIDB, "maintainer"); err != nil {
		t.Fatal(err)
	}
	if _, err := env.Admin.DeactivateProject("gamma"); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name      string
		include   bool
		readable  []string
		wantNames []string
		wantTotal int
	}{
		{"every project, default view", false, nil, []string{"alpha", "beta"}, 3},
		{"every project, deactivated included", true, nil, []string{"alpha", "beta", "gamma"}, 3},
		{"member set, default view", false, []string{env.Project, gamma.ID}, []string{"alpha"}, 2},
		{"member set, deactivated included", true, []string{env.Project, gamma.ID}, []string{"alpha", "gamma"}, 2},
		{"one-project set", false, []string{beta.ID}, []string{"beta"}, 1},
		{"empty set", true, []string{}, []string{}, 0},
	} {
		got, total, err := env.Admin.ListProjects(tc.include, tc.readable)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if names := w290Names(got); !reflect.DeepEqual(names, tc.wantNames) || total != tc.wantTotal {
			t.Fatalf("%s: names %v total %d, want %v total %d", tc.name, names, total, tc.wantNames, tc.wantTotal)
		}
		if got == nil {
			t.Fatalf("%s: a nil page (the JSON items must be [], never null)", tc.name)
		}
	}

	// Each row is the whole project: description, status and the
	// membership rows with their roles.
	got, _, err := env.Admin.ListProjects(true, []string{gamma.ID})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 {
		t.Fatalf("gamma page: %+v", got)
	}
	g := got[0]
	if g.Description != "the parked one" || g.Status != api.ProjectStatusDeactivated ||
		!reflect.DeepEqual(g.Members, []api.ProjectMember{{UserID: env.UserIDB, Role: "maintainer", DisplayName: "second", UserType: "human"}}) {
		t.Fatalf("gamma row = %+v, want its description, deactivated status and the maintainer row", g)
	}
}
