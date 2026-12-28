package server

import (
	"context"
	"errors"
	"fmt"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/slack"
	"github.com/silgrid/polyforge/internal/common/api"
)

const (
	slackElsewhere = "请到 Polyforge 里回答。"
	// Slack refuses a longer button.
	slackButtonRunes = 75
)

// noteSlackQuestions keeps what a machine reports and hands it the answers it has not taken; nothing here waits for
// Slack or for the machine.
func (s *Server) noteSlackQuestions(machineID, operatorID string, asked []api.MachineQuestion) error {
	answered, err := s.Slack.SaveQuestions(machineID, operatorID, asked)
	for _, q := range answered {
		go s.deliverSlackAnswer(q)
	}
	return err
}

// sendSlackQuestions asks who what their stopped work items wait on, and closes the questions that are over.
func (s *Server) sendSlackQuestions(ctx context.Context, client *slack.Client, who core.SlackPerson, now time.Time) error {
	due, err := s.Slack.DueQuestions(who.UserID)
	if err != nil {
		return err
	}
	for _, q := range due {
		if q.State == core.QuestionGone {
			closing := "已在 Polyforge 里处理"
			switch {
			case q.Answer != "":
				closing = slackAnswered(q.Answer) + "，票接着跑"
			case q.Replaced:
				closing = "已经不用回答"
			}
			closeSlackQuestion(ctx, client, who.DM, q, closing)
			if err := s.Slack.DeleteQuestion(q.ID); err != nil {
				return err
			}
			continue
		}
		post := slackAsk(q)
		post.Channel = who.DM
		sent, err := client.Post(ctx, post)
		if err != nil {
			return err
		}
		if err := s.Slack.SetQuestionTS(q.ID, sent.TS); err != nil {
			return err
		}
	}
	return nil
}

func slackAnswered(answer string) string {
	return "✓ 你答了「" + slack.Escape(cutRunes(answer, 200)) + "」"
}

func cutRunes(text string, n int) string {
	if firstRunes(text, n) == text {
		return text
	}
	return firstRunes(text, n-1) + "…"
}

func slackAsk(q core.SlackQuestion) slack.Post {
	if q.State == core.QuestionNotice {
		return slackLines(slack.Bold(q.Title) + " 在等你，请到 Polyforge 里回答")
	}
	if len(q.Options) == 0 {
		return slackLines(append(slackQuestion(q), "在下面直接回复")...)
	}
	buttons := make([]any, len(q.Options))
	for i, option := range q.Options {
		buttons[i] = map[string]any{
			"type": "button", "action_id": fmt.Sprintf("answer_%d", i), "value": fmt.Sprintf("%d:%d", q.ID, i),
			"text": map[string]string{"type": "plain_text", "text": cutRunes(option, slackButtonRunes)},
		}
	}
	post := slackLines(append(slackQuestion(q), "也可以在下面直接回复")...)
	post.Blocks = slices.Insert(post.Blocks, len(post.Blocks)-1, any(map[string]any{"type": "actions", "elements": buttons}))
	return post
}

// The title and the question stay apart: together they could pass what one section holds.
func slackQuestion(q core.SlackQuestion) []string {
	return []string{slack.Bold(q.Title) + " 停下来问你：", slack.Quote(q.Text)}
}

func slackLines(lines ...string) slack.Post {
	post := slack.Post{Text: strings.Join(lines, "\n")}
	for _, line := range lines {
		post.Blocks = append(post.Blocks, slack.Section(line))
	}
	return post
}

// closeSlackQuestion ends q's message with closing instead of its buttons. A failure leaves the message as it was.
func closeSlackQuestion(ctx context.Context, client *slack.Client, dm string, q core.SlackQuestion, closing string) {
	if q.TS == "" {
		return
	}
	head := slackQuestion(q)
	if q.Text == "" {
		head = []string{slack.Bold(q.Title)}
	}
	post := slackLines(append(head, closing)...)
	post.Channel, post.TS = dm, q.TS
	if err := client.Update(ctx, post); err != nil {
		log.Printf("aihub: slack: question %d: %v", q.ID, err)
	}
}

// takeSlackClick keeps the option who pressed; known and say as in takeSlackReply.
func (s *Server) takeSlackClick(ctx context.Context, client *slack.Client, who core.SlackPerson, c slack.Click) (known bool, say string) {
	var id int64
	var at int
	if _, err := fmt.Sscanf(c.Value, "%d:%d", &id, &at); err != nil {
		return false, ""
	}
	q, err := s.Slack.Question(who.UserID, id)
	if err != nil {
		log.Printf("aihub: slack: question %d: %v", id, err)
	}
	if q == nil {
		return false, ""
	}
	q.TS = c.TS
	return s.keepSlackAnswer(ctx, client, who, *q, q.Options[at]), ""
}

// takeSlackAnswer keeps the answer who typed under a question; known and say as in takeSlackReply.
func (s *Server) takeSlackAnswer(ctx context.Context, client *slack.Client, who core.SlackPerson, m slack.Message) (known bool, say string) {
	q, err := s.Slack.QuestionAt(who.UserID, m.Thread)
	if err != nil {
		log.Printf("aihub: slack: question at %s: %v", m.Thread, err)
	}
	switch {
	case q == nil:
		return false, ""
	case q.State == core.QuestionNotice || q.State == core.QuestionRefused:
		return true, slackElsewhere
	case m.Files:
		return true, "没有送到：图片和文件请在 Polyforge 里发"
	case s.keepSlackAnswer(ctx, client, who, *q, m.Text):
		return true, ""
	}
	return true, slackClickOver
}

// keepSlackAnswer reports whether answer is the one q takes.
func (s *Server) keepSlackAnswer(ctx context.Context, client *slack.Client, who core.SlackPerson, q core.SlackQuestion, answer string) bool {
	kept, err := s.Slack.Answer(q.ID, answer)
	if err != nil {
		log.Printf("aihub: slack: question %d: %v", q.ID, err)
	}
	if !kept {
		return false
	}
	q.Answer = answer
	closeSlackQuestion(ctx, client, who.DM, q, slackAnswered(answer)+"，主机收下后票就接着跑")
	go s.deliverSlackAnswer(q)
	return true
}

// deliverSlackAnswer hands q's answer to its machine. A machine that is away leaves the answer for its next heartbeat;
// one that refuses it ends it.
func (s *Server) deliverSlackAnswer(q core.SlackQuestion) {
	_, err := s.enqueueQuery(&pendingQuery{Holder: q.MachineID, Kind: api.MachineQueryAnswer, WorkItem: q.WorkItemID, QuestionID: q.QuestionID, Answer: q.Answer})
	var refusal *api.Error
	if !errors.As(err, &refusal) || refusal.Code == api.ErrCoreUpstream {
		return
	}
	log.Printf("aihub: slack: machine %s refused the answer to question %d: %s", q.MachineID, q.ID, refusal.Detail)
	refused, err := s.Slack.Refuse(q.ID)
	if err != nil {
		log.Printf("aihub: slack: question %d: %v", q.ID, err)
	}
	who, err := s.Slack.User(q.UserID)
	if client := s.connectedSlack(); refused && err == nil && who != nil && client != nil {
		closeSlackQuestion(context.Background(), client, who.DM, q, "这次没有送到")
	}
}
