package server

import (
	"net/http"
	"strconv"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

func (s *Server) hWriteRunSummary(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireWrite(); err != nil {
		return err
	}
	var req api.RunSummaryWrite
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	if len(req.Summary) == 0 {
		return core.Fail(api.ErrCoreBadInput, "", "summary is required")
	}
	out, err := s.RunSummaries.Write(g.id, m.MachineID, req.Summary)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, out)
}

func (s *Server) hListRunSummaries(w http.ResponseWriter, r *http.Request, idn *identity) error {
	q := r.URL.Query()
	f := core.RunSummaryFilter{Lane: q.Get("lane"), Since: q.Get("since"), Until: q.Get("until"), After: q.Get("after")}
	if !api.WorkflowNameRe.MatchString(f.Lane) {
		return core.Fail(api.ErrCoreBadInput, "", "lane %q: want a lane name", f.Lane)
	}
	for name, v := range map[string]string{"since": f.Since, "until": f.Until} {
		if _, err := time.Parse(time.RFC3339Nano, v); v != "" && err != nil {
			return core.Fail(api.ErrCoreBadInput, "", "%s %q is not an RFC 3339 time", name, v)
		}
	}
	if v := q.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			return core.Fail(api.ErrCoreBadInput, "", "limit %q is not a positive number", v)
		}
		f.Limit = n
	}
	if project := q.Get("project"); project != "" {
		id, err := s.projectIDOf(project)
		if err != nil {
			return err
		}
		if err := s.mustRead(idn, id, "project %q", project); err != nil {
			return err
		}
		f.Projects = []string{id}
	} else {
		readable, err := s.readableProjects(idn)
		if err != nil {
			return err
		}
		f.Projects = readable
	}
	items, next, err := s.RunSummaries.List(f)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, struct {
		Items      []core.RunSummaryRow `json:"items"`
		NextCursor string               `json:"next_cursor"`
	}{Items: items, NextCursor: next})
}
