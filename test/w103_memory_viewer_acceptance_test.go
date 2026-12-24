package test

import (
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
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
		// total is the whole
		// walk the caller can see, not the page length.
		if page.Total < len(page.Items) {
			t.Fatalf("browse %q: total %d < len(items) %d: %s", query, page.Total, len(page.Items), raw)
		}
	}
	return code, page, raw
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
// S7 — keyword and browse parameters cannot be mixed.
// ---------------------------------------------------------------------------

func TestMemoryAPIRejectsBasicAuth(t *testing.T) {
	inst := newV1Install(t)
	code, _, _ := w103Req(t, inst, "GET", "/api/v1/memories/search?q=w103", w103Basic("anyone", inst.adminKey), "")
	if code != http.StatusUnauthorized {
		t.Fatalf("Basic-only /api/v1 request = %d, want 401 as today", code)
	}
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
