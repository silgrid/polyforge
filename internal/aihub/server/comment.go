package server

import (
	"net/http"

	"github.com/silgrid/polyforge/internal/common/api"
)

func (s *Server) hAddWIComment(w http.ResponseWriter, r *http.Request, idn *identity) error {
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
	var req api.AddCommentRequest
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	comment, err := s.WIs.AddComment(g.id, idn.UserID, req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusCreated, comment)
}
