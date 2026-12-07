package server

// runsummaries_list_test.go: GET /api/v1/run-summaries reads one lane's
// summaries newest first across the projects the caller reads (or one of
// them), within a window of session ends, a page at a time; every row
// carries its work item's slug and project and the summary as stored.

import (
	"encoding/json"
	"net/http"
	"net/url"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
)

type rsListAnswer struct {
	Items []struct {
		ID         string          `json:"id"`
		WorkItemID string          `json:"work_item_id"`
		Slug       string          `json:"slug"`
		Project    string          `json:"project"`
		CapsuleID  string          `json:"capsule_id"`
		WrittenAt  string          `json:"written_at"`
		Summary    json.RawMessage `json:"summary"`
	} `json:"items"`
	NextCursor string `json:"next_cursor"`
}

func seedRunSummary(t *testing.T, e *srvEnv, id, wi, projectID, lane, ended string) {
	t.Helper()
	doc, _ := json.Marshal(map[string]any{"schema": "pf-run-summary/1", "work_item": map[string]any{"id": wi}, "lane": map[string]any{"name": lane},
		"capsule": map[string]any{"id": "cap_" + id, "session_ended_at": ended}})
	if _, err := e.db.Exec(`INSERT INTO run_summaries(id, work_item_id, project_id, capsule_id, session_fingerprint, outcome, lane_name,
		lane_source, lane_version, lane_hash, session_ended_at, written_at, machine_id, summary, created_at, updated_at)
		VALUES (?1,?2,?3,?4,'fp_'||?1,'done',?5,'builtin',NULL,'',?6,?6,'m_x',?7,?6,?6)`, id, wi, projectID, "cap_"+id, lane, ended, string(doc)); err != nil {
		t.Fatalf("seed %s: %v", id, err)
	}
}

func listRunSummaries(t *testing.T, e *srvEnv, key string, q url.Values) (int, rsListAnswer, []byte) {
	t.Helper()
	var out rsListAnswer
	code, raw := e.do(t, "GET", "/api/v1/run-summaries?"+q.Encode(), key, nil, nil)
	if code == http.StatusOK {
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("answer: %v %s", err, raw)
		}
	}
	return code, out, raw
}

func rsIDs(a rsListAnswer) []string {
	out := []string{}
	for _, it := range a.Items {
		out = append(out, it.ID)
	}
	return out
}

func TestRunSummariesListOneLaneNewestFirstAcrossReadableProjects(t *testing.T) {
	e := newSrvEnv(t)
	beta, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, e.adminID)
	if err != nil {
		t.Fatal(err)
	}
	alpha := e.adminProjectID(t, "alpha")
	wi1 := createExecWIOverHTTP(t, e, "one")
	wi2 := createExecWIOverHTTP(t, e, "two")
	var wi3 struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key, map[string]any{"project": "beta", "goal": "three", "bundle_name": "demo-bundle"}, &wi3); code != 201 {
		t.Fatalf("create in beta: %d %s", code, raw)
	}
	seedRunSummary(t, e, "rsm_a", wi1, alpha, "develop", "2026-12-07T10:00:00Z")
	seedRunSummary(t, e, "rsm_b", wi2, alpha, "develop", "2026-12-07T11:00:00Z")
	seedRunSummary(t, e, "rsm_c", wi3.ID, beta.ID, "develop", "2026-12-07T12:00:00Z")
	seedRunSummary(t, e, "rsm_d", wi1, alpha, "micro", "2026-12-07T13:00:00Z")

	code, all, raw := listRunSummaries(t, e, e.key, url.Values{"lane": {"develop"}})
	if code != http.StatusOK {
		t.Fatalf("list: %d %s", code, raw)
	}
	if got := rsIDs(all); len(got) != 3 || got[0] != "rsm_c" || got[1] != "rsm_b" || got[2] != "rsm_a" || all.NextCursor != "" {
		t.Fatalf("one lane, newest first, every project: %v next %q", got, all.NextCursor)
	}
	if all.Items[0].Slug != "beta#1" || all.Items[0].Project != "beta" || all.Items[2].Slug != "alpha#1" || all.Items[2].CapsuleID != "cap_rsm_a" {
		t.Fatalf("rows carry slug, project and capsule: %+v", all.Items)
	}
	var doc map[string]any
	if err := json.Unmarshal(all.Items[1].Summary, &doc); err != nil || doc["schema"] != "pf-run-summary/1" {
		t.Fatalf("the summary as stored: %s", all.Items[1].Summary)
	}

	if _, one, _ := listRunSummaries(t, e, e.key, url.Values{"lane": {"develop"}, "project": {"alpha"}}); len(one.Items) != 2 {
		t.Fatalf("one project: %v", rsIDs(one))
	}
	if _, window, _ := listRunSummaries(t, e, e.key, url.Values{"lane": {"develop"}, "since": {"2026-12-07T10:30:00Z"}, "until": {"2026-12-07T11:30:00Z"}}); len(window.Items) != 1 || window.Items[0].ID != "rsm_b" {
		t.Fatalf("the window of session ends: %v", rsIDs(window))
	}
	_, first, _ := listRunSummaries(t, e, e.key, url.Values{"lane": {"develop"}, "limit": {"2"}})
	if got := rsIDs(first); len(got) != 2 || first.NextCursor == "" {
		t.Fatalf("a page of two: %v next %q", got, first.NextCursor)
	}
	_, second, _ := listRunSummaries(t, e, e.key, url.Values{"lane": {"develop"}, "limit": {"2"}, "after": {first.NextCursor}})
	if got := rsIDs(second); len(got) != 1 || got[0] != "rsm_a" || second.NextCursor != "" {
		t.Fatalf("the next page: %v next %q", got, second.NextCursor)
	}

	// A member of alpha only reads alpha's rows, and beta is unknown to it.
	viewer, err := e.admin.CreateUser("Vera", "vera@example.com", "writer", "human")
	if err != nil {
		t.Fatal(err)
	}
	if err := e.admin.AddMember(alpha, viewer.ID, "viewer"); err != nil {
		t.Fatal(err)
	}
	key, err := e.admin.CreateAPIKey(viewer.ID, "vera", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, mine, _ := listRunSummaries(t, e, key.Plain, url.Values{"lane": {"develop"}}); len(mine.Items) != 2 || mine.Items[0].Project != "alpha" {
		t.Fatalf("a member reads its projects only: %v", rsIDs(mine))
	}
	if code, _, raw := listRunSummaries(t, e, key.Plain, url.Values{"lane": {"develop"}, "project": {"beta"}}); code != http.StatusNotFound {
		t.Fatalf("a project it cannot read: %d %s", code, raw)
	}

	for name, q := range map[string]url.Values{
		"no lane":      {},
		"a bad lane":   {"lane": {"Not A Lane"}},
		"a bad since":  {"lane": {"develop"}, "since": {"yesterday"}},
		"a bad cursor": {"lane": {"develop"}, "after": {"!!"}},
		"a zero limit": {"lane": {"develop"}, "limit": {"0"}},
		"a text limit": {"lane": {"develop"}, "limit": {"many"}},
	} {
		if code, _, raw := listRunSummaries(t, e, e.key, q); code != http.StatusBadRequest {
			t.Errorf("%s: %d %s, want 400", name, code, raw)
		}
	}
	if code, _, _ := listRunSummaries(t, e, "", url.Values{"lane": {"develop"}}); code != http.StatusUnauthorized {
		t.Errorf("without a key: %d, want 401", code)
	}
}
