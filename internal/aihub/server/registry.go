package server

import (
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// Only authenticated Hub clients can reach the registry. Step routes do not proxy it.
func (s *Server) registryRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/v1/workflows", s.auth(s.listLanes))
	m.HandleFunc("POST /api/v1/workflows/{name}/versions", s.auth(s.publishLane))
	m.HandleFunc("GET /api/v1/workflows/{name}/versions/{version}", s.auth(s.laneArchive))
	m.HandleFunc("PUT /api/v1/projects/{id}/workflow-installs/{name}", s.auth(s.installLane))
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

func (s *Server) publishLane(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if idn.UserType != "human" || idn.KeyScope != nil {
		return core.Fail(api.ErrAuthForbidden, "", "publishing requires an unscoped human key")
	}
	var req struct {
		Files map[string]string `json:"files"`
	}
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	if req.Files["LANE.md"] == "" {
		return core.Fail(api.ErrCoreBadInput, "", "missing LANE.md")
	}
	archive, err := json.Marshal(req.Files)
	if err != nil {
		return err
	}
	hash := fmt.Sprintf("sha256:%x", sha256.Sum256(archive))
	paths := make([]string, 0, len(req.Files))
	for path := range req.Files {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	var size int
	var entries []map[string]any
	for _, path := range paths {
		data := []byte(req.Files[path])
		size += len(data)
		entries = append(entries, map[string]any{"path": path, "size": len(data), "sha256": fmt.Sprintf("%x", sha256.Sum256(data))})
	}
	manifest, err := json.Marshal(entries)
	if err != nil {
		return err
	}
	name := r.PathValue("name")
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`INSERT INTO workflows(name,publisher_user_id,created_at) VALUES(?,?,?) ON CONFLICT(name) DO NOTHING`, name, idn.UserID, core.Now()); err != nil {
		return err
	}
	var publisher string
	err = tx.QueryRow(`SELECT publisher_user_id FROM workflows WHERE name=? AND name IN (`+activeLanes+`)`, name).Scan(&publisher)
	if err == sql.ErrNoRows {
		return core.Fail(api.ErrCoreNotFound, "", "lane unavailable")
	}
	if err != nil {
		return err
	}
	if publisher != idn.UserID {
		return core.Fail(api.ErrAuthForbidden, "", "original publisher required")
	}
	var version int
	err = tx.QueryRow(`SELECT version FROM workflow_versions WHERE name=? AND content_hash=?`, name, hash).Scan(&version)
	if err == sql.ErrNoRows {
		err = tx.QueryRow(`INSERT INTO workflow_versions(name,version,content_hash,contract,manifest,archive,size,published_at)
    SELECT ?,COALESCE(MAX(version),0)+1,?,1,?,?,?,? FROM workflow_versions WHERE name=? RETURNING version`, name, hash, string(manifest), archive, size, core.Now(), name).Scan(&version)
	}
	if err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	return reply(w, http.StatusOK, laneVersion{name, version})
}

func (s *Server) installLane(w http.ResponseWriter, r *http.Request, idn *identity) error {
	project, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err = s.mustWrite(idn, project); err != nil {
		return err
	}
	if idn.Role != "admin" {
		role, err := s.memberRole(project, idn.UserID)
		if err != nil {
			return err
		}
		if role != "maintainer" {
			return core.Fail(api.ErrAuthForbidden, "", "project maintainer required")
		}
	}
	if err = s.refuseDeactivated(project); err != nil {
		return err
	}
	var req struct {
		Version int `json:"version"`
	}
	if err = decodeBody(r, &req); err != nil {
		return err
	}
	name := r.PathValue("name")
	res, err := s.DB.Exec(`INSERT INTO workflow_installs(project_id,name,version,installed_by,installed_at)
 SELECT ?,name,version,?,? FROM workflow_versions WHERE name=? AND version=? AND name IN (`+activeLanes+`)
 ON CONFLICT(project_id,name) DO UPDATE SET version=excluded.version, installed_by=excluded.installed_by, installed_at=excluded.installed_at`, project, idn.UserID, core.Now(), name, req.Version)
	if err != nil {
		return err
	}
	count, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if count == 0 {
		return core.Fail(api.ErrCoreNotFound, "", "lane version not found")
	}
	return reply(w, http.StatusOK, laneVersion{name, req.Version})
}
