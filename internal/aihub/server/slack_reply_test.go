package server

// carries: internal/aihub/server/slack_messages.go, internal/aihub/core/slack_messages.go

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

// messagesOf is every message who may read, across their conversations, oldest first.
func (e *slackEnv) messagesOf(t *testing.T, who messagePeer) (out []api.Message) {
	t.Helper()
	var list api.ConversationsAnswer
	e.call(t, 200, "GET", "/api/v1/conversations", who.key, nil, &list)
	for _, c := range list.Conversations {
		var page api.MessagePage
		e.call(t, 200, "GET", "/api/v1/conversations/"+c.ID+"/messages", who.key, nil, &page)
		out = append(out, page.Messages...)
	}
	return out
}

// repliedMessage waits until reader's newest message is text.
func (e *slackEnv) repliedMessage(t *testing.T, reader messagePeer, text string) (last api.Message) {
	t.Helper()
	e.fake.Until("the reply "+text, func() bool {
		all := e.messagesOf(t, reader)
		if len(all) > 0 {
			last = all[len(all)-1]
		}
		return last.Text == text
	})
	return last
}

// toldMessageGroup is a group of 林's that 陈 was told of in Slack once.
func toldMessageGroup(t *testing.T) (e *slackEnv, lin, chen messagePeer, group, ts string) {
	t.Helper()
	e, lin, chen = newSlackMessageEnv(t, "UCHEN")
	group = e.messageGroup(t, lin, "前端群", chen.id)
	e.sendMessage(t, lin, api.SendMessage{ConversationID: group, Text: "改好了"})
	e.messageRound(t)
	ts, _ = e.toldMessage(t, chen, 1)
	return e, lin, chen, group, ts
}

// unsentMessage waits for the n-th message to who, and checks it is why, said under ts.
func (e *slackEnv) unsentMessage(t *testing.T, who messagePeer, ts, why string, n int) {
	t.Helper()
	e.fake.Until(why, func() bool { return len(e.toldMessages(who)) >= n })
	if told := e.toldMessages(who); len(told) != n || told[n-1].Text != why || told[n-1].Thread != ts {
		t.Fatalf("Slack answers %+v, want %q under %s", told[n-1], why, ts)
	}
}

func TestSlackReplySame(t *testing.T) {
	e, lin, chen := newSlackMessageEnv(t, "UCHEN")
	asked := e.sendMessage(t, lin, api.SendMessage{To: chen.id, Text: "在吗"})
	onPage := e.sendMessage(t, chen, api.SendMessage{To: lin.id, Text: "页面发的"})
	e.messageRound(t)
	ts, _ := e.toldMessage(t, chen, 1)
	e.fake.Type(chen.slack, "中午前看完", map[string]any{"thread_ts": ts})
	got := e.repliedMessage(t, lin, "中午前看完")
	if got.ConversationID != asked.ConversationID || got.SenderID != chen.id {
		t.Fatalf("the reply is %+v", got)
	}
	got.ID, got.Seq, got.CreatedAt, got.Text = onPage.ID, onPage.Seq, onPage.CreatedAt, onPage.Text
	a, _ := json.Marshal(got)
	b, _ := json.Marshal(onPage)
	if string(a) != string(b) {
		t.Fatalf("from Slack %s\nfrom the page %s", a, b)
	}
}

func TestSlackReplyText(t *testing.T) {
	e, lin, chen, _, ts := toldMessageGroup(t)
	section := func(elements string) json.RawMessage {
		return json.RawMessage(`[{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[` + elements + `]}]}]`)
	}
	for _, c := range []struct {
		name, text string
		blocks     json.RawMessage
		want       string
	}{
		{"an emoji", ":smile: 好", section(`{"type":"emoji","name":"smile","unicode":"1f604"},{"type":"text","text":" 好"}`), "😄 好"},
		{"an ampersand and a URL", "a &amp; b <https://x.dev/?a=1&amp;b=2>",
			section(`{"type":"text","text":"a & b "},{"type":"link","url":"https://x.dev/?a=1&b=2"}`), "a & b https://x.dev/?a=1&b=2"},
		{"a mention", "<@U7> 看 1 &lt; 2", section(`{"type":"user","user_id":"U7"},{"type":"text","text":" 看 1 < 2"}`), "<@U7> 看 1 < 2"},
		{"a list", "• 甲\n• 乙", json.RawMessage(`[{"type":"rich_text","elements":[{"type":"rich_text_list","style":"bullet","elements":[
			{"type":"rich_text_section","elements":[{"type":"text","text":"甲"}]},{"type":"rich_text_section","elements":[{"type":"text","text":"乙"}]}]}]}]`), "- 甲\n- 乙"},
	} {
		e.fake.Type(chen.slack, c.text, map[string]any{"thread_ts": ts, "blocks": c.blocks})
		if got := e.repliedMessage(t, lin, c.want); got.SenderID != chen.id {
			t.Fatalf("%s: %+v", c.name, got)
		}
	}
}

func TestSlackReplyRead(t *testing.T) {
	e, lin, chen, group, ts := toldMessageGroup(t)
	e.sendMessage(t, lin, api.SendMessage{ConversationID: group, Text: "也发到 Slack"})
	e.messageRound(t)
	e.toldMessage(t, chen, 2)
	e.sendMessage(t, lin, api.SendMessage{ConversationID: group, Text: "还没发"})
	if got := e.messageChat(t, chen, group).Unread; got != 3 {
		t.Fatalf("%d unread before the reply, want 3", got)
	}
	e.fake.Type(chen.slack, "好", map[string]any{"thread_ts": ts})
	e.repliedMessage(t, lin, "好")
	e.fake.Until("read up to what Slack told of", func() bool { return e.messageChat(t, chen, group).Unread == 1 })
	e.messageRound(t)
	if _, shown := e.toldMessage(t, chen, 3); shown != "*前端群* 有 1 条新消息：\n>林：还没发\n" {
		t.Fatalf("Slack shows %q", shown)
	}
}

func TestSlackReplyRejoined(t *testing.T) {
	e, lin, chen, group, ts := toldMessageGroup(t)
	e.call(t, 200, "POST", "/api/v1/conversations/"+group+"/leave", chen.key, nil, nil)
	e.call(t, 200, "POST", "/api/v1/conversations/"+group+"/members", lin.key, api.AddMembers{Members: []string{chen.id}}, nil)
	e.fake.Type(chen.slack, "我回来了", map[string]any{"thread_ts": ts})
	e.repliedMessage(t, lin, "我回来了")
	e.fake.Type(chen.slack, "再来一句", map[string]any{"thread_ts": ts})
	e.repliedMessage(t, lin, "再来一句")
	if all := e.messagesOf(t, lin); len(all) != 3 {
		t.Fatalf("林 reads %d messages, want 3: %+v", len(all), all)
	}
	e.toldMessage(t, chen, 1)
}

func TestSlackReplyLeft(t *testing.T) {
	e, lin, chen, group, ts := toldMessageGroup(t)
	e.call(t, 200, "POST", "/api/v1/conversations/"+group+"/leave", chen.key, nil, nil)
	e.fake.Type(chen.slack, "好", map[string]any{"thread_ts": ts})
	e.unsentMessage(t, chen, ts, "没有送到：你已不在这个群里", 2)
	if all := e.messagesOf(t, lin); len(all) != 1 {
		t.Fatalf("it was sent: %+v", all)
	}
}

func TestSlackReplyRemoved(t *testing.T) {
	e, lin, chen, group, ts := toldMessageGroup(t)
	e.call(t, 200, "DELETE", "/api/v1/conversations/"+group+"/members/"+chen.id, lin.key, nil, nil)
	e.fake.Type(chen.slack, "好", map[string]any{"thread_ts": ts})
	e.unsentMessage(t, chen, ts, "没有送到：你已不在这个群里", 2)
	if all := e.messagesOf(t, lin); len(all) != 1 {
		t.Fatalf("it was sent: %+v", all)
	}
	e.call(t, 200, "DELETE", "/api/v1/conversations/"+group, lin.key, nil, nil)
	e.fake.Type(chen.slack, "群没了", map[string]any{"thread_ts": ts})
	e.unsentMessage(t, chen, ts, slackLoose, 3)
}

func TestSlackReplyRefused(t *testing.T) {
	e, lin, chen, _, ts := toldMessageGroup(t)
	for i, c := range []struct {
		text, why string
		fields    map[string]any
	}{
		{"ghp_" + strings.Repeat("a1B2", 10), "没有送到：看起来有密码或密钥", nil},
		{strings.Repeat("长", 6000), "没有送到：太长了，请分几条发", nil},
		{"看图", "没有送到：图片和文件请在 Polyforge 里发", map[string]any{"subtype": "file_share", "files": []any{map[string]string{"id": "F1"}}}},
		{" ", "没有送到，请在 Polyforge 里发", nil},
	} {
		fields := map[string]any{"thread_ts": ts}
		for k, v := range c.fields {
			fields[k] = v
		}
		e.fake.Type(chen.slack, c.text, fields)
		e.unsentMessage(t, chen, ts, c.why, i+2)
	}
	if all := e.messagesOf(t, lin); len(all) != 1 {
		t.Fatalf("a refused reply was sent: %+v", all)
	}
}

func TestSlackReplyOnce(t *testing.T) {
	e, lin, chen, _, ts := toldMessageGroup(t)
	again := map[string]any{"thread_ts": ts, "ts": "1800000000.000001"}
	e.fake.Type(chen.slack, "一次", again)
	e.fake.Type(chen.slack, "一次", again)
	e.fake.Type(chen.slack, "也发到私信", map[string]any{"thread_ts": ts, "subtype": "thread_broadcast"})
	e.repliedMessage(t, lin, "也发到私信")
	var texts []string
	for _, m := range e.messagesOf(t, lin) {
		texts = append(texts, m.Text)
	}
	if got := strings.Join(texts, "|"); got != "改好了|一次|也发到私信" {
		t.Fatalf("林 reads %s", got)
	}
	e.toldMessage(t, chen, 1)
}

func TestSlackReplyOtherPerson(t *testing.T) {
	e, lin, chen := newSlackMessageEnv(t, "ULIN", "UCHEN")
	admin := messagePeer{id: e.adminID, key: e.key}
	toLin := e.sendMessage(t, admin, api.SendMessage{To: lin.id, Text: "给林"})
	toChen := e.sendMessage(t, admin, api.SendMessage{To: chen.id, Text: "给陈"})
	e.messageRound(t)
	const same = "1700000000.000042"
	if _, err := e.db.Exec(`UPDATE slack_posts SET ts=?1`, same); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		who  messagePeer
		conv string
	}{{chen, toChen.ConversationID}, {lin, toLin.ConversationID}} {
		text := fmt.Sprintf("%s 回的", c.who.slack)
		e.fake.Type(c.who.slack, text, map[string]any{"thread_ts": same})
		e.fake.Until(text, func() bool {
			var page api.MessagePage
			e.call(t, 200, "GET", "/api/v1/conversations/"+c.conv+"/messages", admin.key, nil, &page)
			last := page.Messages[len(page.Messages)-1]
			return last.Text == text && last.SenderID == c.who.id
		})
	}
}
