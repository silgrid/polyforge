package server

// alerts.go: the alert records' HTTP face (core/alerts.go). Any key reads
// the records it may see and the settings; only an admin opens, clears or
// writes the settings — the hosts that patrol are their admins' hosts.
// Reachability: a step agent cannot reach any of these — a step process
// holds no aihub key and the station's /aihub proxy refuses a step or task
// agent.

import (
	"net/http"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

func (s *Server) hListAlerts(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var all bool
	switch r.URL.Query().Get("state") {
	case "", "open":
	case "all":
		all = true
	default:
		return core.Fail(api.ErrCoreBadInput, "", "state %q is not one of open, all", r.URL.Query().Get("state"))
	}
	alerts, err := s.Alerts.List(idn.UserID, idn.Role == "admin", all)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, api.AlertsList{Alerts: alerts})
}

func (s *Server) hOpenAlert(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.AlertOpen
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	out, err := s.Alerts.Open(idn.UserID, req)
	if err != nil {
		return err
	}
	if out.MessageID != "" {
		s.pending.signal()
	}
	return reply(w, http.StatusOK, out)
}

func (s *Server) hClearAlert(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.AlertClear
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	out, err := s.Alerts.Clear(idn.UserID, r.PathValue("id"), req)
	if err != nil {
		return err
	}
	if out.MessageID != "" {
		s.pending.signal()
	}
	return reply(w, http.StatusOK, out)
}

func (s *Server) hAlertSettings(w http.ResponseWriter, r *http.Request, idn *identity) error {
	out, err := s.Alerts.Settings(idn.UserID)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, out)
}

func (s *Server) hPutAlertSettings(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.AlertSettings
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	out, err := s.Alerts.PutSettings(idn.UserID, req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, out)
}
