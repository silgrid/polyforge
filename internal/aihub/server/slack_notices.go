package server

import (
	"context"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/slack"
)

// sendSlackNotices tells who which of their work items finished, failed or passed the plan review.
func (s *Server) sendSlackNotices(ctx context.Context, client *slack.Client, who core.SlackPerson, now time.Time) error {
	return nil
}
