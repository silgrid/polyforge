package test

import (
	"testing"
)

func TestReadableProjectsRespectRoleAndKeyScope(t *testing.T) {
	inst := newV1Install(t)
	w103Project(t, inst, "w105-other")
	foreign := w103ProjectID(t, inst, "w105-other")
	_, admin := w103UserKey(t, inst, "w105-gate-admin", "human", "admin", nil)
	memberID, member := w103UserKey(t, inst, "w105-gate-member", "human", "writer", nil)
	w103Member(t, inst, v1Project, memberID, "viewer")
	scopedID, scoped := w103UserKey(t, inst, "w105-gate-scoped", "human", "writer", &foreign)
	w103Member(t, inst, "w105-other", scopedID, "viewer")
	w103Member(t, inst, v1Project, scopedID, "viewer")
	_, nobody := w103UserKey(t, inst, "w105-gate-nobody", "human", "writer", nil)
	if got := readableProjects(t, inst, admin); !got[v1Project] || !got["w105-other"] {
		t.Fatalf("admin projects = %v, want both projects", got)
	}
	if got := readableProjects(t, inst, member); !got[v1Project] || got["w105-other"] {
		t.Fatalf("member projects = %v, want only %s", got, v1Project)
	}
	if got := readableProjects(t, inst, scoped); !got["w105-other"] || got[v1Project] {
		t.Fatalf("scoped projects = %v, want only w105-other", got)
	}
	if got := readableProjects(t, inst, nobody); len(got) != 0 {
		t.Fatalf("a key with no readable project lists %v", got)
	}
}
