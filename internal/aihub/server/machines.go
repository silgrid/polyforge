package server

import (
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

const defaultMachinesStaleAfter = 5 * time.Minute

// The body is read once: the bytes the signature covers are the bytes sent.
func (s *Server) hHeartbeat(w http.ResponseWriter, r *http.Request, idn *identity) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, 16<<20))
	if err != nil {
		return core.Fail(api.ErrCoreBadInput, "", "unreadable request body")
	}
	var req core.MachineHeartbeat
	if err := json.Unmarshal(body, &req); err != nil {
		return core.Fail(api.ErrCoreBadInput, "", "invalid JSON body: %v", err)
	}
	// Before a signature the caller may not hold is checked, so a machine_id collision is AUTH-403 whatever the beat
	// looks like.
	if err := s.Admin.HeartbeatCallerCheck(req.MachineID, idn.UserID); err != nil {
		return err
	}
	proof, err := s.heartbeatProof(r, body, req, idn)
	if err != nil {
		return err
	}
	var liveAsOf time.Time
	if req.Live != nil {
		if liveAsOf, err = checkLive(req.Live); err != nil {
			return err
		}
	}
	res, err := s.Admin.HeartbeatAuthorized(req, proof)
	if err != nil {
		return err
	}
	if req.Live != nil {
		s.live.put(req.MachineID, res.OperatorID, liveAsOf, *req.Live, s.machinesStaleAfter())
	}
	if req.Questions != nil {
		if err := s.noteSlackQuestions(req.MachineID, res.OperatorID, req.Questions); err != nil {
			return err
		}
	}
	res.TelemetryVersion = api.TelemetryVersion
	return reply(w, http.StatusOK, res)
}

func (s *Server) hRekeyMachine(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.RekeyRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	if err := s.Admin.Rekey(r.PathValue("id"), req.PublicKey); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) hRemoveMachine(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if idn.KeyScope != nil {
		return core.Fail(api.ErrAuthForbidden, "", "api key is scoped to one project; removing a machine takes an unscoped admin key")
	}
	lost := func(lastHeartbeatAt string) bool {
		_, stale, _ := machineHeartbeat(lastHeartbeatAt, time.Now(), s.machinesStaleAfter())
		return stale
	}
	if err := s.Admin.RemoveMachine(r.PathValue("id"), lost); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) hPrimaryMachine(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if err := s.Admin.SetPrimaryMachine(idn.UserID, r.PathValue("id")); err != nil {
		return err
	}
	return s.hMe(w, r, idn)
}

func (s *Server) machinesStaleAfter() time.Duration {
	if s.StaleAfter <= 0 {
		return defaultMachinesStaleAfter
	}
	return s.StaleAfter
}

func machineHeartbeat(lastHeartbeatAt string, now time.Time, staleAfter time.Duration) (age int64, stale, ok bool) {
	hb, err := time.Parse(time.RFC3339, lastHeartbeatAt)
	if err != nil {
		return 0, false, false
	}
	age = int64(now.Sub(hb).Seconds())
	if age < 0 {
		age = 0
	}
	return age, time.Duration(age)*time.Second > staleAfter, true
}

func (s *Server) hListMachines(w http.ResponseWriter, r *http.Request, idn *identity) error {
	rows, err := s.Admin.Machines()
	if err != nil {
		return err
	}
	readable, err := s.readableProjects(idn)
	if err != nil {
		return err
	}
	var wis []string
	for _, m := range rows {
		wis = append(wis, m.LiveWIIDs...)
	}
	owners, err := s.WIs.Owners(wis)
	if err != nil {
		return err
	}
	unreadable := func(wi string) bool {
		o, ok := owners[wi]
		if ok && o.Deleted {
			return true
		}
		return readable != nil && !slices.Contains(readable, o.ProjectID)
	}
	staleAfter := s.machinesStaleAfter()
	now := time.Now()
	out := make([]api.MachineStatus, 0, len(rows))
	for _, m := range rows {
		if m.Mode == core.MachineRemoved || (idn.Role != "admin" && m.OperatorID != idn.UserID) {
			continue
		}
		st := api.MachineStatus{
			ID:              m.ID,
			RuntimeVersion:  m.RuntimeVersion,
			Mode:            m.Mode,
			LiveWIIDs:       slices.DeleteFunc(m.LiveWIIDs, unreadable),
			LastHeartbeatAt: m.LastHeartbeatAt,
			PublicKey:       m.PublicKey,
			Launcher:        m.Launcher,
			Role:            m.Role,
			OperatorID:      m.OperatorID,
		}
		if age, stale, ok := machineHeartbeat(m.LastHeartbeatAt, now, staleAfter); ok {
			st.HeartbeatAgeSeconds = &age
			st.Stale = stale
		}
		out = append(out, st)
	}
	return reply(w, http.StatusOK, api.MachinesList{
		Count:             len(out),
		Machines:          out,
		StaleAfterSeconds: int64(staleAfter.Seconds()),
	})
}
