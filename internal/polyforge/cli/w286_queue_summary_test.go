package cli

// w286_queue_summary_test.go (polyforge#286): `pf queue --summary` reads
// aihub's summary list (GET /api/v1/work-items/summary) — with --project
// its --json is the server body raw, without it the merged document's
// items are summary rows with pf queue's marks, read off content_facts
// (never a content key); the human table is the plain queue's, marks
// included. An AIHub that predates the route answers CORE-404 and the verb
// fails naming the cause, without reading the full list; --summary with
// --ready is refused before any request.

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
)

const (
	w286NoFacts = `{"id":"wi_bare","slug":"alpha#1","seq":1,"project":"alpha","goal":"bare develop ticket","status":"queued","priority":"normal","parent_id":null,"bundle_name":"develop","created_at":"t","updated_at":"2026-12-01T00:00:00Z","closed_at":null,"content_facts":{"acceptance":false,"analysis":false,"analysis_unconfirmed":false}}`
	w286Draft   = `{"id":"wi_draft","slug":"alpha#2","seq":2,"project":"alpha","goal":"draft analysis","status":"queued","priority":"high","parent_id":null,"bundle_name":"develop","created_at":"t","updated_at":"2026-12-01T00:00:01Z","closed_at":null,"content_facts":{"acceptance":true,"analysis":true,"analysis_unconfirmed":true}}`
	w286Ready   = `{"id":"wi_ready","slug":"alpha#3","seq":3,"project":"alpha","goal":"ready ticket","status":"queued","priority":"normal","parent_id":null,"bundle_name":"develop","created_at":"t","updated_at":"2026-12-01T00:00:02Z","closed_at":null,"waiting_for":[{"slug":"alpha#9","status":"failed","via":"child"}],"content_facts":{"acceptance":true,"analysis":true,"analysis_unconfirmed":false},"child_count":2}`
)

func w286SummaryHub(t *testing.T, rec *reqRecorder) map[string]string {
	t.Helper()
	srv := newFakeAihub(t, rec, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/work-items/summary" && r.URL.Query().Get("project") == "alpha" {
			io.WriteString(w, `{"items":[`+w286NoFacts+`,`+w286Draft+`,`+w286Ready+`],"total":3}`)
			return
		}
		io.WriteString(w, `{"items":[],"total":0}`)
	})
	env := withTwoProjectMapping(t)
	env["PF_SERVER"] = srv.URL
	return env
}

func TestW286QueueSummaryProject(t *testing.T) {
	var rec reqRecorder
	env := w286SummaryHub(t, &rec)

	code, stdout, stderr := runPf(t, env, "--json", "queue", "--project", "alpha", "--summary", "--status", "queued", "--limit", "5")
	if code != 0 {
		t.Fatalf("pf --json queue --summary: %d %s", code, stderr)
	}
	if got := rec.last().Path; got != "/api/v1/work-items/summary?limit=5&project=alpha&status=queued" {
		t.Fatalf("request = %s", got)
	}
	want := `{"items":[` + w286NoFacts + `,` + w286Draft + `,` + w286Ready + `],"total":3}`
	if strings.TrimSpace(stdout) != want {
		t.Fatalf("--project --json must be the server body raw:\n%s", stdout)
	}

	code, stdout, stderr = runPf(t, env, "queue", "--project", "alpha", "--summary")
	if code != 0 {
		t.Fatalf("pf queue --summary: %d %s", code, stderr)
	}
	for slug, marks := range map[string][]string{
		"alpha#1": {"(需要交互：缺验收)", "(需要交互：未分析)"},
		"alpha#2": {"(需要交互：分析待确认)"},
		"alpha#3": {"(需要交互：子票失败)", "alpha#9 (child, failed)"},
	} {
		line := ""
		for _, l := range strings.Split(stdout, "\n") {
			if strings.Contains(l, slug+" ") {
				line = l
			}
		}
		for _, m := range marks {
			if !strings.Contains(line, m) {
				t.Errorf("%s row lacks %q:\n%s", slug, m, stdout)
			}
		}
	}
	if !strings.HasPrefix(stdout, "3 work item(s)\n") {
		t.Fatalf("header:\n%s", stdout)
	}
}

func TestW286QueueSummaryMerged(t *testing.T) {
	var rec reqRecorder
	env := w286SummaryHub(t, &rec)
	code, stdout, stderr := runPf(t, env, "--json", "queue", "--summary")
	if code != 0 {
		t.Fatalf("pf --json queue --summary: %d %s", code, stderr)
	}
	for _, r := range rec.all() {
		if strings.HasPrefix(r.Path, "/api/v1/work-items?") {
			t.Fatalf("the summary mode read the full list: %s", r.Path)
		}
	}
	var doc struct {
		Items []map[string]json.RawMessage `json:"items"`
		Total int                          `json:"total"`
	}
	if err := json.Unmarshal([]byte(stdout), &doc); err != nil || doc.Total != 3 || len(doc.Items) != 3 {
		t.Fatalf("merged doc: %v %s", err, stdout)
	}
	for _, it := range doc.Items {
		for _, k := range []string{"content", "attrs", "labels", "comments", "reporter", "project_id"} {
			if _, ok := it[k]; ok {
				t.Fatalf("a summary row carries %q: %s", k, stdout)
			}
		}
		for _, k := range []string{"id", "slug", "project", "goal", "status", "priority", "bundle_name", "updated_at", "content_facts", "child_count"} {
			if _, ok := it[k]; !ok {
				t.Fatalf("a summary row lacks %q: %s", k, stdout)
			}
		}
		var id string
		_ = json.Unmarshal(it["id"], &id)
		// the row's child count survives the merge (a parent is an epic)
		if children := map[string]string{"wi_bare": "0", "wi_draft": "0", "wi_ready": "2"}[id]; string(it["child_count"]) != children {
			t.Fatalf("%s child_count = %s, want %s", id, it["child_count"], children)
		}
		marks := map[string]bool{}
		for _, k := range []string{"acceptance_missing", "analysis_missing", "analysis_unconfirmed", "child_failed"} {
			if v, ok := it[k]; ok && string(v) == "true" {
				marks[k] = true
			}
		}
		want := map[string]map[string]bool{
			"wi_bare":  {"acceptance_missing": true, "analysis_missing": true},
			"wi_draft": {"analysis_unconfirmed": true},
			"wi_ready": {"child_failed": true},
		}[id]
		if len(marks) != len(want) {
			t.Fatalf("%s marks = %v, want %v", id, marks, want)
		}
		for k := range want {
			if !marks[k] {
				t.Fatalf("%s marks = %v, want %v", id, marks, want)
			}
		}
	}
}

// TestW286QueueSummaryOldHub: an AIHub without the route reads "summary"
// as a work-item reference — the verb fails naming the cause and never
// falls back to the full list.
func TestW286QueueSummaryOldHub(t *testing.T) {
	var rec reqRecorder
	srv := newFakeAihub(t, &rec, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/work-items/summary" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			io.WriteString(w, `{"code":"CORE-404","detail":"work item summary"}`)
			return
		}
		io.WriteString(w, `{"items":[`+w286NoFacts+`],"total":1}`)
	})
	env := withTwoProjectMapping(t)
	env["PF_SERVER"] = srv.URL
	for _, args := range [][]string{
		{"queue", "--project", "alpha", "--summary"},
		{"--json", "queue", "--summary"},
	} {
		code, stdout, stderr := runPf(t, env, args...)
		if code != 1 || !strings.Contains(stderr, "CORE-404") || !strings.Contains(stderr, "no work-item summary list") ||
			!strings.Contains(stderr, "without --summary") || strings.Contains(stdout, "wi_bare") {
			t.Fatalf("pf %v on an old AIHub: %d\nstdout=%s\nstderr=%s", args, code, stdout, stderr)
		}
	}
	for _, r := range rec.all() {
		if strings.HasPrefix(r.Path, "/api/v1/work-items?") {
			t.Fatalf("an old AIHub's refusal fell back to the full list: %s", r.Path)
		}
	}
}

func TestW286QueueSummaryRefusesReady(t *testing.T) {
	var rec reqRecorder
	env := w286SummaryHub(t, &rec)
	code, _, stderr := runPf(t, env, "queue", "--ready", "--summary", "--project", "alpha")
	if code != 1 || !strings.Contains(stderr, "--summary cannot be combined with --ready") {
		t.Fatalf("--summary --ready: %d %s", code, stderr)
	}
	if n := len(rec.all()); n != 0 {
		t.Fatalf("a refused flag combination sent %d request(s)", n)
	}
}

// TestW286QueueAfter: --after passes the cursor to the list route with
// the other filters; --json is the server's page (next_cursor included);
// the human table names the next page's cursor; --after needs --project
// and refuses --ready before any request; an AIHub whose answer carries
// no next_cursor (one that predates paging and answers the first page
// again) fails the verb.
func TestW286QueueAfter(t *testing.T) {
	var rec reqRecorder
	var unpaged atomic.Bool
	srv := newFakeAihub(t, &rec, func(w http.ResponseWriter, r *http.Request) {
		if unpaged.Load() {
			io.WriteString(w, `{"items":[`+w286Draft+`],"total":1}`)
			return
		}
		io.WriteString(w, `{"items":[`+w286Draft+`],"total":1,"next_cursor":"CUR2"}`)
	})
	env := withTwoProjectMapping(t)
	env["PF_SERVER"] = srv.URL

	code, stdout, stderr := runPf(t, env, "--json", "queue", "--project", "alpha", "--summary", "--limit", "50", "--after", "CUR1")
	if code != 0 || !strings.Contains(stdout, `"next_cursor":"CUR2"`) {
		t.Fatalf("--after --summary: %d %s %s", code, stdout, stderr)
	}
	if got := rec.last().Path; got != "/api/v1/work-items/summary?after=CUR1&limit=50&project=alpha" {
		t.Fatalf("request = %s", got)
	}
	code, stdout, stderr = runPf(t, env, "queue", "--project", "alpha", "--status", "queued", "--after", "CUR1")
	if code != 0 || !strings.Contains(stdout, "more work items: --after CUR2") {
		t.Fatalf("human --after: %d %s %s", code, stdout, stderr)
	}
	if got := rec.last().Path; got != "/api/v1/work-items?after=CUR1&project=alpha&status=queued" {
		t.Fatalf("request = %s", got)
	}

	n := len(rec.all())
	for _, args := range [][]string{
		{"queue", "--after", "CUR1"},
		{"queue", "--ready", "--project", "alpha", "--after", "CUR1"},
	} {
		if code, _, stderr := runPf(t, env, args...); code != 1 || !strings.Contains(stderr, "--after") {
			t.Fatalf("pf %v: %d %s", args, code, stderr)
		}
	}
	if len(rec.all()) != n {
		t.Fatal("a refused --after sent a request")
	}

	unpaged.Store(true)
	if code, stdout, stderr := runPf(t, env, "--json", "queue", "--project", "alpha", "--after", "CUR1"); code != 1 ||
		!strings.Contains(stderr, "does not page") || strings.Contains(stdout, "wi_draft") {
		t.Fatalf("an AIHub without paging: %d %s %s", code, stdout, stderr)
	}
	// Without --after an answer without next_cursor is the plain list it
	// always was.
	if code, stdout, stderr := runPf(t, env, "--json", "queue", "--project", "alpha"); code != 0 || !strings.Contains(stdout, "wi_draft") {
		t.Fatalf("no --after on an old AIHub: %d %s %s", code, stdout, stderr)
	}
}
