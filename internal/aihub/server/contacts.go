package server

import (
	"net/http"

	"github.com/silgrid/polyforge/internal/common/api"
)

func (s *Server) hProjectMemberContacts(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := s.mustRead(idn, projectID, "project %q", r.PathValue("id")); err != nil {
		return err
	}
	contacts, err := s.Admin.ListProjectMemberContacts(projectID, idn.UserID, r.URL.Query().Get("include_caller") == "true")
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, api.ProjectMemberContacts{Contacts: contacts})
}
