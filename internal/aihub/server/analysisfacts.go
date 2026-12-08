package server

// analysisfacts.go: the analysis facts' write (core/analysisfacts.go).
// Reachability: a signed machine route; core admits only the machine
// holding the ticket's live analysis lease. A step agent cannot reach it —
// a step process holds no aihub key and no machine key, and the station's
// /aihub proxy forwards no machine-face route.

import (
	"net/http"

	"github.com/silgrid/polyforge/internal/aihub/core"
)

func (s *Server) hWriteAnalysisFacts(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireWrite(); err != nil {
		return err
	}
	if err := s.refuseDeactivated(g.projectID); err != nil {
		return err
	}
	var req core.AnalysisFactsWrite
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	wi, err := s.WIs.WriteAnalysisFacts(g.id, req, idn.UserID, m.MachineID)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, wi)
}
