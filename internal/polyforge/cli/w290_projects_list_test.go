package cli

// w290_projects_list_test.go — polyforge#290's CLI face: `pf projects
// list` sends the one GET /api/v1/projects whatever the caller's role
// (the server decides the readable set, the CLI never gates on admin),
// `pf --json projects list` prints the server's list body unchanged — the
// shape the workstation parses — and a non-admin's refusal-free answer
// renders as the ordinary table. The in-step refusal stays as it was
// (stepctx_test.go, TestStepRefusesOtherAihubVerbs).

import (
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestW290ProjectsListMemberAnswer(t *testing.T) {
	const memberList = `{"items":[{"id":"prj_a","name":"alpha","description":"the alpha line","status":"active","repos":[],"members":[{"user_id":"usr_m","role":"writer"}],"created_at":"2026-11-30T00:00:00Z","updated_at":"2026-11-30T00:00:00Z"}],"total":2}`
	for _, tc := range []struct {
		name     string
		args     []string
		wantPath string
		check    func(t *testing.T, stdout string)
	}{
		{"--json passes the body through", []string{"--json", "projects", "list"}, "/api/v1/projects",
			func(t *testing.T, so string) {
				if strings.TrimSpace(so) != memberList {
					t.Fatalf("--json stdout = %q, want the server body unchanged %q", so, memberList)
				}
			}},
		{"--json with --show-deactivated", []string{"--json", "projects", "list", "--show-deactivated"}, "/api/v1/projects?include_deactivated=1",
			func(t *testing.T, so string) {
				if strings.TrimSpace(so) != memberList {
					t.Fatalf("--json stdout = %q, want the server body unchanged", so)
				}
			}},
		{"table", []string{"projects", "list"}, "/api/v1/projects",
			func(t *testing.T, so string) {
				if !strings.Contains(so, "prj_a") || !strings.Contains(so, "alpha") {
					t.Fatalf("table stdout = %q, want the member's project row", so)
				}
			}},
	} {
		var rec reqRecorder
		srv := newFakeAihub(t, &rec, func(w http.ResponseWriter, r *http.Request) {
			io.WriteString(w, memberList)
		})
		env := map[string]string{"PF_SERVER": srv.URL, "PF_API_KEY": "member-key"}
		code, so, se := runProjects(t, env, tc.args...)
		if code != 0 {
			t.Fatalf("%s: exit %d (stderr %q)", tc.name, code, se)
		}
		reqs := rec.all()
		if len(reqs) != 1 || reqs[0].Method != "GET" || reqs[0].Path != tc.wantPath {
			t.Fatalf("%s: requests %v, want exactly one GET %s", tc.name, reqs, tc.wantPath)
		}
		tc.check(t, so)
	}
}

// TestW290ProjectsListUnauthorized: the server's AUTH-401 renders
// through the shared envelope as a client-class failure (exit 1).
func TestW290ProjectsListUnauthorized(t *testing.T) {
	var rec reqRecorder
	srv := newFakeAihub(t, &rec, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		io.WriteString(w, `{"code":"AUTH-401","detail":"missing api key"}`)
	})
	env := map[string]string{"PF_SERVER": srv.URL, "PF_API_KEY": "k"}
	code, _, se := runProjects(t, env, "--json", "projects", "list")
	if code != 1 || !strings.Contains(se, "AUTH-401") {
		t.Fatalf("unauthorized list: exit %d stderr %q, want exit 1 naming AUTH-401", code, se)
	}
}
