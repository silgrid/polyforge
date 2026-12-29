package server

// carries: internal/aihub/server/jira*.go, internal/aihub/jira/*, internal/aihub/core/jira.go

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/jira/jiratest"
	"github.com/silgrid/polyforge/internal/common/api"
)

func (e *jiraEnv) says(t *testing.T, key, wi, body, replyTo string) string {
	t.Helper()
	var out api.ThreadComment
	e.call(t, 201, "POST", "/api/v1/work-items/"+wi+"/thread", key, api.ThreadCommentRequest{Body: body, ReplyTo: replyTo}, &out)
	return out.ID
}

func (e *jiraEnv) hears(t *testing.T, wi string, want ...string) {
	t.Helper()
	if got := e.fake.Said(e.shown(t, wi).Key); strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("Jira holds the comments %q, want %q", got, want)
	}
}

func TestJiraCommentsGoOutAsTheirWriter(t *testing.T) {
	e, zhang, wi := synced(t)
	_, li := e.member(t, "李四")
	first := e.says(t, li, wi, "看 *这里*\n\n{code}x{code}", "")
	e.call(t, 201, "POST", "/api/v1/work-items/"+wi+"/thread", zhang, api.ThreadCommentRequest{Body: "好", ReplyTo: first, AIDrafted: true}, nil)
	e.says(t, li, wi, "一样", "")
	e.says(t, li, wi, "一样", "")
	e.sync()
	e.sync()
	e.hears(t, wi, "李四: 看 *这里*\n\n{code}x{code}", "张三: 回复 李四：\n好", "李四: 一样", "李四: 一样")
	e.shows(t, wi, e.shown(t, wi).Key, "")
}

func TestJiraCommentsLeaveTheRestOut(t *testing.T) {
	e, zhang, wi := synced(t)
	_, wang := memberUser(t, e.srvEnv, "王五", "writer")
	e.says(t, wang, wi, "stranger", "")
	e.link(t, wang, "王五")
	e.call(t, 201, "POST", "/api/v1/work-items/"+wi+"/comments", zhang, map[string]string{"body": "an automatic record"}, nil)
	var mem struct{ ID string }
	e.call(t, 201, "POST", "/api/v1/memories", zhang, map[string]any{"project": "alpha", "type": "fact.note", "title": "m", "content": "m", "visibility": "project"}, &mem)
	e.call(t, 201, "POST", "/api/v1/memories/"+mem.ID+"/thread", zhang, api.ThreadCommentRequest{Body: "on a memory"}, nil)
	e.says(t, zhang, wi, "before", "")
	e.call(t, 200, "DELETE", "/api/v1/jira/link", zhang, nil, nil)
	e.says(t, zhang, wi, "between", "")
	e.link(t, zhang, "张三")
	e.says(t, wang, wi, "after", "")
	e.sync()
	e.hears(t, wi, "王五: after")
	key := e.shown(t, wi).Key
	e.pick(t, "alpha", platform(func(p *api.ProjectJira) { p.JiraID, p.JiraKey, p.JiraName = "10001", "OPS", "运维" }))
	e.says(t, wang, wi, "another project", "")
	e.sync()
	e.hears(t, wi, "王五: after")
	e.shows(t, wi, key, "")
}

func TestJiraCommentsWaitForTheIssue(t *testing.T) {
	e, zhang, _ := synced(t)
	e.fake.Fault(func(c jiratest.Call) *jiratest.Answer {
		if c.Op == "create" {
			return &jiratest.Answer{Status: 400}
		}
		return nil
	})
	wi := e.files(t, zhang, "late")
	e.says(t, zhang, wi, "early", "")
	e.sync()
	e.shows(t, wi, "", "HTTP 400")
	if got := e.did(); strings.Contains(got, "say") {
		t.Fatalf("a comment was sent before its issue was there: %q", got)
	}
	e.fake.Heal()
	e.wait(jiraRetry)
	e.sync()
	e.hears(t, wi, "张三: early")
}

func TestJiraCommentsCatchUp(t *testing.T) {
	e, zhang, wi := synced(t)
	_, li := e.member(t, "李四")
	e.fake.Fault(func(jiratest.Call) *jiratest.Answer { return &jiratest.Answer{} })
	e.says(t, zhang, wi, "offline", "")
	e.sync()
	e.fake.Heal()
	e.sync()
	e.hears(t, wi)
	e.wait(jiraRetry)
	e.sync()
	e.hears(t, wi, "张三: offline")

	e.says(t, zhang, wi, "stopping", "")
	ctx, stop := context.WithCancel(context.Background())
	stop()
	e.srv.syncJiraComments(ctx)
	e.sync()
	e.hears(t, wi, "张三: offline", "张三: stopping")

	e.fake.Revoke("张三")
	e.wait(2 * time.Hour)
	e.says(t, zhang, wi, "no login", "")
	e.says(t, li, wi, "his", "")
	e.sync()
	e.hears(t, wi, "张三: offline", "张三: stopping", "李四: his")
	e.link(t, zhang, "张三")
	e.sync()
	e.hears(t, wi, "张三: offline", "张三: stopping", "李四: his", "张三: no login")
}

func TestJiraCommentFailureIsShownOnTheTicket(t *testing.T) {
	e, zhang, wi := synced(t)
	_, li := e.member(t, "李四")
	key := e.shown(t, wi).Key
	e.fake.Fault(func(c jiratest.Call) *jiratest.Answer {
		if strings.Contains(c.Body, "limited") {
			return &jiratest.Answer{Status: 429, RetryAfter: "1800", Body: `{"errorMessages":["Rate limit exceeded."]}`}
		}
		return nil
	})
	e.says(t, zhang, wi, "limited", "")
	e.says(t, zhang, wi, "other", "")
	e.sync()
	e.hears(t, wi, "张三: other")
	e.shows(t, wi, key, "评论：Rate limit exceeded")
	e.fake.Heal()
	e.wait(29 * time.Minute)
	e.sync()
	e.hears(t, wi, "张三: other")
	e.wait(time.Minute)
	e.sync()
	e.hears(t, wi, "张三: other", "张三: limited")
	e.shows(t, wi, key, "")

	e.fake.Revoke("李四")
	e.wait(2 * time.Hour)
	e.says(t, li, wi, "his", "")
	e.sync()
	e.shows(t, wi, key, "评论：李四的 Jira 登录失效了，要他在设置里重新连接")
	e.link(t, li, "李四")
	e.sync()
	e.shows(t, wi, key, "")
}
