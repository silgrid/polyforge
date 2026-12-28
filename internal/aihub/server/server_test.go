package server

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/git"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

type srvEnv struct {
	adminID string
	srv     *Server
	ts      *httptest.Server
	db      *core.DB
	dataDir string
	admin   *core.AdminManager
	key     string // admin api key plaintext
}

func newSrvEnv(t *testing.T) *srvEnv {
	t.Helper()
	if _, err := http.NewRequest("GET", "/", nil); err != nil {
		t.Fatal(err)
	}
	dataDir := t.TempDir()
	db, err := core.Open(dataDir)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	return newSrvEnvWithDB(t, dataDir, db)
}

// newSrvEnvWithDB: the caller owns the handle's cleanup.
func newSrvEnvWithDB(t *testing.T, dataDir string, db *core.DB) *srvEnv {
	t.Helper()
	admin := core.NewAdminManager(db)
	u, err := admin.CreateUser("root", "root@example.com", "admin", "human")
	if err != nil {
		t.Fatalf("user: %v", err)
	}
	issued, err := admin.CreateAPIKey(u.ID, "test", "")
	if err != nil {
		t.Fatalf("key: %v", err)
	}
	if _, err := admin.CreateProject(core.CreateProjectRequest{Name: "alpha"}, u.ID); err != nil {
		t.Fatalf("project: %v", err)
	}
	gitMgr, err := git.NewManager(dataDir, core.NewOwnerManager(db))
	if err != nil {
		t.Fatalf("git: %v", err)
	}
	srv := New(db, dataDir, gitMgr)
	ts := httptest.NewServer(srv)
	t.Cleanup(ts.Close)
	return &srvEnv{srv: srv, ts: ts, db: db, dataDir: dataDir, admin: admin, key: issued.Plain, adminID: u.ID}
}

// do also takes a create and a close through the extra steps a real client makes.
func (e *srvEnv) do(t *testing.T, method, path, key string, body any, out any) (int, []byte) {
	t.Helper()
	if method == "POST" && strings.HasSuffix(path, "/session-end") {
		// A done close goes through wrapping first, as the engine's does.
		if m, ok := asFields(body); ok && m["status"] == "done" {
			if c, r := e.doRaw(t, method, path, key, map[string]any{"session_id": m["session_id"], "status": "wrapping"}, nil); c != http.StatusOK {
				return c, r
			}
		}
	}
	code, raw := e.doRaw(t, method, path, key, body, out)
	if method != "POST" || path != "/api/v1/work-items" || code != http.StatusCreated || !filesOnALane(body) {
		return code, raw
	}
	// Filing on a lane is a create and the move to ready: a bound create a test
	// makes is answered ready.
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil || wi.ID == "" {
		return code, raw
	}
	if c, r := e.doRaw(t, "POST", "/api/v1/work-items/"+wi.ID+"/transition", key,
		map[string]string{"from": "draft", "to": "ready"}, out); c != http.StatusOK {
		t.Fatalf("file %s ready: %d %s", wi.ID, c, r)
	} else {
		raw = r
	}
	return code, raw
}

func asFields(body any) (map[string]any, bool) {
	b, err := json.Marshal(body)
	if err != nil {
		return nil, false
	}
	var m map[string]any
	return m, json.Unmarshal(b, &m) == nil && m != nil
}

func filesOnALane(body any) bool {
	m, ok := asFields(body)
	if !ok {
		return false
	}
	bundle, _ := m["bundle_name"].(string)
	_, hasStatus := m["status"]
	return bundle != "" && !hasStatus
}

func (e *srvEnv) doRaw(t *testing.T, method, path, key string, body any, out any) (int, []byte) {
	t.Helper()
	var rdr *bytes.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		rdr = bytes.NewReader(b)
	} else {
		rdr = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, e.ts.URL+path, rdr)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer resp.Body.Close()
	var buf bytes.Buffer
	if _, err := buf.ReadFrom(resp.Body); err != nil {
		t.Fatalf("read: %v", err)
	}
	if out != nil && buf.Len() > 0 {
		if err := json.Unmarshal(buf.Bytes(), out); err != nil {
			t.Fatalf("decode %s: %v", buf.String(), err)
		}
	}
	return resp.StatusCode, buf.Bytes()
}

func TestAuthMatrix(t *testing.T) {
	e := newSrvEnv(t)
	var created map[string]any
	code, body := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]string{"project": "alpha", "goal": "auth matrix"}, &created)
	if code != http.StatusCreated {
		t.Fatalf("create: %d %s", code, body)
	}

	code, raw := e.do(t, "GET", "/api/v1/work-items", "", nil, nil)
	if code != http.StatusUnauthorized {
		t.Fatalf("no key: %d", code)
	}
	var envl map[string]any
	if err := json.Unmarshal(raw, &envl); err != nil {
		t.Fatalf("envelope not JSON: %s", raw)
	}
	if envl["code"] != "AUTH-401" || envl["detail"] == nil {
		t.Fatalf("wrong envelope: %s", raw)
	}

	if code, _ := e.do(t, "GET", "/api/v1/work-items", "bogus-key", nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("wrong key: %d", code)
	}
	u2, _ := e.admin.CreateUser("temp", "t@example.com", "writer", "human")
	k2, _ := e.admin.CreateAPIKey(u2.ID, "t", "")
	if code, _ := e.do(t, "GET", "/api/v1/work-items", k2.Plain, nil, nil); code != http.StatusOK {
		t.Fatalf("live second key: %d", code)
	}
	_ = e.admin.RevokeAPIKey(k2.Token.ID)
	if code, _ := e.do(t, "GET", "/api/v1/work-items", k2.Plain, nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("revoked key accepted: %d", code)
	}
	if code, _ := e.do(t, "GET", "/api/v1/work-items", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("right key: %d", code)
	}
}

func TestErrorEnvelopeShape(t *testing.T) {
	e := newSrvEnv(t)
	code, raw := e.do(t, "GET", "/api/v1/work-items/wi_nosuchthing", e.key, nil, nil)
	if code != http.StatusNotFound {
		t.Fatalf("status: %d %s", code, raw)
	}
	var envl struct {
		Code   string          `json:"code"`
		Detail string          `json:"detail"`
		Extra  json.RawMessage `json:"extra"`
	}
	if err := json.Unmarshal(raw, &envl); err != nil || envl.Code != "CORE-404" || envl.Detail == "" {
		t.Fatalf("bad envelope: %s", raw)
	}
	code, raw = e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]string{"project": "alpha", "goal": ""}, nil)
	if code != http.StatusBadRequest {
		t.Fatalf("bad create status: %d %s", code, raw)
	}
	if err := json.Unmarshal(raw, &envl); err != nil || envl.Code != "CORE-400" {
		t.Fatalf("bad envelope: %s", raw)
	}
	outsider, _ := e.admin.CreateUser("out", "out@example.com", "writer", "human")
	okey, _ := e.admin.CreateAPIKey(outsider.ID, "o", "")
	if code, raw = e.do(t, "POST", "/api/v1/users", okey.Plain,
		map[string]string{"display_name": "x", "email": "x@y", "user_type": "human"}, nil); code != http.StatusForbidden {
		t.Fatalf("non-admin on admin face: %d %s", code, raw)
	}
	if err := json.Unmarshal(raw, &envl); err != nil || envl.Code != "AUTH-403" {
		t.Fatalf("admin-face envelope: %s", raw)
	}
}

func TestClaimFlowOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	seedSessionMachine(t, e, "m1", e.adminID)
	var wi struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]any{"project": "alpha", "goal": "claim flow", "bundle_name": "demo-bundle"}, &wi); code != 201 || wi.ID == "" {
		t.Fatalf("create: %d %s", code, raw)
	}
	var reg struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]any{"project": "alpha", "goal": "registry only"}, &reg); code != 201 {
		t.Fatalf("create reg: %d %s", code, raw)
	}
	var envl struct {
		Code  string          `json:"code"`
		Extra json.RawMessage `json:"extra"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+reg.ID+"/claim", e.key,
		map[string]any{"session_id": "aaaa1111bbbb2222cccc3333dddd4444"}, &envl); code != 409 || envl.Code != "CORE-409" || !strings.Contains(string(envl.Extra), "NOT_CLAIMABLE") {
		t.Fatalf("registration claim: %d %s", code, raw)
	}
	// The answer never carries the secret nor any hash.
	if code, _ := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/claim", e.key, map[string]string{"machine_id": "m1"}, nil); code != 400 {
		t.Fatalf("a claim without a session_id: %d, want 400", code)
	}
	secret := "0123456789abcdef0123456789abcdef"
	var resp struct {
		Claim struct {
			WorkItemID         string `json:"work_item_id"`
			SessionFingerprint string `json:"session_fingerprint"`
			MachineID          string `json:"machine_id"`
			Owner              string `json:"owner"`
			BundleName         string `json:"bundle_name"`
			ClaimedAt          string `json:"claimed_at"`
		} `json:"claim"`
		WorkItem struct {
			Status             string `json:"status"`
			SessionFingerprint string `json:"session_fingerprint"`
			SessionMachine     string `json:"session_machine"`
			SessionStartedAt   string `json:"session_started_at"`
			CleanPause         bool   `json:"clean_pause"`
		} `json:"work_item"`
	}
	// idempotency_key: an older daemon still sends it; the claim ignores it.
	code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/claim", e.key,
		map[string]string{"session_id": secret, "machine_id": "m1", "idempotency_key": "http-1"}, &resp)
	if code != 200 {
		t.Fatalf("claim: %d %s", code, raw)
	}
	if resp.Claim.SessionFingerprint != api.SessionFingerprint(secret) || resp.Claim.WorkItemID != wi.ID {
		t.Fatalf("claim shape wrong: %+v", resp.Claim)
	}
	if strings.Contains(string(raw), secret) || strings.Contains(string(raw), "session_hash") {
		t.Fatalf("claim response leaks the secret or the hash: %s", raw)
	}
	if resp.Claim.BundleName != "demo-bundle" {
		t.Fatalf("claim bundle name wrong: %+v", resp.Claim)
	}
	if resp.WorkItem.Status != "running" {
		t.Fatalf("work item not running after claim: %+v", resp.WorkItem)
	}
	if resp.WorkItem.SessionFingerprint != resp.Claim.SessionFingerprint ||
		resp.WorkItem.SessionMachine != "m1" ||
		resp.WorkItem.SessionStartedAt == "" || resp.WorkItem.CleanPause {
		t.Fatalf("work item session audit fields wrong: %+v", resp.WorkItem)
	}
	var replay struct {
		Claim struct {
			SessionFingerprint string `json:"session_fingerprint"`
		} `json:"claim"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/claim", e.key,
		map[string]string{"session_id": secret, "machine_id": "m1", "owner": "op", "idempotency_key": "http-1"}, &replay); code != 200 {
		t.Fatalf("idempotent replay: %d %s", code, raw)
	}
	if replay.Claim.SessionFingerprint != resp.Claim.SessionFingerprint {
		t.Fatalf("idempotent replay returned a different session: %+v", replay.Claim)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/claim", e.key,
		map[string]string{"session_id": "ffffffffffffffffffffffffffffffff"}, &envl); code != 409 || !strings.Contains(string(envl.Extra), "ALREADY_HELD") {
		t.Fatalf("double claim not refused: %d %s", code, raw)
	}
	// The session secret is the git face's push password.
	gitURL := fmt.Sprintf("%s/git/%s.git/info/refs?service=git-upload-pack", e.ts.URL, wi.ID)
	req, _ := http.NewRequest("GET", strings.Replace(gitURL, "http://", "http://"+wi.ID+":"+secret+"@", 1), nil)
	gresp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("git info/refs: %v", err)
	}
	gresp.Body.Close()
	if gresp.StatusCode != http.StatusOK {
		t.Fatalf("git info/refs with session secret: %d", gresp.StatusCode)
	}
	req, _ = http.NewRequest("GET", strings.Replace(gitURL, "http://", "http://"+wi.ID+":nope@", 1), nil)
	gresp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("git info/refs: %v", err)
	}
	gresp.Body.Close()
	if gresp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("git info/refs with bad secret: %d", gresp.StatusCode)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi.ID+"/session-end", e.key,
		map[string]string{"session_id": secret, "status": "done", "note": "done"}, nil); code != 200 {
		t.Fatalf("session-end: %d %s", code, raw)
	}
	var ended struct {
		Status             string `json:"status"`
		SessionFingerprint string `json:"session_fingerprint"`
		CleanPause         bool   `json:"clean_pause"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/"+wi.ID, e.key, nil, &ended); code != 200 || ended.Status != "done" || ended.SessionFingerprint != "" {
		t.Fatalf("WI after session-end: %d %s %+v", code, raw, ended)
	}
	req, _ = http.NewRequest("GET", strings.Replace(gitURL, "http://", "http://"+wi.ID+":"+secret+"@", 1), nil)
	gresp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("git after wrap: %v", err)
	}
	gresp.Body.Close()
	if gresp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("git face alive after session-end: %d", gresp.StatusCode)
	}
}

func (e *srvEnv) adminProjectID(t *testing.T, name string) string {
	t.Helper()
	var id string
	if err := e.db.QueryRow(`SELECT id FROM projects WHERE name=?1`, name).Scan(&id); err != nil {
		t.Fatalf("project id: %v", err)
	}
	return id
}

func TestMemoryOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	var created struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/memories", e.key, map[string]any{
		"project": "alpha", "type": "experience.debug", "visibility": "project",
		"content": "the quick brown fox over http",
	}, &created); code != 201 || created.ID == "" {
		t.Fatalf("create memory: %d %s", code, raw)
	}
	var search struct {
		Items []map[string]any `json:"items"`
		Total int              `json:"total"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/memories/search?q=brown+fox", e.key, nil, &search); code != 200 || search.Total != 1 {
		t.Fatalf("search: %d %s", code, raw)
	}
	var meta map[string]any
	if code, raw := e.do(t, "GET", "/api/v1/memories/"+created.ID, e.key, nil, &meta); code != 200 || meta["id"] != created.ID {
		t.Fatalf("get metadata: %d %s", code, raw)
	}
	if _, has := meta["content"]; has {
		t.Fatalf("metadata face must not carry the body: %v", meta)
	}
	const dashed = "intro\n---\nnot a delimiter\n---\ntail\n"
	var dcreated struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/memories", e.key, map[string]any{
		"project": "alpha", "type": "experience.debug", "visibility": "project",
		"content": dashed,
	}, &dcreated); code != 201 || dcreated.ID == "" {
		t.Fatalf("create dashed memory: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/memories/"+dcreated.ID+"?format=content", e.key, nil, nil); code != 200 || string(raw) != dashed {
		t.Fatalf("dashed body: %d %q, want %q", code, raw, dashed)
	}
	if code, _ := e.do(t, "POST", "/api/v1/memories/"+created.ID+"/redact", e.key, nil, nil); code != 200 {
		t.Fatalf("redact: %d", code)
	}
	for _, format := range []string{"", "?format=content"} {
		if code, _ := e.do(t, "GET", "/api/v1/memories/"+created.ID+format, e.key, nil, nil); code != 404 {
			t.Fatalf("redacted memory served%s: %d", format, code)
		}
	}
	if code, raw := e.do(t, "GET", "/api/v1/memories/search?q=brown+fox", e.key, nil, &search); code != 200 || search.Total != 0 {
		t.Fatalf("redacted entry searchable: %d %s", code, raw)
	}
}

// A replay with the same key must answer the original body verbatim: the step
// summary write compares it with what it sent.
func TestMemoryDBOnlyOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	const body = "## Step summary\n\nthe wrap lesson about wallabies\n"
	post := func(content string) (int, map[string]any) {
		t.Helper()
		var out map[string]any
		code, raw := e.do(t, "POST", "/api/v1/memories", e.key, map[string]any{
			"project": "alpha", "type": "experience.wrap", "visibility": "project",
			"content": content, "idempotency_key": "wi-1/step-3",
		}, &out)
		if code != 201 {
			t.Fatalf("create: %d %s", code, raw)
		}
		return code, out
	}
	_, first := post(body)
	_, replay := post("a different body sent on the replay")
	if replay["id"] != first["id"] || replay["content_sha"] != first["content_sha"] || replay["content_len"] != first["content_len"] {
		t.Fatalf("replay = %v, want the original %v", replay, first)
	}
	id, _ := first["id"].(string)
	if code, raw := e.do(t, "GET", "/api/v1/memories/"+id+"?format=content", e.key, nil, nil); code != 200 || string(raw) != body {
		t.Fatalf("content after the replay: %d %q, want %q", code, raw, body)
	}
	var search struct {
		Total int `json:"total"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/memories/search?q=wallabies", e.key, nil, &search); code != 200 || search.Total != 1 {
		t.Fatalf("search: %d %s", code, raw)
	}
}

func TestMemoryWorkItemSlug(t *testing.T) {
	e := newSrvEnv(t)
	var wi struct {
		ID   string `json:"id"`
		Slug string `json:"slug"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]any{"project": "alpha", "goal": "attribution"}, &wi); code != 201 || wi.ID == "" || wi.Slug == "" {
		t.Fatalf("create wi: %d %s", code, raw)
	}
	for _, spelling := range []string{wi.Slug, wi.ID} {
		var m struct {
			ID         string `json:"id"`
			WorkItemID string `json:"work_item_id"`
		}
		if code, raw := e.do(t, "POST", "/api/v1/memories", e.key, map[string]any{
			"project": "alpha", "type": "fact.note", "visibility": "project",
			"content": "attributed via " + spelling, "work_item_id": spelling,
		}, &m); code != 201 || m.WorkItemID != wi.ID {
			t.Fatalf("create memory with work_item_id %q: %d %s (want canonical %s)", spelling, code, raw, wi.ID)
		}
	}
	var bare struct {
		WorkItemID *string `json:"work_item_id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/memories", e.key, map[string]any{
		"project": "alpha", "type": "fact.note", "visibility": "project",
		"content": "unattributed", "work_item_id": "",
	}, &bare); code != 201 || bare.WorkItemID != nil {
		t.Fatalf("empty work_item_id is no attribution: %d %s", code, raw)
	}
	type envelope struct {
		Code   string `json:"code"`
		Detail string `json:"detail"`
	}
	remember := func(key, project, wiRef string) (int, envelope, []byte) {
		var envl envelope
		code, raw := e.do(t, "POST", "/api/v1/memories", key, map[string]any{
			"project": project, "type": "fact.note", "visibility": "project",
			"content": "orphan", "work_item_id": wiRef,
		}, &envl)
		return code, envl, raw
	}
	for _, unknown := range []string{"alpha#999", "wi_doesnotexist", "nope#1", "garbage"} {
		if code, envl, raw := remember(e.key, "alpha", unknown); code != 404 || envl.Code != api.ErrCoreNotFound ||
			envl.Detail != "work item "+unknown {
			t.Fatalf("unknown work_item_id %q: %d %s, want 404 %s", unknown, code, raw, api.ErrCoreNotFound)
		}
	}

	if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, e.adminID); err != nil {
		t.Fatalf("project beta: %v", err)
	}
	for _, spelling := range []string{wi.Slug, wi.ID} {
		if code, envl, raw := remember(e.key, "beta", spelling); code != 400 || envl.Code != api.ErrCoreBadInput {
			t.Fatalf("cross-project work_item_id %q: %d %s, want 400 %s", spelling, code, raw, api.ErrCoreBadInput)
		}
	}

	// No existence leak: a writer of beta who is no member of alpha gets, for
	// alpha's work item, exactly the answer an unknown one gets.
	outsider, err := e.admin.CreateUser("out3", "out3@example.com", "writer", "human")
	if err != nil {
		t.Fatalf("outsider: %v", err)
	}
	okey, err := e.admin.CreateAPIKey(outsider.ID, "o3", "")
	if err != nil {
		t.Fatalf("outsider key: %v", err)
	}
	if err := e.admin.AddMember(e.adminProjectID(t, "beta"), outsider.ID, "writer"); err != nil {
		t.Fatalf("member: %v", err)
	}
	for _, pair := range [][2]string{{wi.Slug, "alpha#999"}, {wi.ID, "wi_doesnotexist"}} {
		existing, unknown := pair[0], pair[1]
		code, got, raw := remember(okey.Plain, "beta", existing)
		ucode, want, uraw := remember(okey.Plain, "beta", unknown)
		if code != 404 || got.Code != api.ErrCoreNotFound || ucode != 404 || want.Code != api.ErrCoreNotFound {
			t.Fatalf("outsider: existing %q → %d %s; unknown %q → %d %s", existing, code, raw, unknown, ucode, uraw)
		}
		if strings.Replace(got.Detail, existing, "X", 1) != strings.Replace(want.Detail, unknown, "X", 1) {
			t.Fatalf("existence leak: hidden %q detail %q vs unknown %q detail %q", existing, got.Detail, unknown, want.Detail)
		}
	}

	// Nor through the key scope: here the scope, not the membership, conceals it.
	both, err := e.admin.CreateUser("both3", "both3@example.com", "writer", "human")
	if err != nil {
		t.Fatalf("two-project writer: %v", err)
	}
	for _, p := range []string{"alpha", "beta"} {
		if err := e.admin.AddMember(e.adminProjectID(t, p), both.ID, "writer"); err != nil {
			t.Fatalf("member of %s: %v", p, err)
		}
	}
	skey, err := e.admin.CreateAPIKey(both.ID, "s3", e.adminProjectID(t, "beta"))
	if err != nil {
		t.Fatalf("beta-scoped key: %v", err)
	}
	for _, pair := range [][2]string{{wi.Slug, "alpha#999"}, {wi.ID, "wi_doesnotexist"}} {
		existing, unknown := pair[0], pair[1]
		code, got, raw := remember(skey.Plain, "beta", existing)
		ucode, want, uraw := remember(skey.Plain, "beta", unknown)
		if code != ucode || code != 404 || got.Code != api.ErrCoreNotFound || want.Code != api.ErrCoreNotFound ||
			strings.Replace(string(raw), existing, "X", 1) != strings.Replace(string(uraw), unknown, "X", 1) {
			t.Fatalf("scoped key: existing %q → %d %s; unknown %q → %d %s", existing, code, raw, unknown, ucode, uraw)
		}
	}
}

func TestAdminFaceEndpointsOverHTTP(t *testing.T) {
	e := newSrvEnv(t)
	outsider, _ := e.admin.CreateUser("plain", "plain@example.com", "writer", "human")
	okey, _ := e.admin.CreateAPIKey(outsider.ID, "o", "")

	var u struct {
		ID          string `json:"id"`
		DisplayName string `json:"display_name"`
		Role        string `json:"role"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/users/"+outsider.ID, e.key, nil, &u); code != 200 || u.ID != outsider.ID {
		t.Fatalf("users get: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/users/usr_nosuch", e.key, nil, nil); code != 404 {
		t.Fatalf("users get unknown: %d %s", code, raw)
	}
	if code, raw := e.do(t, "PATCH", "/api/v1/users/"+outsider.ID, e.key,
		map[string]string{"display_name": "renamed", "role": "admin"}, &u); code != 200 || u.DisplayName != "renamed" || u.Role != "admin" {
		t.Fatalf("users patch: %d %s", code, raw)
	}
	if code, _ := e.do(t, "PATCH", "/api/v1/users/"+outsider.ID, e.key, map[string]string{}, nil); code != 400 {
		t.Fatalf("users patch empty body: %d", code)
	}
	if code, _ := e.do(t, "PATCH", "/api/v1/users/"+outsider.ID, e.key, map[string]string{"role": "bogus"}, nil); code != 400 {
		t.Fatalf("users patch bad role: %d", code)
	}
	if code, _ := e.do(t, "PATCH", "/api/v1/users/"+outsider.ID, e.key, map[string]string{"role": "writer"}, nil); code != 200 {
		t.Fatalf("users patch back to writer: %d", code)
	}

	issued, _ := e.admin.CreateAPIKey(outsider.ID, "listed", "")
	var keys struct {
		Items []struct {
			ID     string `json:"id"`
			UserID string `json:"user_id"`
		} `json:"items"`
		Total int `json:"total"`
	}
	code, raw := e.do(t, "GET", "/api/v1/api-keys", e.key, nil, &keys)
	if code != 200 || keys.Total < 2 {
		t.Fatalf("api-keys list: %d %s total=%d", code, raw, keys.Total)
	}
	if strings.Contains(string(raw), issued.Plain) || strings.Contains(string(raw), "key_hash") {
		t.Fatalf("api-keys list leaks material: %s", raw)
	}
	found := false
	for _, k := range keys.Items {
		if k.ID == issued.Token.ID {
			found = true
		}
	}
	if !found {
		t.Fatalf("issued key not listed: %s", raw)
	}

	var p struct {
		ID          string `json:"id"`
		Description string `json:"description"`
		Members     []struct {
			UserID string `json:"user_id"`
			Role   string `json:"role"`
		} `json:"members"`
	}
	if code, raw := e.do(t, "PATCH", "/api/v1/projects/alpha", e.key,
		map[string]any{"description": "first"}, &p); code != 200 || p.Description != "first" {
		t.Fatalf("projects patch description: %d %s", code, raw)
	}
	// Removal runs after upsert, so alpha never lacks a maintainer.
	u2, _ := e.admin.CreateUser("maint", "maint@example.com", "writer", "human")
	mk, _ := e.admin.CreateAPIKey(u2.ID, "m", "")
	if code, raw := e.do(t, "PATCH", "/api/v1/projects/alpha", e.key,
		map[string]any{"members": []map[string]string{{"user_id": u2.ID, "role": "maintainer"}},
			"remove_members": []string{e.adminID}}, &p); code != 200 || len(p.Members) != 1 || p.Members[0].UserID != u2.ID {
		t.Fatalf("members add: %d %s", code, raw)
	}
	if code, raw := e.do(t, "PATCH", "/api/v1/projects/alpha", mk.Plain,
		map[string]any{"description": "by the maintainer"}, &p); code != 200 || p.Description != "by the maintainer" {
		t.Fatalf("maintainer patch: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", "/api/v1/projects/alpha", mk.Plain, nil, &p); code != 200 || p.ID == "" {
		t.Fatalf("member gets project: %d %s", code, raw)
	}
	if code, _ := e.do(t, "GET", "/api/v1/projects/alpha", okey.Plain, nil, nil); code != 404 {
		t.Fatalf("outsider gets project: %d (want the hidden 404)", code)
	}
	if code, _ := e.do(t, "PATCH", "/api/v1/projects/alpha", e.key,
		map[string]any{"members": []map[string]string{{"user_id": u2.ID, "role": "owner"}}}, nil); code != 400 {
		t.Fatalf("bad member role: %d", code)
	}
	if code, _ := e.do(t, "PATCH", "/api/v1/projects/alpha", e.key,
		map[string]any{"members": []map[string]string{{"user_id": "usr_nosuch", "role": "writer"}}}, nil); code != 404 {
		t.Fatalf("unknown member user: %d", code)
	}
	if code, raw := e.do(t, "PATCH", "/api/v1/projects/alpha", e.key,
		map[string]any{"remove_members": []string{u2.ID}}, nil); code != 409 || !strings.Contains(string(raw), "LAST_MAINTAINER") {
		t.Fatalf("removing the last maintainer: %d %s, want 409 LAST_MAINTAINER", code, raw)
	}
	if code, raw := e.do(t, "PATCH", "/api/v1/projects/alpha", e.key,
		map[string]any{"members": []map[string]string{{"user_id": e.adminID, "role": "maintainer"}},
			"remove_members": []string{u2.ID}}, &p); code != 200 || len(p.Members) != 1 || p.Members[0].UserID != e.adminID {
		t.Fatalf("members remove: %d %s", code, raw)
	}
	if code, _ := e.do(t, "PATCH", "/api/v1/projects/alpha", mk.Plain, map[string]any{}, nil); code != 403 {
		t.Fatalf("removed maintainer still patches: %d", code)
	}
	if code, _ := e.do(t, "GET", "/api/v1/projects/alpha", mk.Plain, nil, nil); code != 404 {
		t.Fatalf("removed member still gets project: %d", code)
	}
	if code, _ := e.do(t, "PATCH", "/api/v1/projects/alpha", okey.Plain, map[string]any{}, nil); code != 403 {
		t.Fatalf("writer patches project: %d", code)
	}
	if code, _ := e.do(t, "PATCH", "/api/v1/projects/nope", e.key, map[string]any{}, nil); code != 404 {
		t.Fatalf("unknown project patch: %d", code)
	}

	var bk struct {
		Backup string `json:"backup"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/admin/backup", e.key, map[string]any{}, &bk); code != 200 || bk.Backup == "" {
		t.Fatalf("backup: %d %s", code, raw)
	}
	if _, err := os.Stat(filepath.Join(e.dataDir, "backups", bk.Backup)); err != nil {
		t.Fatalf("snapshot file missing: %v", err)
	}

	for _, tc := range []struct {
		method, path string
		body         any
	}{
		{"GET", "/api/v1/users/" + outsider.ID, nil},
		{"PATCH", "/api/v1/users/" + outsider.ID, map[string]string{"display_name": "x"}},
		{"GET", "/api/v1/api-keys", nil},
		{"POST", "/api/v1/admin/backup", map[string]any{}},
	} {
		if code, raw := e.do(t, tc.method, tc.path, okey.Plain, tc.body, nil); code != 403 {
			t.Fatalf("non-admin %s %s: %d %s", tc.method, tc.path, code, raw)
		}
	}
}

// The CLI sends the scope as project_id: the key must not be minted global.
func TestApiKeyScopeField(t *testing.T) {
	e := newSrvEnv(t)
	if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, e.adminID); err != nil {
		t.Fatal(err)
	}
	var wi struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]any{"project": "alpha", "goal": "alpha wi", "bundle_name": "b"}, &wi); code != 201 {
		t.Fatalf("alpha wi: %d %s", code, raw)
	}
	alphaID := wi.ID
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]any{"project": "beta", "goal": "beta wi", "bundle_name": "b"}, &wi); code != 201 {
		t.Fatalf("beta wi: %d %s", code, raw)
	}
	betaID := wi.ID

	target, _ := e.admin.CreateUser("scoped", "scoped@example.com", "writer", "human")
	// A writer on alpha, so that scoping alone keeps the key off beta (a plain
	// membership denial would be a 404).
	if err := e.admin.AddMember(e.adminProjectID(t, "alpha"), target.ID, "writer"); err != nil {
		t.Fatal(err)
	}
	if err := e.admin.AddMember(e.adminProjectID(t, "beta"), target.ID, "writer"); err != nil {
		t.Fatal(err)
	}
	// The real client, which sends project_id, against the real server.
	client := aihubclient.New(e.ts.URL, e.key)
	raw, err := client.CreateApiKey(aihubclient.ApiKeyCreateRequest{UserID: target.ID, ProjectID: strPtrTest("alpha")})
	if err != nil {
		t.Fatalf("client create key: %v", err)
	}
	var issued struct {
		Plain string `json:"plain"`
	}
	if err := json.Unmarshal(raw, &issued); err != nil || issued.Plain == "" {
		t.Fatalf("no plaintext in issue response: %s", raw)
	}
	// On another project's work item the key sees what an unknown reference gets:
	// the scope mismatch conceals the object.
	if code, _ := e.do(t, "GET", "/api/v1/work-items/"+alphaID, issued.Plain, nil, nil); code != 200 {
		t.Fatalf("scoped key denied on its own project: %d", code)
	}
	code, raw := e.do(t, "GET", "/api/v1/work-items/"+betaID, issued.Plain, nil, nil)
	if code != 404 {
		t.Fatalf("scoped key reached another project: %d %s", code, raw)
	} else if c, _ := errEnvelope(t, raw); c != api.ErrCoreNotFound {
		t.Fatalf("scoped key on another project's WI: %s", raw)
	}
}

func strPtrTest(s string) *string { return &s }

// A plain search must not grow an excerpt key.
func TestMemorySearchExcerpt(t *testing.T) {
	e := newSrvEnv(t)
	if code, raw := e.do(t, "POST", "/api/v1/memories", e.key, map[string]any{
		"project": "alpha", "type": "experience.debug", "visibility": "project",
		"content": "the lesson about bounded retry ladders",
	}, nil); code != 201 {
		t.Fatalf("create memory: %d %s", code, raw)
	}

	var plain struct {
		Items []map[string]any `json:"items"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/memories/search?q=ladders", e.key, nil, &plain); code != 200 || len(plain.Items) != 1 {
		t.Fatalf("plain search: %d %s", code, raw)
	}
	if _, has := plain.Items[0]["content_excerpt"]; has {
		t.Fatalf("plain search must not carry an excerpt: %v", plain.Items[0])
	}

	var with struct {
		Items []struct {
			ID             string `json:"id"`
			ContentExcerpt string `json:"content_excerpt"`
		} `json:"items"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/memories/search?q=ladders&excerpt=9", e.key, nil, &with); code != 200 || len(with.Items) != 1 {
		t.Fatalf("excerpt search: %d %s", code, raw)
	}
	if with.Items[0].ContentExcerpt != "the lesso" {
		t.Fatalf("content_excerpt = %q, want the first 9 runes", with.Items[0].ContentExcerpt)
	}

}

// doSigned signs the five-line form without X-PF-Nonce, the one a host older than
// its AIHub signs, so every test using it pins that the form is still accepted and
// replay-checked. priv == nil sends no X-PF-* header at all.
func (e *srvEnv) doSigned(t *testing.T, method, path, key, machineID string, priv ed25519.PrivateKey, ts int64, body any) (int, []byte) {
	t.Helper()
	return e.doSignedTo(t, e.ts.URL, method, path, key, machineID, priv, ts, body)
}

func (e *srvEnv) doSignedNonce(t *testing.T, method, path, key, machineID string, priv ed25519.PrivateKey, ts int64, nonce string, body any) (int, []byte) {
	t.Helper()
	return e.doSignedWith(t, e.ts.URL, method, path, key, machineID, priv, ts, nonce, body)
}

// doSignedTo is doSigned against an explicit base URL.
func (e *srvEnv) doSignedTo(t *testing.T, baseURL, method, path, key, machineID string, priv ed25519.PrivateKey, ts int64, body any) (int, []byte) {
	t.Helper()
	return e.doSignedWith(t, baseURL, method, path, key, machineID, priv, ts, "", body)
}

func (e *srvEnv) doSignedWith(t *testing.T, baseURL, method, path, key, machineID string, priv ed25519.PrivateKey, ts int64, nonce string, body any) (int, []byte) {
	t.Helper()
	var raw []byte
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		raw = b
	}
	req, err := http.NewRequest(method, baseURL+path, bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if priv != nil {
		if ts == 0 {
			ts = time.Now().Unix()
		}
		// The signature covers r.URL.Path, never the query.
		signPath := path
		if i := strings.IndexByte(signPath, '?'); i >= 0 {
			signPath = signPath[:i]
		}
		req.Header.Set(machinesign.HeaderMachineID, machineID)
		req.Header.Set(machinesign.HeaderTimestamp, strconv.FormatInt(ts, 10))
		if nonce != "" {
			req.Header.Set(machinesign.HeaderNonce, nonce)
		}
		req.Header.Set(machinesign.HeaderSignature, machinesign.Sign(priv, method, signPath, raw, ts, machineID, nonce))
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	defer resp.Body.Close()
	var buf bytes.Buffer
	if _, err := buf.ReadFrom(resp.Body); err != nil {
		t.Fatalf("read: %v", err)
	}
	return resp.StatusCode, buf.Bytes()
}

func machineKey(t *testing.T) (string, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(pub), priv
}

func TestPatchRecordsRequestingUserAsActor(t *testing.T) {
	e := newSrvEnv(t)
	var created map[string]any
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]string{"project": "alpha", "goal": "patch actor"}, &created); code != http.StatusCreated {
		t.Fatalf("create WI: %d %s", code, raw)
	}
	id, _ := created["id"].(string)
	if id == "" {
		t.Fatalf("create WI answer: %v", created)
	}
	patcherID, patcherKey := memberUser(t, e, "w82-patcher", "writer")
	if code, raw := e.do(t, "PATCH", "/api/v1/work-items/"+id, patcherKey,
		map[string]any{"priority": api.PriorityHigh}, nil); code != http.StatusOK {
		t.Fatalf("PATCH: %d %s", code, raw)
	}
	_, events := wiEvents(t, e, id)
	updated := eventsOfType(events, "wi_content_updated")
	if len(updated) != 1 {
		t.Fatalf("wi_content_updated events: %v, want exactly one", events)
	}
	if got := updated[0]["actor"]; got != patcherID {
		t.Fatalf("wi_content_updated actor = %#v, want the requesting user %q", got, patcherID)
	}
	if payload, _ := updated[0]["payload"].(map[string]any); len(payload) != 0 {
		t.Fatalf("wi_content_updated payload changed: %v", updated[0]["payload"])
	}
}

func TestAdminListTotalIsTheRowCount(t *testing.T) {
	e := newSrvEnv(t)
	var before struct {
		Items []json.RawMessage `json:"items"`
		Total int               `json:"total"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/projects", e.key, nil, &before); code != 200 {
		t.Fatalf("list projects: %d %s", code, raw)
	}
	for i := 0; len(before.Items)+i < 201; i++ {
		if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: fmt.Sprintf("cap-%03d", i)}, e.adminID); err != nil {
			t.Fatal(err)
		}
	}
	var list struct {
		Items []json.RawMessage `json:"items"`
		Total int               `json:"total"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/projects", e.key, nil, &list); code != 200 {
		t.Fatalf("list projects: %d %s", code, raw)
	}
	if len(list.Items) != 200 || list.Total != 201 {
		t.Fatalf("projects list: %d items total %d, want the 200 page and total 201", len(list.Items), list.Total)
	}
}
