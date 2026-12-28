package core

import (
	"testing"
)

func mustProject(t *testing.T, env *testEnv, name string) string {
	t.Helper()
	p, err := env.Admin.CreateProject(CreateProjectRequest{Name: name}, env.UserID)
	if err != nil {
		t.Fatalf("create project %s: %v", name, err)
	}
	return p.ID
}

func TestCreateSeqPerProject(t *testing.T) {
	env := newEnv(t)
	beta := mustProject(t, env, "beta")

	a1, _, err := env.WIs.CreateIdempotent(CreateRequest{Project: "alpha", Goal: "alpha one", Reporter: env.UserID})
	if err != nil {
		t.Fatal(err)
	}
	b1, _, err := env.WIs.CreateIdempotent(CreateRequest{Project: beta, Goal: "beta one", Reporter: env.UserID})
	if err != nil {
		t.Fatal(err)
	}
	if a1.Seq != 1 || b1.Seq != 1 {
		t.Fatalf("first seqs = alpha %d, beta %d; both must be 1 (per-project numbering)", a1.Seq, b1.Seq)
	}
	if a1.Slug != "alpha#1" || b1.Slug != "beta#1" {
		t.Fatalf("slugs drifted: %q %q", a1.Slug, b1.Slug)
	}
	a2, _, err := env.WIs.CreateIdempotent(CreateRequest{Project: "alpha", Goal: "alpha two", Reporter: env.UserID})
	if err != nil {
		t.Fatal(err)
	}
	b2, _, err := env.WIs.CreateIdempotent(CreateRequest{Project: beta, Goal: "beta two", Reporter: env.UserID})
	if err != nil {
		t.Fatal(err)
	}
	if a2.Seq != 2 || b2.Seq != 2 {
		t.Fatalf("second seqs = alpha %d, beta %d; both must be 2", a2.Seq, b2.Seq)
	}

	gotA, err := env.WIs.Get("alpha#1", GetOptions{})
	if err != nil || gotA.ID != a1.ID {
		t.Fatalf("alpha#1 resolved to %v (%v)", gotA, err)
	}
	gotB, err := env.WIs.Get("beta#1", GetOptions{})
	if err != nil || gotB.ID != b1.ID {
		t.Fatalf("beta#1 resolved to %v (%v)", gotB, err)
	}
	gotB2, err := env.WIs.Get("beta#2", GetOptions{})
	if err != nil || gotB2.ID != b2.ID {
		t.Fatalf("beta#2 resolved to %v (%v)", gotB2, err)
	}
}
