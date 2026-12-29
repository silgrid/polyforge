package server

import (
	"context"
	"net/http"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/jira"
	"github.com/silgrid/polyforge/internal/common/api"
)

func jiraRefusal(err error) error {
	if err == nil {
		return nil
	}
	return core.Fail(api.ErrCoreConflict, "JIRA", "%s", jiraWhy(err))
}

func (s *Server) hProjectJira(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := s.mustRead(idn, projectID, "project %q", r.PathValue("id")); err != nil {
		return err
	}
	p, err := s.Jira.Project(projectID)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, p)
}

func (s *Server) hSetProjectJira(w http.ResponseWriter, r *http.Request, idn *identity) error {
	return s.changeProjectJira(w, r, idn, func(projectID string) error {
		var req api.ProjectJira
		if err := decodeBody(r, &req); err != nil {
			return err
		}
		return s.Jira.SetProject(projectID, req)
	})
}

func (s *Server) hUnsetProjectJira(w http.ResponseWriter, r *http.Request, idn *identity) error {
	return s.changeProjectJira(w, r, idn, s.Jira.UnsetProject)
}

func (s *Server) changeProjectJira(w http.ResponseWriter, r *http.Request, idn *identity, change func(projectID string) error) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := s.requireProjectMaintainer(idn, projectID, "a project's Jira"); err != nil {
		return err
	}
	if err := change(projectID); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) hJiraProjects(w http.ResponseWriter, r *http.Request, idn *identity) error {
	out := api.JiraProjects{Projects: []api.JiraProject{}}
	login, err := s.jiraLogin(r.Context(), idn.UserID)
	if err != nil {
		return jiraRefusal(err)
	}
	for _, site := range login.Sites {
		if err := s.asJira(r.Context(), idn.UserID, "你", site.ID, site.URL, func(c *jira.Client) error {
			projects, err := c.Projects(r.Context())
			for _, p := range projects {
				out.Projects = append(out.Projects, api.JiraProject{CloudID: site.ID, SiteURL: site.URL, JiraID: p.ID, JiraKey: p.Key, JiraName: p.Name})
			}
			return err
		}); err != nil {
			return jiraRefusal(err)
		}
	}
	return reply(w, http.StatusOK, out)
}

func (s *Server) hJiraOptions(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var out api.JiraOptions
	project := r.PathValue("id")
	if err := s.asJira(r.Context(), idn.UserID, "你", r.PathValue("cloud"), "", func(c *jira.Client) error {
		types, err := c.Types(r.Context(), project)
		if err != nil {
			return err
		}
		done, err := c.DoneStatuses(r.Context(), project)
		out = api.JiraOptions{Types: jiraOptions(types), Done: jiraOptions(done)}
		return err
	}); err != nil {
		return jiraRefusal(err)
	}
	return reply(w, http.StatusOK, out)
}

func jiraOptions(list []jira.Option) []api.JiraOption {
	out := []api.JiraOption{}
	for _, o := range list {
		out = append(out, api.JiraOption(o))
	}
	return out
}

// hReadWIJira reads the issue with the caller's own login, and only reads.
func (s *Server) hReadWIJira(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireRead(); err != nil {
		return err
	}
	ref, err := s.Jira.Ref(g.id)
	if err != nil {
		return err
	}
	if ref.IssueID == "" {
		return jiraRefusal(jiraSays("这张票没有对应的 Jira 任务"))
	}
	out := api.JiraContent{Key: ref.Key, URL: ref.URL}
	if err := s.asJira(r.Context(), idn.UserID, "你", ref.CloudID, ref.URL, func(c *jira.Client) error {
		return readJira(r.Context(), c, ref.IssueID, &out)
	}); err != nil {
		return jiraRefusal(err)
	}
	return reply(w, http.StatusOK, out)
}

func readJira(ctx context.Context, c *jira.Client, issue string, out *api.JiraContent) error {
	held, err := c.Read(ctx, issue)
	if err != nil {
		return err
	}
	f := held.Fields
	out.Title, out.Body, out.Status, out.UpdatedAt = f.Title, f.Body, f.Status.Name, f.Updated
	out.Assignee, out.Priority = f.Assignee.Name, f.Priority.Name
	comments, err := c.Comments(ctx, issue)
	out.Comments = []api.JiraComment{}
	for _, said := range comments {
		out.Comments = append(out.Comments, api.JiraComment{Author: said.Author.Name, CreatedAt: said.Created, Text: said.Body})
	}
	return err
}
