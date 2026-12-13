package test

import (
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	_ "modernc.org/sqlite"
)

// ---------------------------------------------------------------------------
// Surfaces: loopback HTTP with explicit auth, the admin client, the DB.
// ---------------------------------------------------------------------------

type w103MemoryItem struct {
	ID         string   `json:"id"`
	ProjectID  string   `json:"project_id"`
	Type       string   `json:"type"`
	Title      *string  `json:"title"`
	Visibility string   `json:"visibility"`
	Tags       []string `json:"tags"`
	CreatedAt  string   `json:"created_at"`
	UpdatedAt  string   `json:"updated_at"`
}

type w103BrowsePage struct {
	Items      []w103MemoryItem `json:"items"`
	Total      int              `json:"total"`
	NextCursor *string          `json:"next_cursor"`
}

var w103HTTP = &http.Client{
	Timeout: 30 * time.Second,
	// A redirect is a failure of the "no redirect" rule, so never follow one.
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func w103Basic(user, password string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+password))
}

// w103Req answers status, headers and body for one request with the given
// Authorization header (empty = none).
func w103Req(t *testing.T, inst *v1Install, method, path, authz, body string) (int, http.Header, string) {
	t.Helper()
	var rdr io.Reader
	if body != "" {
		rdr = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, inst.url+path, rdr)
	if err != nil {
		t.Fatalf("build %s %s: %v", method, path, err)
	}
	if authz != "" {
		req.Header.Set("Authorization", authz)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := w103HTTP.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read %s %s: %v", method, path, err)
	}
	return resp.StatusCode, resp.Header, string(raw)
}

func w103Bearer(t *testing.T, inst *v1Install, method, path, key string) (int, string) {
	t.Helper()
	code, _, body := w103Req(t, inst, method, path, "Bearer "+key, "")
	return code, body
}

func w103Project(t *testing.T, inst *v1Install, name string) {
	t.Helper()
	if _, err := inst.client.CreateProject(aihubclient.ProjectCreateRequest{Name: name}); err != nil {
		t.Fatalf("create project %s: %v", name, err)
	}
}

func w103ProjectID(t *testing.T, inst *v1Install, name string) string {
	t.Helper()
	raw, err := inst.client.GetProject(name)
	if err != nil {
		t.Fatalf("get project %s: %v", name, err)
	}
	var p struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &p); err != nil || p.ID == "" {
		t.Fatalf("project %s answer: %v (%s)", name, err, raw)
	}
	return p.ID
}

func w103Memory(t *testing.T, inst *v1Install, project, typ, title, content string, tags []string, visibility string, workItem *string) string {
	t.Helper()
	var out struct {
		ID string `json:"id"`
	}
	if err := inst.client.Do("POST", "/api/v1/memories", map[string]any{
		"project": project, "type": typ, "title": title, "content": content,
		"tags": tags, "visibility": visibility, "work_item_id": workItem,
	}, &out); err != nil || out.ID == "" {
		t.Fatalf("create memory %q in %s: %v", title, project, err)
	}
	return out.ID
}

// w103UserKey mints a user and one api key, optionally project-scoped.
func w103UserKey(t *testing.T, inst *v1Install, name, userType, role string, scope *string) (string, string) {
	t.Helper()
	email := ""
	if userType == "" || userType == "human" {
		email = name + "@example.invalid"
	}
	var user struct {
		ID string `json:"id"`
	}
	rawUser, err := inst.client.CreateUser(aihubclient.UserCreateRequest{
		DisplayName: name, Email: email, UserType: userType, Role: role,
	})
	if err != nil || json.Unmarshal(rawUser, &user) != nil || user.ID == "" {
		t.Fatalf("create user %s: %v (%s)", name, err, rawUser)
	}
	var key struct {
		Plain string `json:"plain"`
	}
	rawKey, err := inst.client.CreateApiKey(aihubclient.ApiKeyCreateRequest{
		UserID: user.ID, Name: name + "-viewer", ProjectID: scope,
	})
	if err != nil || json.Unmarshal(rawKey, &key) != nil || key.Plain == "" {
		t.Fatalf("mint key for %s: %v (%s)", name, err, rawKey)
	}
	return user.ID, key.Plain
}

func w103Member(t *testing.T, inst *v1Install, project, userID, role string) {
	t.Helper()
	members := []aihubclient.ProjectMember{{UserID: userID, Role: role}}
	if _, err := inst.client.PatchProject(project, aihubclient.ProjectPatchRequest{Members: &members}); err != nil {
		t.Fatalf("add %s to %s: %v", userID, project, err)
	}
}

func w103Browse(t *testing.T, inst *v1Install, key, query string) (int, w103BrowsePage, string) {
	t.Helper()
	code, _, raw := w103Req(t, inst, "GET", "/api/v1/memories/search?"+query, "Bearer "+key, "")
	var page w103BrowsePage
	if code == http.StatusOK {
		if err := json.Unmarshal([]byte(raw), &page); err != nil {
			t.Fatalf("browse %q answer: %v (%s)", query, err, raw)
		}
		// (owner ruling 2026-10-29): total is the whole
		// walk the caller can see, no longer the page length.
		if page.Total < len(page.Items) {
			t.Fatalf("browse %q: total %d < len(items) %d: %s", query, page.Total, len(page.Items), raw)
		}
	}
	return code, page, raw
}

func w103ErrCode(raw string) string {
	var e struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal([]byte(raw), &e)
	return e.Code
}

func w103Seed(t *testing.T, inst *v1Install, project, typ, prefix, content string, n int, tags []string, visibility string) []string {
	t.Helper()
	ids := make([]string, 0, n)
	for i := 0; i < n; i++ {
		ids = append(ids, w103Memory(t, inst, project, typ,
			fmt.Sprintf("%s %02d", prefix, i), fmt.Sprintf("%s entry %d", content, i),
			tags, visibility, nil))
	}
	return ids
}

// w103DB opens the RUNNING aihub on-disk DB (the s24 precedent) for the
// two scenarios that need an entry to move between pages.
func w103DB(t *testing.T, inst *v1Install) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.Join(inst.dataDir, "aihub.db")+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatalf("open aihub.db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func w103Exec(t *testing.T, db *sql.DB, stmt string, args ...any) {
	t.Helper()
	if _, err := db.Exec(stmt, args...); err != nil {
		t.Fatalf("db exec %q: %v", stmt, err)
	}
}

// ---------------------------------------------------------------------------
// S1 — empty query browses.
// ---------------------------------------------------------------------------

func TestMemoryEmptyQueryBrowses(t *testing.T) {
	inst := newV1Install(t)
	w103Project(t, inst, "w103beta")
	a1 := w103Memory(t, inst, v1Project, "experience.wrap", "W103 browse A one", "body a1", []string{"x"}, "project", nil)
	a2 := w103Memory(t, inst, v1Project, "fact.decision", "W103 browse A two", "body a2", []string{"y"}, "project", nil)
	b1 := w103Memory(t, inst, "w103beta", "experience.wrap", "W103 browse B one", "body b1", nil, "project", nil)

	code, page, raw := w103Browse(t, inst, inst.adminKey, "limit=20")
	if code != http.StatusOK {
		t.Fatalf("empty q = %d, want 200 (browse): %s", code, raw)
	}
	seen := map[string]string{}
	for _, it := range page.Items {
		if it.ID == "" || it.ProjectID == "" || it.Type == "" || it.Visibility == "" ||
			it.Title == nil || it.CreatedAt == "" || it.UpdatedAt == "" || it.Tags == nil {
			t.Fatalf("browse item misses today's entry fields: %+v", it)
		}
		seen[it.ID] = it.ProjectID
	}
	for id, project := range map[string]string{a1: "e2e", a2: "e2e", b1: "w103beta"} {
		pid := w103ProjectID(t, inst, project)
		if seen[id] != pid {
			t.Fatalf("empty q did not list %s (project %s): %v", id, project, seen)
		}
	}

	// A project-scoped key browses its readable set only, with no project
	// parameter at all.
	scope := w103ProjectID(t, inst, v1Project)
	_, scoped := w103UserKey(t, inst, "w103-scoped-browse", "human", "admin", &scope)
	code, page, raw = w103Browse(t, inst, scoped, "limit=20")
	if code != http.StatusOK {
		t.Fatalf("scoped empty q = %d, want 200: %s", code, raw)
	}
	for _, it := range page.Items {
		if it.ProjectID != scope {
			t.Fatalf("scoped browse at the readable set leaked project %s: %s", it.ProjectID, raw)
		}
	}
	if len(page.Items) != 2 {
		t.Fatalf("scoped browse = %d items, want the two readable ones: %s", len(page.Items), raw)
	}
}

// ---------------------------------------------------------------------------
// S2 — descending sort by updated (default) or created.
// ---------------------------------------------------------------------------

func TestMemoryBrowseSortsDescending(t *testing.T) {
	inst := newV1Install(t)
	m1 := w103Memory(t, inst, v1Project, "fact.note", "W103 sort one", "sort body 1", nil, "project", nil)
	m2 := w103Memory(t, inst, v1Project, "fact.note", "W103 sort two", "sort body 2", nil, "project", nil)
	m3 := w103Memory(t, inst, v1Project, "fact.note", "W103 sort three", "sort body 3", nil, "project", nil)

	code, page, raw := w103Browse(t, inst, inst.adminKey, "limit=10")
	if code != http.StatusOK {
		t.Fatalf("default browse = %d, want 200: %s", code, raw)
	}
	got := []string{}
	for _, it := range page.Items {
		got = append(got, it.ID)
	}
	want := []string{m3, m2, m1}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("default order = %v, want newest-updated first %v", got, want)
	}

	// The third memory was created long ago but updated last: sort=created
	// must not put it first for being updated.
	db := w103DB(t, inst)
	w103Exec(t, db, `UPDATE memories SET created_at=?1 WHERE id=?2`, "2020-01-01T00:00:00Z", m3)
	code, page, raw = w103Browse(t, inst, inst.adminKey, "sort=created&limit=10")
	if code != http.StatusOK {
		t.Fatalf("sort=created = %d, want 200: %s", code, raw)
	}
	got = got[:0]
	for _, it := range page.Items {
		got = append(got, it.ID)
	}
	want = []string{m2, m1, m3}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("sort=created order = %v, want creation-descending %v (the backdated entry last)", got, want)
	}

	for _, bad := range []string{"asc", "created_at", "UPDATED"} {
		code, _, raw = w103Browse(t, inst, inst.adminKey, "sort="+url.QueryEscape(bad))
		if code != http.StatusBadRequest || w103ErrCode(raw) != "MEM-400" {
			t.Fatalf("sort=%s = %d %s, want MEM-400 naming the legal values", bad, code, raw)
		}
		if !strings.Contains(raw, "updated") || !strings.Contains(raw, "created") {
			t.Fatalf("sort=%s refusal does not name the legal values: %s", bad, raw)
		}
	}
}

// ---------------------------------------------------------------------------
// S3 — the same filters and read gates as keyword search.
// ---------------------------------------------------------------------------

func TestMemoryBrowseFiltersAndGates(t *testing.T) {
	inst := newV1Install(t)
	w103Project(t, inst, "w103beta")
	included := w103Memory(t, inst, v1Project, "experience.wrap", "W103 gate included", "gate body", []string{"a", "b"}, "project", nil)
	w103Memory(t, inst, v1Project, "experience.debug", "W103 gate wrong-tag", "gate body", []string{"a"}, "project", nil)
	w103Memory(t, inst, v1Project, "fact.decision", "W103 gate wrong-type", "gate body", []string{"a", "b"}, "project", nil)
	w103Memory(t, inst, v1Project, "experience.wrap", "W103 gate private", "gate body", []string{"a", "b"}, "private", nil)
	w103Memory(t, inst, v1Project, "experience.wrap", "W103 gate admin", "gate body", []string{"a", "b"}, "admin", nil)
	w103Memory(t, inst, "w103beta", "experience.wrap", "W103 gate foreign", "gate body", []string{"a", "b"}, "project", nil)

	user, memberKey := w103UserKey(t, inst, "w103-member", "human", "writer", nil)
	w103Member(t, inst, v1Project, user, "viewer")

	code, page, raw := w103Browse(t, inst, memberKey, "type=experience.*&tags=a,b&limit=50")
	if code != http.StatusOK {
		t.Fatalf("filtered member browse = %d, want 200: %s", code, raw)
	}
	if page.Total != 1 || len(page.Items) != 1 || page.Items[0].ID != included {
		t.Fatalf("type+tags+visibility browse = %+v, want only %s (wrong tag/type/private/admin/foreign excluded): %s",
			page.Items, included, raw)
	}

	// An unreadable and an unknown project answer the same non-leaking shape.
	codeUnreadable, _, rawUnreadable := w103Browse(t, inst, memberKey, "project=w103beta")
	codeUnknown, _, rawUnknown := w103Browse(t, inst, memberKey, "project=w103nosuch")
	if codeUnreadable != http.StatusNotFound || codeUnknown != http.StatusNotFound ||
		w103ErrCode(rawUnreadable) != "CORE-404" || w103ErrCode(rawUnknown) != "CORE-404" {
		t.Fatalf("unreadable project = %d %s, unknown project = %d %s; want both CORE-404",
			codeUnreadable, rawUnreadable, codeUnknown, rawUnknown)
	}

	// A caller that can read nothing gets an empty page, not an error.
	_, nobody := w103UserKey(t, inst, "w103-nobody", "machine", "writer", nil)
	code, page, raw = w103Browse(t, inst, nobody, "limit=20")
	if code != http.StatusOK || page.Total != 0 || len(page.Items) != 0 {
		t.Fatalf("nothing-readable browse = %d %+v, want an empty 200 page: %s", code, page, raw)
	}
}

// ---------------------------------------------------------------------------
// S4 — page-size bounds.
// ---------------------------------------------------------------------------

func TestMemoryBrowsePageSize(t *testing.T) {
	inst := newV1Install(t)
	w103Seed(t, inst, v1Project, "fact.note", "W103 limit", "limit body", 25, nil, "project")

	code, page, raw := w103Browse(t, inst, inst.adminKey, "limit=1")
	if code != http.StatusOK || len(page.Items) != 1 {
		t.Fatalf("limit=1 = %d with %d items, want 200 with one: %s", code, len(page.Items), raw)
	}
	code, page, raw = w103Browse(t, inst, inst.adminKey, "limit=200")
	if code != http.StatusOK || len(page.Items) != 25 {
		t.Fatalf("limit=200 = %d with %d items, want all 25: %s", code, len(page.Items), raw)
	}
	code, _, raw = w103Browse(t, inst, inst.adminKey, "limit=0")
	if code != http.StatusBadRequest || w103ErrCode(raw) != "MEM-400" {
		t.Fatalf("limit=0 = %d %s, want MEM-400 (not a silent default)", code, raw)
	}
	code, _, raw = w103Browse(t, inst, inst.adminKey, "limit=201")
	if code != http.StatusBadRequest || w103ErrCode(raw) != "MEM-400" {
		t.Fatalf("limit=201 = %d %s, want MEM-400 (not a silent clamp)", code, raw)
	}
	code, _, raw = w103Browse(t, inst, inst.adminKey, "limit=ten")
	if code != http.StatusBadRequest || w103ErrCode(raw) != "MEM-400" {
		t.Fatalf("limit=ten = %d %s, want MEM-400", code, raw)
	}
	// Absent limit means 20: seed 25, so a full default page is 20.
	code, page, raw = w103Browse(t, inst, inst.adminKey, "")
	if code != http.StatusOK || len(page.Items) != 20 || page.NextCursor == nil {
		t.Fatalf("default limit = %d with %d items / cursor %v, want 20 and a cursor: %s",
			code, len(page.Items), page.NextCursor, raw)
	}
}

// ---------------------------------------------------------------------------
// S5 — walking 45 entries at 20 per page.
// ---------------------------------------------------------------------------

func TestMemoryBrowseWalksTheWholeList(t *testing.T) {
	inst := newV1Install(t)
	w103Seed(t, inst, v1Project, "fact.note", "W103 walk", "walk body", 45, nil, "project")

	seen := map[string]bool{}
	sizes := []int{}
	cursor := ""
	for pageNo := 1; pageNo <= 5; pageNo++ {
		q := "limit=20"
		if cursor != "" {
			q += "&after=" + url.QueryEscape(cursor)
		}
		code, page, raw := w103Browse(t, inst, inst.adminKey, q)
		if code != http.StatusOK {
			t.Fatalf("page %d = %d: %s", pageNo, code, raw)
		}
		sizes = append(sizes, len(page.Items))
		for _, it := range page.Items {
			if seen[it.ID] {
				t.Fatalf("page %d repeats entry %s (duplicate in the walk): %s", pageNo, it.ID, raw)
			}
			seen[it.ID] = true
		}
		if page.NextCursor == nil {
			if pageNo != 3 {
				t.Fatalf("walk ended on page %d after sizes %v, want 20/20/5", pageNo, sizes)
			}
			break
		}
		cursor = *page.NextCursor
	}
	if fmt.Sprint(sizes) != "[20 20 5]" {
		t.Fatalf("page sizes = %v, want [20 20 5]", sizes)
	}
	if len(seen) != 45 {
		t.Fatalf("the three pages hold %d distinct entries, want 45 (a gap)", len(seen))
	}
}

// ---------------------------------------------------------------------------
// S6 — cursor edge cases.
// ---------------------------------------------------------------------------

func TestMemoryBrowseCursorEdges(t *testing.T) {
	inst := newV1Install(t)
	ids := w103Seed(t, inst, v1Project, "fact.note", "W103 cursor", "cursor body", 5, nil, "project")
	db := w103DB(t, inst)

	code, page, raw := w103Browse(t, inst, inst.adminKey, "limit=2")
	if code != http.StatusOK || len(page.Items) != 2 || page.NextCursor == nil {
		t.Fatalf("first page = %d %d items cursor %v, want 2 and a cursor: %s", code, len(page.Items), page.NextCursor, raw)
	}
	firstPage := map[string]bool{}
	for _, it := range page.Items {
		firstPage[it.ID] = true
	}
	cursor := *page.NextCursor

	// Move the oldest entry (below the page boundary) to the top. It must
	// not reappear in this pass; the unmoved remainder must not be skipped.
	moved := ids[0]
	w103Exec(t, db, `UPDATE memories SET updated_at=?1 WHERE id=?2`, time.Now().UTC().Format(time.RFC3339Nano), moved)
	code, page, raw = w103Browse(t, inst, inst.adminKey, "limit=2&after="+url.QueryEscape(cursor))
	if code != http.StatusOK {
		t.Fatalf("second page = %d: %s", code, raw)
	}
	second := map[string]bool{}
	for _, it := range page.Items {
		if firstPage[it.ID] {
			t.Fatalf("second page repeats first-page entry %s: %s", it.ID, raw)
		}
		if it.ID == moved {
			t.Fatalf("the entry moved to the top reappeared below the boundary: %s", raw)
		}
		second[it.ID] = true
	}
	if len(second) != 2 {
		t.Fatalf("second page holds %d entries, want the two unmoved ones: %s", len(second), raw)
	}
	for _, id := range ids[1:3] {
		if !second[id] {
			t.Fatalf("second page skipped unmoved entry %s: %s", id, raw)
		}
	}

	// Malformed cursor and a cursor issued under another sort are refused.
	code, _, raw = w103Browse(t, inst, inst.adminKey, "after=not-a-cursor")
	if code != http.StatusBadRequest || w103ErrCode(raw) != "MEM-400" {
		t.Fatalf("malformed cursor = %d %s, want MEM-400 (no restart)", code, raw)
	}
	code, createdPage, raw := w103Browse(t, inst, inst.adminKey, "sort=created&limit=2")
	if code != http.StatusOK || createdPage.NextCursor == nil {
		t.Fatalf("created-sort first page = %d cursor %v: %s", code, createdPage.NextCursor, raw)
	}
	code, _, raw = w103Browse(t, inst, inst.adminKey,
		"sort=updated&limit=2&after="+url.QueryEscape(*createdPage.NextCursor))
	if code != http.StatusBadRequest || w103ErrCode(raw) != "MEM-400" {
		t.Fatalf("sort-mismatched cursor = %d %s, want MEM-400 (no restart)", code, raw)
	}

	// A valid cursor positioned after the last active entry answers an
	// empty page with no cursor: redact everything it still points at.
	code, page, raw = w103Browse(t, inst, inst.adminKey, "limit=1")
	if code != http.StatusOK || page.NextCursor == nil {
		t.Fatalf("past-end setup page = %d cursor %v: %s", code, page.NextCursor, raw)
	}
	pastEnd := *page.NextCursor
	for _, id := range ids {
		if code, body := w103Bearer(t, inst, "POST", "/api/v1/memories/"+id+"/redact", inst.adminKey); code != http.StatusOK {
			t.Fatalf("redact %s = %d: %s", id, code, body)
		}
	}
	code, page, raw = w103Browse(t, inst, inst.adminKey, "limit=2&after="+url.QueryEscape(pastEnd))
	if code != http.StatusOK || len(page.Items) != 0 || page.NextCursor != nil {
		t.Fatalf("cursor past the end = %d %d items cursor %v, want an empty 200 page: %s",
			code, len(page.Items), page.NextCursor, raw)
	}
}

// ---------------------------------------------------------------------------
// S7 — keyword and browse parameters cannot be mixed.
// ---------------------------------------------------------------------------

func TestMemoryKeywordCannotMixWithBrowse(t *testing.T) {
	inst := newV1Install(t)
	hit := w103Memory(t, inst, v1Project, "fact.note", "W103 keyword hit", "w103kw needle", nil, "project", nil)

	code, page, raw := w103Browse(t, inst, inst.adminKey, "q=w103kw")
	if code != http.StatusOK || page.Total != 1 || page.Items[0].ID != hit {
		t.Fatalf("keyword search = %d %+v, want the one hit: %s", code, page, raw)
	}
	if page.NextCursor != nil {
		t.Fatalf("keyword answer carries a browse cursor: %s", raw)
	}
	for _, q := range []string{
		"q=w103kw&after=not-a-cursor",
		"q=w103kw&sort=created",
		"q=w103kw&after=not-a-cursor&sort=created",
	} {
		code, _, raw = w103Browse(t, inst, inst.adminKey, q)
		if code != http.StatusBadRequest || w103ErrCode(raw) != "MEM-400" {
			t.Fatalf("%s = %d %s, want MEM-400 (never a relevance page that ignores the extras)", q, code, raw)
		}
	}
}

func TestMemoryAPIRejectsBasicAuth(t *testing.T) {
	inst := newV1Install(t)
	code, _, _ := w103Req(t, inst, "GET", "/api/v1/memories/search?q=w103", w103Basic("anyone", inst.adminKey), "")
	if code != http.StatusUnauthorized {
		t.Fatalf("Basic-only /api/v1 request = %d, want 401 as today", code)
	}
}

func TestRemovedConsoleCannotWriteMemories(t *testing.T) {
	inst := newV1Install(t)
	hit := w103Memory(t, inst, v1Project, "fact.note", "W103 methods", "w103methods body", nil, "project", nil)
	countBefore := w103SearchTotal(t, inst, "w103methods")

	for _, method := range []string{"POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"} {
		for _, path := range []string{"/web/", "/web/api/memories?project=e2e"} {
			code, _, body := w103Req(t, inst, method, path, w103Basic("anyone", inst.adminKey), "")
			if code != http.StatusNotFound {
				t.Fatalf("%s %s = %d, want 404: %.300s", method, path, code, body)
			}
		}
	}
	if countAfter := w103SearchTotal(t, inst, "w103methods"); countAfter != countBefore {
		t.Fatalf("write methods changed data: %d -> %d memories", countBefore, countAfter)
	}
	if code, _ := w103Bearer(t, inst, "GET", "/api/v1/memories/"+hit, inst.adminKey); code != http.StatusOK {
		t.Fatalf("the memory disappeared after the method refusals: %d", code)
	}
}

func w103SearchTotal(t *testing.T, inst *v1Install, q string) int {
	t.Helper()
	code, body := w103Bearer(t, inst, "GET", "/api/v1/memories/search?q="+url.QueryEscape(q)+"&limit=200", inst.adminKey)
	if code != http.StatusOK {
		t.Fatalf("search %q = %d: %s", q, code, body)
	}
	var page w103BrowsePage
	if err := json.Unmarshal([]byte(body), &page); err != nil {
		t.Fatalf("search %q answer: %v", q, err)
	}
	return page.Total
}

func readableProjects(t *testing.T, inst *v1Install, key string) map[string]bool {
	t.Helper()
	code, body := w103Bearer(t, inst, "GET", "/api/v1/projects", key)
	if code != http.StatusOK {
		t.Fatalf("GET /api/v1/projects = %d, want 200: %s", code, body)
	}
	var list struct {
		Items []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"items"`
	}
	if err := json.Unmarshal([]byte(body), &list); err != nil {
		t.Fatalf("project list answer: %v (%s)", err, body)
	}
	listed := map[string]bool{}
	for _, p := range list.Items {
		if p.ID == "" {
			t.Fatalf("project has no id: %s", body)
		}
		listed[p.Name] = true
	}
	return listed
}

func TestProjectListShowsOnlyMemberships(t *testing.T) {
	inst := newV1Install(t)
	w103Project(t, inst, "w103beta")
	w103Project(t, inst, "w103gamma")
	w103Memory(t, inst, v1Project, "fact.note", "W103 picker A memory", "picker body", nil, "project", nil)
	w103Memory(t, inst, "w103beta", "fact.note", "W103 picker B memory", "picker body", nil, "project", nil)
	user, key := w103UserKey(t, inst, "w103-picker-member", "human", "writer", nil)
	w103Member(t, inst, v1Project, user, "viewer")
	w103Member(t, inst, "w103beta", user, "viewer")
	got := readableProjects(t, inst, key)
	want := map[string]bool{v1Project: true, "w103beta": true}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("listed projects = %v, want %v", got, want)
	}
}

func TestMemorySearchDoesNotExposeKey(t *testing.T) {
	inst := newV1Install(t)
	w103Memory(t, inst, v1Project, "fact.note", "W103 leak", "w103leak body", nil, "project", nil)
	scope := w103ProjectID(t, inst, v1Project)
	_, sentinel := w103UserKey(t, inst, "w103-leak-key", "human", "admin", &scope)
	for _, path := range []string{"/api/v1/memories/search?limit=1", "/api/v1/memories/search?q=w103leak"} {
		code, header, body := w103Req(t, inst, "GET", path, "Bearer "+sentinel, "")
		if code != http.StatusOK {
			t.Fatalf("%s = %d, want 200: %.300s", path, code, body)
		}
		if strings.Contains(body, sentinel) {
			t.Fatalf("%s body carries the plaintext key: %.600s", path, body)
		}
		for name, vals := range header {
			for _, v := range vals {
				if strings.Contains(v, sentinel) {
					t.Fatalf("%s response header %s carries the plaintext key", path, name)
				}
			}
		}
	}

	time.Sleep(250 * time.Millisecond)
	logRaw, err := os.ReadFile(inst.aihubLog)
	if err != nil {
		t.Fatalf("read aihub log: %v", err)
	}
	if strings.Contains(string(logRaw), sentinel) {
		t.Fatalf("the aihub log carries the plaintext key")
	}
}

func w103Doc(t *testing.T, rel string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", filepath.FromSlash(rel)))
	if err != nil {
		t.Fatalf("read %s: %v", rel, err)
	}
	return string(raw)
}

func TestMemoryBrowseDocumentation(t *testing.T) {
	ref := strings.ToLower(w103Doc(t, "docs/design/polyforge-vnext/reference.md"))
	if !strings.Contains(ref, "browse") {
		t.Fatal("the route reference lacks browse")
	}
	mem := strings.ToLower(w103Doc(t, "docs/design/polyforge-vnext/06-memory-search.md"))
	for _, want := range []string{"next_cursor", "after", "sort", "200"} {
		if !strings.Contains(mem, want) {
			t.Fatalf("06-memory-search.md lacks %q", want)
		}
	}
	commands := strings.ToLower(w103Doc(t, "docs/reference/commands.md"))
	if strings.Contains(commands, "pf memory list") || strings.Contains(commands, "memory list") {
		t.Fatalf("the command reference documents a CLI browse verb (out of scope)")
	}
}

func TestAgentMemoryProxiesDoNotForwardBrowseParameters(t *testing.T) {
	stepmem := w103Doc(t, "packages/execution/src/step/stepmem.ts")
	tasks := w103Doc(t, "packages/execution/src/analysis/tasks.ts")
	for name, src := range map[string]string{"stepmem.ts": stepmem, "tasks.ts": tasks} {
		for _, parameter := range []string{`get('after')`, `get('sort')`, `get("after")`, `get("sort")`, `after:`, `sort:`} {
			if strings.Contains(src, parameter) {
				t.Fatalf("%s forwards the browse parameter %q (the proxy shape must stay unchanged)", name, parameter)
			}
		}
	}
}
