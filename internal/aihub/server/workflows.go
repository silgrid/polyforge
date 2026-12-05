package server

// workflows.go — the AIHub workflow registry's HTTP face (polyforge#286
// dev.31 REG-HUB; the wire contract is internal/common/api/workflows.go,
// the store core/workflows.go). routes() registers these handlers only on
// a store that carries deploy/sql/v0.3.1 (core.DB.RegistryPresent): on any
// other store the routes do not exist and answer the router's plain-text
// 404, exactly as an AIHub that predates the registry.
//
// Reachability (every route): a step agent cannot reach any of them — a
// step process holds no AIHub key, the station's /aihub proxy refuses a
// step or task agent (DAEMON-403), and the station's step hub forwards
// none of these routes. The station reaches the reads and the claim's
// pin with its Cell credential; the pf CLI and the pages reach the rest
// with the operator's key.

import (
	"net/http"
	"regexp"
	"strconv"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// registryWriter is the registry's identity gate for a write outside a
// project (publish, delete): a human user whose api key is not scoped to
// a project (OD-WD1 / OD-AM14 — a machine user's key and a project-scoped
// key never write the global registry; the "create a project" precedent).
// Who among those may write a given workflow (its original publisher, an
// admin's delete) is the store's check (core.RegistryManager).
func registryWriter(idn *identity) error {
	if idn.UserType != "human" {
		return core.Fail(api.ErrAuthForbidden, "", "the workflow registry takes publishes and deletes from a human user's key only (this key is a %s user's)", idn.UserType)
	}
	if idn.KeyScope != nil {
		return core.Fail(api.ErrAuthForbidden, "", "a project-scoped api key cannot write the global workflow registry: use an unscoped key")
	}
	return nil
}

// hWorkflowCatalog serves GET /api/v1/workflows: the active public
// workflows (include_deleted=1 adds the tombstones). Any key reads it.
func (s *Server) hWorkflowCatalog(w http.ResponseWriter, r *http.Request, idn *identity) error {
	include := false
	switch v := r.URL.Query().Get("include_deleted"); v {
	case "", "0", "false":
	case "1", "true":
		include = true
	default:
		return core.Fail(api.ErrCoreBadInput, "", "include_deleted=%q: want 1 or true", v)
	}
	cat, err := s.Registry.Catalog(include)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, cat)
}

// hGetWorkflow serves GET /api/v1/workflows/{name}: one workflow (a
// tombstone included) with every version. Any key reads it.
func (s *Server) hGetWorkflow(w http.ResponseWriter, r *http.Request, idn *identity) error {
	wf, err := s.Registry.Workflow(r.PathValue("name"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, wf)
}

// hGetWorkflowVersion serves GET /api/v1/workflows/{name}/versions/{version}:
// one version with its manifest. Any key reads it.
func (s *Server) hGetWorkflowVersion(w http.ResponseWriter, r *http.Request, idn *identity) error {
	n, err := strconv.ParseInt(r.PathValue("version"), 10, 64)
	if err != nil || n <= 0 {
		return core.Fail(api.ErrCoreBadInput, "", "version %q: want a positive integer", r.PathValue("version"))
	}
	v, err := s.Registry.Version(r.PathValue("name"), n)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, v)
}

var archiveHexRe = regexp.MustCompile(`^[0-9a-f]{64}$`)

// hWorkflowArchive serves GET /api/v1/workflow-archives/{hash}: the
// archive bytes of the version whose content hash is sha256:{hash} (a
// tombstone's too — a pinned work item keeps running). Any key reads it;
// the station fetches by a work item's pin with its Cell credential.
func (s *Server) hWorkflowArchive(w http.ResponseWriter, r *http.Request, idn *identity) error {
	hash := r.PathValue("hash")
	if !archiveHexRe.MatchString(hash) {
		return core.Fail(api.ErrCoreBadInput, "", "archive hash %q: want the 64 lowercase hex digits of a content hash", hash)
	}
	archive, err := s.Registry.Archive("sha256:" + hash)
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.Itoa(len(archive)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(archive)
	return nil
}

// hPublishWorkflow serves POST /api/v1/workflows/{name}/versions: base 0
// creates the name, base N adds N+1 (the original publisher only).
func (s *Server) hPublishWorkflow(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if err := registryWriter(idn); err != nil {
		return err
	}
	var req api.WorkflowPublishRequest
	if err := decodeBody(r, &req); err != nil {
		return err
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

// hProjectWorkflows serves GET /api/v1/projects/{id}/workflows: the
// project's installs (project read: member or global admin, api-key
// scope applied; a non-reader gets the concealed CORE-404).
func (s *Server) hProjectWorkflows(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := s.mustRead(idn, projectID, "project %q", r.PathValue("id")); err != nil {
		return err
	}
	list, err := s.Registry.Installs(projectID)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, list)
}

// projectWriteGate is the install routes' gate: a project writer (the
// work-item create gate, OD-WD4) on an active project.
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

// hInstallWorkflow serves PUT /api/v1/projects/{id}/workflows/{name}:
// install, upgrade or move one workflow in the project.
func (s *Server) hInstallWorkflow(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectWriteGate(idn, r.PathValue("id"))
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

// hUninstallWorkflow serves DELETE /api/v1/projects/{id}/workflows/{name}.
func (s *Server) hUninstallWorkflow(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectWriteGate(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	in, err := s.Registry.Uninstall(projectID, r.PathValue("name"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, in)
}

// hRepinWI serves POST /api/v1/work-items/{id}/repin: the explicit
// re-pin of a BLOCKED work item's public lane (`pf resume
// --lane-version`), under the resume-blocked gate (blockedDecision).
func (s *Server) hRepinWI(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireOwnerDecision(); err != nil {
		return err
	}
	if _, _, err := s.blockedDecision(g, "repin", "repin",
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
