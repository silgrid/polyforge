package server

import (
	"net/http"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

const shareBodyMax = 4 << 20

func (s *Server) shareRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/v1/shares", s.auth(s.hListShares))
	m.HandleFunc("GET /api/v1/shares/{kind}/{user}/{item}", s.auth(s.hGetShare))
	m.HandleFunc("PUT /api/v1/shares/{kind}/{item}", s.auth(s.hPutShare))
	m.HandleFunc("DELETE /api/v1/shares/{kind}/{user}/{item}", s.auth(s.hDeleteShare))
}

func (s *Server) hListShares(w http.ResponseWriter, r *http.Request, idn *identity) error {
	items, err := s.Shares.List(idn.UserID, idn.Role == "admin", idn.KeyScope != nil, r.URL.Query().Get("kind"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, api.SharedItems{Items: items})
}

func (s *Server) hGetShare(w http.ResponseWriter, r *http.Request, idn *identity) error {
	item, err := s.Shares.Get(
		idn.UserID,
		idn.Role == "admin",
		idn.KeyScope != nil,
		r.PathValue("kind"),
		r.PathValue("user"),
		r.PathValue("item"),
	)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, item)
}

func (s *Server) hPutShare(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if idn.KeyScope != nil {
		return core.Fail(api.ErrAuthForbidden, "", "api key is scoped to one project; sharing requires an unscoped api key")
	}
	var req api.ShareRequest
	if err := decodeBodyWithin(r, shareBodyMax, &req); err != nil {
		return err
	}
	item, err := s.Shares.Put(idn.UserID, r.PathValue("kind"), r.PathValue("item"), req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, item)
}

func (s *Server) hDeleteShare(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if idn.KeyScope != nil {
		return core.Fail(api.ErrAuthForbidden, "", "api key is scoped to one project; withdrawing a share requires an unscoped api key")
	}
	user := r.PathValue("user")
	if user != idn.UserID && idn.Role != "admin" {
		return core.Fail(api.ErrAuthForbidden, "", "only the publisher or an admin can withdraw this share")
	}
	if err := s.Shares.Delete(r.PathValue("kind"), user, r.PathValue("item")); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}
