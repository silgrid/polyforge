package server

import (
	"context"
	"errors"
	"log"

	"github.com/silgrid/polyforge/internal/aihub/jira"
)

// syncJiraComments writes each comment as its writer. One whose answer got lost is written again: twice beats never.
func (s *Server) syncJiraComments(ctx context.Context) {
	due, err := s.Jira.DueComments(jiraTime(s.jira.now()))
	if err != nil {
		log.Printf("aihub: jira: %v", err)
	}
	for _, c := range due {
		deleted, derr := s.Admin.WorkItemProjectDeleted(c.WorkItemID)
		if derr != nil {
			log.Printf("aihub: jira: %s: %v", c.ID, derr)
			continue
		}
		if deleted {
			continue
		}
		text := c.Body
		if c.ReplyTo != "" {
			text = "回复 " + c.ReplyTo + "：\n" + text
		}
		err := s.asJira(ctx, c.Author, c.AuthorName, c.CloudID, c.SiteURL, func(client *jira.Client) error {
			if err := s.checkJiraLive(c.WorkItemID); err != nil {
				return err
			}
			return client.Say(ctx, c.IssueID, text)
		})
		if ctx.Err() != nil {
			return
		}
		if errors.Is(err, errJiraProjectDeleted) {
			continue
		}
		why, retryAt := "", ""
		if err != nil {
			log.Printf("aihub: jira: %s: %v", c.ID, err)
			if needsLogin(err) {
				continue
			}
			if deleted, _ := s.Admin.WorkItemProjectDeleted(c.WorkItemID); deleted {
				continue
			}
			why, retryAt = jiraWhy(err), s.jiraRetryAt(err)
		}
		if err := s.Jira.SaveComment(c.ID, err == nil, why, retryAt); err != nil {
			log.Printf("aihub: jira: %s: %v", c.ID, err)
		}
	}
}
