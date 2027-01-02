package server

import (
	"context"
	"errors"
	"log"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/jira"
	"github.com/silgrid/polyforge/internal/common/api"
)

const (
	jiraEvery    = 3 * time.Second
	jiraRetry    = 10 * time.Minute
	jiraTitleMax = 255
)

var errJiraProjectDeleted = errors.New("jira project deleted")

func (s *Server) checkJiraLive(wiID string) error {
	deleted, err := s.Admin.WorkItemProjectDeleted(wiID)
	if err != nil {
		return err
	}
	if deleted {
		return errJiraProjectDeleted
	}
	return nil
}

// RunJira writes what changed to Jira, until ctx ends.
func (s *Server) RunJira(ctx context.Context) {
	repeat(ctx, jiraEvery, s.syncJira)
}

// syncJira is one round, the comments last. A work item that fails waits by itself; one whose reporter has to connect again waits for that.
func (s *Server) syncJira(ctx context.Context) {
	s.jira.mu.Lock()
	f, err := s.jira.open()
	s.jira.mu.Unlock()
	if err != nil {
		log.Printf("aihub: jira: %v", err)
	}
	if f == nil {
		return
	}
	due, err := s.Jira.Due(jiraTime(s.jira.now()))
	if err != nil {
		log.Printf("aihub: jira: %v", err)
	}
	for _, t := range due {
		deleted, derr := s.Admin.WorkItemProjectDeleted(t.ID)
		if derr != nil {
			log.Printf("aihub: jira: %s#%d: %v", t.Project, t.Seq, derr)
			continue
		}
		if deleted {
			continue
		}
		err := s.writeJira(ctx, f.URL, &t)
		if ctx.Err() != nil {
			return
		}
		if err == nil || errors.Is(err, errJiraProjectDeleted) {
			continue
		}
		log.Printf("aihub: jira: %s#%d: %v", t.Project, t.Seq, err)
		if needsLogin(err) {
			continue
		}
		if deleted, _ := s.Admin.WorkItemProjectDeleted(t.ID); deleted {
			continue
		}
		t.Issue.Error, t.Issue.RetryAt = jiraWhy(err), s.jiraRetryAt(err)
		if !t.Tried {
			started, serr := s.Jira.Start(&t)
			if serr != nil {
				log.Printf("aihub: jira: %s#%d: %v", t.Project, t.Seq, serr)
				continue
			}
			if !started {
				continue
			}
		}
		if err := s.Jira.Save(&t); err != nil {
			log.Printf("aihub: jira: %s#%d: %v", t.Project, t.Seq, err)
		}
	}
	s.syncJiraComments(ctx)
}

// needsLogin is whether err waits for the person to connect again, not for a time.
func needsLogin(err error) bool { return errors.Is(err, errJiraBroken) || errors.Is(err, errJiraNone) }

func (s *Server) jiraRetryAt(err error) string {
	wait := jiraRetry
	var said *jira.Error
	if errors.As(err, &said) && said.Wait > 0 {
		wait = said.Wait
	}
	return jiraTime(s.jira.now().Add(wait))
}

func jiraTime(at time.Time) string { return at.UTC().Format(time.RFC3339Nano) }

// writeJira brings the issue of t to the newest title, brief and category, recording each step once Jira took it.
func (s *Server) writeJira(ctx context.Context, base string, t *core.JiraTicket) error {
	return s.asJira(ctx, t.Reporter, t.ReporterName, t.To.CloudID, t.To.SiteURL, func(c *jira.Client) error {
		if err := s.checkJiraLive(t.ID); err != nil {
			return err
		}
		title, body := jiraTitle(t.Goal), jiraBody(base, t)
		if t.Issue.ID == "" {
			if err := s.fileJira(ctx, c, t, title, body); err != nil {
				return err
			}
		}
		if err := s.checkJiraLive(t.ID); err != nil {
			return err
		}
		changed := map[string]any{}
		if t.Issue.Title != title {
			changed["summary"] = title
		}
		if t.Issue.Body != jiraText(body) {
			changed["description"] = body.Doc()
		}
		if len(changed) > 0 {
			if err := c.Edit(ctx, t.Issue.ID, changed); err != nil {
				return err
			}
			t.Issue.Title, t.Issue.Body = title, jiraText(body)
			if err := s.Jira.Save(t); err != nil {
				return err
			}
			if err := s.checkJiraLive(t.ID); err != nil {
				return err
			}
		}
		if want := jiraCategory(t.Status); t.Issue.Category != want {
			if err := s.moveJira(ctx, c, t, want); err != nil {
				return err
			}
			t.Issue.Category = want
		}
		t.Issue.Seen, t.Issue.RetryAt, t.Issue.Error = t.UpdatedAt, "", ""
		return s.Jira.Save(t)
	})
}

// fileJira gives t an issue. An earlier try may have created it without AIHub hearing so: its link tells.
func (s *Server) fileJira(ctx context.Context, c *jira.Client, t *core.JiraTicket, title string, body jira.Body) error {
	var issue jira.Issue
	if t.Tried {
		mine, err := c.Mine(ctx, t.To.JiraID)
		if err != nil {
			return err
		}
		for _, found := range mine {
			if found.LinksTo(body.URL) {
				issue = found.Issue
				break
			}
		}
	}
	if issue.ID == "" {
		if err := s.checkJiraLive(t.ID); err != nil {
			return err
		}
		if !t.Tried {
			t.Issue.RetryAt = jiraTime(s.jira.now().Add(jiraRetry))
			started, err := s.Jira.Start(t)
			if err != nil {
				return err
			}
			if !started {
				return errJiraProjectDeleted
			}
			t.Tried = true
		}
		var err error
		if issue, err = c.Create(ctx, jira.Draft{Project: t.To.JiraID, Type: t.To.TypeID, Title: title, Body: body}); err != nil {
			return err
		}
		t.Issue.Title, t.Issue.Body = title, jiraText(body)
	}
	t.Issue.ID, t.Issue.Key, t.Issue.URL, t.Issue.Category, t.Issue.RetryAt = issue.ID, issue.Key, t.To.SiteURL+"/browse/"+issue.Key, jira.ToDo, ""
	return s.Jira.Save(t)
}

func (s *Server) moveJira(ctx context.Context, c *jira.Client, t *core.JiraTicket, want string) error {
	now, err := c.Category(ctx, t.Issue.ID)
	if err != nil || now == want {
		return err
	}
	all, err := c.Transitions(ctx, t.Issue.ID)
	if err != nil {
		return err
	}
	target := "「" + map[string]string{jira.ToDo: "待办", jira.InProgress: "进行中", jira.Done: "完成"}[want] + "」类"
	chosen := want == jira.Done && t.To.DoneID != ""
	if chosen {
		target = "「" + t.To.DoneName + "」"
	}
	why := jiraSays("没有直接到" + target + "的流转")
	for _, move := range all {
		if move.Category() != want || chosen && move.To.ID != t.To.DoneID {
			continue
		}
		asks := move.Asks()
		if len(asks) == 0 {
			if err := s.checkJiraLive(t.ID); err != nil {
				return err
			}
			return c.Move(ctx, t.Issue.ID, move.ID)
		}
		why = jiraSays("到" + target + "的流转要先填「" + strings.Join(asks, "」「") + "」")
	}
	return why
}

func jiraCategory(status string) string {
	switch status {
	case api.StatusDraft, api.StatusNeedsOwner, api.StatusReady:
		return jira.ToDo
	case api.StatusDone, api.StatusCanceled, api.StatusFailed:
		return jira.Done
	}
	return jira.InProgress
}

func jiraTitle(goal string) string {
	title := []rune(strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ").Replace(goal))
	return string(title[:min(len(title), jiraTitleMax)])
}

func jiraBody(base string, t *core.JiraTicket) jira.Body {
	seq := strconv.FormatInt(t.Seq, 10)
	return jira.Body{Text: ticketBrief(t.Content), Label: t.Project + "#" + seq, URL: base + "/t/" + url.PathEscape(t.Project) + "/" + seq}
}

func jiraText(b jira.Body) string { return b.Text + "\n" + b.Label + " " + b.URL }

// ticketBrief is the three sentences a ticket opens with, "" while they are not written.
func ticketBrief(content string) string {
	lines := strings.SplitN(strings.TrimSpace(content), "\n", 4)
	var out []string
	for i, label := range []string{"做什么：", "为什么：", "做完后："} {
		if i >= len(lines) {
			return ""
		}
		said, ok := strings.CutPrefix(strings.TrimSpace(lines[i]), "**"+label+"**")
		if !ok {
			return ""
		}
		out = append(out, label+strings.TrimSpace(said))
	}
	return strings.Join(out, "\n")
}
