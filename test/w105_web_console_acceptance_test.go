package test

import (
	"net/http"
	"testing"
)

func TestRemovedConsolePathsMatchUnknownPath(t *testing.T) {
	inst := newV1Install(t)
	auth := w103Basic("anyone", inst.adminKey)
	refCode, _, refBody := w103Req(t, inst, "GET", "/w105-unrelated-unknown-path", auth, "")
	if refCode != http.StatusNotFound {
		t.Fatalf("unrelated unknown path = %d, want 404: %.300s", refCode, refBody)
	}
	for _, p := range []string{"/web", "/web/", "/web/api/context", "/web/api/memories", "/view/", "/view/e2e", "/view/e2e/mem_w105"} {
		code, h, body := w103Req(t, inst, "GET", p, auth, "")
		if code == http.StatusMovedPermanently || code == http.StatusPermanentRedirect ||
			code == http.StatusFound || code == http.StatusTemporaryRedirect {
			t.Fatalf("GET %s = %d %q: the old prefix must not redirect", p, code, h.Get("Location"))
		}
		if code != refCode || body != refBody {
			t.Fatalf("GET %s = %d %.200q; unrelated unknown path = %d %.200q: the old prefix must answer identically",
				p, code, body, refCode, refBody)
		}
		hcode, hh, hbody := w103Req(t, inst, "HEAD", p, auth, "")
		if hcode != refCode || hbody != "" || hh.Get("Content-Security-Policy") != h.Get("Content-Security-Policy") {
			t.Fatalf("HEAD %s = %d body %q: must match GET status/headers with no body", p, hcode, hbody)
		}
	}
}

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
