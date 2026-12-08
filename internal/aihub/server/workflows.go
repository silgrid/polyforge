package server

// workflows.go — the AIHub workflow registry's HTTP face (polyforge#286
// dev.31 REG-HUB; the wire contract is internal/common/api/workflows.go,
// the store core/workflows.go). routes() registers these handlers only on
// a store that carries deploy/sql/v0.3.1 (core.DB.RegistryPresent): on any
// other store the routes do not exist and answer the router's plain-text
// 404, exactly as an AIHub that predates the registry.
//
// Reachability (every authenticated route): a step agent cannot reach any
// of them — a step process holds no AIHub key, the station's /aihub proxy
// refuses a step or task agent (DAEMON-403), and the station's step hub
// forwards none of these routes. The station reaches the reads and the
// claim's pin with its Cell credential; the pf CLI and the pages reach the
// rest with the operator's key. The market reads are anonymous: anyone who
// reaches the AIHub reads them while an admin keeps the market open, a
// step agent included, and they show only what the AIHub publishes.

import (
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"strconv"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// registryWriter is the registry's identity gate for every registry write
// (publish, delete): a human user whose api key is not scoped to a
// project (OD-WD1 / OD-AM14 — a machine user's key and a project-scoped
// key never write the registry, a project workflow's included: owner
// 12-05; the "create a project" precedent). Who among those may write a
// given workflow (its original publisher, an admin's or the project
// maintainer's delete) is the store's check (core.RegistryManager).
func registryWriter(idn *identity) error {
	if idn.UserType != "human" {
		return core.Fail(api.ErrAuthForbidden, "", "the workflow registry takes publishes and deletes from a human user's key only (this key is a %s user's)", idn.UserType)
	}
	if idn.KeyScope != nil {
		return core.Fail(api.ErrAuthForbidden, "", "a project-scoped api key cannot write the global workflow registry: use an unscoped key")
	}
	return nil
}

// viewer reads the caller's roles before a registry call that needs them
// (the lane install's right, the projects an install re-pins in).
func (s *Server) viewer(idn *identity) (core.Viewer, error) {
	v := core.Viewer{Admin: idn.Role == "admin", Roles: map[string]string{}}
	if idn.KeyScope != nil {
		v.Scope = *idn.KeyScope
	}
	rows, err := s.DB.Query(`SELECT project_id, role FROM project_members WHERE user_id=?1`, idn.UserID)
	if err != nil {
		return v, err
	}
	defer rows.Close()
	for rows.Next() {
		var project, role string
		if err := rows.Scan(&project, &role); err != nil {
			return v, err
		}
		v.Roles[project] = role
	}
	return v, rows.Err()
}

// hWorkflowCatalog serves GET /api/v1/workflows: the active workflows of
// one kind (?kind=, lane when unasked); include_deleted=1 adds the
// tombstones.
func (s *Server) hWorkflowCatalog(w http.ResponseWriter, r *http.Request, idn *identity) error {
	include := false
	switch v := r.URL.Query().Get("include_deleted"); v {
	case "", "0", "false":
	case "1", "true":
		include = true
	default:
		return core.Fail(api.ErrCoreBadInput, "", "include_deleted=%q: want 1 or true", v)
	}
	cat, err := s.Registry.Catalog(r.URL.Query().Get("kind"), include)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, cat)
}

// hGetWorkflow serves GET /api/v1/workflows/{name}: one workflow (a
// tombstone included) with every version.
func (s *Server) hGetWorkflow(w http.ResponseWriter, r *http.Request, idn *identity) error {
	wf, err := s.Registry.Workflow(r.PathValue("name"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, wf)
}

// hGetWorkflowVersion serves GET /api/v1/workflows/{name}/versions/{version}:
// one version with its manifest.
func (s *Server) hGetWorkflowVersion(w http.ResponseWriter, r *http.Request, idn *identity) error {
	n, err := versionOf(r)
	if err != nil {
		return err
	}
	v, err := s.Registry.Version(r.PathValue("name"), n)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, v)
}

// versionOf reads the {version} path value: a positive integer.
func versionOf(r *http.Request) (int64, error) {
	n, err := strconv.ParseInt(r.PathValue("version"), 10, 64)
	if err != nil || n <= 0 {
		return 0, core.Fail(api.ErrCoreBadInput, "", "version %q: want a positive integer", r.PathValue("version"))
	}
	return n, nil
}

var archiveHexRe = regexp.MustCompile(`^[0-9a-f]{64}$`)

// archiveHashOf reads the {hash} path value as a content hash.
func archiveHashOf(r *http.Request) (string, error) {
	hash := r.PathValue("hash")
	if !archiveHexRe.MatchString(hash) {
		return "", core.Fail(api.ErrCoreBadInput, "", "archive hash %q: want the 64 lowercase hex digits of a content hash", hash)
	}
	return "sha256:" + hash, nil
}

// writeArchive answers archive bytes.
func writeArchive(w http.ResponseWriter, archive []byte) {
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.Itoa(len(archive)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(archive)
}

// hWorkflowArchive serves GET /api/v1/workflow-archives/{hash}: the
// archive bytes of the version whose content hash is sha256:{hash} (a
// tombstone's too — a pinned work item keeps running); the station
// fetches by a work item's pin with its Cell credential.
func (s *Server) hWorkflowArchive(w http.ResponseWriter, r *http.Request, idn *identity) error {
	hash, err := archiveHashOf(r)
	if err != nil {
		return err
	}
	archive, err := s.Registry.Archive(hash)
	if err != nil {
		return err
	}
	writeArchive(w, archive)
	return nil
}

// laneInstaller is the lane install's gate: an admin or the maintainer of
// any project, with a key not scoped to one project.
func (s *Server) laneInstaller(idn *identity, what string) (core.Viewer, error) {
	see, err := s.viewer(idn)
	if err != nil {
		return see, err
	}
	if !see.InstallsLanes() {
		return see, core.Fail(api.ErrAuthForbidden, "",
			"%s installs for every project of this AIHub: it takes an admin or a project maintainer, with a key not scoped to one project", what)
	}
	return see, nil
}

// hPublishWorkflow serves POST /api/v1/workflows/{name}/versions: base 0
// creates the name (with install, a lane installed for every project at
// once, under the lane install's gate) and base N adds N+1 (the original
// publisher only). With PublishAdminOnly only an admin publishes.
func (s *Server) hPublishWorkflow(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if err := registryWriter(idn); err != nil {
		return err
	}
	if s.PublishAdminOnly && idn.Role != "admin" {
		return core.Fail(api.ErrAuthForbidden, api.ReasonRegistryPublishAdmin,
			"this AIHub takes workflow publishes from an admin only (its deployment sets PF_AIHUB_REGISTRY_PUBLISH=admin): publish to your team's AIHub instead")
	}
	// strict: a client that still names a scope must be refused, not
	// published for every project
	var req api.WorkflowPublishRequest
	dec := json.NewDecoder(io.LimitReader(r.Body, 16<<20))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		return core.Fail(api.ErrCoreBadInput, "", "invalid JSON body: %v", err)
	}
	if req.Install {
		if _, err := s.laneInstaller(idn, "a lane published with install"); err != nil {
			return err
		}
	}
	v, err := s.Registry.Publish(r.PathValue("name"), req, idn.UserID)
	if err != nil {
		return err
	}
	return reply(w, http.StatusCreated, v)
}

// hDeleteWorkflow serves DELETE /api/v1/workflows/{name}: the tombstone,
// by the original publisher or a global admin.
func (s *Server) hDeleteWorkflow(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if err := registryWriter(idn); err != nil {
		return err
	}
	wf, err := s.Registry.Delete(r.PathValue("name"), idn.UserID, idn.Role == "admin")
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, wf)
}

// hProjectWorkflows serves GET /api/v1/projects/{id}/workflows?kind=schedule:
// the project's schedule installs (project read: member or global admin,
// api-key scope applied; a non-reader gets the concealed CORE-404).
func (s *Server) hProjectWorkflows(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := s.mustRead(idn, projectID, "project %q", r.PathValue("id")); err != nil {
		return err
	}
	list, err := s.Registry.Installs(projectID, r.URL.Query().Get("kind"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, list)
}

// projectWriteGate is the project write gate: a project writer (the
// work-item create gate) on an active project.
func (s *Server) projectWriteGate(idn *identity, ref string) (string, error) {
	projectID, err := s.projectIDOf(ref)
	if err != nil {
		return "", err
	}
	if err := s.mustWrite(idn, projectID); err != nil {
		return "", err
	}
	return projectID, s.refuseDeactivated(projectID)
}

// projectMaintainGate is projectWriteGate narrowed to the project's
// maintainers and the admins: what runs on every member's host (a
// schedule) is installed by a maintainer.
func (s *Server) projectMaintainGate(idn *identity, ref, what string) (string, error) {
	projectID, err := s.projectIDOf(ref)
	if err != nil {
		return "", err
	}
	if err := s.mustWrite(idn, projectID); err != nil {
		return "", err
	}
	if err := s.requireProjectMaintainer(idn, projectID, what); err != nil {
		return "", err
	}
	return projectID, s.refuseDeactivated(projectID)
}

// hInstallWorkflow serves PUT /api/v1/projects/{id}/workflows/{name}:
// install, upgrade or move one schedule in the project.
func (s *Server) hInstallWorkflow(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectMaintainGate(idn, r.PathValue("id"), "workflow install")
	if err != nil {
		return err
	}
	var req api.WorkflowInstallRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	res, err := s.Registry.Install(projectID, r.PathValue("name"), req, idn.UserID)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, res)
}

// hUninstallWorkflow serves DELETE /api/v1/projects/{id}/workflows/{name}
// (a schedule).
func (s *Server) hUninstallWorkflow(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectMaintainGate(idn, r.PathValue("id"), "workflow uninstall")
	if err != nil {
		return err
	}
	in, err := s.Registry.Uninstall(projectID, r.PathValue("name"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, in)
}

// hLaneInstalls serves GET /api/v1/lane-installs: the AIHub's lane
// installs (any key reads them).
func (s *Server) hLaneInstalls(w http.ResponseWriter, r *http.Request, idn *identity) error {
	list, err := s.Registry.LaneInstalls()
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, list)
}

// hInstallLane serves PUT /api/v1/lane-installs/{name}: install, upgrade
// or move one lane for every project of the AIHub.
func (s *Server) hInstallLane(w http.ResponseWriter, r *http.Request, idn *identity) error {
	see, err := s.laneInstaller(idn, "a lane install")
	if err != nil {
		return err
	}
	var req api.WorkflowInstallRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	res, err := s.Registry.InstallLane(r.PathValue("name"), req, idn.UserID, see)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, res)
}

// hUninstallLane serves DELETE /api/v1/lane-installs/{name}.
func (s *Server) hUninstallLane(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if _, err := s.laneInstaller(idn, "a lane uninstall"); err != nil {
		return err
	}
	in, err := s.Registry.UninstallLane(r.PathValue("name"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, in)
}

// hPutMarket serves PUT /api/v1/market (an admin): open or close the
// market.
func (s *Server) hPutMarket(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.MarketState
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	st, err := s.Registry.SetMarket(req.Open, idn.UserID)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, st)
}

// anon serves a route without an identity: the market's reads.
func anon(next func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := next(w, r); err != nil {
			writeErr(w, err)
		}
	}
}

// hMarket serves GET /api/v1/market: whether the market is open.
func (s *Server) hMarket(w http.ResponseWriter, r *http.Request) error {
	open, err := s.Registry.MarketOpen()
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, api.MarketState{Open: open})
}

// hMarketCatalog serves GET /api/v1/market/workflows.
func (s *Server) hMarketCatalog(w http.ResponseWriter, r *http.Request) error {
	cat, err := s.Registry.MarketCatalog()
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, cat)
}

// hMarketWorkflow serves GET /api/v1/market/workflows/{name}.
func (s *Server) hMarketWorkflow(w http.ResponseWriter, r *http.Request) error {
	mw, err := s.Registry.MarketWorkflow(r.PathValue("name"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, mw)
}

// hMarketVersion serves GET /api/v1/market/workflows/{name}/versions/{version}.
func (s *Server) hMarketVersion(w http.ResponseWriter, r *http.Request) error {
	n, err := versionOf(r)
	if err != nil {
		return err
	}
	v, err := s.Registry.MarketVersion(r.PathValue("name"), n)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, v)
}

// hMarketArchive serves GET /api/v1/market/archives/{hash}.
func (s *Server) hMarketArchive(w http.ResponseWriter, r *http.Request) error {
	hash, err := archiveHashOf(r)
	if err != nil {
		return err
	}
	archive, err := s.Registry.MarketArchive(hash)
	if err != nil {
		return err
	}
	writeArchive(w, archive)
	return nil
}

// hRepinWI serves POST /api/v1/work-items/{id}/repin: the explicit
// re-pin of a PARKED work item's public lane (`pf resume
// --lane-version`), under the resume-parked gate (parkedDecision).
func (s *Server) hRepinWI(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireOwnerDecision(); err != nil {
		return err
	}
	if _, _, err := s.parkedDecision(g, "repin", "repin",
		"repin requires the work item's reporter, a project maintainer or admin"); err != nil {
		return err
	}
	if err := s.refuseDeactivated(g.projectID); err != nil {
		return err
	}
	var req api.LaneRepinRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	wi, err := s.WIs.Repin(g.id, idn.UserID, req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, wi)
}
