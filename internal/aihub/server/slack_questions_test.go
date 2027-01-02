package server

// carries: internal/aihub/server/slack_questions.go, internal/aihub/server/machineinbox.go, internal/aihub/server/server.go, internal/aihub/server/auth.go, internal/aihub/server/machines.go, internal/aihub/core/slack_questions.go, internal/aihub/core/slack.go

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/slack/slacktest"
	"github.com/silgrid/polyforge/internal/common/api"
)

type questionHost struct {
	*slackEnv
	user, key, slack, id, pub string
	priv                      ed25519.PrivateKey
}

// questionHost is a project member with a bound Slack account and a machine of their own.
func (e *slackEnv) questionHost(t *testing.T, name, slackUser string) *questionHost {
	t.Helper()
	h := &questionHost{slackEnv: e, slack: slackUser, id: "m-" + name}
	h.user, h.key = memberUser(t, e.srvEnv, name, "writer")
	h.pub, h.priv = machineKey(t)
	e.registerSigned(t, h.key, h.id, h.pub, h.priv)
	e.bind(t, h.key, slackUser)
	e.srv.sendSlack(t.Context())
	return h
}

func newQuestionHost(t *testing.T) *questionHost {
	t.Helper()
	e := newSlackEnv(t, (*Server).receiveSlack)
	e.connect(t)
	return e.questionHost(t, "zhang", "U1")
}

func (h *questionHost) signed(t *testing.T, method, path string, body, out any) int {
	t.Helper()
	code, raw := h.doSigned(t, method, path, h.key, h.id, h.priv, 0, body)
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			t.Fatalf("%s %s: %d %s", method, path, code, raw)
		}
	}
	return code
}

// reports sends one heartbeat; asked nil says nothing about the questions.
func (h *questionHost) reports(t *testing.T, asked []api.MachineQuestion) {
	t.Helper()
	if code := h.signed(t, "POST", hbPath, api.MachineHeartbeat{MachineID: h.id, PublicKey: h.pub, Launcher: "pi-web",
		LiveWIIDs: []string{}, Questions: asked}, nil); code != http.StatusOK {
		t.Fatalf("heartbeat of %s: %d", h.id, code)
	}
}

func (h *questionHost) asks(t *testing.T, asked ...api.MachineQuestion) {
	t.Helper()
	h.reports(t, append([]api.MachineQuestion{}, asked...))
	h.srv.sendSlack(t.Context())
}

// takes is the machine fetching its queries within wait.
func (h *questionHost) takes(t *testing.T, wait string) []api.MachineQuery {
	t.Helper()
	var inbox api.MachineInbox
	if code := h.signed(t, "GET", "/api/v1/machines/inbox?faces=queries&wait="+wait, nil, &inbox); code != http.StatusOK {
		t.Fatalf("inbox of %s: %d", h.id, code)
	}
	return inbox.Queries
}

func (h *questionHost) replies(t *testing.T, q api.MachineQuery, refusal *api.Error) int {
	t.Helper()
	return h.signed(t, "POST", "/api/v1/queries/"+q.ID+"/answer", api.QueryAnswerBody{HolderMachine: h.id, Error: refusal}, nil)
}

func (h *questionHost) takesAnswer(t *testing.T, want string) api.MachineQuery {
	t.Helper()
	got := h.takes(t, "20s")
	if len(got) != 1 || got[0].Kind != api.MachineQueryAnswer || got[0].QuestionID != "q1" || got[0].Answer != want {
		t.Fatalf("%s takes %+v, want the answer %q", h.id, got, want)
	}
	return got[0]
}

func (h *questionHost) question(t *testing.T, options ...string) api.MachineQuestion {
	t.Helper()
	return api.MachineQuestion{ID: "q1", WorkItem: createExecWIOverHTTP(t, h.srvEnv, "登录页"), Text: "没有手机号怎么办？", Options: options}
}

func (h *questionHost) lastPost(t *testing.T) slacktest.Post {
	t.Helper()
	posts := h.fake.Posts()
	return posts[len(posts)-1]
}

type questionButton struct {
	Value string
	Text  struct{ Text string }
}

func questionButtons(t *testing.T, p slacktest.Post) (out []questionButton) {
	t.Helper()
	for _, raw := range p.Blocks {
		var block struct{ Elements []questionButton }
		if err := json.Unmarshal(raw, &block); err != nil {
			t.Fatal(err)
		}
		out = append(out, block.Elements...)
	}
	return out
}

func (h *questionHost) presses(t *testing.T, p slacktest.Post, n int) {
	t.Helper()
	h.fake.Click(h.slack, p.TS, questionButtons(t, p)[n].Value)
}

func TestSlackQuestionOnce(t *testing.T) {
	h := newQuestionHost(t)
	q := h.question(t, "登录后提醒补填", strings.Repeat("长", 80))
	for range 10 {
		h.asks(t, q)
	}
	h.hears(t, "U1", "*alpha#1 登录页* 停下来问你：\n>没有手机号怎么办？\n也可以在下面直接回复", 2)
	buttons := questionButtons(t, h.lastPost(t))
	if len(buttons) != 2 || buttons[0].Text.Text != "登录后提醒补填" || buttons[1].Text.Text != strings.Repeat("长", 74)+"…" {
		t.Fatalf("buttons %+v", buttons)
	}
	again := New(h.db, h.dataDir, h.srv.Git)
	again.slack.url = h.fake.URL
	again.sendSlack(t.Context())
	h.hears(t, "U1", "停下来问你", 2)
	open := q
	open.ID, open.Options = "q2", nil
	h.asks(t, q, open)
	h.hears(t, "U1", ">没有手机号怎么办？\n在下面直接回复", 3)
	if buttons := questionButtons(t, h.lastPost(t)); len(buttons) != 0 {
		t.Fatalf("a question without options has buttons: %+v", buttons)
	}
}

func TestSlackQuestionOldHost(t *testing.T) {
	h := newQuestionHost(t)
	h.asks(t, h.question(t, "A"))
	h.reports(t, nil)
	h.srv.sendSlack(t.Context())
	h.hears(t, "U1", "停下来问你", 2)
	h.presses(t, h.lastPost(t), 0)
	h.takesAnswer(t, "A")
}

func TestSlackQuestionNobody(t *testing.T) {
	h := newQuestionHost(t)
	q := h.question(t, "A")
	h.sql(t, `DELETE FROM project_members WHERE user_id=?1`, h.user)
	h.asks(t, q)
	unbound := *h
	unbound.user, unbound.key = memberUser(t, h.srvEnv, "li", "writer")
	unbound.id = "m-li"
	h.registerSigned(t, unbound.key, unbound.id, h.pub, h.priv)
	unbound.asks(t, q)
	var kept int
	if err := h.db.QueryRow(`SELECT COUNT(*) FROM slack_questions`).Scan(&kept); err != nil || kept != 0 {
		t.Fatalf("%d questions kept, %v", kept, err)
	}
	h.hears(t, "U1", "已接好。", 1)
}

func TestSlackQuestionEscape(t *testing.T) {
	h := newQuestionHost(t)
	q := api.MachineQuestion{ID: "q1", WorkItem: createExecWIOverHTTP(t, h.srvEnv, "<!channel> 登录"), Text: "<@U2> a & b"}
	h.asks(t, q)
	h.fake.Type("U1", "<!here>", map[string]any{"thread_ts": h.lastPost(t).TS})
	h.hears(t, "U1", "你答了「&lt;!here&gt;」", 3)
	for _, p := range h.fake.Posts() {
		if raw, _ := json.Marshal(p.Blocks); strings.Contains(p.Text+string(raw), "<!") || strings.Contains(p.Text+string(raw), "<@") {
			t.Fatalf("a mention goes out: %s\n%s", p.Text, raw)
		}
	}
}

func TestSlackQuestionAnswer(t *testing.T) {
	h := newQuestionHost(t)
	long := strings.Repeat("长", 80)
	q := h.question(t, "A", long)
	h.asks(t, q)
	asked := h.lastPost(t)
	h.presses(t, asked, 1)
	h.presses(t, asked, 0)
	h.hears(t, "U1", "这条已经处理过了", 4)
	shown := h.fake.Posts()[2]
	if shown.Method != "chat.update" || shown.TS != asked.TS || len(questionButtons(t, shown)) != 0 ||
		!strings.HasSuffix(shown.Text, "✓ 你答了「"+long+"」，主机收下后票就接着跑") {
		t.Fatalf("after the press: %+v", shown)
	}
	h.replies(t, h.takesAnswer(t, long), nil)
	h.asks(t)
	h.hears(t, "U1", "✓ 你答了「"+long+"」，票接着跑", 5)
	h.presses(t, asked, 0)
	h.hears(t, "U1", "这条已经处理过了", 6)
	h.fake.Type("U1", "太晚了", map[string]any{"thread_ts": asked.TS})
	h.hears(t, "U1", "没有送出", 7)

	h.asks(t, q)
	h.fake.Type("U1", "先不管\n以后再说", map[string]any{"thread_ts": h.lastPost(t).TS})
	h.replies(t, h.takesAnswer(t, "先不管\n以后再说"), nil)
	h.fake.Type("U1", "改主意了", map[string]any{"thread_ts": h.lastPost(t).TS})
	h.hears(t, "U1", "这条已经处理过了", 10)
}

func TestSlackQuestionFiles(t *testing.T) {
	h := newQuestionHost(t)
	h.asks(t, h.question(t, "A"))
	asked := h.lastPost(t)
	for i, text := range []string{"看图", ""} {
		h.fake.Type("U1", text, map[string]any{"thread_ts": asked.TS, "subtype": "file_share", "files": []any{map[string]string{"id": "F1"}}})
		h.hears(t, "U1", "没有送到：图片和文件请在 Polyforge 里发", 3+i)
	}
	h.presses(t, asked, 0)
	h.takesAnswer(t, "A")
}

func TestSlackQuestionReplaced(t *testing.T) {
	h := newQuestionHost(t)
	old := h.question(t, "A")
	h.asks(t, old)
	first := h.lastPost(t)
	next := old
	next.ID, next.Text = "q2", "磁盘清好了吗？"
	h.asks(t, next)
	h.hears(t, "U1", "磁盘清好了吗？", 4)
	if closed := h.fake.Posts()[2]; closed.TS != first.TS || !strings.HasSuffix(closed.Text, "\n已经不用回答") || len(questionButtons(t, closed)) != 0 {
		t.Fatalf("the earlier question: %+v", closed)
	}
	h.asks(t)
	h.hears(t, "U1", "已在 Polyforge 里处理", 5)

	h.asks(t, old)
	h.presses(t, h.lastPost(t), 0)
	h.replies(t, h.takesAnswer(t, "A"), &api.Error{Code: "CORE-404", Detail: "The ticket has asked something else since"})
	h.hears(t, "U1", "这次没有送到", 8)
	h.asks(t, next)
	if got := h.said("U1"); len(got) != 10 || !strings.HasSuffix(got[8], "\n已经不用回答") {
		t.Fatalf("the refused answer's question: %q", got)
	}
}

func TestSlackQuestionOtherPerson(t *testing.T) {
	h := newQuestionHost(t)
	h.questionHost(t, "li", "U2")
	h.reports(t, []api.MachineQuestion{h.question(t, "A")})
	h.fake.Type("U1", "还没问就打的字", nil)
	h.hears(t, "U1", "没有送出", 2)
	h.srv.sendSlack(t.Context())
	asked := h.lastPost(t)
	h.fake.Click("U2", asked.TS, questionButtons(t, asked)[0].Value)
	h.hears(t, "U2", "这条已经处理过了", 2)
	h.fake.Type("U2", "A", map[string]any{"thread_ts": asked.TS})
	h.hears(t, "U2", "没有送出", 3)
	h.presses(t, asked, 0)
	h.takesAnswer(t, "A")
}

func TestSlackQuestionHostAway(t *testing.T) {
	h := newQuestionHost(t)
	q := h.question(t, "A")
	h.asks(t, q)
	h.presses(t, h.lastPost(t), 0)
	h.hears(t, "U1", "主机收下后票就接着跑", 3)
	waiting := func(n int) func() bool {
		return func() bool {
			h.srv.pending.mu.Lock()
			defer h.srv.pending.mu.Unlock()
			return len(h.srv.pending.items) == n
		}
	}
	h.fake.Until("the query", waiting(1))
	h.fake.Until("the query runs out", waiting(0))
	if late := h.takes(t, "50ms"); len(late) != 0 {
		t.Fatalf("still handed out: %+v", late)
	}
	h.asks(t, q)
	h.replies(t, h.takesAnswer(t, "A"), nil)
	h.asks(t)
	h.hears(t, "U1", "✓ 你答了「A」，票接着跑", 4)
}

func TestSlackQuestionHostSlow(t *testing.T) {
	h := newQuestionHost(t)
	h.asks(t, h.question(t, "A"))
	h.presses(t, h.lastPost(t), 0)
	slow := h.takesAnswer(t, "A")
	h.hears(t, "U1", "主机收下后票就接着跑", 3)
	h.asks(t)
	h.hears(t, "U1", "✓ 你答了「A」，票接着跑", 4)
	h.replies(t, slow, nil)
	h.asks(t)
	if again := h.takes(t, "50ms"); len(again) != 0 {
		t.Fatalf("sent again: %+v", again)
	}
	h.hears(t, "U1", "票接着跑", 4)
}

func TestSlackQuestionOthersNotHeld(t *testing.T) {
	h := newQuestionHost(t)
	li := h.questionHost(t, "li", "U2")
	h.asks(t, h.question(t, "A"))
	h.presses(t, h.lastPost(t), 0)
	h.hears(t, "U1", "主机收下后票就接着跑", 3)
	waiting := h.takesAnswer(t, "A")
	other := li.question(t, "B")
	other.ID = "q9"
	li.asks(t, other)
	h.hears(t, "U2", "停下来问你", 2)
	if code := h.replies(t, waiting, nil); code != http.StatusOK {
		t.Fatalf("the other person waited until the machine's time was up: %d", code)
	}
}

func TestSlackQuestionRefused(t *testing.T) {
	h := newQuestionHost(t)
	q := h.question(t, "A")
	refuse := func(n int) {
		t.Helper()
		h.presses(t, h.lastPost(t), 0)
		h.replies(t, h.takesAnswer(t, "A"), &api.Error{Code: "CORE-404", Detail: "Host is paused"})
		h.hears(t, "U1", "这次没有送到", n)
	}
	h.asks(t, q)
	first := h.lastPost(t)
	refuse(4)
	for range 3 {
		h.asks(t, q)
	}
	h.hears(t, "U1", "*alpha#1 登录页* 在等你，请到 Polyforge 里回答", 5)
	notice := h.lastPost(t)
	if notice.TS == first.TS || len(questionButtons(t, notice)) != 0 {
		t.Fatalf("the second message: %+v", notice)
	}
	h.fake.Type("U1", "A", map[string]any{"thread_ts": notice.TS})
	h.hears(t, "U1", "请到 Polyforge 里回答。", 6)
	if got := h.takes(t, "50ms"); len(got) != 0 {
		t.Fatalf("an answer to a notice is sent: %+v", got)
	}
	h.asks(t)
	h.hears(t, "U1", "已在 Polyforge 里处理", 7)
	if got := h.lastPost(t); got.TS != notice.TS {
		t.Fatalf("closed %s, want the notice %s", got.TS, notice.TS)
	}

	h.asks(t, q)
	refuse(10)
	h.asks(t)
	h.hears(t, "U1", "已在 Polyforge 里处理", 11)
}

func TestSlackQuestionSecret(t *testing.T) {
	h := newQuestionHost(t)
	token := "ghp_" + strings.Repeat("a1", 18)
	inText, inOption := h.question(t, "A"), h.question(t, "A", "用 "+token)
	inText.Text, inOption.ID = "这把能用吗 "+token, "q2"
	h.asks(t, inText, inOption)
	h.hears(t, "U1", "在等你，请到 Polyforge 里回答", 3)
	var kept string
	if err := h.db.QueryRow(`SELECT GROUP_CONCAT(text || options) FROM slack_questions`).Scan(&kept); err != nil {
		t.Fatal(err)
	}
	if all := kept + strings.Join(h.said("U1"), "\n"); strings.Contains(all, token) || strings.Contains(all, "能用吗") {
		t.Fatalf("the question shows in\n%s", all)
	}
}

func TestSlackQuestionGone(t *testing.T) {
	h := newQuestionHost(t)
	q := h.question(t, "A")
	h.asks(t, q)
	h.asks(t)
	h.hears(t, "U1", ">没有手机号怎么办？\n已在 Polyforge 里处理", 3)
	if got := h.lastPost(t); got.Method != "chat.update" || len(questionButtons(t, got)) != 0 {
		t.Fatalf("the closed message: %+v", got)
	}

	h.asks(t, q)
	h.presses(t, h.lastPost(t), 0)
	h.takesAnswer(t, "A")
	h.hears(t, "U1", "主机收下后票就接着跑", 5)
	h.call(t, 200, "DELETE", "/api/v1/slack", h.slackEnv.key, nil, nil)
	h.connect(t)
	h.bind(t, h.key, "U1")
	h.asks(t, q)
	h.hears(t, "U1", "停下来问你", 7)
	if got := h.takes(t, "50ms"); len(got) != 0 {
		t.Fatalf("the old answer is sent: %+v", got)
	}

	h.fake.Refuse("chat.update", "message_not_found")
	h.asks(t)
	next := q
	next.ID = "q2"
	h.asks(t, next)
	h.hears(t, "U1", "停下来问你", 8)
}

func TestSlackQuestionStuckSlack(t *testing.T) {
	e := newSlackEnv(t, func(*Server, context.Context) {})
	reached := make(chan struct{}, 1)
	stuck := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		reached <- struct{}{}
		<-r.Context().Done()
	}))
	t.Cleanup(stuck.Close)
	h := &questionHost{slackEnv: e, id: "m-zhang"}
	h.user, h.key = memberUser(t, e.srvEnv, "zhang", "writer")
	h.pub, h.priv = machineKey(t)
	e.registerSigned(t, h.key, h.id, h.pub, h.priv)
	e.call(t, 200, "PUT", "/api/v1/slack", e.srvEnv.key, api.SlackTokens{BotToken: botToken, AppToken: appToken}, nil)
	if _, err := e.srv.Slack.Bind(h.user, "U1"); err != nil {
		t.Fatal(err)
	}
	e.srv.slack.url = stuck.URL
	ctx, stop := context.WithCancel(t.Context())
	sent := make(chan struct{})
	go func() { e.srv.sendSlack(ctx); close(sent) }()
	<-reached
	h.reports(t, []api.MachineQuestion{h.question(t, "A")})
	select {
	case <-sent:
		t.Fatal("Slack answered")
	default:
	}
	stop()
	<-sent
}

func TestSlackQuestionOtherApp(t *testing.T) {
	h := newQuestionHost(t)
	answered, waiting := h.question(t, "A"), h.question(t, "B")
	waiting.ID = "q2"
	h.asks(t, answered)
	h.presses(t, h.lastPost(t), 0)
	h.takesAnswer(t, "A")
	h.hears(t, "U1", "主机收下后票就接着跑", 3)
	h.asks(t, answered, waiting)
	h.hears(t, "U1", "停下来问你", 4)
	h.fake.Team("xoxb-again", "T1", "B9")
	h.call(t, 200, "PUT", "/api/v1/slack", h.slackEnv.key, api.SlackTokens{BotToken: "xoxb-again", AppToken: appToken}, nil)
	h.fake.Connected(2)
	h.fake.Refuse("chat.update", "message_not_found")
	h.srv.sendSlack(t.Context())
	h.hears(t, "U1", "alpha#2 登录页* 停下来问你", 6)
	h.asks(t, waiting)
	h.presses(t, h.lastPost(t), 0)
	h.fake.Until("the answer", func() bool {
		return slices.ContainsFunc(h.takes(t, "1s"), func(q api.MachineQuery) bool { return q.QuestionID == "q2" && q.Answer == "B" })
	})
	h.hears(t, "U1", "停下来问你", 6)
}
