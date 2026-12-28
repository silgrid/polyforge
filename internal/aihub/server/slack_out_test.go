package server

// carries: internal/aihub/server/slack_messages.go, internal/aihub/core/slack_messages.go

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/slack/slacktest"
	"github.com/silgrid/polyforge/internal/common/api"
)

type messagePeer struct{ id, key, slack string }

// newSlackMessageEnv has 林 and 陈 besides the admin; those of the Slack ids in bound are bound and were greeted.
func newSlackMessageEnv(t *testing.T, bound ...string) (e *slackEnv, lin, chen messagePeer) {
	t.Helper()
	e = newSlackEnv(t, (*Server).receiveSlack)
	e.connect(t)
	peers := []messagePeer{{slack: "ULIN"}, {slack: "UCHEN"}}
	for i, name := range []string{"林", "陈"} {
		peers[i].id, peers[i].key = memberUser(t, e.srvEnv, name, "writer")
		if slices.Contains(bound, peers[i].slack) {
			e.bind(t, peers[i].key, peers[i].slack)
		}
	}
	e.srv.sendSlack(t.Context())
	return e, peers[0], peers[1]
}

func (e *slackEnv) sendMessage(t *testing.T, from messagePeer, to api.SendMessage) (m api.Message) {
	t.Helper()
	e.call(t, 200, "POST", "/api/v1/messages", from.key, to, &m)
	return m
}

func (e *slackEnv) messageGroup(t *testing.T, creator messagePeer, name string, members ...string) string {
	t.Helper()
	var g api.Conversation
	e.call(t, 200, "POST", "/api/v1/conversations", creator.key, api.CreateGroup{Name: name, Members: members}, &g)
	return g.ID
}

func (e *slackEnv) messageChat(t *testing.T, who messagePeer, id string) (c api.Conversation) {
	t.Helper()
	e.call(t, 200, "GET", "/api/v1/conversations/"+id, who.key, nil, &c)
	return c
}

// messageRound sends everything written so far that is unread.
func (e *slackEnv) messageRound(t *testing.T) {
	t.Helper()
	e.later.Add(int64(slackMessageWait))
	e.srv.sendSlack(t.Context())
}

// toldMessages is what who was told of in Slack, the greeting left out.
func (e *slackEnv) toldMessages(who messagePeer) []slacktest.Post {
	return slices.DeleteFunc(e.fake.Posts(), func(p slacktest.Post) bool {
		return p.Channel != "D"+who.slack || p.Text == slackGreeting
	})
}

// toldMessage is the n-th and newest message who was told of, as its sections read.
func (e *slackEnv) toldMessage(t *testing.T, who messagePeer, n int) (ts, shown string) {
	t.Helper()
	posts := e.toldMessages(who)
	if len(posts) != n {
		t.Fatalf("%s was told %d times, want %d: %+v", who.slack, len(posts), n, posts)
	}
	for _, block := range posts[n-1].Blocks {
		var section struct{ Text struct{ Text string } }
		if err := json.Unmarshal(block, &section); err != nil {
			t.Fatal(err)
		}
		shown += section.Text.Text + "\n"
	}
	return posts[n-1].TS, shown
}

func TestSlackMessageOutWait(t *testing.T) {
	e, lin, chen := newSlackMessageEnv(t, "UCHEN")
	who, err := e.srv.Slack.Person(chen.slack)
	if err != nil {
		t.Fatal(err)
	}
	tell := func(m api.Message, after time.Duration) {
		t.Helper()
		at, err := time.Parse(time.RFC3339Nano, m.CreatedAt)
		if err == nil {
			err = e.srv.sendSlackMessages(t.Context(), e.srv.connectedSlack(), *who, at.Add(after))
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	first := e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: "登录页改完了 <!channel> & 你看下"})
	tell(first, 29*time.Second)
	if told := e.toldMessages(chen); len(told) != 0 {
		t.Fatalf("told after 29 seconds: %+v", told)
	}
	tell(first, 30*time.Second)
	if _, shown := e.toldMessage(t, chen, 1); shown != "*林* 给你发了消息：\n>登录页改完了 &lt;!channel&gt; &amp; 你看下\n" {
		t.Fatalf("Slack shows %q", shown)
	}
	if text := e.toldMessages(chen)[0].Text; text != "林：登录页改完了 &lt;!channel&gt; &amp; 你看下" {
		t.Fatalf("the notification reads %q", text)
	}
	read := e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: "读过的"})
	e.call(t, 200, "POST", "/api/v1/messages/ack", chen.key, api.AckMessage{ConversationID: read.ConversationID, Seq: read.Seq}, nil)
	tell(read, time.Hour)
	e.toldMessage(t, chen, 1)
	oldest := e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: "先说的"})
	e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: "刚说的"})
	tell(oldest, 30*time.Second)
	if _, shown := e.toldMessage(t, chen, 2); shown != "*林* 给你发了 2 条消息：\n>先说的\n>刚说的\n" {
		t.Fatalf("30 seconds after the oldest Slack shows %q", shown)
	}
}

func TestSlackMessageOutMerge(t *testing.T) {
	e, lin, chen := newSlackMessageEnv(t, "UCHEN")
	admin := messagePeer{id: e.adminID, key: e.key}
	group := e.messageGroup(t, lin, "前端群", chen.id, admin.id)
	e.sendMessage(t, lin, api.SendMessage{ConversationID: group, Text: "改好了\n第二行"})
	picture := []api.SendMessageImage{{Mime: "image/png", Data: []byte(pngHead)}}
	e.sendMessage(t, admin, api.SendMessage{ConversationID: group, Text: "我看看", Images: picture})
	e.sendMessage(t, admin, api.SendMessage{ConversationID: group, Text: "[图片]", Images: picture})
	e.messageRound(t)
	if _, shown := e.toldMessage(t, chen, 1); shown != "*前端群* 有 3 条新消息：\n>林：改好了\n>第二行\n>root：我看看[图片]\n>root：[图片]\n" {
		t.Fatalf("Slack shows %q", shown)
	}
	for _, text := range []string{"一", "二", strings.Repeat("长", 100)} {
		e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: text})
	}
	e.messageRound(t)
	if _, shown := e.toldMessage(t, chen, 2); shown != "*林* 给你发了 3 条消息：\n>一\n>二\n>"+strings.Repeat("长", 100)+"\n" {
		t.Fatalf("Slack shows %q", shown)
	}
	e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: strings.Repeat("长", 5000)})
	e.messageRound(t)
	if _, shown := e.toldMessage(t, chen, 3); !strings.HasSuffix(shown, "长\n全文在 Polyforge\n") {
		t.Fatalf("a long message ends in %q", shown[len(shown)-60:])
	}
	if text := e.toldMessages(chen)[2].Text; text != "林："+strings.Repeat("长", 78)+"…" {
		t.Fatalf("its notification reads %q", text)
	}
}

func TestSlackMessageOutRestart(t *testing.T) {
	e, lin, chen := newSlackMessageEnv(t, "UCHEN")
	e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: "一"})
	e.messageRound(t)
	e.toldMessage(t, chen, 1)
	again := New(e.db, e.dataDir, e.srv.Git)
	again.slack.url, again.slack.now = e.srv.slack.url, e.srv.slack.now
	again.sendSlack(t.Context())
	e.toldMessage(t, chen, 1)
	e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: "二"})
	e.later.Add(int64(slackMessageWait))
	again.sendSlack(t.Context())
	if _, shown := e.toldMessage(t, chen, 2); shown != "*林* 给你发了消息：\n>二\n" {
		t.Fatalf("after the restart Slack shows %q", shown)
	}
}

func TestSlackMessageOutNotOwn(t *testing.T) {
	e, lin, chen := newSlackMessageEnv(t, "UCHEN")
	e.sendMessage(t, chen, api.SendMessage{To: lin.id, Text: "自己发的"})
	e.messageRound(t)
	if n := len(e.fake.Posts()); n != 1 {
		t.Fatalf("%d messages in Slack, want the greeting alone", n)
	}
	if _, err := e.db.Exec(`INSERT INTO conversations(id, kind, created_by, created_at, from_agent, to_user)
		VALUES ('conv_round','agent',?1,'2026-01-01T00:00:00Z','agent:a',?2)`, lin.id, chen.id); err != nil {
		t.Fatal(err)
	}
	if _, err := e.db.Exec(`INSERT INTO messages(id, conversation_id, sender_id, text, created_at, from_agent)
		VALUES ('msg_letter','conv_round',?1,'代理的信','2026-01-01T00:00:00Z','agent:a')`, lin.id); err != nil {
		t.Fatal(err)
	}
	e.messageRound(t)
	if n := len(e.fake.Posts()); n != 1 {
		t.Fatalf("an agent's letter went to Slack: %+v", e.fake.Posts())
	}
	e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: "在吗"})
	e.messageRound(t)
	ts, _ := e.toldMessage(t, chen, 1)
	e.fake.Type(chen.slack, "在", map[string]any{"thread_ts": ts})
	e.repliedMessage(t, lin, "在")
	e.messageRound(t)
	e.toldMessage(t, chen, 1)
}

func TestSlackMessageOutAdmin(t *testing.T) {
	e, lin, chen := newSlackMessageEnv(t, "UCHEN")
	admin := messagePeer{key: e.key, slack: "UROOT"}
	e.bind(t, admin.key, admin.slack)
	e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: "只给陈"})
	var list api.ConversationsAnswer
	e.call(t, 200, "GET", "/api/v1/conversations", admin.key, nil, &list)
	if len(list.Conversations) != 1 {
		t.Fatalf("the admin sees %d conversations, want the one of the others", len(list.Conversations))
	}
	e.messageRound(t)
	e.toldMessage(t, chen, 1)
	if told := e.toldMessages(admin); len(told) != 0 {
		t.Fatalf("the admin was told of %+v", told)
	}
}

func TestSlackMessageOutBefore(t *testing.T) {
	e, lin, chen := newSlackMessageEnv(t, "ULIN")
	e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: "绑定以前"})
	group := e.messageGroup(t, lin, "前端群", e.adminID)
	e.sendMessage(t, lin, api.SendMessage{ConversationID: group, Text: "进群以前"})
	e.bind(t, chen.key, chen.slack)
	e.messageRound(t)
	if told := e.toldMessages(chen); len(told) != 0 {
		t.Fatalf("told of what came before the binding: %+v", told)
	}
	e.sendMessage(t, lin, api.SendMessage{ConversationID: group, Text: "进群以前，绑定以后"})
	e.call(t, 200, "POST", "/api/v1/conversations/"+group+"/members", lin.key, api.AddMembers{Members: []string{chen.id}}, nil)
	e.messageRound(t)
	if told := e.toldMessages(chen); len(told) != 0 {
		t.Fatalf("told of what came before joining: %+v", told)
	}
	e.sendMessage(t, lin, api.SendMessage{ConversationID: group, Text: "进群以后"})
	e.messageRound(t)
	if _, shown := e.toldMessage(t, chen, 1); shown != "*前端群* 有 1 条新消息：\n>林：进群以后\n" {
		t.Fatalf("Slack shows %q", shown)
	}
}

func TestSlackMessageOutOff(t *testing.T) {
	e, lin, chen := newSlackMessageEnv(t, "UCHEN")
	quiet, loud := e.messageGroup(t, lin, "安静群", chen.id), e.messageGroup(t, lin, "前端群", chen.id)
	remind := func(on bool) {
		t.Helper()
		e.call(t, 200, "PUT", "/api/v1/conversations/"+quiet+"/slack", chen.key, api.GroupSlack{On: on}, nil)
	}
	remind(false)
	e.sendMessage(t, lin, api.SendMessage{ConversationID: quiet, Text: "关着时"})
	e.sendMessage(t, lin, api.SendMessage{ConversationID: loud, Text: "别的群"})
	e.messageRound(t)
	if _, shown := e.toldMessage(t, chen, 1); !strings.Contains(shown, "别的群") {
		t.Fatalf("Slack shows %q", shown)
	}
	remind(true)
	e.messageRound(t)
	e.toldMessage(t, chen, 1)
	e.sendMessage(t, lin, api.SendMessage{ConversationID: quiet, Text: "打开以后"})
	remind(true)
	e.messageRound(t)
	if _, shown := e.toldMessage(t, chen, 2); shown != "*安静群* 有 1 条新消息：\n>林：打开以后\n" {
		t.Fatalf("once on again Slack shows %q", shown)
	}
}

func TestSlackMessageOutUnread(t *testing.T) {
	e, lin, chen := newSlackMessageEnv(t, "UCHEN")
	m := e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: "一"})
	e.messageRound(t)
	e.messageRound(t)
	e.toldMessage(t, chen, 1)
	if got := e.messageChat(t, chen, m.ConversationID).Unread; got != 1 {
		t.Fatalf("%d unread after Slack told of it, want 1", got)
	}
}

func TestSlackMessageOutRecover(t *testing.T) {
	e, lin, chen := newSlackMessageEnv(t, "UCHEN")
	e.fake.Refuse("chat.postMessage", "internal_error")
	first := e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: "读过的"})
	e.messageRound(t)
	e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: "还没读"})
	e.call(t, 200, "POST", "/api/v1/messages/ack", chen.key, api.AckMessage{ConversationID: first.ConversationID, Seq: first.Seq}, nil)
	e.fake.Refuse("chat.postMessage", "")
	e.later.Add(int64(slackHold))
	e.srv.sendSlack(t.Context())
	e.messageRound(t)
	if _, shown := e.toldMessage(t, chen, 1); shown != "*林* 给你发了消息：\n>还没读\n" {
		t.Fatalf("once Slack is back it shows %q", shown)
	}
}
