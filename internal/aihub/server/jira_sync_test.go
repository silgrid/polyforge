package server

// carries: internal/aihub/server/jira*.go, internal/aihub/jira/*, internal/aihub/core/jira.go

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/jira/jiratest"
	"github.com/silgrid/polyforge/internal/common/api"
)

func TestJiraSyncsOnlyNewTicketsOfConnectedPeople(t *testing.T) {
	e := newJiraEnv(t)
	_, zhang := memberUser(t, e.srvEnv, "张三", "writer")
	_, wang := memberUser(t, e.srvEnv, "王五", "writer")
	_, li := e.member(t, "李四")
	before := e.files(t, zhang, "before")
	e.link(t, zhang, "张三")
	unpicked := e.files(t, zhang, "unpicked")
	e.pick(t, "alpha", platform(nil))
	if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "beta"}, e.adminID); err != nil {
		t.Fatal(err)
	}
	e.link(t, e.key, "root")
	e.call(t, 201, "POST", "/api/v1/work-items", e.key, map[string]any{"project": "beta", "goal": "elsewhere"}, nil)
	stranger := e.files(t, wang, "stranger")
	mine, ai, butler, schedule := e.files(t, zhang, "mine"), e.files(t, zhang, "ai"), e.files(t, zhang, "butler"), e.files(t, zhang, "schedule")
	for wi, source := range map[string]string{ai: "ai", butler: "butler", schedule: "schedule:nightly"} {
		e.sql(t, `UPDATE work_items SET source=?2 WHERE id=?1`, wi, source)
	}
	his := e.files(t, li, "his")
	e.shows(t, mine, "", "")
	e.sync()
	e.sync()
	if got := e.titles(); got != "张三:mine 张三:ai 李四:his" {
		t.Fatalf("Jira holds %q", got)
	}
	for _, wi := range []string{mine, ai, his} {
		if got := e.issue(t, wi); got.Project != "10000" || got.Type != "3" || got.Status != "To Do" {
			t.Errorf("the issue is %+v", got)
		}
	}
	for name, wi := range map[string]string{"before": before, "unpicked": unpicked, "stranger": stranger, "butler": butler, "schedule": schedule} {
		if got := e.shown(t, wi); got != nil {
			t.Errorf("the %s ticket shows %+v", name, got)
		}
	}
}

func TestJiraBodyIsTheBriefAndTheLink(t *testing.T) {
	e := newJiraEnv(t)
	_, zhang := e.member(t, "张三")
	e.pick(t, "alpha", platform(nil))
	wi := e.files(t, zhang, "标题\n第二行 "+strings.Repeat("长", 300))
	e.sync()
	got := e.issue(t, wi)
	if got.Body != "alpha#1" || strings.Join(got.Links, " ") != jiraHub+"/t/alpha/1" {
		t.Fatalf("a ticket without a brief: %q %v", got.Body, got.Links)
	}
	if want := "标题 第二行 " + strings.Repeat("长", 248); got.Title != want {
		t.Fatalf("the title has %d characters: %s", len([]rune(got.Title)), got.Title)
	}
	e.call(t, 200, "PATCH", "/api/v1/work-items/"+wi, zhang, map[string]any{"content": "**做什么：** 改 *按钮*\n**为什么：** 看不清\n**做完后：** 看得清\n\n## 背景\n\n内部的事"}, nil)
	e.fake.Calls()
	e.sync()
	const brief = "做什么：改 *按钮*\n为什么：看不清\n做完后：看得清\nalpha#1"
	if got := e.issue(t, wi); got.Body != brief {
		t.Fatalf("the brief written later: %q", got.Body)
	}
	calls := e.fake.Calls()
	if len(calls) != 1 || calls[0].Op != "edit" || strings.Contains(calls[0].Body, "summary") {
		t.Fatalf("a new brief was written with %+v", calls)
	}
	e.call(t, 200, "PATCH", "/api/v1/work-items/"+wi, zhang, map[string]any{"goal": "新标题"}, nil)
	e.sync()
	if got := e.issue(t, wi); got.Title != "新标题" || got.Body != brief {
		t.Fatalf("after a new title: %+v", got)
	}
	if calls := e.fake.Calls(); len(calls) != 1 || strings.Contains(calls[0].Body, "description") {
		t.Fatalf("a new title was written with %+v", calls)
	}
	e.call(t, 200, "PATCH", "/api/v1/work-items/"+wi, zhang, map[string]any{"priority": "high"}, nil)
	e.sync()
	if calls := e.fake.Calls(); len(calls) != 0 {
		t.Fatalf("a change Jira does not hold: %+v", calls)
	}
}

func TestJiraNeverFilesATicketTwice(t *testing.T) {
	one := func(t *testing.T, e *jiraEnv, wi string) {
		t.Helper()
		if n := len(e.fake.Issues()); n != 1 {
			t.Fatalf("Jira has %d issues, want one", n)
		}
		if got := e.issue(t, wi); got.Status != "In Progress" {
			t.Fatalf("the ticket links %+v", got)
		}
	}
	world := func(t *testing.T) (*jiraEnv, string) {
		e := newJiraEnv(t)
		_, zhang := e.member(t, "张三")
		e.pick(t, "alpha", platform(nil))
		return e, e.files(t, zhang, "one")
	}
	t.Run("lost answer", func(t *testing.T) {
		e, wi := world(t)
		e.fake.Fault(func(c jiratest.Call) *jiratest.Answer {
			if c.Op == "create" {
				return &jiratest.Answer{Done: true}
			}
			return nil
		})
		e.sync()
		e.shows(t, wi, "", "连不上 Jira")
		e.fake.Heal()
		e.moves(t, wi, "running")
		e.sync()
		if got := e.did(); strings.Contains(got, "search") {
			t.Fatalf("tried again at once: %q", got)
		}
		e.wait(jiraRetry)
		e.sync()
		one(t, e, wi)
	})
	t.Run("restart", func(t *testing.T) {
		e, wi := world(t)
		ctx, stop := context.WithCancel(context.Background())
		e.fake.Fault(func(c jiratest.Call) *jiratest.Answer {
			if c.Op != "create" {
				return nil
			}
			stop()
			return &jiratest.Answer{Done: true}
		})
		e.srv.RunJira(ctx)
		e.fake.Until("the issue", func() bool { return len(e.fake.Issues()) == 1 })
		e.fake.Heal()
		e.restart(t)
		e.moves(t, wi, "running")
		e.shows(t, wi, "", "")
		e.wait(jiraRetry)
		e.sync()
		one(t, e, wi)
	})
	t.Run("no search when answered", func(t *testing.T) {
		e, wi := world(t)
		e.moves(t, wi, "running")
		e.fake.Calls()
		e.sync()
		if got := e.did(); got != "create move" {
			t.Fatalf("a ticket that went through took %q", got)
		}
		one(t, e, wi)
	})
}

// synced is a world with one ticket of 张三 in Jira.
func synced(t *testing.T) (e *jiraEnv, zhang, wi string) {
	t.Helper()
	e = newJiraEnv(t)
	_, zhang = e.member(t, "张三")
	e.pick(t, "alpha", platform(nil))
	wi = e.files(t, zhang, "one")
	e.sync()
	e.issue(t, wi)
	e.fake.Calls()
	return e, zhang, wi
}

func TestJiraStatusIsWrittenWhenItsCategoryChanges(t *testing.T) {
	e, _, wi := synced(t)
	for i, step := range []struct {
		status, want string
		moves        int
	}{
		{"needs_owner", "To Do", 0}, {"ready", "To Do", 0}, {"running", "In Progress", 1}, {"paused", "In Progress", 1},
		{"parked", "In Progress", 1}, {"wrapping", "In Progress", 1}, {"done", "Done", 2}, {"ready", "To Do", 3},
		{"canceled", "Done", 4}, {"running", "In Progress", 5}, {"failed", "Done", 6},
	} {
		e.moves(t, wi, step.status)
		e.sync()
		if got := e.issue(t, wi); got.Status != step.want || got.Moves != step.moves {
			t.Fatalf("step %d, %s: %s after %d moves, want %s after %d", i, step.status, got.Status, got.Moves, step.want, step.moves)
		}
	}
}

func TestJiraLeavesAHandMovedIssueAlone(t *testing.T) {
	e, _, wi := synced(t)
	e.moves(t, wi, "running")
	e.sync()
	key := e.issue(t, wi).Key
	e.fake.Put(key, "To Do")
	e.moves(t, wi, "parked")
	e.sync()
	if got := e.fake.Issue(key); got.Status != "To Do" {
		t.Fatalf("an issue moved by hand went back to %s", got.Status)
	}
	e.fake.Put(key, "Closed")
	e.moves(t, wi, "done")
	e.sync()
	if got := e.issue(t, wi); got.Status != "Closed" || got.Moves != 1 {
		t.Fatalf("an issue closed by hand is %+v", got)
	}
}

func TestJiraDoneStatusIsTheProjectsChoice(t *testing.T) {
	e, zhang, old := synced(t)
	e.moves(t, old, "done")
	e.sync()
	closed := platform(func(p *api.ProjectJira) { p.DoneID, p.DoneName = "5", "Closed" })
	e.pick(t, "alpha", closed)
	e.fake.Calls()
	e.sync()
	if got := e.issue(t, old); got.Status != "Done" || e.did() != "" {
		t.Fatalf("choosing a done status moved an old issue: %+v", got)
	}
	done, canceled := e.files(t, zhang, "two"), e.files(t, zhang, "three")
	e.moves(t, done, "done")
	e.moves(t, canceled, "canceled")
	e.sync()
	for _, wi := range []string{done, canceled} {
		if got := e.issue(t, wi); got.Status != "Closed" {
			t.Fatalf("finished as %s, want Closed", got.Status)
		}
	}
	e.fake.Block("Closed", "")
	blocked := e.files(t, zhang, "four")
	e.moves(t, blocked, "done")
	e.sync()
	key := e.shown(t, blocked).Key
	e.shows(t, blocked, key, "没有直接到「Closed」的流转")
	e.pick(t, "alpha", platform(nil))
	e.sync()
	if got := e.issue(t, blocked); got.Status != "Done" {
		t.Fatalf("back on 自动 it is %s at once, want Done", got.Status)
	}
}

func TestJiraAnotherProjectLeavesOldIssues(t *testing.T) {
	e, zhang, old := synced(t)
	e.link(t, zhang, "张三", "c1", "c2")
	e.fake.Fault(func(c jiratest.Call) *jiratest.Answer {
		if c.Op == "create" {
			return &jiratest.Answer{Status: 400, Body: `{"errorMessages":["No permission."]}`}
		}
		return nil
	})
	waiting := e.files(t, zhang, "waiting")
	e.sync()
	e.shows(t, waiting, "", "No permission")
	e.fake.Heal()
	key := e.shown(t, old).Key
	for i, other := range []api.ProjectJira{
		platform(func(p *api.ProjectJira) { p.JiraID, p.JiraKey, p.JiraName = "10001", "OPS", "运维" }),
		// The first project of every site has the same id.
		platform(func(p *api.ProjectJira) { p.CloudID, p.SiteURL = "c2", "https://other.atlassian.net" }),
	} {
		e.pick(t, "alpha", other)
		if i == 0 {
			e.fake.Calls()
			e.sync()
			if got := e.issue(t, waiting); got.Project != "10001" || e.did() != "create" {
				t.Fatalf("the ticket that waited went to %+v", got)
			}
		}
		e.moves(t, old, "running")
		e.fake.Calls()
		e.sync()
		if got := e.fake.Issue(key); got.Status != "To Do" || e.did() != "" {
			t.Fatalf("an issue of the earlier project was written: %+v", got)
		}
		e.shows(t, old, key, "")
	}
	e.pick(t, "alpha", platform(nil))
	e.sync()
	if got := e.issue(t, old); got.Status != "In Progress" {
		t.Fatalf("back in its project the issue is %+v", got)
	}
}

func TestJiraSaysWhyAStatusCannotBeReached(t *testing.T) {
	e, _, wi := synced(t)
	key := e.shown(t, wi).Key
	e.fake.Block("In Progress", "")
	e.moves(t, wi, "running")
	e.sync()
	e.shows(t, wi, key, "没有直接到「进行中」类的流转")
	e.fake.Block("Done", "Resolution")
	e.fake.Block("Closed", "Resolution")
	e.moves(t, wi, "done")
	e.wait(jiraRetry)
	e.sync()
	e.shows(t, wi, key, "到「完成」类的流转要先填「Resolution」")
	e.fake.Delete(key)
	e.wait(jiraRetry)
	e.sync()
	e.wait(jiraRetry)
	e.sync()
	e.shows(t, wi, key, "Issue does not exist or you do not have permission to see it")
	if n := len(e.fake.Issues()); n != 1 {
		t.Fatalf("a deleted issue was filed again: %d", n)
	}
	e.pick(t, "alpha", platform(func(p *api.ProjectJira) { p.JiraID, p.JiraKey, p.JiraName = "10001", "OPS", "运维" }))
	e.shows(t, wi, key, "")
}

func TestJiraCatchesUpAfterAnOutage(t *testing.T) {
	e, zhang, wi := synced(t)
	key := e.shown(t, wi).Key
	e.fake.Fault(func(jiratest.Call) *jiratest.Answer { return &jiratest.Answer{} })
	e.moves(t, wi, "running")
	meanwhile := e.files(t, zhang, "meanwhile")
	e.sync()
	e.shows(t, wi, key, "连不上 Jira")
	e.shows(t, meanwhile, "", "连不上 Jira")
	e.moves(t, wi, "done")
	e.moves(t, meanwhile, "running")
	e.fake.Heal()
	e.wait(jiraRetry)
	e.sync()
	if got := e.issue(t, wi); got.Status != "Done" || got.Moves != 1 {
		t.Fatalf("after the outage: %+v, want the newest status alone", got)
	}
	if got := e.issue(t, meanwhile); got.Status != "In Progress" {
		t.Fatalf("the ticket filed meanwhile: %+v", got)
	}
}

func TestJiraWaitsAsLongAsItIsTold(t *testing.T) {
	e, zhang, _ := synced(t)
	e.fake.Fault(func(c jiratest.Call) *jiratest.Answer {
		if strings.Contains(c.Body, "limited") {
			return &jiratest.Answer{Status: 429, RetryAfter: "1800", Body: `{"errorMessages":["Rate limit exceeded."]}`}
		}
		return nil
	})
	limited, other := e.files(t, zhang, "limited"), e.files(t, zhang, "other")
	e.sync()
	e.shows(t, limited, "", "Rate limit exceeded")
	e.issue(t, other)
	e.fake.Heal()
	e.wait(29 * time.Minute)
	e.fake.Calls()
	e.sync()
	if got := e.did(); got != "" {
		t.Fatalf("asked again too early: %q", got)
	}
	e.wait(time.Minute)
	e.sync()
	e.issue(t, limited)
}

func TestJiraExpiredLoginStopsOnePerson(t *testing.T) {
	e, zhang, first := synced(t)
	_, li := e.member(t, "李四")
	e.fake.Revoke("张三")
	e.wait(2 * time.Hour)
	e.moves(t, first, "running")
	stopped, his := e.files(t, zhang, "stopped"), e.files(t, li, "his")
	e.fake.Calls()
	e.sync()
	e.issue(t, his)
	const why = "张三的 Jira 登录失效了，要他在设置里重新连接"
	e.shows(t, first, e.shown(t, first).Key, why)
	e.shows(t, stopped, "", why)
	if !e.status(t, zhang).Broken || e.status(t, li).Broken {
		t.Fatal("the wrong login is broken")
	}
	refreshes := strings.Count(e.did(), "token")
	e.sync()
	if again := e.did(); refreshes != 2 || again != "" {
		t.Fatalf("two people refreshed %d times, and later %q", refreshes, again)
	}
	late := e.files(t, zhang, "late")
	e.shows(t, late, "", why)
	e.link(t, zhang, "张三")
	e.shows(t, first, e.shown(t, first).Key, "")
	e.sync()
	for wi, want := range map[string]string{first: "In Progress", stopped: "To Do", late: "To Do"} {
		if got := e.issue(t, wi); got.Status != want {
			t.Fatalf("caught up to %+v, want %s", got, want)
		}
	}

	e.link(t, zhang, "张三", "c2")
	elsewhere := e.files(t, zhang, "elsewhere")
	e.sync()
	e.shows(t, elsewhere, "", "张三的 Jira 登录里没有 example.atlassian.net")
}

func TestJiraRefusalKeepsTheLogin(t *testing.T) {
	e, zhang, first := synced(t)
	e.fake.Fault(func(c jiratest.Call) *jiratest.Answer {
		if c.Op == "create" {
			return &jiratest.Answer{Status: 401, Body: `{"code":401,"message":"Unauthorized; scope does not match"}`}
		}
		return nil
	})
	refused := e.files(t, zhang, "refused")
	e.moves(t, first, "running")
	e.sync()
	e.shows(t, refused, "", "Unauthorized; scope does not match")
	if got := e.issue(t, first); got.Status != "In Progress" || e.status(t, zhang).Broken {
		t.Fatalf("one refused call stopped the rest: %+v", got)
	}
	e.fake.Heal()
	e.wait(jiraRetry)
	e.sync()
	e.issue(t, refused)
}

func TestJiraMendedSecretNeedsNobodyToConnectAgain(t *testing.T) {
	logged := captureLog(t)
	e, zhang, wi := synced(t)
	e.call(t, 200, "PUT", "/api/v1/jira", e.key, api.JiraApp{URL: jiraHub, ClientID: jiratest.ClientID, ClientSecret: "mistyped-secret"}, nil)
	e.wait(2 * time.Hour)
	e.moves(t, wi, "running")
	filed := e.files(t, zhang, "filed")
	e.sync()
	e.shows(t, wi, e.shown(t, wi).Key, "Unauthorized")
	e.shows(t, filed, "", "Unauthorized")
	if said := logged.String(); e.status(t, zhang).Broken || !strings.Contains(said, "alpha#2: Unauthorized") || strings.Contains(said, "mistyped") {
		t.Fatalf("the login is broken, or the log says %s", said)
	}
	e.register(t, jiratest.ClientID)
	e.wait(jiraRetry)
	e.sync()
	if got := e.issue(t, wi); got.Status != "In Progress" {
		t.Fatalf("after the right secret: %+v", got)
	}
	e.issue(t, filed)
}

func TestJiraDisconnectStartsAnew(t *testing.T) {
	e, zhang, old := synced(t)
	disconnect := map[string]func(){
		"their own": func() { e.call(t, 200, "DELETE", "/api/v1/jira/link", zhang, nil, nil) },
		"everybody's": func() {
			e.call(t, 200, "DELETE", "/api/v1/jira", e.key, nil, nil)
			e.register(t, jiratest.ClientID)
		},
		"the project's": func() {
			e.call(t, 200, "DELETE", "/api/v1/projects/alpha/jira", e.key, nil, nil)
		},
	}
	for name, end := range disconnect {
		e.fake.Fault(func(c jiratest.Call) *jiratest.Answer {
			if c.Op == "create" {
				return &jiratest.Answer{Status: 400}
			}
			return nil
		})
		unfinished := e.files(t, zhang, "unfinished")
		e.sync()
		e.shows(t, unfinished, "", "HTTP 400")
		e.fake.Heal()
		end()
		between := e.files(t, zhang, "between")
		e.moves(t, old, "running")
		if e.shown(t, unfinished) != nil || e.shown(t, old).Key == "" {
			t.Fatalf("%s: the ticket never filed shows %+v, the filed one %+v", name, e.shown(t, unfinished), e.shown(t, old))
		}
		if name == "the project's" {
			e.pick(t, "alpha", platform(nil))
		} else {
			e.link(t, zhang, "张三")
		}
		after := e.files(t, zhang, "after")
		e.wait(jiraRetry)
		e.sync()
		if e.shown(t, unfinished) != nil || e.shown(t, between) != nil {
			t.Fatalf("%s: a ticket from before the new start was filed", name)
		}
		e.issue(t, after)
		if got := e.issue(t, old); got.Status != "In Progress" {
			t.Fatalf("%s: the filed ticket is %+v, want the newest", name, got)
		}
		e.moves(t, old, "draft")
		e.sync()
	}
}

func TestTicketCarriesItsJiraLink(t *testing.T) {
	e, zhang, wi := synced(t)
	want := *e.shown(t, wi)
	e.call(t, 200, "PATCH", "/api/v1/work-items/"+wi, zhang, map[string]any{"content": "整篇换掉"}, nil)
	if got := e.shown(t, wi); got == nil || *got != want {
		t.Fatalf("after a new content the ticket shows %+v, want %+v", got, want)
	}
	if raw := e.call(t, 200, "GET", "/api/v1/work-items/"+wi, zhang, nil, nil); !strings.Contains(raw, fmt.Sprintf(`"jira":{"key":%q,"url":%q,"error":""}`, want.Key, want.URL)) {
		t.Fatalf("the ticket answers %s", raw)
	}
	for _, path := range []string{"/api/v1/work-items?project=alpha", "/api/v1/work-items/summary?project=alpha"} {
		if raw := e.call(t, 200, "GET", path, zhang, nil, nil); !strings.Contains(raw, wi) || strings.Contains(raw, "jira") {
			t.Fatalf("%s answers %s", path, raw)
		}
	}
}

func TestJiraIsReadWithTheCallersOwnLogin(t *testing.T) {
	e, zhang, wi := synced(t)
	key := e.shown(t, wi).Key
	for i := range 52 {
		e.fake.Comment(key, "李四", fmt.Sprintf("2026-12-29T10:%02d:00.000+0800", i), fmt.Sprintf("第 %d 条", i))
	}
	_, li := e.member(t, "李四")
	path := "/api/v1/work-items/" + wi + "/jira"
	e.fake.Calls()
	var got api.JiraContent
	e.call(t, 200, "GET", path, li, nil, &got)
	comments := got.Comments
	got.Comments = nil
	want := api.JiraContent{Key: key, URL: "https://example.atlassian.net/browse/" + key, Status: "To Do", Title: "one", Body: "alpha#1",
		Priority: "Medium", UpdatedAt: "2026-12-29T10:00:00.000+0800"}
	if fmt.Sprintf("%+v", got) != fmt.Sprintf("%+v", want) {
		t.Fatalf("Jira holds %+v, want %+v", got, want)
	}
	if len(comments) != 50 || comments[0].Text != "第 2 条" || comments[49] != (api.JiraComment{Author: "李四", CreatedAt: "2026-12-29T10:51:00.000+0800", Text: "第 51 条"}) {
		t.Fatalf("%d comments, from %+v to %+v", len(comments), comments[0], comments[len(comments)-1])
	}
	for _, c := range e.fake.Calls() {
		if c.By != "李四" || c.Method != "GET" {
			t.Fatalf("Jira was asked %s %s by %s", c.Method, c.Op, c.By)
		}
	}

	refused := func(name, key, path, want string) {
		t.Helper()
		var out api.Error
		e.call(t, 409, "GET", path, key, nil, &out)
		if out.Code != api.ErrCoreConflict || string(out.Extra) != `{"reason":"JIRA"}` || out.Detail != want {
			t.Fatalf("%s: %+v, want %s", name, out, want)
		}
	}
	const first = "你还没有连接 Jira，请在「设置 › AIHub › 连接」里点「连接我的 Jira」"
	wangID, wang := memberUser(t, e.srvEnv, "王五", "viewer")
	refused("a reader who never connected", wang, path, first)
	refused("a project list for them", wang, "/api/v1/jira/projects", first)
	e.fake.Revoke("李四")
	refused("a login revoked a moment ago", li, path, "Unauthorized")
	e.wait(2 * time.Hour)
	const broken = "你的 Jira 登录失效了，请在「设置 › AIHub › 连接」里重新连接"
	refused("a revoked login", li, path, broken)
	refused("a revoked login again", li, path, broken)
	e.link(t, li, "李四", "c2")
	refused("a login of another site", li, path, "你的 Jira 登录里没有 example.atlassian.net")
	unsynced := e.files(t, e.key, "unsynced")
	refused("a ticket with no issue", zhang, "/api/v1/work-items/"+unsynced+"/jira", "这张票没有对应的 Jira 任务")
	e.fake.Fault(func(jiratest.Call) *jiratest.Answer { return &jiratest.Answer{} })
	refused("Jira out of reach", zhang, path, "连不上 Jira")
	e.fake.Heal()
	e.sql(t, `DELETE FROM project_members WHERE user_id=?1`, wangID)
	e.call(t, 404, "GET", path, wang, nil, nil)

	var projects api.JiraProjects
	e.link(t, zhang, "张三", "c1", "c2")
	e.call(t, 200, "GET", "/api/v1/jira/projects", zhang, nil, &projects)
	if len(projects.Projects) != 4 || projects.Projects[0] != (api.JiraProject{CloudID: "c1", SiteURL: "https://example.atlassian.net", JiraID: "10000", JiraKey: "PLAT", JiraName: "平台组"}) ||
		projects.Projects[3].CloudID != "c2" || projects.Projects[3].JiraKey != "OPS" {
		t.Fatalf("the projects are %+v", projects)
	}
	if raw := e.call(t, 200, "GET", "/api/v1/jira/projects/c1/10000", zhang, nil, nil); strings.TrimSpace(raw) !=
		`{"types":[{"id":"3","name":"Task"},{"id":"7","name":"Bug"}],"done":[{"id":"4","name":"Done"},{"id":"5","name":"Closed"}]}` {
		t.Fatalf("the options are %s", raw)
	}
}

func TestTicketAddressShowsOnlyItsNumber(t *testing.T) {
	e := newJiraEnv(t)
	e.files(t, e.key, "a secret title")
	code, there := e.browse(t, "/t/alpha/1")
	if code != 200 || !strings.Contains(there, "alpha#1") || !strings.Contains(there, "工单") || strings.Contains(there, "secret title") {
		t.Fatalf("%d %s", code, there)
	}
	missing, page := e.browse(t, "/t/alpha/9")
	if missing != code || strings.ReplaceAll(page, "alpha#9", "alpha#1") != there {
		t.Fatalf("a missing ticket answers otherwise: %d %s", missing, page)
	}
	if _, page := e.browse(t, "/t/%3Cscript%3E/1"); strings.Contains(page, "<script>") || !regexp.MustCompile(`&lt;script&gt;#1`).MatchString(page) {
		t.Fatalf("the project is not escaped: %s", page)
	}
}
