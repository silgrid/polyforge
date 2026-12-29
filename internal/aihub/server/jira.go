package server

import (
	"context"
	"encoding/json"
	"errors"
	"html/template"
	"io/fs"
	"log"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/jira"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/atomicfile"
)

// JiraFile holds the app's secret and everybody's tokens in the data directory; no snapshot carries it.
const JiraFile = "jira.json"

const jiraStateTTL = 10 * time.Minute

type jiraFile struct {
	URL          string               `json:"url"`
	ClientID     string               `json:"client_id"`
	ClientSecret string               `json:"client_secret"`
	Logins       map[string]jiraLogin `json:"logins"`
}

type jiraLogin struct {
	Access  string      `json:"access"`
	Refresh string      `json:"refresh"`
	Expires time.Time   `json:"expires"`
	Sites   []jira.Site `json:"sites"`
}

type jiraState struct {
	user  string
	until time.Time
}

type jiraLink struct {
	authURL, apiURL string
	now             func() time.Time
	path            string

	// mu guards the whole file and is held through a refresh, which spends the token it sends.
	mu     sync.Mutex
	loaded bool
	file   *jiraFile
	states map[string]jiraState
}

// jiraSays is an error in the reader's own words.
type jiraSays string

func (e jiraSays) Error() string { return string(e) }

const (
	errJiraNone   = jiraSays("你还没有连接 Jira，请在「设置 › AIHub › 连接」里点「连接我的 Jira」")
	errJiraBroken = jiraSays("你的 Jira 登录失效了，请在「设置 › AIHub › 连接」里重新连接")
)

// jiraWhy is what a person reads of err: AIHub's words, Jira's own, or that it is out of reach.
func jiraWhy(err error) string {
	var says jiraSays
	var refused *jira.Error
	switch {
	case errors.As(err, &says):
		return says.Error()
	case errors.As(err, &refused):
		return refused.Error()
	}
	return "连不上 Jira"
}

func newJiraLink(dataDir string) *jiraLink {
	return &jiraLink{authURL: jira.AuthURL, apiURL: jira.APIURL, now: time.Now, path: filepath.Join(dataDir, JiraFile), states: map[string]jiraState{}}
}

func (s *Server) jiraRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/v1/jira", s.auth(s.hJira))
	m.HandleFunc("PUT /api/v1/jira", s.authAdmin(s.hConnectJira))
	m.HandleFunc("DELETE /api/v1/jira", s.authAdmin(s.hDisconnectJira))
	m.HandleFunc("POST /api/v1/jira/link", s.auth(s.hLinkJira))
	m.HandleFunc("DELETE /api/v1/jira/link", s.auth(s.hUnlinkJira))
	m.HandleFunc("GET /api/v1/jira/callback", s.hJiraCallback)
	m.HandleFunc("GET /api/v1/jira/projects", s.auth(s.hJiraProjects))
	m.HandleFunc("GET /api/v1/jira/projects/{cloud}/{id}", s.auth(s.hJiraOptions))
	m.HandleFunc("GET /api/v1/projects/{id}/jira", s.auth(s.hProjectJira))
	m.HandleFunc("PUT /api/v1/projects/{id}/jira", s.auth(s.hSetProjectJira))
	m.HandleFunc("DELETE /api/v1/projects/{id}/jira", s.auth(s.hUnsetProjectJira))
	m.HandleFunc("GET /t/{project}/{seq}", hTicketAddress)
}

// open is the file, nil when no app is registered. The caller holds mu, here and in save.
func (l *jiraLink) open() (*jiraFile, error) {
	if l.loaded {
		return l.file, nil
	}
	raw, err := os.ReadFile(l.path)
	if errors.Is(err, fs.ErrNotExist) {
		l.loaded = true
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	f := &jiraFile{}
	if err := json.Unmarshal(raw, f); err != nil {
		return nil, err
	}
	l.loaded, l.file = true, f
	return f, nil
}

func (l *jiraLink) save(f *jiraFile) error {
	l.loaded, l.file = true, f
	raw, err := json.Marshal(f)
	if err != nil {
		return err
	}
	return atomicfile.Write(l.path, raw, 0o600)
}

func (l *jiraLink) app(f *jiraFile) jira.App {
	return jira.App{AuthURL: l.authURL, APIURL: l.apiURL, ID: f.ClientID, Secret: f.ClientSecret, Callback: f.URL + "/api/v1/jira/callback"}
}

func (s *Server) hJira(w http.ResponseWriter, r *http.Request, idn *identity) error {
	s.jira.mu.Lock()
	defer s.jira.mu.Unlock()
	f, err := s.jira.open()
	if err != nil {
		return err
	}
	if f == nil {
		return reply(w, http.StatusOK, api.JiraStatus{})
	}
	out := api.JiraStatus{Connected: true, URL: f.URL, ClientID: f.ClientID}
	if out.Name, out.Broken, err = s.Jira.Login(idn.UserID); err != nil {
		return err
	}
	return reply(w, http.StatusOK, out)
}

func (s *Server) hConnectJira(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.JiraApp
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	s.jira.mu.Lock()
	defer s.jira.mu.Unlock()
	old, err := s.jira.open()
	if err != nil {
		return err
	}
	f := &jiraFile{URL: strings.TrimRight(strings.TrimSpace(req.URL), "/"), ClientID: strings.TrimSpace(req.ClientID),
		ClientSecret: strings.TrimSpace(req.ClientSecret), Logins: map[string]jiraLogin{}}
	// A token belongs to the app it was given to.
	same := old != nil && old.ClientID == f.ClientID
	if same {
		f.Logins = old.Logins
	}
	if err := s.jira.save(f); err != nil {
		return err
	}
	if !same {
		if err := s.Jira.BreakAll(); err != nil {
			return err
		}
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) hDisconnectJira(w http.ResponseWriter, r *http.Request, idn *identity) error {
	s.jira.mu.Lock()
	defer s.jira.mu.Unlock()
	if err := os.Remove(s.jira.path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	s.jira.loaded, s.jira.file = true, nil
	if err := s.Jira.Clear(); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) hLinkJira(w http.ResponseWriter, r *http.Request, idn *identity) error {
	state, err := core.NewSecret(24)
	if err != nil {
		return err
	}
	l := s.jira
	l.mu.Lock()
	defer l.mu.Unlock()
	f, err := l.open()
	if err != nil {
		return err
	}
	if f == nil {
		return jiraRefusal(jiraSays("这个 AIHub 还没有接上 Jira"))
	}
	now := l.now()
	maps.DeleteFunc(l.states, func(_ string, st jiraState) bool { return !now.Before(st.until) })
	l.states[state] = jiraState{user: idn.UserID, until: now.Add(jiraStateTTL)}
	return reply(w, http.StatusOK, api.JiraLink{URL: l.app(f).AuthorizeURL(state)})
}

func (s *Server) hUnlinkJira(w http.ResponseWriter, r *http.Request, idn *identity) error {
	s.jira.mu.Lock()
	defer s.jira.mu.Unlock()
	f, err := s.jira.open()
	if err != nil {
		return err
	}
	if f != nil {
		delete(f.Logins, idn.UserID)
		if err := s.jira.save(f); err != nil {
			return err
		}
	}
	if err := s.Jira.Disconnect(idn.UserID); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

// takeState is whom a callback connects, "" when its state is unknown, used or late, and the app that asked.
func (l *jiraLink) takeState(state string) (user string, app jira.App, err error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	f, err := l.open()
	if err != nil || f == nil {
		return "", jira.App{}, err
	}
	st := l.states[state]
	delete(l.states, state)
	if !l.now().Before(st.until) {
		return "", jira.App{}, nil
	}
	return st.user, l.app(f), nil
}

func (s *Server) hJiraCallback(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	user, app, err := s.jira.takeState(q.Get("state"))
	said := ""
	switch {
	case err != nil:
	case user == "":
		err = jiraSays("这个链接用过了或过期了")
	case q.Get("error") == "access_denied":
		err = jiraSays("你在 Jira 的页面上没有授权")
	case q.Get("error") != "":
		err = jiraSays(q.Get("error") + " " + q.Get("error_description"))
	default:
		said, err = s.connectJira(r.Context(), app, user, q.Get("code"))
	}
	if err != nil {
		var says jiraSays
		if !errors.As(err, &says) {
			log.Printf("aihub: jira: connect %s: %v", user, err)
		}
		said = "没有连上：" + jiraWhy(err) + "。请回到 Polyforge 的设置里，重新点「连接我的 Jira」。"
	}
	plainPage(w, "Jira", said)
}

func (s *Server) connectJira(ctx context.Context, app jira.App, user, code string) (said string, err error) {
	asked := s.jira.now()
	token, err := app.Exchange(ctx, code)
	if err != nil {
		return "", err
	}
	sites, err := jira.Sites(ctx, app.APIURL, token.Access)
	if err != nil {
		return "", err
	}
	if len(sites) == 0 {
		return "", jiraSays("这个 Atlassian 账号里没有能用的 Jira 站点")
	}
	name, err := (&jira.Client{APIURL: app.APIURL, Cloud: sites[0].ID, Token: token.Access}).Myself(ctx)
	if err != nil {
		return "", err
	}
	var here string
	if err := s.DB.QueryRow(`SELECT display_name FROM users WHERE id=?1`, user).Scan(&here); err != nil {
		return "", err
	}
	login := newJiraLogin(token, asked, sites)
	s.jira.mu.Lock()
	defer s.jira.mu.Unlock()
	f, err := s.jira.open()
	if err != nil {
		return "", err
	}
	if f == nil || f.ClientID != app.ID {
		return "", jiraSays("管理员刚换掉了这个 AIHub 的 Jira 应用")
	}
	f.Logins[user] = login
	if err := s.jira.save(f); err != nil {
		return "", err
	}
	return "已把 Jira 的" + name + "连到 Polyforge 的" + here + "。可以关掉这个页面，回到 Polyforge。", s.Jira.Connect(user, name)
}

// A minute early, so no call is under way when the token runs out.
func newJiraLogin(t jira.Token, asked time.Time, sites []jira.Site) jiraLogin {
	return jiraLogin{Access: t.Access, Refresh: t.Refresh, Expires: asked.Add(time.Duration(t.Seconds)*time.Second - time.Minute), Sites: sites}
}

// jiraLogin is userID's login with a token that is still good. It fails with errJiraNone or errJiraBroken when they have
// to connect.
func (s *Server) jiraLogin(ctx context.Context, userID string) (jiraLogin, error) {
	l := s.jira
	l.mu.Lock()
	defer l.mu.Unlock()
	f, err := l.open()
	if err != nil {
		return jiraLogin{}, err
	}
	name, broken, err := s.Jira.Login(userID)
	switch {
	case err != nil:
		return jiraLogin{}, err
	case f == nil || name == "":
		return jiraLogin{}, errJiraNone
	case broken:
		return jiraLogin{}, errJiraBroken
	}
	login := f.Logins[userID]
	now := l.now()
	if now.Before(login.Expires) {
		return login, nil
	}
	token, err := l.app(f).Refresh(context.WithoutCancel(ctx), login.Refresh)
	if jira.LoginRefused(err, true) {
		return jiraLogin{}, errors.Join(errJiraBroken, s.Jira.Break(userID))
	}
	if err != nil {
		return jiraLogin{}, err
	}
	login = newJiraLogin(token, now, login.Sites)
	f.Logins[userID] = login
	return login, l.save(f)
}

// asJira runs do with userID's login on one site. A 401 breaks the login, unless it was renewed meanwhile.
func (s *Server) asJira(ctx context.Context, userID, whose, cloud, siteURL string, do func(*jira.Client) error) error {
	login, err := s.jiraLogin(ctx, userID)
	if err != nil {
		return err
	}
	if !slices.ContainsFunc(login.Sites, func(site jira.Site) bool { return site.ID == cloud }) {
		return jiraSays(whose + "的 Jira 登录里没有 " + jiraHost(siteURL))
	}
	err = do(&jira.Client{APIURL: s.jira.apiURL, Cloud: cloud, Token: login.Access})
	if !jira.LoginRefused(err, false) {
		return err
	}
	s.jira.mu.Lock()
	defer s.jira.mu.Unlock()
	if s.jira.file != nil && s.jira.file.Logins[userID].Access != login.Access {
		return err
	}
	return errors.Join(errJiraBroken, s.Jira.Break(userID))
}

func jiraHost(at string) string {
	u, err := url.Parse(at)
	if err != nil || u.Host == "" {
		return "这个站点"
	}
	return u.Host
}

var plainPageHTML = template.Must(template.New("").Parse(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>{{.Title}}</title></head>
<body style="font:16px/1.6 system-ui,sans-serif;max-width:32em;margin:20vh auto;padding:0 1em"><h1 style="font-size:1.4em">{{.Title}}</h1><p>{{.Text}}</p></body></html>
`))

func plainPage(w http.ResponseWriter, title, text string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_ = plainPageHTML.Execute(w, struct{ Title, Text string }{title, text})
}

// hTicketAddress is the address of a ticket, open to anybody: it never says whether the ticket exists.
func hTicketAddress(w http.ResponseWriter, r *http.Request) {
	plainPage(w, r.PathValue("project")+"#"+r.PathValue("seq"), "请在 Polyforge 的「工单」里搜这个号。")
}
