package server

// carries: internal/aihub/server/thread.go, internal/aihub/core/thread.go

import (
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

type threadPeer struct{ id, key string }

type threadEnv struct {
	*srvEnv
	admin, lin, wang, viewer, outsider threadPeer
}

func newThreadEnv(t *testing.T) *threadEnv {
	t.Helper()
	e := &threadEnv{srvEnv: newSrvEnv(t)}
	e.admin = threadPeer{e.adminID, e.key}
	e.lin.id, e.lin.key = memberUser(t, e.srvEnv, "林", "writer")
	e.wang.id, e.wang.key = memberUser(t, e.srvEnv, "王", "writer")
	e.viewer.id, e.viewer.key = memberUser(t, e.srvEnv, "看", "viewer")
	e.outsider.id, e.outsider.key = memberUser(t, e.srvEnv, "外", "")
	return e
}

func (e *threadEnv) leave(t *testing.T, who threadPeer) {
	t.Helper()
	if _, err := e.srvEnv.admin.PatchProject("alpha", core.ProjectPatchRequest{RemoveMembers: &[]string{who.id}}); err != nil {
		t.Fatal(err)
	}
}

type threadTicket struct{ id, slug string }

func (t threadTicket) path() string { return "/api/v1/work-items/" + t.id }

func (e *threadEnv) ticket(t *testing.T, reporter threadPeer, goal string) threadTicket {
	t.Helper()
	var wi struct {
		ID   string `json:"id"`
		Slug string `json:"slug"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", reporter.key, map[string]any{"project": "alpha", "goal": goal}, &wi); code != 201 {
		t.Fatalf("file %s: %d %s", goal, code, raw)
	}
	return threadTicket{wi.ID, wi.Slug}
}

func (e *threadEnv) memory(t *testing.T, owner threadPeer, title, visibility string) string {
	t.Helper()
	var mem struct{ ID string }
	if code, raw := e.do(t, "POST", "/api/v1/memories", owner.key, map[string]any{"project": "alpha", "type": "fact.note",
		"title": title, "content": "steps of " + title, "visibility": visibility}, &mem); code != 201 {
		t.Fatalf("remember %s: %d %s", title, code, raw)
	}
	return "/api/v1/memories/" + mem.ID
}

func (e *threadEnv) comment(t *testing.T, who threadPeer, path string, req api.ThreadCommentRequest) (c api.ThreadComment) {
	t.Helper()
	if code, raw := e.do(t, "POST", path+"/thread", who.key, req, &c); code != 201 {
		t.Fatalf("comment on %s: %d %s", path, code, raw)
	}
	return c
}

func (e *threadEnv) refused(t *testing.T, who threadPeer, path string, req any, status int, code string) {
	t.Helper()
	before := deleteCount(t, e.srvEnv, `SELECT COUNT(*) FROM thread_comments`)
	var refusal api.Error
	if got, raw := e.do(t, "POST", path+"/thread", who.key, req, &refusal); got != status || refusal.Code != code {
		t.Errorf("comment on %s: %d %s, want %d %s", path, got, raw, status, code)
	}
	if n := deleteCount(t, e.srvEnv, `SELECT COUNT(*) FROM thread_comments`) - before; n != 0 {
		t.Errorf("a refused comment on %s was stored", path)
	}
}

type threadView struct {
	Thread    []api.ThreadComment `json:"thread"`
	Comments  []api.Comment       `json:"comments"`
	UpdatedAt string              `json:"updated_at"`
}

func (e *threadEnv) view(t *testing.T, who threadPeer, path string) (v threadView) {
	t.Helper()
	if code, raw := e.do(t, "GET", path, who.key, nil, &v); code != 200 {
		t.Fatalf("read %s: %d %s", path, code, raw)
	}
	return v
}

// told is every message who has not read yet, as "sender's name|about_wi|AI|text".
func (e *threadEnv) told(t *testing.T, who threadPeer) []string {
	t.Helper()
	list, err := e.messages.ListConversations(who.id, false)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, c := range list {
		if c.Unread == 0 {
			continue
		}
		page, err := e.messages.Page(who.id, c.ID, false, 0, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range page.Messages {
			if m.SenderID != who.id {
				out = append(out, fmt.Sprintf("%s|%v|%s", m.AboutWI, m.AIDrafted, m.Text))
			}
		}
	}
	slices.Sort(out)
	return out
}

func (e *threadEnv) wantTold(t *testing.T, name string, who threadPeer, want ...string) {
	t.Helper()
	slices.Sort(want)
	if got := e.told(t, who); !slices.Equal(got, want) {
		t.Errorf("%s was told %q, want %q", name, got, want)
	}
}

func TestThreadOnWorkItem(t *testing.T) {
	e := newThreadEnv(t)
	wi := e.ticket(t, e.lin, "两边都能写")
	before := e.view(t, e.lin, wi.path())
	if before.Thread == nil || len(before.Thread) != 0 {
		t.Fatalf("a ticket without comments answers thread %v, want []", before.Thread)
	}
	first := e.comment(t, e.wang, wi.path(), api.ThreadCommentRequest{Body: "手机上的也改？"})
	second := e.comment(t, e.lin, "/api/v1/work-items/alpha%23"+strings.TrimPrefix(wi.slug, "alpha#"),
		api.ThreadCommentRequest{Body: "要\n第二行", ReplyTo: first.ID, AIDrafted: true})
	if first.AuthorName != "王" || first.Author != e.wang.id || first.AIDrafted || first.ReplyTo != "" || first.CreatedAt == "" {
		t.Fatalf("the first comment = %+v", first)
	}
	if second.AuthorName != "林" || !second.AIDrafted || second.ReplyTo != first.ID || second.Body != "要\n第二行" {
		t.Fatalf("the reply = %+v", second)
	}
	after := e.view(t, e.viewer, wi.path())
	if !slices.Equal(after.Thread, []api.ThreadComment{first, second}) {
		t.Fatalf("thread = %+v, want both in order", after.Thread)
	}
	if len(after.Comments) != 0 || after.UpdatedAt != before.UpdatedAt {
		t.Fatalf("comments = %v, updated_at %s (was %s)", after.Comments, after.UpdatedAt, before.UpdatedAt)
	}
	if _, raw := e.do(t, "GET", "/api/v1/work-items?project=alpha", e.lin.key, nil, nil); strings.Contains(string(raw), `"thread"`) {
		t.Fatalf("the list carries the thread: %s", raw)
	}
}

func TestThreadOnMemory(t *testing.T) {
	e := newThreadEnv(t)
	mem := e.memory(t, e.lin, "release steps", "project")
	before := e.view(t, e.lin, mem)
	if before.Thread == nil || len(before.Thread) != 0 {
		t.Fatalf("a memory without comments answers thread %v, want []", before.Thread)
	}
	first := e.comment(t, e.wang, mem, api.ThreadCommentRequest{Body: "第三步过时了"})
	second := e.comment(t, e.lin, mem, api.ThreadCommentRequest{Body: "改了", ReplyTo: first.ID})
	after := e.view(t, e.viewer, mem)
	if !slices.Equal(after.Thread, []api.ThreadComment{first, second}) || first.AuthorName != "王" {
		t.Fatalf("thread = %+v, want %+v", after.Thread, []api.ThreadComment{first, second})
	}
	if after.UpdatedAt != before.UpdatedAt {
		t.Fatalf("updated_at moved from %s to %s", before.UpdatedAt, after.UpdatedAt)
	}
	for _, path := range []string{"/api/v1/memories/search?project=alpha&q=release", "/api/v1/memories/search?project=alpha"} {
		code, raw := e.do(t, "GET", path, e.lin.key, nil, nil)
		if code != 200 || !strings.Contains(string(raw), "release steps") || strings.Contains(string(raw), `"thread"`) {
			t.Errorf("%s: %d %s, want the memory without a thread", path, code, raw)
		}
	}
	if code, raw := e.do(t, "GET", mem+"?format=content", e.lin.key, nil, nil); code != 200 || strings.Contains(string(raw), "过时") {
		t.Errorf("the memory's text: %d %s", code, raw)
	}
}

func TestThreadReplyStaysOnItsTarget(t *testing.T) {
	e := newThreadEnv(t)
	wi, other := e.ticket(t, e.lin, "one"), e.ticket(t, e.lin, "other")
	mem := e.memory(t, e.lin, "note", "project")
	record, err := e.srv.WIs.AddComment(wi.id, e.lin.id, api.AddCommentRequest{Body: "an automatic record"})
	if err != nil {
		t.Fatal(err)
	}
	onOther := e.comment(t, e.wang, other.path(), api.ThreadCommentRequest{Body: "there"})
	onMemory := e.comment(t, e.wang, mem, api.ThreadCommentRequest{Body: "there too"})
	told := deleteCount(t, e.srvEnv, `SELECT COUNT(*) FROM messages`)
	for _, to := range []string{"cmt_missing", onOther.ID, onMemory.ID, record.ID} {
		e.refused(t, e.wang, wi.path(), api.ThreadCommentRequest{Body: "lost", ReplyTo: to}, 404, api.ErrCoreNotFound)
	}
	e.refused(t, e.wang, mem, api.ThreadCommentRequest{Body: "lost", ReplyTo: onOther.ID}, 404, api.ErrCoreNotFound)
	if n := deleteCount(t, e.srvEnv, `SELECT COUNT(*) FROM messages`); n != told {
		t.Fatalf("the refused replies told %d people", n-told)
	}
}

func TestThreadWhoMayWrite(t *testing.T) {
	e := newThreadEnv(t)
	wi := e.ticket(t, e.lin, "guarded")
	mem, private := e.memory(t, e.lin, "shared", "project"), e.memory(t, e.lin, "own", "private")
	ok := api.ThreadCommentRequest{Body: "hi"}
	e.refused(t, e.viewer, wi.path(), ok, 403, api.ErrAuthForbidden)
	e.refused(t, e.viewer, mem, ok, 403, api.ErrMemForbidden)
	e.refused(t, e.outsider, wi.path(), ok, 404, api.ErrCoreNotFound)
	e.refused(t, e.outsider, mem, ok, 404, api.ErrMemNotFound)
	e.refused(t, e.wang, private, ok, 404, api.ErrMemNotFound)
	e.comment(t, e.lin, private, ok)
	e.comment(t, e.admin, private, ok)
	for _, path := range []string{wi.path(), mem} {
		e.refused(t, e.lin, path, api.ThreadCommentRequest{Body: " \n"}, 400, api.ErrCoreBadInput)
		e.refused(t, e.lin, path, api.ThreadCommentRequest{Body: "token ghp_" + strings.Repeat("a1B2", 9)}, 422, api.ErrCoreSecret)
		e.refused(t, e.lin, path, map[string]any{"body": "hi", "author": e.wang.id}, 400, api.ErrCoreBadInput)
	}
	if code, raw := e.do(t, "POST", wi.path()+"/cancel", e.lin.key, nil, nil); code != 200 {
		t.Fatalf("cancel: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/projects/alpha/deactivate", e.key, nil, nil); code != 200 {
		t.Fatalf("deactivate: %d %s", code, raw)
	}
	e.refused(t, e.lin, wi.path(), ok, 403, api.ErrCoreForbidden)
	e.refused(t, e.lin, mem, ok, 403, api.ErrCoreForbidden)
	if v := e.view(t, e.lin, private); len(v.Thread) != 2 {
		t.Fatalf("a deactivated project hides the comments: %+v", v.Thread)
	}
}

func TestThreadTellsTheOwner(t *testing.T) {
	e := newThreadEnv(t)
	wi := e.ticket(t, e.lin, "评论功能")
	long := strings.Repeat("长", 501)
	e.comment(t, e.wang, wi.path(), api.ThreadCommentRequest{Body: "没人负责时"})
	e.comment(t, e.wang, wi.path(), api.ThreadCommentRequest{Body: long, AIDrafted: true})
	e.wantTold(t, "the reporter", e.lin, wi.slug+"|false|评论了 "+wi.slug+"「评论功能」：\n没人负责时",
		wi.slug+"|true|评论了 "+wi.slug+"「评论功能」：\n"+strings.Repeat("长", 500)+"…")

	mine := e.ticket(t, e.lin, "派出去的")
	if code, raw := e.do(t, "PATCH", mine.path(), e.lin.key, map[string]any{"assignee": e.wang.id}, nil); code != 200 {
		t.Fatalf("assign: %d %s", code, raw)
	}
	e.comment(t, e.admin, mine.path(), api.ThreadCommentRequest{Body: "看一下"})
	e.wantTold(t, "the assignee", e.wang, mine.slug+"|false|评论了 "+mine.slug+"「派出去的」：\n看一下")
	if n := len(e.told(t, e.lin)); n != 2 {
		t.Errorf("the reporter of an assigned ticket was told too: %d messages, want 2", n)
	}

	mem := e.memory(t, e.wang, "发布步骤", "project")
	e.comment(t, e.lin, mem, api.ThreadCommentRequest{Body: "少一步"})
	e.wantTold(t, "the memory's author", e.wang, mine.slug+"|false|评论了 "+mine.slug+"「派出去的」：\n看一下",
		"|false|评论了记忆「发布步骤」：\n少一步")
}

func TestThreadTellsWhomItAnswers(t *testing.T) {
	e := newThreadEnv(t)
	wi := e.ticket(t, e.lin, "回复")
	about := wi.slug + "「回复」"
	own := e.comment(t, e.lin, wi.path(), api.ThreadCommentRequest{Body: "自己的票"})
	e.comment(t, e.lin, wi.path(), api.ThreadCommentRequest{Body: "回自己", ReplyTo: own.ID})
	if n := deleteCount(t, e.srvEnv, `SELECT COUNT(*) FROM messages`); n != 0 {
		t.Fatalf("the owner's own comments told %d people", n)
	}
	asked := e.comment(t, e.wang, wi.path(), api.ThreadCommentRequest{Body: "问"})
	e.comment(t, e.admin, wi.path(), api.ThreadCommentRequest{Body: "答", ReplyTo: asked.ID})
	e.wantTold(t, "the asker", e.wang, wi.slug+"|false|回复了你在 "+about+"的评论：\n答")
	e.wantTold(t, "the owner", e.lin, wi.slug+"|false|评论了 "+about+"：\n问", wi.slug+"|false|评论了 "+about+"：\n答")

	both := e.ticket(t, e.lin, "一个人")
	first := e.comment(t, e.lin, both.path(), api.ThreadCommentRequest{Body: "我的"})
	e.comment(t, e.wang, both.path(), api.ThreadCommentRequest{Body: "回你", ReplyTo: first.ID})
	if got := e.told(t, e.lin); len(got) != 3 || !slices.Contains(got, both.slug+"|false|回复了你在 "+both.slug+"「一个人」的评论：\n回你") {
		t.Errorf("the owner who is answered was told %q, want one more that says so", got)
	}
}

func TestThreadTellsOnlyPeopleWhoCanRead(t *testing.T) {
	e := newThreadEnv(t)
	wi := e.ticket(t, e.lin, "谁看得到")
	gone := e.comment(t, e.wang, wi.path(), api.ThreadCommentRequest{Body: "走之前"})
	byAdmin := e.comment(t, e.admin, wi.path(), api.ThreadCommentRequest{Body: "管理员"})
	var robot threadPeer
	robot.id, robot.key = memberUser(t, e.srvEnv, "机器", "writer")
	if _, err := e.db.Exec(`UPDATE users SET kind='machine' WHERE id=?1`, robot.id); err != nil {
		t.Fatal(err)
	}
	byRobot := e.comment(t, robot, wi.path(), api.ThreadCommentRequest{Body: "机器写的"})
	e.leave(t, e.wang)
	if _, err := e.db.Exec(`DELETE FROM project_members WHERE user_id=?1`, e.adminID); err != nil {
		t.Fatal(err)
	}
	for _, to := range []api.ThreadComment{gone, byAdmin, byRobot} {
		e.comment(t, e.lin, wi.path(), api.ThreadCommentRequest{Body: "回 " + to.AuthorName, ReplyTo: to.ID})
	}
	e.wantTold(t, "who left the project", e.wang)
	e.wantTold(t, "the machine account", robot)
	e.wantTold(t, "the admin outside the project", e.admin, wi.slug+"|false|回复了你在 "+wi.slug+"「谁看得到」的评论：\n回 root")

	private := e.memory(t, e.lin, "只给自己", "project")
	theirs := e.comment(t, e.admin, private, api.ThreadCommentRequest{Body: "有错字"})
	if _, err := e.db.Exec(`UPDATE memories SET owner_user_id=?1 WHERE id=?2`, e.wang.id, strings.TrimPrefix(private, "/api/v1/memories/")); err != nil {
		t.Fatal(err)
	}
	e.comment(t, e.lin, private, api.ThreadCommentRequest{Body: "改", ReplyTo: theirs.ID})
	e.wantTold(t, "a memory's author who left the project", e.wang)
}

func TestThreadReachesSlack(t *testing.T) {
	e, lin, chen := newSlackMessageEnv(t, "UCHEN")
	var wi struct{ ID, Slug string }
	e.call(t, 201, "POST", "/api/v1/work-items", chen.key, map[string]any{"project": "alpha", "goal": "接上 Slack"}, &wi)
	e.call(t, 201, "POST", "/api/v1/work-items/"+wi.ID+"/thread", lin.key, api.ThreadCommentRequest{Body: "先看这里\n第二行"}, nil)
	e.srv.sendSlack(t.Context())
	if told := e.toldMessages(chen); len(told) != 0 {
		t.Fatalf("told at once: %+v", told)
	}
	e.messageRound(t)
	if _, shown := e.toldMessage(t, chen, 1); shown != "*林* 给你发了消息：\n>评论了 "+wi.Slug+"「接上 Slack」：\n>先看这里\n>第二行\n" {
		t.Fatalf("Slack shows %q", shown)
	}
	e.messageRound(t)
	e.toldMessage(t, chen, 1)
}

func TestThreadGoesWithItsTarget(t *testing.T) {
	e := newThreadEnv(t)
	wi := e.ticket(t, e.lin, "to delete")
	mem, kept := e.memory(t, e.lin, "to redact", "project"), e.memory(t, e.lin, "kept", "project")
	for _, path := range []string{wi.path(), mem, kept} {
		first := e.comment(t, e.wang, path, api.ThreadCommentRequest{Body: "a"})
		e.comment(t, e.lin, path, api.ThreadCommentRequest{Body: "b", ReplyTo: first.ID})
	}
	if code, raw := e.do(t, "POST", mem+"/redact", e.lin.key, nil, nil); code != 200 {
		t.Fatalf("redact: %d %s", code, raw)
	}
	if code, raw := e.do(t, "GET", mem, e.lin.key, nil, nil); code != 404 || strings.Contains(string(raw), `"thread"`) {
		t.Fatalf("a redacted memory: %d %s", code, raw)
	}
	e.refused(t, e.lin, mem, api.ThreadCommentRequest{Body: "c"}, 404, api.ErrMemNotFound)
	if n := deleteCount(t, e.srvEnv, `SELECT COUNT(*) FROM thread_comments`); n != 6 {
		t.Fatalf("%d comments after the redaction, want all 6 in the store", n)
	}
	if code, raw := e.do(t, "POST", wi.path()+"/comments", e.wang.key, map[string]any{"body": "a record"}, nil); code != 201 {
		t.Fatalf("record: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", wi.path()+"/cancel", e.lin.key, nil, nil); code != 200 {
		t.Fatalf("cancel: %d %s", code, raw)
	}
	if code, raw := e.do(t, "DELETE", "/api/v1/projects/alpha", e.key, nil, nil); code != 200 {
		t.Fatalf("delete the project: %d %s", code, raw)
	}
	for table, want := range map[string]int{"thread_comments": 6, "wi_comments": 1, "memories": 2, "work_items": 1} {
		if n := deleteCount(t, e.srvEnv, `SELECT COUNT(*) FROM `+table); n != want {
			t.Errorf("%d rows of %s after soft delete, want %d", n, table, want)
		}
	}
}

func TestThreadLeavesOutAutomaticRecords(t *testing.T) {
	e := newThreadEnv(t)
	wi := e.ticket(t, e.lin, "records")
	if code, raw := e.do(t, "POST", wi.path()+"/comments", e.wang.key, map[string]any{"body": "[ledgerSeq=1] decided"}, nil); code != 201 {
		t.Fatalf("record: %d %s", code, raw)
	}
	v := e.view(t, e.lin, wi.path())
	if len(v.Thread) != 0 || len(v.Comments) != 1 || v.Comments[0].Body != "[ledgerSeq=1] decided" {
		t.Fatalf("thread %+v, comments %+v", v.Thread, v.Comments)
	}
	if n := deleteCount(t, e.srvEnv, `SELECT COUNT(*) FROM messages`); n != 0 {
		t.Fatalf("an automatic record told %d people", n)
	}
}
