package server

// runsummaries.go: the run summaries' write (core/runsummaries.go). The
// machine holding a work item's session writes one at each session end
// that leaves the capsule. Reachability: a step agent cannot reach it — a
// step process holds no aihub key and no machine key, and the station
// writes it from its own engine, never on a step's call.

import (
	"net/http"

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
