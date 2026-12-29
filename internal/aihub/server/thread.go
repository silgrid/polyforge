package server

import (
	"errors"
	"net/http"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

func (s *Server) hCommentWI(w http.ResponseWriter, r *http.Request, idn *identity) error {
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
	return s.addThreadComment(w, r, idn, core.WorkItemThread(g.id), func(reader *identity) error {
		theirs, err := s.resolveWIGrant(reader, g.id)
		if err != nil {
			return err
		}
		return theirs.requireRead()
	})
}

func (s *Server) hCommentMemory(w http.ResponseWriter, r *http.Request, idn *identity) error {
	e, _, err := s.memRead(r.PathValue("id"), idn)
	if err != nil {
		return err
	}
	if err := s.memWriteAllowed(idn, e.ProjectID); err != nil {
		return err
	}
	if err := s.refuseDeactivated(e.ProjectID); err != nil {
		return err
	}
	return s.addThreadComment(w, r, idn, core.MemoryThread(e.ID), func(reader *identity) error {
		_, _, err := s.memRead(e.ID, reader)
		return err
	})
}

func (s *Server) addThreadComment(w http.ResponseWriter, r *http.Request, idn *identity, on core.ThreadTarget, mayRead func(*identity) error) error {
	var req api.ThreadCommentRequest
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	people, err := s.DB.ThreadPeople(on, req.ReplyTo)
	if err != nil {
		return err
	}
	var tell []core.ThreadPerson
	for _, p := range people {
		if p.ID == idn.UserID || p.Kind != "human" {
			continue
		}
		var refusal *api.Error
		err := mayRead(&identity{UserID: p.ID, Role: p.Role, UserType: p.Kind})
		if errors.As(err, &refusal) && refusal.HTTPStatus() == http.StatusNotFound {
			continue
		}
		if err != nil {
			return err
		}
		tell = append(tell, p)
	}
	comment, err := s.DB.AddThreadComment(on, idn.UserID, req, tell)
	if err != nil {
		return err
	}
	return reply(w, http.StatusCreated, comment)
}
