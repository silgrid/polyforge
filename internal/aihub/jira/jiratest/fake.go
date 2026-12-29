// Package jiratest is a Jira Cloud for tests: Atlassian's login and the REST calls on this machine.
package jiratest

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	ClientID = "client-id"
	Secret   = "client-secret-value"
	Wait     = 20 * time.Second
)

// Statuses is every status of every project by id, each with its category; an issue starts in the first.
var Statuses = [][3]string{{"1", "To Do", "new"}, {"2", "In Progress", "indeterminate"}, {"4", "Done", "done"}, {"5", "Closed", "done"}}

type Issue struct {
	ID, Key, Cloud, Project, Type, Title, Body, By string
	Links                                          []string
	// Status is a name of Statuses.
	Status  string
	Moves   int
	doc     json.RawMessage
	deleted bool
}

// Call is one request: Op names what it does, By who asks, Body what it carried.
type Call struct{ Op, Method, By, Body string }

// Answer replaces what a call gets. Status 0 hangs up; Done lets the call take effect first.
type Answer struct {
	Status     int
	RetryAfter string
	Body       string
	Done       bool
}

type login struct {
	name  string
	sites []string
}

// Fake has project 10000 PLAT and 10001 OPS on each of its sites, c1 example.atlassian.net and c2 other.atlassian.net.
type Fake struct {
	t   testing.TB
	URL string

	mu       sync.Mutex
	codes    map[string]login
	access   map[string]login
	refresh  map[string]login
	revoked  map[string]bool
	blocked  map[string]string
	comments map[string][]map[string]any
	issues   []*Issue
	calls    []Call
	fault    func(Call) *Answer
	serial   int
}

func New(t testing.TB) *Fake {
	f := &Fake{t: t, codes: map[string]login{}, access: map[string]login{}, refresh: map[string]login{}, revoked: map[string]bool{},
		blocked: map[string]string{}, comments: map[string][]map[string]any{}, fault: func(Call) *Answer { return nil }}
	ts := httptest.NewServer(f)
	t.Cleanup(ts.Close)
	f.URL = ts.URL
	return f
}

func (f *Fake) set(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

func (f *Fake) next() int { f.serial++; return f.serial }

// Person is a code that logs name in, granted the sites.
func (f *Fake) Person(name string, sites ...string) (code string) {
	f.set(func() {
		code = fmt.Sprintf("code-%d", f.next())
		f.codes[code] = login{name, sites}
		delete(f.revoked, name)
	})
	return code
}

// Revoke makes name's login worthless.
func (f *Fake) Revoke(name string) { f.set(func() { f.revoked[name] = true }) }

// Fault decides what a call gets instead of its answer; nil lets it be.
func (f *Fake) Fault(fault func(Call) *Answer) { f.set(func() { f.fault = fault }) }

func (f *Fake) Heal() { f.Fault(func(Call) *Answer { return nil }) }

// Block takes away every direct transition to a status, or, naming a field, makes it ask for that field.
func (f *Fake) Block(status, field string) {
	f.set(func() { f.blocked[status] = field })
}

// Put moves an issue by hand.
func (f *Fake) Put(key, status string) { f.set(func() { f.find(key).Status = status }) }

func (f *Fake) Delete(key string) { f.set(func() { f.find(key).deleted = true }) }

func (f *Fake) Comment(key, author, created, text string) {
	f.set(func() {
		f.comments[key] = append(f.comments[key], map[string]any{"author": map[string]string{"displayName": author}, "created": created, "body": text})
	})
}

// Said is an issue's comments, each as "author: text".
func (f *Fake) Said(key string) (out []string) {
	f.set(func() {
		for _, c := range f.comments[key] {
			out = append(out, c["author"].(map[string]string)["displayName"]+": "+c["body"].(string))
		}
	})
	return out
}

func (f *Fake) Issues() (out []Issue) {
	f.set(func() {
		for _, i := range f.issues {
			out = append(out, *i)
		}
	})
	return out
}

func (f *Fake) Issue(key string) Issue {
	f.t.Helper()
	for _, i := range f.Issues() {
		if i.Key == key {
			return i
		}
	}
	f.t.Fatalf("Jira has no %s", key)
	return Issue{}
}

// Calls is every call since the last time it was asked.
func (f *Fake) Calls() (out []Call) {
	f.set(func() { out, f.calls = f.calls, nil })
	return out
}

func (f *Fake) Until(what string, ok func() bool) {
	f.t.Helper()
	for deadline := time.Now().Add(Wait); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			f.t.Fatalf("not within %s: %s", Wait, what)
		}
	}
}

func (f *Fake) find(ref string) *Issue {
	for _, i := range f.issues {
		if !i.deleted && (i.ID == ref || i.Key == ref) {
			return i
		}
	}
	return nil
}

type reply struct {
	status int
	body   any
}

func said(status int, words string) reply {
	return reply{status, map[string]any{"errorMessages": []string{words}, "errors": map[string]string{}}}
}

func (f *Fake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	cloud, path := "", r.URL.Path
	if rest, ok := strings.CutPrefix(path, "/ex/jira/"); ok {
		cloud, path, _ = strings.Cut(rest, "/rest/api")
	}
	token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	f.mu.Lock()
	who := f.access[token]
	call := Call{Op: opOf(r.Method, path), Method: r.Method, By: who.name, Body: string(raw)}
	f.calls = append(f.calls, call)
	fault := f.fault
	f.mu.Unlock()
	instead := fault(call)
	f.mu.Lock()
	var out reply
	if instead == nil || instead.Done {
		out = f.answer(call.Op, r.Method, cloud, path, r.URL.Query(), who, raw)
	}
	f.mu.Unlock()
	switch {
	case instead == nil:
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(out.status)
		if out.body != nil {
			_ = json.NewEncoder(w).Encode(out.body)
		}
	case instead.Status == 0:
		conn, _, err := http.NewResponseController(w).Hijack()
		if err == nil {
			conn.Close()
		}
	default:
		if instead.RetryAfter != "" {
			w.Header().Set("Retry-After", instead.RetryAfter)
		}
		w.WriteHeader(instead.Status)
		_, _ = io.WriteString(w, instead.Body)
	}
}

func opOf(method, path string) string {
	switch {
	case path == "/oauth/token":
		return "token"
	case path == "/oauth/token/accessible-resources":
		return "sites"
	case strings.HasPrefix(path, "/3/search/"):
		return "search"
	case strings.HasSuffix(path, "/issuetypes"):
		return "types"
	case strings.HasSuffix(path, "/statuses"):
		return "statuses"
	case strings.HasSuffix(path, "/transitions") && method == http.MethodPost:
		return "move"
	case strings.HasSuffix(path, "/transitions"):
		return "transitions"
	case strings.HasPrefix(path, "/2/") && strings.HasSuffix(path, "/comment"):
		return "comments"
	case strings.HasPrefix(path, "/2/issue/"):
		return "read"
	case strings.HasPrefix(path, "/3/issue/") && strings.HasSuffix(path, "/comment"):
		return "say"
	case path == "/3/issue":
		return "create"
	case strings.HasPrefix(path, "/3/issue/") && method == http.MethodPut:
		return "edit"
	case strings.HasPrefix(path, "/3/issue/"):
		return "status"
	}
	return strings.TrimPrefix(path, "/3/")
}

func (f *Fake) answer(op, method, cloud, path string, q url.Values, who login, raw []byte) reply {
	if op == "token" {
		return f.token(raw)
	}
	if who.name == "" || f.revoked[who.name] {
		return reply{401, map[string]any{"code": 401, "message": "Unauthorized"}}
	}
	if op == "sites" {
		sites := []map[string]string{}
		for _, id := range who.sites {
			sites = append(sites, map[string]string{"id": id, "url": siteURL(id)})
		}
		return reply{200, sites}
	}
	if !slices.Contains(who.sites, cloud) {
		return reply{404, map[string]any{"code": 404, "message": "Site not found"}}
	}
	parts := strings.Split(path, "/")
	switch op {
	case "myself":
		return reply{200, map[string]string{"displayName": who.name}}
	case "project/search":
		projects := []map[string]string{{"id": "10000", "key": "PLAT", "name": "平台组"}, {"id": "10001", "key": "OPS", "name": "运维"}}
		if q.Get("startAt") == "0" {
			return reply{200, map[string]any{"values": projects[:1], "isLast": false}}
		}
		return reply{200, map[string]any{"values": projects[1:], "isLast": true}}
	case "types":
		return reply{200, map[string]any{"issueTypes": []map[string]any{{"id": "3", "name": "Task"}, {"id": "9", "name": "Sub-task", "subtask": true}, {"id": "7", "name": "Bug"}}}}
	case "statuses":
		var all []map[string]any
		for _, s := range Statuses {
			all = append(all, statusOf(s))
		}
		return reply{200, []map[string]any{{"id": "3", "statuses": all}, {"id": "7", "statuses": all}}}
	case "create":
		return f.create(cloud, who.name, raw)
	case "search":
		return f.search(cloud, who.name, raw)
	}
	issue := f.find(parts[3])
	if issue == nil {
		return said(404, "Issue does not exist or you do not have permission to see it.")
	}
	at := slices.IndexFunc(Statuses, func(s [3]string) bool { return s[1] == issue.Status })
	switch op {
	case "edit":
		return f.write(issue, raw, 204)
	case "status":
		return reply{200, map[string]any{"id": issue.ID, "key": issue.Key, "fields": map[string]any{"status": statusOf(Statuses[at])}}}
	case "transitions":
		var all []map[string]any
		for i, s := range Statuses {
			field, blocked := f.blocked[s[1]]
			if i == at || blocked && field == "" {
				continue
			}
			fields := map[string]any{"comment": map[string]any{"name": "Comment", "required": false}}
			if blocked {
				fields["resolution"] = map[string]any{"name": field, "required": true}
			}
			all = append(all, map[string]any{"id": "t" + s[0], "name": "to " + s[1], "to": statusOf(s), "fields": fields})
		}
		return reply{200, map[string]any{"transitions": all}}
	case "move":
		var body struct {
			Transition struct{ ID string }
		}
		_ = json.Unmarshal(raw, &body)
		for _, s := range Statuses {
			if "t"+s[0] == body.Transition.ID {
				issue.Status = s[1]
				issue.Moves++
				return reply{204, nil}
			}
		}
	case "say":
		var body struct{ Body json.RawMessage }
		_ = json.Unmarshal(raw, &body)
		text, _, ok := textOf(body.Body)
		if !ok {
			return said(400, "INVALID_INPUT")
		}
		f.comments[issue.Key] = append(f.comments[issue.Key], map[string]any{"author": map[string]string{"displayName": who.name}, "created": "2026-12-29T10:00:00.000+0800", "body": text})
		return reply{201, map[string]string{"id": "1"}}
	case "read":
		return reply{200, map[string]any{"id": issue.ID, "key": issue.Key, "fields": map[string]any{
			"summary": issue.Title, "description": issue.Body, "status": statusOf(Statuses[at]), "updated": "2026-12-29T10:00:00.000+0800",
			"assignee": nil, "priority": map[string]string{"id": "3", "name": "Medium"}}}}
	case "comments":
		newest := slices.Clone(f.comments[issue.Key])
		slices.Reverse(newest)
		return reply{200, map[string]any{"comments": newest[:min(len(newest), 50)], "total": len(newest)}}
	}
	return said(400, "no such call: "+method+" "+path)
}

func siteURL(id string) string {
	return "https://" + map[string]string{"c1": "example", "c2": "other"}[id] + ".atlassian.net"
}

func statusOf(s [3]string) map[string]any {
	return map[string]any{"id": s[0], "name": s[1], "statusCategory": map[string]string{"key": s[2]}}
}

func (f *Fake) token(raw []byte) reply {
	var body map[string]string
	_ = json.Unmarshal(raw, &body)
	if body["client_id"] != ClientID || body["client_secret"] != Secret {
		return reply{401, map[string]string{"error": "access_denied", "error_description": "Unauthorized"}}
	}
	from, key := f.codes, body["code"]
	if body["grant_type"] == "refresh_token" {
		from, key = f.refresh, body["refresh_token"]
	}
	who, ok := from[key]
	if !ok || f.revoked[who.name] {
		return reply{403, map[string]string{"error": "invalid_grant", "error_description": "Unknown or invalid refresh token."}}
	}
	delete(from, key)
	n := f.next()
	access, refresh := fmt.Sprintf("access-token-%d", n), fmt.Sprintf("refresh-token-%d", n)
	f.access[access], f.refresh[refresh] = who, who
	return reply{200, map[string]any{"access_token": access, "refresh_token": refresh, "expires_in": 3600}}
}

func (f *Fake) create(cloud, by string, raw []byte) reply {
	var body struct {
		Fields struct {
			Project   struct{ ID string }
			IssueType struct{ ID string }
		}
	}
	_ = json.Unmarshal(raw, &body)
	key := map[string]string{"10000": "PLAT", "10001": "OPS"}[body.Fields.Project.ID]
	if key == "" || !slices.Contains([]string{"3", "7"}, body.Fields.IssueType.ID) {
		return said(400, "Specify a valid project ID and issue type.")
	}
	n := f.next()
	issue := &Issue{ID: fmt.Sprint(20000 + n), Key: fmt.Sprintf("%s-%d", key, n), Cloud: cloud, Project: body.Fields.Project.ID,
		Type: body.Fields.IssueType.ID, By: by, Status: Statuses[0][1]}
	out := f.write(issue, raw, 201)
	if out.status == 201 {
		out.body = map[string]string{"id": issue.ID, "key": issue.Key}
		f.issues = append(f.issues, issue)
	}
	return out
}

func (f *Fake) write(issue *Issue, raw []byte, ok int) reply {
	var body struct {
		Fields struct {
			Summary     *string
			Description json.RawMessage
		}
	}
	_ = json.Unmarshal(raw, &body)
	if title := body.Fields.Summary; title != nil {
		if *title == "" || strings.Contains(*title, "\n") || len([]rune(*title)) > 255 {
			return said(400, "The summary is invalid because it is empty, has a newline or is too long.")
		}
		issue.Title = *title
	}
	if raw := body.Fields.Description; raw != nil {
		text, links, valid := textOf(raw)
		if !valid {
			return said(400, "INVALID_INPUT")
		}
		issue.doc, issue.Body, issue.Links = raw, text, links
	}
	return reply{ok, nil}
}

// textOf is a document's text and links; Jira takes no text node without text.
func textOf(raw json.RawMessage) (text string, links []string, ok bool) {
	var doc node
	_ = json.Unmarshal(raw, &doc)
	var lines []string
	for _, p := range doc.Content {
		line := ""
		for _, t := range p.Content {
			if t.Text == "" {
				return "", nil, false
			}
			line += t.Text
			for _, m := range t.Marks {
				links = append(links, m.Attrs.Href)
			}
		}
		lines = append(lines, line)
	}
	return strings.Join(lines, "\n"), links, true
}

type node struct {
	Text  string
	Marks []struct {
		Attrs struct{ Href string }
	}
	Content []node
}

func (f *Fake) search(cloud, by string, raw []byte) reply {
	var body struct{ JQL string }
	_ = json.Unmarshal(raw, &body)
	found := []map[string]any{}
	for _, i := range slices.Backward(f.issues) {
		if i.deleted || i.Cloud != cloud || body.JQL != "project = "+i.Project+" AND creator = currentUser() ORDER BY created DESC" || i.By != by {
			continue
		}
		found = append(found, map[string]any{"id": i.ID, "key": i.Key, "fields": map[string]any{"description": i.doc}})
	}
	return reply{200, map[string]any{"issues": found[:min(len(found), 50)]}}
}
