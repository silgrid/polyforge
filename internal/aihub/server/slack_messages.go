package server

import (
	"context"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/slack"
)

// sendSlackMessages tells who of the team messages they have not read; it runs every few seconds.
func (s *Server) sendSlackMessages(ctx context.Context, client *slack.Client, who core.SlackPerson, now time.Time) error {
	return nil
}

// takeSlackReply sends who's reply under such a message to its conversation. known is false when m.Thread is none of
// them; say is what to tell the person there, "" for nothing.
func (s *Server) takeSlackReply(ctx context.Context, client *slack.Client, who core.SlackPerson, m slack.Message) (known bool, say string) {
	return false, ""
}
