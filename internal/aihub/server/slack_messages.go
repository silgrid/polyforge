package server

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/slack"
	"github.com/silgrid/polyforge/internal/common/api"
)

const (
	slackMessageWait = 30 * time.Second
	slackHeadChars   = 80
	imageMark        = "[图片]"
)

// sendSlackMessages tells who of the team messages they have not read; it runs every few seconds.
func (s *Server) sendSlackMessages(ctx context.Context, client *slack.Client, who core.SlackPerson, now time.Time) error {
	chats, err := s.Slack.UntoldChats(who.UserID)
	if err != nil {
		return err
	}
	for _, chat := range chats {
		if now.Sub(chat.Messages[0].At) < slackMessageWait {
			continue
		}
		sent, err := client.Post(ctx, chatPost(who.DM, chat))
		if err != nil {
			return err
		}
		if err := s.Slack.Told(who.UserID, chat.ID, sent.TS, chat.Messages[len(chat.Messages)-1].Seq); err != nil {
			return err
		}
	}
	return nil
}

func chatPost(dm string, chat core.SlackChat) slack.Post {
	var lines []string
	for _, m := range chat.Messages {
		line := m.Text
		if m.Image && line != imageMark {
			line += imageMark
		}
		if chat.Group != "" {
			line = m.Sender + "：" + line
		}
		lines = append(lines, line)
	}
	name, n := chat.Messages[0].Sender, len(lines)
	title, start := slack.Bold(name)+" 给你发了消息：", name+"："+lines[0]
	if n > 1 {
		title = fmt.Sprintf("%s 给你发了 %d 条消息：", slack.Bold(name), n)
	}
	if chat.Group != "" {
		title, start = fmt.Sprintf("%s 有 %d 条新消息：", slack.Bold(chat.Group), n), chat.Group+" "+lines[0]
	}
	if head := []rune(start); len(head) > slackHeadChars {
		start = string(head[:slackHeadChars]) + "…"
	}
	return slack.Post{Channel: dm, Text: slack.Escape(start),
		Blocks: []any{slack.Section(title), slack.Section(slack.Quote(strings.Join(lines, "\n")))}}
}

// takeSlackReply sends who's reply under such a message to its conversation. known is false when m.Thread is none of
// them; say is what to tell the person there, "" for nothing.
func (s *Server) takeSlackReply(ctx context.Context, client *slack.Client, who core.SlackPerson, m slack.Message) (known bool, say string) {
	conv, unread, err := s.Slack.ToldIn(who.UserID, m.Thread)
	if err == nil && conv == "" {
		return false, ""
	}
	if m.Files {
		return true, "没有送到：图片和文件请在 Polyforge 里发"
	}
	if err == nil {
		_, err = s.Messages.Send(who.UserID, api.SendMessage{ConversationID: conv, Text: m.Text})
	}
	if err != nil {
		return true, unsentWhy(who.UserID, err)
	}
	if unread > 0 {
		_ = s.Messages.Acknowledge(who.UserID, api.AckMessage{ConversationID: conv, Seq: unread})
	}
	return true, ""
}

func unsentWhy(user string, err error) string {
	var refused *api.Error
	if errors.As(err, &refused) {
		switch refused.Code {
		case api.ErrCoreSecret:
			return "没有送到：看起来有密码或密钥"
		case api.ErrCoreTooLarge:
			return "没有送到：太长了，请分几条发"
		case api.ErrAuthForbidden:
			return "没有送到：你已不在这个群里"
		}
	}
	log.Printf("aihub: slack: a reply from %s: %v", user, err)
	return "没有送到，请在 Polyforge 里发"
}
