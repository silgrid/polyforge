package server

// runsummaries.go: the run summaries' write (core/runsummaries.go). The
// machine holding a work item's session writes one at each session end
// that leaves the capsule. Reachability: a step agent cannot reach it — a
// step process holds no aihub key and no machine key, and the station
// writes it from its own engine, never on a step's call.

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

// hListRunSummaries serves GET /api/v1/run-summaries?lane=<name>
// [&project=][&since=&until=][&after=][&limit=]: one lane's summaries
// across the projects the caller reads (or the one named), newest session
// end first. A lane's analysis reads it through the station's own key;
// a step agent cannot reach it (no aihub key, and the station's /aihub
// proxy refuses step and task tokens).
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
