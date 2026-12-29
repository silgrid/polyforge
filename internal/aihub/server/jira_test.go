package server

// carries: internal/aihub/server/jira*.go, internal/aihub/jira/*, internal/aihub/core/jira.go

import (
	"bytes"
	"context"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/jira/jiratest"
	"github.com/silgrid/polyforge/internal/common/api"
)

const jiraHub = "https://hub.example.com"

type jiraEnv struct {
	*srvEnv
	fake  *jiratest.Fake
	later atomic.Int64
}

// newJiraEnv is an AIHub with the Jira app registered. Nothing is synced until sync is called.
func newJiraEnv(t *testing.T) *jiraEnv {
	t.Helper()
	e := &jiraEnv{srvEnv: newSrvEnv(t), fake: jiratest.New(t)}
	e.aim(e.srv)
	e.register(t, jiratest.ClientID)
	return e
}

func (e *jiraEnv) aim(s *Server) {
	s.jira.authURL, s.jira.apiURL = e.fake.URL, e.fake.URL
	s.jira.now = func() time.Time { return time.Now().Add(time.Duration(e.later.Load())) }
}

// restart gives the store a new server, which knows what is on disk alone.
func (e *jiraEnv) restart(t *testing.T) {
	e.ts.Close()
	e.srv = New(e.db, e.dataDir, e.srv.Git)
	e.aim(e.srv)
	e.ts = httptest.NewServer(e.srv)
	t.Cleanup(e.ts.Close)
}

func (e *jiraEnv) call(t *testing.T, want int, method, path, key string, body, out any) string {
	t.Helper()
	code, raw := e.do(t, method, path, key, body, out)
	if code != want {
		t.Fatalf("%s %s: %d %s, want %d", method, path, code, raw, want)
	}
	return string(raw)
}

func (e *jiraEnv) register(t *testing.T, id string) {
	t.Helper()
	e.call(t, 200, "PUT", "/api/v1/jira", e.key, api.JiraApp{URL: jiraHub + "/", ClientID: id, ClientSecret: jiratest.Secret}, nil)
}

func (e *jiraEnv) status(t *testing.T, key string) (out api.JiraStatus) {
	t.Helper()
	e.call(t, 200, "GET", "/api/v1/jira", key, nil, &out)
	return out
}

func (e *jiraEnv) state(t *testing.T, key string) string {
	t.Helper()
	var out api.JiraLink
	e.call(t, 200, "POST", "/api/v1/jira/link", key, nil, &out)
	at, err := url.Parse(out.URL)
	if err != nil {
		t.Fatal(err)
	}
	return at.Query().Get("state")
}

// browse opens an address as a browser with no login.
func (e *jiraEnv) browse(t *testing.T, path string) (int, string) {
	t.Helper()
	resp, err := http.Get(e.ts.URL + path)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, string(raw)
}

func (e *jiraEnv) callback(t *testing.T, state, code string) string {
	t.Helper()
	_, page := e.browse(t, "/api/v1/jira/callback?"+url.Values{"state": {state}, "code": {code}}.Encode())
	return page
}

// link connects the user of key as name in Jira.
func (e *jiraEnv) link(t *testing.T, key, name string, sites ...string) {
	t.Helper()
	if sites == nil {
		sites = []string{"c1"}
	}
	if page := e.callback(t, e.state(t, key), e.fake.Person(name, sites...)); !strings.Contains(page, "已把 Jira 的"+name+"连到") {
		t.Fatalf("connecting %s: %s", name, page)
	}
}

func platform(change func(*api.ProjectJira)) api.ProjectJira {
	p := api.ProjectJira{CloudID: "c1", SiteURL: "https://example.atlassian.net", JiraID: "10000", JiraKey: "PLAT", JiraName: "平台组", TypeID: "3", TypeName: "Task"}
	if change != nil {
		change(&p)
	}
	return p
}

func (e *jiraEnv) pick(t *testing.T, project string, p api.ProjectJira) {
	t.Helper()
	e.call(t, 200, "PUT", "/api/v1/projects/"+project+"/jira", e.key, p, nil)
}

// member is a writer of alpha who connected Jira under the same name.
func (e *jiraEnv) member(t *testing.T, name string) (id, key string) {
	t.Helper()
	id, key = memberUser(t, e.srvEnv, name, "writer")
	e.link(t, key, name)
	return id, key
}

func (e *jiraEnv) files(t *testing.T, key, goal string) string {
	t.Helper()
	var out struct{ ID string }
	e.call(t, 201, "POST", "/api/v1/work-items", key, map[string]any{"project": "alpha", "goal": goal}, &out)
	return out.ID
}

func (e *jiraEnv) sync() { e.srv.syncJira(context.Background()) }

func (e *jiraEnv) wait(d time.Duration) { e.later.Add(int64(d)) }

func (e *jiraEnv) moves(t *testing.T, wi, status string) {
	t.Helper()
	e.sql(t, `UPDATE work_items SET status=?2, updated_at=?3 WHERE id=?1`, wi, status, core.Now())
}

func (e *jiraEnv) shown(t *testing.T, wi string) *api.JiraIssue {
	t.Helper()
	var out struct{ Jira *api.JiraIssue }
	e.call(t, 200, "GET", "/api/v1/work-items/"+wi, e.key, nil, &out)
	return out.Jira
}

// issue is the one issue of a ticket that is synced and shows no error.
func (e *jiraEnv) issue(t *testing.T, wi string) jiratest.Issue {
	t.Helper()
	shown := e.shown(t, wi)
	if shown == nil || shown.Key == "" || shown.Error != "" || shown.URL != "https://example.atlassian.net/browse/"+shown.Key {
		t.Fatalf("%s shows %+v", wi, shown)
	}
	return e.fake.Issue(shown.Key)
}

func (e *jiraEnv) titles() string {
	var out []string
	for _, i := range e.fake.Issues() {
		out = append(out, i.By+":"+i.Title)
	}
	return strings.Join(out, " ")
}

// did is what Jira was asked since the last time, without the calls that only read.
func (e *jiraEnv) did() string {
	var out []string
	for _, c := range e.fake.Calls() {
		if c.Op != "status" && c.Op != "transitions" {
			out = append(out, c.Op)
		}
	}
	return strings.Join(out, " ")
}

func (e *jiraEnv) shows(t *testing.T, wi, key, why string) {
	t.Helper()
	got := e.shown(t, wi)
	if got == nil || got.Key != key || got.Error != why {
		t.Fatalf("the ticket shows %+v, want %q %q", got, key, why)
	}
}

func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var out bytes.Buffer
	log.SetOutput(&out)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	return &out
}

func TestJiraConnectIsForAdmins(t *testing.T) {
	e := newJiraEnv(t)
	_, zhang := e.member(t, "张三")
	other := api.JiraApp{URL: jiraHub, ClientID: "another", ClientSecret: "s"}
	e.call(t, 403, "PUT", "/api/v1/jira", zhang, other, nil)
	e.call(t, 403, "DELETE", "/api/v1/jira", zhang, nil, nil)
	if got, want := e.status(t, zhang), (api.JiraStatus{Connected: true, URL: jiraHub, ClientID: jiratest.ClientID, Name: "张三"}); got != want {
		t.Fatalf("a member sees %+v, want %+v", got, want)
	}
	if info, err := os.Stat(filepath.Join(e.dataDir, JiraFile)); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the login file: %v %v", info, err)
	}
	e.register(t, jiratest.ClientID)
	if got := e.status(t, zhang); got.Name != "张三" || got.Broken {
		t.Fatalf("the same app again: %+v", got)
	}
	e.register(t, "another")
	if got := e.status(t, zhang); got.Name != "张三" || !got.Broken || got.ClientID != "another" {
		t.Fatalf("after another app: %+v, want a login to renew", got)
	}
	e.call(t, 200, "DELETE", "/api/v1/jira", e.key, nil, nil)
	if got := e.status(t, zhang); got != (api.JiraStatus{}) {
		t.Fatalf("after the disconnect: %+v", got)
	}
	if _, err := os.Stat(filepath.Join(e.dataDir, JiraFile)); !os.IsNotExist(err) {
		t.Fatalf("the login file is still there: %v", err)
	}
	e.call(t, 409, "POST", "/api/v1/jira/link", zhang, nil, nil)

	e.register(t, jiratest.ClientID)
	e.call(t, 403, "PUT", "/api/v1/projects/alpha/jira", zhang, platform(nil), nil)
	e.pick(t, "alpha", platform(nil))
	var got api.ProjectJira
	e.call(t, 200, "GET", "/api/v1/projects/alpha/jira", zhang, nil, &got)
	if got != platform(nil) {
		t.Fatalf("the project goes to %+v", got)
	}
	e.call(t, 403, "DELETE", "/api/v1/projects/alpha/jira", zhang, nil, nil)
	e.call(t, 200, "DELETE", "/api/v1/projects/alpha/jira", e.key, nil, nil)
	var none api.ProjectJira
	e.call(t, 200, "GET", "/api/v1/projects/alpha/jira", zhang, nil, &none)
	if none != (api.ProjectJira{}) {
		t.Fatalf("after 不同步 the project goes to %+v", none)
	}
}

func TestJiraLinkIsUsedOnce(t *testing.T) {
	e := newJiraEnv(t)
	_, zhang := memberUser(t, e.srvEnv, "zhang", "writer")
	const over = "这个链接用过了或过期了"
	refused := func(name, state, want string) {
		t.Helper()
		page := e.callback(t, state, e.fake.Person("李四", "c1"))
		if !strings.Contains(page, want) || e.status(t, zhang).Name != "" {
			t.Fatalf("%s: %s %+v", name, page, e.status(t, zhang))
		}
	}
	refused("an unknown state", "x", over)
	refused("no state", "", over)
	late := e.state(t, zhang)
	e.wait(jiraStateTTL)
	refused("a late state", late, over)

	state := e.state(t, zhang)
	if _, page := e.browse(t, "/api/v1/jira/callback?error=access_denied&error_description=User+did+not+consent&state="+state); !strings.Contains(page, "没有授权") {
		t.Fatalf("a refusal: %s", page)
	}
	refused("the state of a refusal", state, over)
	state = e.state(t, zhang)
	if page := e.callback(t, state, "wrong"); !strings.Contains(page, "refresh_token is invalid") {
		t.Fatalf("a wrong code: %s", page)
	}
	if page := e.callback(t, e.state(t, zhang), e.fake.Person("李四")); !strings.Contains(page, "没有能用的 Jira 站点") {
		t.Fatalf("a login with no site: %s", page)
	}
	state = e.state(t, zhang)
	if page := e.callback(t, state, e.fake.Person("张<三>", "c1")); !strings.Contains(page, "已把 Jira 的张&lt;三&gt;连到 Polyforge 的zhang") {
		t.Fatalf("connected: %s", page)
	}
	if page := e.callback(t, state, e.fake.Person("李四", "c1")); !strings.Contains(page, over) || e.status(t, zhang).Name != "张<三>" {
		t.Fatalf("a used state: %s", page)
	}
}

func TestJiraAnswersNoSecret(t *testing.T) {
	logged := captureLog(t)
	e := newJiraEnv(t)
	_, zhang := e.member(t, "张三")
	e.pick(t, "alpha", platform(nil))
	wi := e.files(t, zhang, "one")
	var said strings.Builder
	round := func() {
		e.sync()
		for _, path := range []string{"/api/v1/jira", "/api/v1/projects/alpha/jira", "/api/v1/jira/projects", "/api/v1/jira/projects/c1/10000",
			"/api/v1/work-items/" + wi, "/api/v1/work-items/" + wi + "/jira"} {
			_, raw := e.do(t, "GET", path, zhang, nil, nil)
			said.Write(raw)
		}
		said.WriteString(e.callback(t, e.state(t, zhang), "wrong"))
	}
	round()
	for _, status := range []int{0, 400, 429, 500, 403} {
		e.fake.Fault(func(jiratest.Call) *jiratest.Answer { return &jiratest.Answer{Status: status, Body: "{}"} })
		e.moves(t, wi, "running")
		e.wait(2 * time.Hour)
		round()
	}
	raw, err := os.ReadFile(filepath.Join(e.dataDir, JiraFile))
	if err != nil || !bytes.Contains(raw, []byte("access-token-")) || !bytes.Contains(raw, []byte(jiratest.Secret)) {
		t.Fatalf("the login file: %v", err)
	}
	for _, secret := range []string{jiratest.Secret, "access-token-", "refresh-token-"} {
		if strings.Contains(said.String(), secret) {
			t.Errorf("an answer carries %s", secret)
		}
		if strings.Contains(logged.String(), secret) {
			t.Errorf("the log carries %s", secret)
		}
	}
	if !strings.Contains(logged.String(), "jira") {
		t.Error("a failed round is not logged")
	}
	if e.status(t, zhang).ClientID != jiratest.ClientID {
		t.Error("the answer lost the client id")
	}
}

func TestJiraKeepsBothTokensRefreshedAtOnce(t *testing.T) {
	e := newJiraEnv(t)
	zhang, _ := e.member(t, "张三")
	li, _ := e.member(t, "李四")
	e.wait(2 * time.Hour)
	e.fake.Calls()
	var refreshing sync.WaitGroup
	for _, user := range []string{zhang, li, zhang, li} {
		refreshing.Go(func() {
			if _, err := e.srv.jiraLogin(context.Background(), user); err != nil {
				t.Error(err)
			}
		})
	}
	refreshing.Wait()
	if got := e.did(); got != "token token" {
		t.Fatalf("two people refreshed with %q", got)
	}
	e.restart(t)
	e.wait(2 * time.Hour)
	for _, user := range []string{zhang, li} {
		if _, err := e.srv.jiraLogin(context.Background(), user); err != nil {
			t.Fatalf("after the restart: %v", err)
		}
	}
}

func TestJiraRefreshesOnlyAnExpiredToken(t *testing.T) {
	e := newJiraEnv(t)
	zhang, key := e.member(t, "张三")
	e.fake.Calls()
	login := func() {
		t.Helper()
		if _, err := e.srv.jiraLogin(context.Background(), zhang); err != nil {
			t.Fatal(err)
		}
	}
	login()
	e.wait(50 * time.Minute)
	login()
	if got := e.did(); got != "" {
		t.Fatalf("a valid token was refreshed: %q", got)
	}
	e.wait(10 * time.Minute)
	stopped, stop := context.WithCancel(context.Background())
	stop()
	if _, err := e.srv.jiraLogin(stopped, zhang); err != nil {
		t.Fatalf("a refresh as the server stops: %v", err)
	}
	login()
	if got := e.did(); got != "token" {
		t.Fatalf("an expired token: %q, want one refresh", got)
	}
	e.wait(2 * time.Hour)
	for body, status := range map[string]int{`{"error":"access_denied","error_description":"Unauthorized"}`: 401, `{"error":"invalid_grant"}`: 400} {
		e.fake.Fault(func(jiratest.Call) *jiratest.Answer { return &jiratest.Answer{Status: status, Body: body} })
		if _, err := e.srv.jiraLogin(context.Background(), zhang); err == nil || e.status(t, key).Broken {
			t.Fatalf("a refresh answered %d %s: %v, want a failure that keeps the login", status, body, err)
		}
	}
	e.fake.Heal()
	login()
	for name, end := range map[string]func(){
		"unauthorized_client": func() { e.fake.Revoke("张三") },
		"invalid_grant": func() {
			e.fake.Fault(func(jiratest.Call) *jiratest.Answer {
				return &jiratest.Answer{Status: 403, Body: `{"error":"invalid_grant","error_description":"Unknown or invalid refresh token."}`}
			})
		},
	} {
		end()
		e.wait(2 * time.Hour)
		if _, err := e.srv.jiraLogin(context.Background(), zhang); err == nil || !e.status(t, key).Broken {
			t.Fatalf("a login ended with %s: %v, want it broken", name, err)
		}
		e.fake.Heal()
		e.link(t, key, "张三")
		if e.status(t, key).Broken {
			t.Fatalf("%s: still broken after connecting again", name)
		}
	}
}
