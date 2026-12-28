package server

import (
	"database/sql"
	"encoding/json"
	"net/http"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

func (s *Server) registryRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/v1/workflows/{name}/versions/{version}", s.auth(s.laneArchive))
}

const activeLanes = `SELECT name FROM workflows WHERE status='active' AND name NOT IN (SELECT name FROM workflow_kinds)`

func (s *Server) laneArchive(w http.ResponseWriter, r *http.Request, _ *identity) error {
	var archive []byte
	err := s.DB.QueryRow(`SELECT archive FROM workflow_versions WHERE name=? AND version=? AND name IN (`+activeLanes+`)`, r.PathValue("name"), r.PathValue("version")).Scan(&archive)
	if err == sql.ErrNoRows {
		return core.Fail(api.ErrCoreNotFound, "", "lane version not found")
	}
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, json.RawMessage(archive))
}
