package server

// w286_summary_gzip_test.go (polyforge#286): a work-item list over a slow
// link. GET /api/v1/work-items/summary answers the list's own rows — the
// same filters, gate, order and limit — cut to api.WorkItemSummary, with
// content_facts in place of the content; every /api/v1/ answer is gzip
// compressed for a client that accepts it once the body reaches 1 KiB,
// while the inbox long-poll, a flushed stream, a non-text answer and the
// web console never are.

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

// w286CreateWI creates one work item in alpha over HTTP and answers its id.
func w286CreateWI(t *testing.T, e *srvEnv, body map[string]any) string {
	t.Helper()
	body["project"] = "alpha"
	var wi struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key, body, &wi); code != http.StatusCreated || wi.ID == "" {
		t.Fatalf("create: %d %s", code, raw)
	}
	return wi.ID
}

// w286Raw performs one GET with the given Accept-Encoding through a
// transport that never decompresses, so the wire answer is what is read.
func w286Raw(t *testing.T, e *srvEnv, path, key, acceptEncoding string) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequest("GET", e.ts.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	if acceptEncoding != "" {
		req.Header.Set("Accept-Encoding", acceptEncoding)
	}
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, raw
}

func w286Gunzip(t *testing.T, raw []byte) []byte {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("gzip header: %v", err)
	}
	out, err := io.ReadAll(zr)
	if err != nil {
		t.Fatalf("gunzip: %v", err)
	}
	return out
}

// TestW286SummaryListRows: the summary list answers the full list's rows
// (same ids, same order, the filters and the read gate applied alike),
// each carrying exactly the summary keys — never content, attrs, labels
// or comments — and content_facts matching the content.
func TestW286SummaryListRows(t *testing.T) {
	e := newSrvEnv(t)
	const marked = "## 验收\n\n- AC1 the list answers\n\n## 分析\n\n<!-- pf:auto-analysis task_0123456789abcdef unconfirmed -->\nthe draft\n"
	blocker := w286CreateWI(t, e, map[string]any{"goal": "blocker", "bundle_name": "develop", "content": strings.Repeat("body ", 400)})
	analysed := w286CreateWI(t, e, map[string]any{"goal": "analysed", "bundle_name": "develop", "content": marked,
		"labels": []string{"l1"}, "attrs": map[string]any{"split": map[string]any{"origin": "x"}}})
	plain := w286CreateWI(t, e, map[string]any{"goal": "registration"})
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+analysed+"/dependencies", e.key,
		map[string]any{"blocking_wi_id": blocker, "kind": "blocks"}, nil); code != http.StatusCreated && code != http.StatusOK {
		t.Fatalf("dependency: %d %s", code, raw)
	}

	var full struct {
		Items []api.WorkItem `json:"items"`
		Total int            `json:"total"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items?project=alpha", e.key, nil, &full); code != 200 {
		t.Fatalf("full list: %d %s", code, raw)
	}
	var sum struct {
		Items []map[string]json.RawMessage `json:"items"`
		Total int                          `json:"total"`
	}
	code, raw := e.do(t, "GET", "/api/v1/work-items/summary?project=alpha", e.key, nil, &sum)
	if code != 200 {
		t.Fatalf("summary list: %d %s", code, raw)
	}
	if sum.Total != 3 || len(sum.Items) != 3 || full.Total != 3 {
		t.Fatalf("summary total %d (%d rows), full %d: %s", sum.Total, len(sum.Items), full.Total, raw)
	}
	want := []string{"assignee", "bundle_name", "child_count", "closed_at", "content_facts", "created_at", "goal", "id", "landing_lock",
		"parent_id", "priority", "project", "reporter", "seq", "slug", "source", "status", "updated_at"}
	for i, row := range sum.Items {
		var id string
		_ = json.Unmarshal(row["id"], &id)
		if id != full.Items[i].ID {
			t.Fatalf("row %d is %s, the full list's is %s: the order must be the list's", i, id, full.Items[i].ID)
		}
		var keys []string
		for k := range row {
			if k != "waiting_for" {
				keys = append(keys, k)
			}
		}
		sort.Strings(keys)
		if strings.Join(keys, ",") != strings.Join(want, ",") {
			t.Fatalf("row %s keys = %v, want %v (+waiting_for when it waits)", id, keys, want)
		}
	}

	var rows struct {
		Items []api.WorkItemSummary `json:"items"`
	}
	if err := json.Unmarshal(raw, &rows); err != nil {
		t.Fatal(err)
	}
	byID := map[string]api.WorkItemSummary{}
	for _, r := range rows.Items {
		byID[r.ID] = r
	}
	a := byID[analysed]
	if a.Goal != "analysed" || a.Status != api.StatusReady || a.BundleName == nil || *a.BundleName != "develop" ||
		a.ProjectName != "alpha" || !strings.HasPrefix(a.Slug, "alpha#") || a.UpdatedAt == "" {
		t.Fatalf("analysed row: %+v", a)
	}
	if a.ContentFacts != (api.ContentFacts{Acceptance: true, Analysis: true, AnalysisUnconfirmed: true}) {
		t.Fatalf("analysed content_facts = %+v", a.ContentFacts)
	}
	if len(a.WaitingFor) != 1 || a.WaitingFor[0].Slug != byID[blocker].Slug || a.WaitingFor[0].Status != api.StatusReady {
		t.Fatalf("analysed waiting_for = %+v", a.WaitingFor)
	}
	if f := byID[plain].ContentFacts; f != (api.ContentFacts{}) {
		t.Fatalf("a ticket without content has no facts: %+v", f)
	}
	if byID[blocker].ContentFacts.Acceptance || byID[blocker].LeaseProjection == nil {
		t.Fatalf("blocker row: %+v", byID[blocker])
	}

	// The list's filters and read gate hold alike.
	var filtered struct {
		Items []api.WorkItemSummary `json:"items"`
	}
	e.do(t, "GET", "/api/v1/work-items/summary?project=alpha&bundle=develop&limit=1", e.key, nil, &filtered)
	if len(filtered.Items) != 1 || filtered.Items[0].ID != analysed { // newest first: the newer develop ticket
		t.Fatalf("filtered summary = %+v", filtered.Items)
	}
	_, outsider := memberUser(t, e, "w286-outsider", "")
	var hidden struct {
		Items []api.WorkItemSummary `json:"items"`
		Total int                   `json:"total"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/summary?project=alpha", outsider, nil, &hidden); code != 200 || hidden.Total != 0 {
		t.Fatalf("a non-member's summary list: %d %s", code, raw)
	}
	if code, _ := e.do(t, "GET", "/api/v1/work-items/summary", "", nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("no key: %d", code)
	}
}

// TestW286SummaryChildCount: each summary row carries how many work items
// name it their parent — of any status, a detached child no longer
// counted — and a row without children carries 0, on every page.
func TestW286SummaryChildCount(t *testing.T) {
	e := newSrvEnv(t)
	epic := w286CreateWI(t, e, map[string]any{"goal": "registration parent"})
	bound := w286CreateWI(t, e, map[string]any{"goal": "bound parent", "bundle_name": "develop"})
	plain := w286CreateWI(t, e, map[string]any{"goal": "plain", "bundle_name": "develop"})
	var children []string
	for i := 0; i < 3; i++ {
		children = append(children, w286CreateWI(t, e, map[string]any{"goal": "child", "bundle_name": "develop", "parent_id": epic}))
	}
	w286CreateWI(t, e, map[string]any{"goal": "bound child", "bundle_name": "develop", "parent_id": bound})
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+children[0]+"/cancel", e.key, map[string]any{}, nil); code != 200 {
		t.Fatalf("cancel a child: %d %s", code, raw)
	}
	if code, raw := e.do(t, "PATCH", "/api/v1/work-items/"+children[1], e.key, map[string]any{"parent_id": nil}, nil); code != 200 {
		t.Fatalf("detach a child: %d %s", code, raw)
	}
	counts := map[string]int{}
	after := ""
	for page := 0; page < 10; page++ {
		path := "/api/v1/work-items/summary?project=alpha&limit=2"
		if after != "" {
			path += "&after=" + after
		}
		var sum struct {
			Items      []api.WorkItemSummary `json:"items"`
			NextCursor string                `json:"next_cursor"`
		}
		if code, raw := e.do(t, "GET", path, e.key, nil, &sum); code != 200 {
			t.Fatalf("summary page: %d %s", code, raw)
		}
		for _, r := range sum.Items {
			counts[r.ID] = r.ChildCount
		}
		if after = sum.NextCursor; after == "" {
			break
		}
	}
	// the canceled child still counts; the detached one no longer does
	if counts[epic] != 2 || counts[bound] != 1 || counts[plain] != 0 || counts[children[2]] != 0 || len(counts) != 7 {
		t.Fatalf("child counts = %v (epic %s, bound %s, plain %s)", counts, epic, bound, plain)
	}
}

// TestW286GzipBusinessFace: a large /api/v1/ answer is gzip compressed for
// a client that accepts gzip and plain otherwise, decompressing to the
// same body; a small answer, a client refusing gzip (q=0) and the web
// console stay plain; every business answer names Accept-Encoding in Vary;
// the production client reads a compressed answer transparently.
func TestW286GzipBusinessFace(t *testing.T) {
	e := newSrvEnv(t)
	for i := 0; i < 4; i++ {
		w286CreateWI(t, e, map[string]any{"goal": "big", "content": strings.Repeat("ticket body line\n", 200)})
	}
	const path = "/api/v1/work-items?project=alpha"
	plainResp, plainBody := w286Raw(t, e, path, e.key, "")
	if plainResp.Header.Get("Content-Encoding") != "" || !strings.Contains(plainResp.Header.Get("Vary"), "Accept-Encoding") {
		t.Fatalf("no Accept-Encoding: Content-Encoding %q, Vary %q", plainResp.Header.Get("Content-Encoding"), plainResp.Header.Get("Vary"))
	}
	gzResp, gzBody := w286Raw(t, e, path, e.key, "gzip, deflate, br")
	if gzResp.StatusCode != 200 || gzResp.Header.Get("Content-Encoding") != "gzip" ||
		!strings.Contains(gzResp.Header.Get("Vary"), "Accept-Encoding") || gzResp.Header.Get("Content-Type") != "application/json" {
		t.Fatalf("gzip answer: %d %v", gzResp.StatusCode, gzResp.Header)
	}
	if len(gzBody) >= len(plainBody)/4 {
		t.Fatalf("compressed %d bytes of %d: the list did not shrink", len(gzBody), len(plainBody))
	}
	type row struct {
		ID      string  `json:"id"`
		Content *string `json:"content"`
	}
	var a, b struct {
		Items []row `json:"items"`
	}
	if err := json.Unmarshal(plainBody, &a); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(w286Gunzip(t, gzBody), &b); err != nil {
		t.Fatal(err)
	}
	if len(a.Items) != 4 || len(b.Items) != 4 {
		t.Fatalf("items %d / %d", len(a.Items), len(b.Items))
	}
	for i := range a.Items {
		if a.Items[i].ID != b.Items[i].ID || *a.Items[i].Content != *b.Items[i].Content {
			t.Fatalf("row %d differs after decompression", i)
		}
	}

	if resp, _ := w286Raw(t, e, path, e.key, "gzip;q=0, identity"); resp.Header.Get("Content-Encoding") != "" {
		t.Fatalf("gzip;q=0 must not be compressed: %v", resp.Header)
	}
	if resp, body := w286Raw(t, e, "/api/v1/me", e.key, "gzip"); resp.StatusCode != 200 ||
		resp.Header.Get("Content-Encoding") != "" || len(body) >= gzipMinBytes {
		t.Fatalf("a small answer stays plain: %d %v (%d bytes)", resp.StatusCode, resp.Header, len(body))
	}
	if resp, _ := w286Raw(t, e, "/web/", "", "gzip"); resp.Header.Get("Content-Encoding") != "" ||
		strings.Contains(resp.Header.Get("Vary"), "Accept-Encoding") {
		t.Fatalf("the web console is never compressed: %v", resp.Header)
	}

	// An error answer keeps its status through the wrapper.
	if resp, body := w286Raw(t, e, "/api/v1/work-items/wi_nope", e.key, "gzip"); resp.StatusCode != http.StatusNotFound ||
		!strings.Contains(string(body), api.ErrCoreNotFound) {
		t.Fatalf("a 404 through the wrapper: %d %s", resp.StatusCode, body)
	}

	// The production client asks for gzip and reads the list transparently.
	raw, err := aihubclient.New(e.ts.URL, e.key).ListWorkItemsFilteredRaw(aihubclient.WorkItemFilter{Project: "alpha"})
	if err != nil {
		t.Fatal(err)
	}
	var c struct {
		Items []row `json:"items"`
	}
	if err := json.Unmarshal(raw, &c); err != nil || len(c.Items) != 4 || c.Items[0].ID != a.Items[0].ID {
		t.Fatalf("aihubclient over gzip: %v %d", err, len(c.Items))
	}
	sum, err := aihubclient.New(e.ts.URL, e.key).ListWorkItemSummariesRaw(aihubclient.WorkItemFilter{Project: "alpha"})
	if err != nil || bytes.Contains(sum, []byte(`"content"`)) || !bytes.Contains(sum, []byte(`"content_facts"`)) {
		t.Fatalf("aihubclient summary: %v %s", err, sum)
	}
}

// TestW286GzipWriterRules pins the wrapper's decisions on handlers of
// every shape: the inbox long-poll, a flushed stream, a non-text body and
// an answer with its own encoding pass through plain; a large JSON answer
// keeps its status compressed; a handler that writes nothing leaves
// net/http's own answer.
func TestW286GzipWriterRules(t *testing.T) {
	big := []byte(`{"x":"` + strings.Repeat("a", 4096) + `"}`)
	run := func(path string, h http.HandlerFunc) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest("GET", path, nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		serveCompressed(rec, req, h)
		return rec
	}
	jsonBig := func(status int) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_, _ = w.Write(big)
		}
	}

	rec := run("/api/v1/work-items", jsonBig(http.StatusConflict))
	if rec.Code != http.StatusConflict || rec.Header().Get("Content-Encoding") != "gzip" || !bytes.Equal(w286Gunzip(t, rec.Body.Bytes()), big) {
		t.Fatalf("large JSON: %d %v", rec.Code, rec.Header())
	}
	rec = run("/api/v1/machines/inbox", jsonBig(http.StatusOK))
	if rec.Header().Get("Content-Encoding") != "" || !bytes.Equal(rec.Body.Bytes(), big) {
		t.Fatalf("the inbox long-poll is never compressed: %v", rec.Header())
	}
	rec = run("/api/v1/stream", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"first":1}`))
		w.(http.Flusher).Flush()
		_, _ = w.Write(big)
	})
	if rec.Header().Get("Content-Encoding") != "" || !rec.Flushed || !bytes.Equal(rec.Body.Bytes(), append([]byte(`{"first":1}`), big...)) {
		t.Fatalf("a flushed stream stays plain: %v flushed=%v", rec.Header(), rec.Flushed)
	}
	for _, h := range []http.Header{
		{"Content-Type": {"application/octet-stream"}},
		{"Content-Type": {"text/event-stream"}},
		{"Content-Type": {"application/json"}, "Content-Encoding": {"br"}},
	} {
		rec = run("/api/v1/x", func(w http.ResponseWriter, r *http.Request) {
			for k, v := range h {
				w.Header()[k] = v
			}
			_, _ = w.Write(big)
		})
		if rec.Header().Get("Content-Encoding") != h.Get("Content-Encoding") || !bytes.Equal(rec.Body.Bytes(), big) {
			t.Fatalf("%v must pass through: %v", h, rec.Header())
		}
	}
	rec = run("/api/v1/x", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
		_, _ = w.Write(big[:600])
		_, _ = w.Write(big[600:])
	})
	if rec.Header().Get("Content-Encoding") != "gzip" || !bytes.Equal(w286Gunzip(t, rec.Body.Bytes()), big) {
		t.Fatalf("text written in pieces across the threshold: %v", rec.Header())
	}
	rec = run("/api/v1/x", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	if rec.Code != http.StatusNoContent || rec.Body.Len() != 0 || rec.Header().Get("Content-Encoding") != "" {
		t.Fatalf("204: %d %v", rec.Code, rec.Header())
	}
}

// TestW286ListPagingOverHTTP: both list routes answer next_cursor on every
// page ("" on the last — its presence is how a client tells this AIHub
// pages), ?after= continues the walk with the filters and the summary
// rows alike, and a cursor the server did not issue is CORE-400.
func TestW286ListPagingOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	type page struct {
		Items []struct {
			ID      string  `json:"id"`
			Content *string `json:"content"`
		} `json:"items"`
		Total      int     `json:"total"`
		NextCursor *string `json:"next_cursor"`
	}
	get := func(path string) page {
		t.Helper()
		var p page
		if code, raw := e.do(t, "GET", path, e.key, nil, &p); code != 200 || p.NextCursor == nil {
			t.Fatalf("GET %s: %d %s (next_cursor must be present)", path, code, raw)
		}
		return p
	}
	if p := get("/api/v1/work-items?project=alpha"); len(p.Items) != 0 || *p.NextCursor != "" {
		t.Fatalf("empty list: %+v", p)
	}
	for i := 0; i < 5; i++ {
		w286CreateWI(t, e, map[string]any{"goal": "paged", "bundle_name": "develop", "content": "body"})
	}
	w286CreateWI(t, e, map[string]any{"goal": "other lane", "bundle_name": "micro"})
	all := get("/api/v1/work-items?project=alpha&bundle=develop")
	if len(all.Items) != 5 || *all.NextCursor != "" || all.Total != 5 {
		t.Fatalf("the whole filtered list: %+v", all)
	}
	for _, base := range []string{"/api/v1/work-items", "/api/v1/work-items/summary"} {
		var ids []string
		path := base + "?project=alpha&bundle=develop&limit=2"
		for n := 0; ; n++ {
			p := get(path)
			if p.Total != len(p.Items) {
				t.Fatalf("total is the page's count: %+v", p)
			}
			for _, it := range p.Items {
				ids = append(ids, it.ID)
				if (it.Content == nil) != strings.HasSuffix(base, "/summary") {
					t.Fatalf("%s rows: content %v", base, it.Content)
				}
			}
			if *p.NextCursor == "" {
				break
			}
			if n > 5 {
				t.Fatal("the walk does not end")
			}
			path = base + "?project=alpha&bundle=develop&limit=2&after=" + *p.NextCursor
		}
		for i, it := range all.Items {
			if i >= len(ids) || ids[i] != it.ID || len(ids) != 5 {
				t.Fatalf("%s walk %v != list order", base, ids)
			}
		}
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/summary?project=alpha&after=bogus", e.key, nil, nil); code != http.StatusBadRequest ||
		!strings.Contains(string(raw), api.ErrCoreBadInput) {
		t.Fatalf("a bad cursor: %d %s", code, raw)
	}
}
