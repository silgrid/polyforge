package server

// carries: internal/aihub/server/slack_notices.go, internal/aihub/core/slack_notices.go

import (
	"context"
	"slices"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

const noticeReviewed = `{"from":"draft","to":"needs_owner","note":"plan review"}`

type noticeEnv struct {
	*slackEnv
	zhang, li *questionHost
}

func newNoticeEnv(t *testing.T) *noticeEnv {
	t.Helper()
	e := newSlackEnv(t, (*Server).receiveSlack)
	e.connect(t)
	return &noticeEnv{slackEnv: e, zhang: e.questionHost(t, "zhang", "U1"), li: e.questionHost(t, "li", "U2")}
}

func (e *noticeEnv) ticketFor(t *testing.T, goal, assignee string) string {
	t.Helper()
	wi := createExecWIOverHTTP(t, e.srvEnv, goal)
	e.sql(t, `UPDATE work_items SET assignee=?2 WHERE id=?1`, wi, assignee)
	return wi
}

// ends runs wi on h and ends its session.
func (e *noticeEnv) ends(t *testing.T, h *questionHost, wi, status, reason, conclusion string) {
	t.Helper()
	session := strings.Repeat("s", 20) + wi
	e.call(t, 200, "POST", "/api/v1/work-items/"+wi+"/claim", h.key, map[string]any{"session_id": session, "machine_id": h.id}, nil)
	if status == api.StatusFailed {
		doc := runSummaryDoc(wi, h.id, status, "2026-12-07T10:00:00Z", nil)
		doc["outcome"].(map[string]any)["reason"] = reason
		if code := h.signed(t, "PUT", "/api/v1/work-items/"+wi+"/run-summary", map[string]any{"summary": doc}, nil); code >= 300 {
			t.Fatalf("run summary: %d", code)
		}
	}
	end := map[string]any{"session_id": session, "status": status}
	if conclusion != "" {
		end["attrs"] = map[string]any{"wrap_report": map[string]any{"conclusion": conclusion}}
	}
	e.call(t, 200, "POST", "/api/v1/work-items/"+wi+"/session-end", h.key, end, nil)
}

func (e *noticeEnv) event(t *testing.T, wi, kind, payload string) {
	t.Helper()
	e.sql(t, `INSERT INTO wi_events(work_item_id, created_at, event_type, payload) VALUES (?1,'2026-12-28T00:00:00Z',?2,?3)`, wi, kind, payload)
}

func (e *noticeEnv) told(t *testing.T, slackUser string, want ...string) {
	t.Helper()
	e.srv.sendSlack(t.Context())
	if got := e.said(slackUser)[1:]; !slices.Equal(got, want) {
		t.Fatalf("%s was told\n%s\nwant\n%s", slackUser, strings.Join(got, "\n---\n"), strings.Join(want, "\n---\n"))
	}
}

func TestSlackNoticeThree(t *testing.T) {
	e := newNoticeEnv(t)
	e.sql(t, `UPDATE users SET primary_machine_id=NULL WHERE id=?1`, e.li.user)
	done, plain, failed, bare, reviewed := e.ticketFor(t, "登录 <b>", e.li.user), e.ticketFor(t, "页脚", e.li.user),
		e.ticketFor(t, "导出", e.li.user), e.ticketFor(t, "搜索", e.li.user), e.ticketFor(t, "换图标", e.li.user)
	e.ends(t, e.zhang, done, "done", "", "已合入 & 发布\n第二行")
	e.ends(t, e.zhang, plain, "done", "", "")
	e.ends(t, e.zhang, failed, "failed", "测试没过："+strings.Repeat("长", 300), "")
	e.ends(t, e.zhang, bare, "failed", "", "")
	e.event(t, reviewed, "status_changed", noticeReviewed)
	want := []string{"✅ *alpha#1 登录 &lt;b&gt;* 做完了。\n>已合入 &amp; 发布", "✅ *alpha#2 页脚* 做完了。",
		"❌ *alpha#3 导出* 失败了：测试没过：" + strings.Repeat("长", 194) + "…", "❌ *alpha#4 搜索* 失败了。"}
	e.told(t, "U1", want...)
	e.told(t, "U1", want...)
	e.told(t, "U2", "👀 *alpha#5 换图标* 方案审完了，等你说可以跑。")
	for _, p := range e.fake.Posts() {
		if len(p.Blocks) != 0 {
			t.Fatalf("a notice with something to press: %+v", p)
		}
	}
}

func TestSlackNoticeNoHost(t *testing.T) {
	e := newNoticeEnv(t)
	e.event(t, e.ticketFor(t, "有负责人", e.li.user), "session_ended", `{"status":"done"}`)
	unassigned := createExecWIOverHTTP(t, e.srvEnv, "没有负责人")
	e.sql(t, `UPDATE work_items SET reporter=?2, assignee=NULL WHERE id=?1`, unassigned, e.zhang.user)
	e.event(t, unassigned, "session_ended", `{"status":"failed"}`)
	e.told(t, "U2", "✅ *alpha#1 有负责人* 做完了。")
	e.told(t, "U1", "❌ *alpha#2 没有负责人* 失败了。")
}

func TestSlackNoticeOthers(t *testing.T) {
	e := newNoticeEnv(t)
	wi := e.ticketFor(t, "登录", e.zhang.user)
	for _, payload := range []string{
		`{"from":"needs_owner","to":"draft","note":"plan review"}`,
		`{"from":"ready","to":"needs_owner","note":"前置票取消或失败"}`,
		`{"from":"draft","to":"needs_owner"}`,
		`{"from":"needs_owner","to":"ready","approved":true}`,
	} {
		e.event(t, wi, "status_changed", payload)
	}
	for _, status := range []string{"parked", "draft"} {
		e.event(t, wi, "session_ended", `{"status":"`+status+`"}`)
	}
	e.event(t, wi, "session_paused", `{"status":"paused"}`)
	e.event(t, wi, "session_wrapping", `{"status":"wrapping"}`)
	e.call(t, 200, "POST", "/api/v1/work-items/"+wi+"/cancel", e.key, nil, nil)
	e.told(t, "U1")
	e.event(t, wi, "status_changed", noticeReviewed)
	e.told(t, "U1", "👀 *alpha#1 登录* 方案审完了，等你说可以跑。")
}

func TestSlackNoticeLeftProject(t *testing.T) {
	e := newNoticeEnv(t)
	wi := e.ticketFor(t, "登录", e.zhang.user)
	e.ends(t, e.zhang, wi, "done", "", "")
	e.sql(t, `DELETE FROM project_members WHERE user_id=?1`, e.zhang.user)
	e.event(t, wi, "status_changed", noticeReviewed)
	e.told(t, "U1")
	e.told(t, "U2")
}

func TestSlackNoticeSecret(t *testing.T) {
	e := newNoticeEnv(t)
	token := "ghp_" + strings.Repeat("a1", 18)
	e.ends(t, e.zhang, e.ticketFor(t, "登录", e.zhang.user), "failed", strings.Repeat("长", 190)+" "+token, "")
	e.ends(t, e.zhang, e.ticketFor(t, "导出", e.zhang.user), "done", "", "用的是 "+token)
	e.told(t, "U1", "❌ *alpha#1 登录* 失败了。详情请到 Polyforge 里看", "✅ *alpha#2 导出* 做完了。详情请到 Polyforge 里看")
}

func TestSlackNoticeCatchUp(t *testing.T) {
	e := newNoticeEnv(t)
	wang, wangKey := memberUser(t, e.srvEnv, "wang", "writer")
	e.event(t, e.ticketFor(t, "绑定以前", wang), "status_changed", noticeReviewed)
	e.bind(t, wangKey, "U3")
	e.srv.sendSlack(t.Context())
	e.told(t, "U3")

	e.fake.Refuse("DU1", "ratelimited")
	e.event(t, e.ticketFor(t, "一", e.zhang.user), "status_changed", noticeReviewed)
	e.event(t, e.ticketFor(t, "二", wang), "status_changed", noticeReviewed)
	e.told(t, "U3", "👀 *alpha#3 二* 方案审完了，等你说可以跑。")
	e.event(t, e.ticketFor(t, "三", e.zhang.user), "status_changed", noticeReviewed)
	e.fake.Refuse("DU1", "")
	e.told(t, "U1")
	e.later.Add(int64(slackHold))
	both := []string{"👀 *alpha#2 一* 方案审完了，等你说可以跑。", "👀 *alpha#4 三* 方案审完了，等你说可以跑。"}
	e.told(t, "U1", both...)
	again := New(e.db, e.dataDir, e.srv.Git)
	again.slack.url = e.fake.URL
	again.sendSlack(context.Background())
	e.told(t, "U1", both...)
}
