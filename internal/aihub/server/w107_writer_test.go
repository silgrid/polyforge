package server

// carries: internal/aihub/memory/store.go, internal/aihub/memory/browse.go, internal/aihub/server/server.go, internal/aihub/server/w107_writer_test.go, docs/design/polyforge-vnext/06-memory-search.md

// w107_writer_test.go: the memory writer fields and the search faces over
// HTTP — the owner's name joined at read time, the writer filter, the type
// wildcard and match=any.

import (
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strings"
	"testing"
)

// w107Write posts one memory and answers (status, the raw body).
func w107Write(t *testing.T, e *srvEnv, key string, body map[string]any) (int, []byte) {
	t.Helper()
	return e.do(t, "POST", "/api/v1/memories", key, body, nil)
}

// w107RowOf answers the row's writer_kind / writer_details / display
// name, from one served JSON item.
func w107RowOf(t *testing.T, raw []byte) (kind, details any, name any) {
	t.Helper()
	var item map[string]any
	if err := json.Unmarshal(raw, &item); err != nil {
		t.Fatalf("not a JSON object: %v (%s)", err, raw)
	}
	if v, ok := item["items"]; ok {
		list, ok := v.([]any)
		if !ok || len(list) == 0 {
			t.Fatalf("the list answer carries no item: %s", raw)
		}
		item, _ = list[0].(map[string]any)
		if item == nil {
			t.Fatalf("the list answer's first item is not an object: %s", raw)
		}
	}
	return item["writer_kind"], item["writer_details"], item["owner_display_name"]
}

func TestMemoryWriterDetailsOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	writerID, writer := memberUser(t, e, "w107-writer", "writer")

	// Create with the writer: the answer and every read face serve it.
	code, raw := w107Write(t, e, writer, map[string]any{
		"project": "alpha", "type": "fact.note", "visibility": "project",
		"content":        "w107 http step write needle",
		"writer_kind":    "step",
		"writer_details": map[string]any{"work_item": "wi_107", "step": "build", "attempt": 1},
	})
	if code != http.StatusCreated {
		t.Fatalf("create with writer: %d %s", code, raw)
	}
	kind, details, name := w107RowOf(t, raw)
	if kind != "step" || name != "w107-writer" {
		t.Fatalf("create answer writer_kind/owner = %v / %v, want step / the writer's name: %s", kind, name, raw)
	}
	det, ok := details.(map[string]any)
	if !ok || det["work_item"] != "wi_107" || det["step"] != "build" || det["attempt"] != float64(1) {
		t.Fatalf("create answer writer_details = %v, want the step detail object: %s", details, raw)
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &created); err != nil || created.ID == "" {
		t.Fatalf("create answer carries no id: %s", raw)
	}

	faces := map[string]string{
		"by id":   "/api/v1/memories/" + created.ID,
		"keyword": "/api/v1/memories/search?q=needle&excerpt=32",
		"browse":  "/api/v1/memories/search?limit=20",
	}
	for face, path := range faces {
		code, raw := e.do(t, "GET", path, e.key, nil, nil)
		if code != http.StatusOK {
			t.Fatalf("%s: %d %s", face, code, raw)
		}
		kind, details, name := w107RowOf(t, raw)
		if kind != "step" || name != "w107-writer" {
			t.Fatalf("%s serves writer_kind/owner %v / %v, want step / the writer's name: %s", face, kind, name, raw)
		}
		if d, ok := details.(map[string]any); !ok || d["step"] != "build" {
			t.Fatalf("%s serves writer_details %v, want the step detail object: %s", face, details, raw)
		}
		if face == "keyword" && (!strings.Contains(string(raw), `"content_excerpt":"`) || strings.Contains(string(raw), `"content_excerpt":""`)) {
			t.Fatalf("the excerpt answer carries no content_excerpt: %s", raw)
		}
	}
	// The name is joined at read time: a rename shows on the very next read
	// of every face, and rewrites no row.
	if code, raw := e.do(t, "PATCH", "/api/v1/users/"+writerID, e.key, map[string]any{"display_name": "Renamed Owner"}, nil); code != http.StatusOK {
		t.Fatalf("rename: %d %s", code, raw)
	}
	for face, path := range faces {
		if _, raw := e.do(t, "GET", path, e.key, nil, nil); !strings.Contains(string(raw), `"owner_display_name":"Renamed Owner"`) {
			t.Fatalf("%s after the rename: %s", face, raw)
		}
	}
	var page struct {
		Items []map[string]any `json:"items"`
		Total int              `json:"total"`
	}
	if code, raw := e.do(t, "GET", faces["browse"], e.key, nil, &page); code != http.StatusOK || len(page.Items) != 1 || page.Total != 1 || page.Items[0]["id"] != created.ID {
		t.Fatalf("browse after the rename: %d %s, want exactly the one memory", code, raw)
	}

	// Create without the writer: NULL stored, null served.
	code, raw = w107Write(t, e, writer, map[string]any{
		"project": "alpha", "type": "fact.note", "visibility": "project",
		"content": "w107 http writerless needle",
	})
	if code != http.StatusCreated {
		t.Fatalf("create without writer: %d %s", code, raw)
	}
	kind, details, _ = w107RowOf(t, raw)
	if kind != nil || details != nil {
		t.Fatalf("writerless create serves %v / %v, want null and null: %s", kind, details, raw)
	}
	// A plain member, no admin, reads both by id and by keyword.
	_, reader := memberUser(t, e, "w107-reader", "viewer")
	for _, path := range []string{"/api/v1/memories/" + created.ID, "/api/v1/memories/search?q=writerless&limit=5"} {
		if code, raw := e.do(t, "GET", path, reader, nil, nil); code != http.StatusOK || !strings.Contains(string(raw), `"owner_display_name":"Renamed Owner"`) {
			t.Fatalf("a member's GET %s: %d %s", path, code, raw)
		}
	}

	// A kind outside the enum is MEM-400, never silently stored.
	code, raw = w107Write(t, e, writer, map[string]any{
		"project": "alpha", "type": "fact.note", "visibility": "project",
		"content": "w107 http bogus kind", "writer_kind": "daemon",
	})
	if code != http.StatusBadRequest || !w107IsMEM400(raw) {
		t.Fatalf("writer_kind=daemon = %d %s, want MEM-400", code, raw)
	}
}

// w107IsMEM400 answers whether the error body carries MEM-400.
func w107IsMEM400(raw []byte) bool {
	return strings.Contains(string(raw), "MEM-400")
}

// TestMemoryWriterFilterOverHTTP — AC3 at the HTTP face: the writer_kind URL parameter
// narrows both modes, the browse total counts only the matching
// entries, and a value outside the enum is MEM-400 on both.
func TestMemoryWriterFilterOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	_, writer := memberUser(t, e, "w107-filter-writer", "writer")
	for _, w := range []struct {
		kind, content string
	}{
		{"step", "w107 http filter needle step row"},
		{"session", "w107 http filter needle session row"},
		{"", "w107 http filter needle writerless row"},
	} {
		body := map[string]any{
			"project": "alpha", "type": "fact.note", "visibility": "project",
			"content": w.content,
		}
		if w.kind != "" {
			body["writer_kind"] = w.kind
		}
		if code, raw := w107Write(t, e, writer, body); code != http.StatusCreated {
			t.Fatalf("seed %q: %d %s", w.kind, code, raw)
		}
	}

	// Keyword mode.
	for kind, want := range map[string]int{"step": 1, "session": 1} {
		code, raw := e.do(t, "GET", "/api/v1/memories/search?q=needle&writer_kind="+kind, e.key, nil, nil)
		if code != http.StatusOK {
			t.Fatalf("keyword writer_kind=%s: %d %s", kind, code, raw)
		}
		var page struct {
			Items []map[string]any `json:"items"`
		}
		if err := json.Unmarshal(raw, &page); err != nil {
			t.Fatal(err)
		}
		if len(page.Items) != want {
			t.Fatalf("keyword writer_kind=%s = %d items, want %d: %s", kind, len(page.Items), want, raw)
		}
		for _, it := range page.Items {
			if it["writer_kind"] != kind {
				t.Fatalf("keyword writer_kind=%s answered a %v row: %s", kind, it["writer_kind"], raw)
			}
		}
	}

	// Browse mode: the page and the total share the narrowing.
	code, raw := e.do(t, "GET", "/api/v1/memories/search?writer_kind=step&limit=20", e.key, nil, nil)
	if code != http.StatusOK {
		t.Fatalf("browse writer_kind=step: %d %s", code, raw)
	}
	var page struct {
		Items []map[string]any `json:"items"`
		Total int              `json:"total"`
	}
	if err := json.Unmarshal(raw, &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 1 || page.Total != 1 {
		t.Fatalf("browse writer_kind=step = %d items / total %d, want 1 / 1 (only the matching entries): %s", len(page.Items), page.Total, raw)
	}
	if page.Items[0]["writer_kind"] != "step" {
		t.Fatalf("browse writer_kind=step answered a %v row: %s", page.Items[0]["writer_kind"], raw)
	}

	// A value outside the enum is MEM-400 on both modes.
	for _, q := range []string{"q=needle&writer_kind=daemon", "writer_kind=daemon"} {
		code, raw := e.do(t, "GET", "/api/v1/memories/search?"+q, e.key, nil, nil)
		if code != http.StatusBadRequest || !w107IsMEM400(raw) {
			t.Fatalf("search %q = %d %s, want MEM-400", q, code, raw)
		}
	}

	// The type filter: a prefix wildcard, or the exact type.
	mk := func(project, typ, content string) {
		t.Helper()
		if code, raw := w107Write(t, e, e.key, map[string]any{"project": project, "type": typ, "visibility": "project", "content": content}); code != http.StatusCreated {
			t.Fatalf("create memory: %d %s", code, raw)
		}
	}
	search := func(key, params string) []string {
		t.Helper()
		var r struct {
			Items []struct {
				Type      string `json:"type"`
				ProjectID string `json:"project_id"`
			} `json:"items"`
		}
		code, raw := e.do(t, "GET", "/api/v1/memories/search?"+params, key, nil, &r)
		if code != http.StatusOK {
			t.Fatalf("search %q: %d %s", params, code, raw)
		}
		var got []string
		for _, it := range r.Items {
			got = append(got, it.ProjectID+" "+it.Type)
		}
		sort.Strings(got)
		return got
	}
	mk("alpha", "experience.debug", "the shared xylophone token")
	mk("alpha", "experience.approach", "the shared xylophone token")
	mk("alpha", "fact.note", "the shared xylophone token")
	alpha := projectIDOfName(t, e, "alpha") + " "
	for typ, want := range map[string][]string{
		"experience.*":     {alpha + "experience.approach", alpha + "experience.debug"},
		"experience.debug": {alpha + "experience.debug"},
		"fact.*":           {alpha + "fact.note"},
	} {
		if got := search(e.key, "q=xylophone&type="+typ); !slices.Equal(got, want) {
			t.Fatalf("type=%s = %v, want %v", typ, got, want)
		}
	}

	// match=any answers a long task description (the daemon's claim-time
	// recall) the default mode answers nothing for; the project scope, the
	// membership gate and the limit still hold, and an unknown mode is
	// refused, never a silent AND.
	seedBeta(t, e)
	mk("alpha", "experience.debug", "the provider retry ladder must back off exponentially")
	mk("alpha", "experience.debug", "a daemon restart note")
	mk("beta", "experience.debug", "beta also knows about the retry ladder")
	_, outsider := memberUser(t, e, "any-stranger", "")
	q := "type=experience.debug&q=" + url.QueryEscape("Fix the flaky provider retry ladder in the daemon\n\nThe step agent gives up after two attempts.")
	debug := alpha + "experience.debug"
	for _, c := range []struct {
		name, key, params string
		want              []string
	}{
		{"the default mode", e.key, q + "&project=alpha", nil},
		{"match=all", e.key, q + "&project=alpha&match=all", nil},
		{"match=any in alpha", e.key, q + "&project=alpha&match=any", []string{debug, debug}},
		{"a non-member", outsider, q + "&match=any", nil},
		{"stopwords only", e.key, "q=the+and+of&match=any", nil},
	} {
		if got := search(c.key, c.params); !slices.Equal(got, c.want) {
			t.Fatalf("%s = %v, want %v", c.name, got, c.want)
		}
	}
	if got := search(e.key, q+"&project=alpha&match=any&limit=1"); len(got) != 1 {
		t.Fatalf("match=any limit=1 = %v", got)
	}
	if got := search(e.key, q+"&match=any"); len(got) != 3 {
		t.Fatalf("match=any over every project = %v, want 3", got)
	}
	if code, raw := e.do(t, "GET", "/api/v1/memories/search?q=ladder&match=some", e.key, nil, nil); code != http.StatusBadRequest {
		t.Fatalf("match=some: %d %s, want 400", code, raw)
	}
}
