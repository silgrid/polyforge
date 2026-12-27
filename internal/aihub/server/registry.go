package server

import (
	"database/sql"
	"encoding/json"
	"net/http"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// Only authenticated Hub clients can reach the registry. Step routes do not proxy it.
func (s *Server) registryRoutes(m *http.ServeMux) {
	// Hosts up to 0.3.0-rc.5 fail their whole lane list without this answer; it goes when their support is dropped.
	m.HandleFunc("GET /api/v1/workflows", s.auth(s.listLanes))
	m.HandleFunc("GET /api/v1/workflows/{name}/versions/{version}", s.auth(s.laneArchive))
}

type laneVersion struct {
	Name    string `json:"name"`
	Version int    `json:"version"`
}

const activeLanes = `SELECT name FROM workflows WHERE status='active' AND name NOT IN (SELECT name FROM workflow_kinds)`

func (s *Server) listLanes(w http.ResponseWriter, r *http.Request, _ *identity) error {
	rows, err := s.DB.Query(`SELECT name,MAX(version) FROM workflow_versions WHERE name IN (` + activeLanes + `) GROUP BY name ORDER BY name`)
	if err != nil {
		return err
	}
	defer rows.Close()
	list := []laneVersion{}
	for rows.Next() {
		var v laneVersion
		if err := rows.Scan(&v.Name, &v.Version); err != nil {
			return err
		}
		list = append(list, v)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	return reply(w, http.StatusOK, list)
}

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
