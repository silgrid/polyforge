package server

import (
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
)

type hostsHeard struct {
	live map[string]liveEntry
	lost map[string]string
}

// A lost host goes by the database: the live table is empty after a restart of AIHub.
func (s *Server) hostsHeard() (hostsHeard, error) {
	staleAfter := s.machinesStaleAfter()
	live, now := s.live.snapshot(staleAfter)
	h := hostsHeard{live: live, lost: map[string]string{}}
	machines, err := s.Admin.Machines()
	for _, m := range machines {
		if _, stale, _ := machineHeartbeat(m.LastHeartbeatAt, now, staleAfter); stale {
			h.lost[m.ID] = m.LastHeartbeatAt
		}
	}
	return h, err
}

func (h hostsHeard) agent(machine, address string) (state, since string) {
	if at, ok := h.lost[machine]; ok {
		return api.StateLost, at
	}
	live := h.live[machine].live
	for _, a := range live.Agents {
		if api.AgentAddress+a.ID == address {
			return a.State, a.Since
		}
	}
	for _, j := range live.Jobs {
		if api.ButlerAddress+j.WI == address {
			if j.State == "paused" {
				return api.StateAwaiting, j.StepStartedAt
			}
			return api.StateBusy, j.StepStartedAt
		}
	}
	return "", ""
}

// What the caller, who opened the round, may read of the other side: what is done about the letter that waits,
// and once it stopped without an answer, no more than its session's state.
func (h hostsHeard) progress(c *api.AgentConversation, caller string) *api.LetterProgress {
	stopped := c.State == api.RoundAnswered && strings.HasPrefix(c.LastID, api.StoppedLetterPrefix)
	if c.From.UserID != caller || (c.State != api.RoundWaiting && !stopped) ||
		(c.To.UserID != caller && !c.ToPublic && !h.publicButler(c.To)) {
		return nil
	}
	state, since := h.agent(c.To.MachineID, c.To.Agent)
	if state == api.StateLost || (stopped && state != "") {
		return &api.LetterProgress{ID: c.LastID, State: state, Since: since}
	}
	if !stopped {
		for _, l := range h.live[c.To.MachineID].live.Letters {
			if l.ID == c.LastID {
				return &l
			}
		}
	}
	return nil
}

func (h hostsHeard) publicButler(p api.AgentParty) bool {
	for _, j := range h.live[p.MachineID].live.Jobs {
		if j.Public && api.ButlerAddress+j.WI == p.Agent {
			return true
		}
	}
	return false
}
