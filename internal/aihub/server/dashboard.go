package server

import (
	"net/http"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

func (s *Server) dashboardRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/v1/dashboard/work-items", s.auth(s.hDashboardWorkItems))
	m.HandleFunc("GET /api/v1/dashboard/links", s.auth(s.hDashboardLinks))
}

func parseDashboardRange(r *http.Request) (from, to time.Time, err error) {
	q := r.URL.Query()
	rawFrom, rawTo := q.Get("from"), q.Get("to")
	if rawFrom == "" || rawTo == "" {
		return time.Time{}, time.Time{}, core.Fail(api.ErrCoreBadInput, "", "from and to are required RFC3339 timestamps")
	}
	from, err = time.Parse(time.RFC3339, rawFrom)
	if err != nil {
		return time.Time{}, time.Time{}, core.Fail(api.ErrCoreBadInput, "", "from %q is not RFC3339", rawFrom)
	}
	to, err = time.Parse(time.RFC3339, rawTo)
	if err != nil {
		return time.Time{}, time.Time{}, core.Fail(api.ErrCoreBadInput, "", "to %q is not RFC3339", rawTo)
	}
	if to.Before(from) {
		return time.Time{}, time.Time{}, core.Fail(api.ErrCoreBadInput, "", "to must not precede from")
	}
	return from.UTC(), to.UTC(), nil
}

func (s *Server) hDashboardWorkItems(w http.ResponseWriter, r *http.Request, idn *identity) error {
	from, to, err := parseDashboardRange(r)
	if err != nil {
		return err
	}
	q := r.URL.Query()
	var before *time.Time
	if rawBefore := q.Get("before"); rawBefore != "" {
		parsed, err := time.Parse(time.RFC3339, rawBefore)
		if err != nil {
			return core.Fail(api.ErrCoreBadInput, "", "before %q is not RFC3339", rawBefore)
		}
		utc := parsed.UTC()
		before = &utc
	}
	readable, err := s.readableProjects(idn)
	if err != nil {
		return err
	}
	out, err := s.WIs.DashboardWorkItems(core.DashboardWorkItemsFilter{
		From:             from,
		To:               to,
		Before:           before,
		Project:          q.Get("project"),
		Mine:             q.Get("mine"),
		Me:               idn.UserID,
		ReadableProjects: readable,
	})
	if err != nil {
		return err
	}
	entries, _ := s.live.snapshot(s.machinesStaleAfter())
	liveSteps := map[string]string{}
	for _, e := range entries {
		for _, j := range e.live.Jobs {
			if j.Step != "" {
				liveSteps[j.WI] = j.Step
			}
		}
	}
	for i := range out.Items {
		if step := liveSteps[out.Items[i].ID]; step != "" {
			out.Items[i].Step = step
		}
	}
	return reply(w, http.StatusOK, out)
}

func (s *Server) hDashboardLinks(w http.ResponseWriter, r *http.Request, idn *identity) error {
	from, to, err := parseDashboardRange(r)
	if err != nil {
		return err
	}
	scope := ""
	if idn.KeyScope != nil {
		scope = *idn.KeyScope
	}
	out, err := s.Messages.DashboardLinks(core.DashboardLinksFilter{
		CallerID: idn.UserID,
		Scope:    scope,
		From:     from,
		To:       to,
	})
	if err != nil {
		return err
	}
	hosts, err := s.hostsHeard()
	if err != nil {
		return err
	}
	online := map[string]bool{}
	busy := map[string]int{}
	for machineID, e := range hosts.live {
		if _, lost := hosts.lost[machineID]; lost {
			continue
		}
		online[e.operator] = true
		for _, a := range e.live.Agents {
			if a.State == api.StateBusy {
				busy[e.operator]++
			}
		}
	}
	for i := range out.People {
		if online[out.People[i].ID] {
			n := busy[out.People[i].ID]
			out.People[i].Busy = &n
		}
	}
	return reply(w, http.StatusOK, out)
}
