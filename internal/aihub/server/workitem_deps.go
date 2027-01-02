package server

import (
	"net/http"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

func (s *Server) hAddDep(w http.ResponseWriter, r *http.Request, idn *identity) error {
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
	blocked := g.id
	var req struct {
		BlockingWIID string `json:"blocking_wi_id"`
		Kind         string `json:"kind,omitempty"`
	}
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	blocking, err := s.visibleWI(idn, req.BlockingWIID)
	if err != nil {
		return err
	}
	if err := s.WIs.AddDependency(blocking, blocked, req.Kind); err != nil {
		return err
	}
	return s.replyDeps(w, http.StatusCreated, blocked)
}

func (s *Server) hDeps(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireRead(); err != nil {
		return err
	}
	return s.replyDeps(w, http.StatusOK, g.id)
}

func (s *Server) replyDeps(w http.ResponseWriter, status int, wiID string) error {
	deps, err := s.WIs.Dependencies(wiID)
	if err != nil {
		return err
	}
	return reply(w, status, deps)
}

func (s *Server) hDelDep(w http.ResponseWriter, r *http.Request, idn *identity) error {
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
	blocked := g.id
	blocking, err := s.visibleWI(idn, r.PathValue("blocking"))
	if err != nil {
		return err
	}
	if err := s.WIs.RemoveDependency(blocking, blocked, r.PathValue("kind")); err != nil {
		return err
	}
	return s.replyDeps(w, http.StatusOK, blocked)
}

func (s *Server) hReadyQueue(w http.ResponseWriter, r *http.Request, idn *identity) error {
	project := r.PathValue("project")
	projectID, err := s.projectIDOf(project)
	if err != nil {
		return err
	}
	if err := s.mustRead(idn, projectID, "project %q", project); err != nil {
		return err
	}
	machine, forMachine := r.URL.Query()["machine"]
	switch view := r.URL.Query().Get("view"); view {
	case "":
		if forMachine {
			return core.Fail(api.ErrCoreBadInput, "", "machine is read only with view=%s", core.ReadyQueueViewItems)
		}
	case core.ReadyQueueViewItems:
		q, err := s.WIs.ReadyQueueItems(project)
		if forMachine {
			q, err = s.WIs.ReadyQueueItemsFor(project, machine[0])
		}
		if err != nil {
			return err
		}
		s.decorateLeaseProjections(q.Items)
		return reply(w, http.StatusOK, core.SlimReadyItems(q))
	default:
		return core.Fail(api.ErrCoreBadInput, "", "view must be %s or absent (got %q)", core.ReadyQueueViewItems, view)
	}
	q, err := s.WIs.ReadyQueue(project)
	if err != nil {
		return err
	}
	s.decorateLeaseProjections(q.Items)
	s.decorateLeaseProjections(q.Running)
	s.decorateLeaseProjections(q.Paused)
	return reply(w, http.StatusOK, q)
}
