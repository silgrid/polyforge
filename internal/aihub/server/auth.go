package server

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

type identity struct {
	UserID   string
	Role     string
	UserType string
	KeyScope *string
}

func (s *Server) authenticate(r *http.Request) (*identity, error) {
	h := r.Header.Get("Authorization")
	token := strings.TrimSpace(strings.TrimPrefix(h, "Bearer "))
	if token == "" {
		return nil, core.Fail(api.ErrAuthUnauthorized, "", "missing api key")
	}
	return s.keyIdentity(token)
}

func (s *Server) keyIdentity(token string) (*identity, error) {
	var id identity
	var scope sql.NullString
	err := s.DB.QueryRow(`SELECT u.id, u.role, u.kind, k.project_id
		FROM api_keys k JOIN users u ON u.id = k.user_id
		LEFT JOIN projects p ON p.id = k.project_id
		WHERE k.key_hash=?1 AND k.revoked_at IS NULL AND (k.project_id IS NULL OR p.deleted_at IS NULL)`, core.Sha256Hex(token)).
		Scan(&id.UserID, &id.Role, &id.UserType, &scope)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, core.Fail(api.ErrAuthUnauthorized, "", "invalid api key")
	}
	if err != nil {
		return nil, err
	}
	if scope.Valid {
		id.KeyScope = &scope.String
	}
	return &id, nil
}

type handler func(w http.ResponseWriter, r *http.Request, idn *identity) error

func (s *Server) auth(next handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		idn, err := s.authenticate(r)
		if err == nil {
			err = next(w, r, idn)
		}
		if err != nil {
			writeErr(w, err)
		}
	}
}

func (s *Server) authAdmin(next handler) http.HandlerFunc {
	return s.auth(func(w http.ResponseWriter, r *http.Request, idn *identity) error {
		if idn.Role != "admin" {
			return core.Fail(api.ErrAuthForbidden, "", "admin role required")
		}
		return next(w, r, idn)
	})
}

func (s *Server) memberRole(projectID, userID string) (string, error) {
	var role string
	err := s.DB.QueryRow(`SELECT role FROM project_members WHERE project_id=?1 AND user_id=?2`,
		projectID, userID).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return role, err
}

func (s *Server) projectIDOf(nameOrID string) (string, error) {
	var id string
	err := s.DB.QueryRow(`SELECT id FROM projects WHERE (name=?1 OR id=?1) AND deleted_at IS NULL`, nameOrID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", core.Fail(api.ErrCoreNotFound, "", "project %q", nameOrID)
	}
	return id, err
}

func (s *Server) projectIDOfAny(nameOrID string) (string, error) {
	var id string
	err := s.DB.QueryRow(`SELECT id FROM projects WHERE name=?1 OR id=?1`, nameOrID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", core.Fail(api.ErrCoreNotFound, "", "project %q", nameOrID)
	}
	return id, err
}

func scopeCheck(idn *identity, projectID string) error {
	if idn.KeyScope != nil && *idn.KeyScope != projectID {
		return core.Fail(api.ErrAuthForbidden, "", "api key is scoped to another project")
	}
	return nil
}

func (s *Server) canRead(idn *identity, projectID string) (bool, error) {
	if err := scopeCheck(idn, projectID); err != nil {
		return false, err
	}
	if idn.Role == "admin" {
		return true, nil
	}
	role, err := s.memberRole(projectID, idn.UserID)
	return role != "", err
}

func (s *Server) canWrite(idn *identity, projectID string) (bool, error) {
	if err := scopeCheck(idn, projectID); err != nil {
		return false, err
	}
	if idn.Role == "admin" {
		return true, nil
	}
	role, err := s.memberRole(projectID, idn.UserID)
	return role == "writer" || role == "maintainer", err
}

func (s *Server) mustWrite(idn *identity, projectID string) error {
	ok, err := s.canWrite(idn, projectID)
	if err == nil && !ok {
		err = core.Fail(api.ErrAuthForbidden, "", "writer role on the project required")
	}
	return err
}

// Call it after the route's own authorization, so a caller without access keeps that route's refusal.
func (s *Server) refuseDeactivated(projectID string) error {
	var name, status string
	if err := s.DB.QueryRow(`SELECT name, status FROM projects WHERE id=?1`, projectID).Scan(&name, &status); err != nil {
		return err
	}
	if status == api.ProjectStatusDeactivated {
		return core.Fail(api.ErrCoreForbidden, "PROJECT_DEACTIVATED",
			"project %s is deactivated: it is read-only until an admin or project maintainer restores it", name)
	}
	return nil
}

func (s *Server) mustRead(idn *identity, projectID, notFound string, args ...any) error {
	ok, err := s.canRead(idn, projectID)
	if err == nil && !ok {
		err = core.Fail(api.ErrCoreNotFound, "", notFound, args...)
	}
	return err
}

type wiGrant struct {
	id         string
	ref        string
	projectID  string
	status     string
	caller     string
	role       string
	admin      bool
	reporter   bool
	scopedAway bool
}

func (s *Server) resolveWIGrant(idn *identity, ref string) (*wiGrant, error) {
	id, err := s.WIs.Resolve(ref)
	var ae *api.Error
	if err != nil {
		if errors.As(err, &ae) && ae.Code == api.ErrCoreNotFound {
			return nil, core.Fail(api.ErrCoreNotFound, "", "work item %s", ref)
		}
		return nil, err
	}
	var projectID, reporter, status string
	if err := s.DB.QueryRow(`SELECT project_id, reporter, status FROM work_items WHERE id=?1`, id).
		Scan(&projectID, &reporter, &status); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, core.Fail(api.ErrCoreNotFound, "", "work item %s", ref)
		}
		return nil, err
	}
	g := &wiGrant{id: id, ref: ref, projectID: projectID, status: status, caller: idn.UserID,
		admin: idn.Role == "admin", reporter: reporter == idn.UserID,
		scopedAway: idn.KeyScope != nil && *idn.KeyScope != projectID}
	if !g.admin {
		if g.role, err = s.memberRole(projectID, idn.UserID); err != nil {
			return nil, err
		}
	}
	return g, nil
}

// Exactly what the route answers for a reference that does not exist.
func (g *wiGrant) hidden() error {
	return core.Fail(api.ErrCoreNotFound, "", "work item %s", g.ref)
}

func (g *wiGrant) requireRead() error {
	if g.scopedAway || (!g.admin && g.role == "") {
		return g.hidden()
	}
	return nil
}

func (g *wiGrant) requireWrite() error {
	if g.scopedAway {
		return g.hidden()
	}
	if g.admin {
		return nil
	}
	switch g.role {
	case "writer", "maintainer":
		return nil
	case "":
		return g.hidden()
	default:
		return core.Fail(api.ErrAuthForbidden, "", "writer role on the project required")
	}
}

func (g *wiGrant) requireOwnerDecision() error {
	if g.scopedAway {
		return g.hidden()
	}
	if g.admin || g.role != "" || g.reporter {
		return nil
	}
	return g.hidden()
}

func (g *wiGrant) ownerDecision() bool {
	return g.admin || g.reporter || g.role == "maintainer"
}

func (s *Server) parkedDecision(g *wiGrant, door, verb, refusal string) (basis, machine string, err error) {
	if g.ownerDecision() {
		return "", "", nil
	}
	if g.status != api.StatusParked {
		return "", "", core.Fail(api.ErrAuthForbidden, "", "%s", refusal)
	}
	machine, operator, err := s.WIs.HolderMachine(g.id)
	if err != nil {
		return "", "", err
	}
	if machine == "" {
		return "", "", core.Fail(api.ErrAuthForbidden, "", "%s", refusal)
	}
	if operator == g.caller && (g.role == "writer" || g.role == "maintainer") {
		return api.BasisHolderOperator, machine, nil
	}
	return "", "", core.Fail(api.ErrAuthForbidden, "",
		"%s requires the work item's reporter, a project maintainer or admin; machine %s holds this parked work item and its current operator may %s it as a project writer",
		door, machine, verb)
}

func (g *wiGrant) forceEndGuard(req *api.ForceEndSessionRequest, floor time.Duration) (core.ForceEndGuard, error) {
	if err := g.requireRead(); err != nil {
		return core.ForceEndGuard{}, err
	}
	fg := core.ForceEndGuard{Offline: req.HolderOffline, OfflineFloor: floor}
	switch {
	case g.admin:
		fg.Basis = api.BasisAdmin
	case g.role == "maintainer":
		fg.Basis = api.BasisMaintainer
	case g.role != "writer":
		return fg, core.Fail(api.ErrAuthForbidden, "", "end-session requires a project writer at least")
	case req.HolderOffline != nil:
		fg.Basis = api.BasisHolderOffline
	default:
		fg.Basis, fg.HolderOperator = api.BasisHolderOperator, g.caller
	}
	return fg, nil
}

// nil = no narrowing, a non-nil empty slice = nothing.
func (s *Server) readableProjects(idn *identity) ([]string, error) {
	if idn.Role == "admin" {
		if idn.KeyScope == nil {
			return nil, nil
		}
		return []string{*idn.KeyScope}, nil
	}
	rows, err := s.DB.Query(`SELECT pm.project_id FROM project_members pm
		JOIN projects p ON p.id=pm.project_id
		WHERE pm.user_id=?1 AND p.deleted_at IS NULL`, idn.UserID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	// never nil from here on: nil would mean "no narrowing"
	projects := []string{}
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err != nil {
			return nil, err
		}
		if idn.KeyScope == nil || p == *idn.KeyScope {
			projects = append(projects, p)
		}
	}
	return projects, rows.Err()
}

func (s *Server) requireProjectMaintainer(idn *identity, projectID, what string) error {
	if err := scopeCheck(idn, projectID); err != nil {
		return err
	}
	if idn.Role == "admin" {
		return nil
	}
	role, err := s.memberRole(projectID, idn.UserID)
	if err != nil || role != "maintainer" {
		return core.Fail(api.ErrAuthForbidden, "", "%s requires admin or project maintainer", what)
	}
	return nil
}
