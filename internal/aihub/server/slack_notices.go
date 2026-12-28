package server

import (
	"context"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/slack"
	"github.com/silgrid/polyforge/internal/common/api"
)

const slackDetails = "详情请到 Polyforge 里看"

// sendSlackNotices tells who which of their work items finished, failed or passed the plan review.
func (s *Server) sendSlackNotices(ctx context.Context, client *slack.Client, who core.SlackPerson, now time.Time) error {
	notices, upTo, err := s.Slack.Notices(who.UserID)
	if err != nil || upTo == 0 {
		return err
	}
	for _, n := range notices {
		if _, err := client.Post(ctx, slack.Post{Channel: who.DM, Text: slackNotice(n)}); err != nil {
			return err
		}
		if err := s.Slack.NoticesTold(who, n.EventID); err != nil {
			return err
		}
	}
	return s.Slack.NoticesTold(who, upTo)
}

func slackNotice(n core.SlackNotice) string {
	title, detail := slack.Bold(n.Title), slack.Escape(cutRunes(n.Detail, 200))
	switch {
	case n.Outcome == api.StatusNeedsOwner:
		return "👀 " + title + " 方案审完了，等你说可以跑。"
	case n.Outcome == api.StatusDone && n.Secret:
		return "✅ " + title + " 做完了。" + slackDetails
	case n.Outcome == api.StatusDone && detail != "":
		return "✅ " + title + " 做完了。\n>" + detail
	case n.Outcome == api.StatusDone:
		return "✅ " + title + " 做完了。"
	case n.Secret:
		return "❌ " + title + " 失败了。" + slackDetails
	case detail != "":
		return "❌ " + title + " 失败了：" + detail
	}
	return "❌ " + title + " 失败了。"
}
