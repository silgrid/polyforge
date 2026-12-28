package server

import (
	"context"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/slack"
)

// sendSlackQuestions asks who what their stopped work items wait on, and closes the questions that are over.
func (s *Server) sendSlackQuestions(ctx context.Context, client *slack.Client, who core.SlackPerson, now time.Time) error {
	return nil
}

// takeSlackClick keeps the option who pressed; known and say as in takeSlackReply.
func (s *Server) takeSlackClick(ctx context.Context, client *slack.Client, who core.SlackPerson, c slack.Click) (known bool, say string) {
	return false, ""
}

// takeSlackAnswer keeps the answer who typed under a question; known and say as in takeSlackReply.
func (s *Server) takeSlackAnswer(ctx context.Context, client *slack.Client, who core.SlackPerson, m slack.Message) (known bool, say string) {
	return false, ""
}
