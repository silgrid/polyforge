// Package server is the AIHub HTTP face. Every error is the typed api.Error
// envelope; auth is the Bearer API key.
package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/git"
	"github.com/silgrid/polyforge/internal/aihub/memory"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

type Server struct {
	DB       *core.DB
	WIs      *core.WIManager
	Sessions *core.SessionManager
	Admin    *core.AdminManager
	Messages *core.MessageManager
	Mems     *memory.Store
	Git      *git.Manager
	DataDir  string

	Leases *core.LeaseManager
	// Repos normalizes a landing repository through the project's declaration
	// and the alias table.
	Repos        *core.RepoIdentities
	Alerts       *core.AlertManager
	Followups    *core.FollowupManager
	RunSummaries *core.RunSummaryManager

	// StaleAfter: a machine whose last heartbeat is older is reported stale.
	// Zero keeps defaultMachinesStaleAfter.
	StaleAfter time.Duration

	// pending is the progress/artifact relay registry, relay its admission
	// budget and replay the anti-replay cache, one bucket per machine id and
	// signed-route lane. None of them persists anything.
	pending *queryRegistry
	relay   *relayBudget
	replay  *machinesign.ReplayCache
	// mail counts the inbox answers a machine got for its letters alone.
	mail *mailWakes
	// live is each machine's last heartbeat live summary, in memory only.
	live *liveTable

	mux *http.ServeMux
}

func New(db *core.DB, dataDir string, gitMgr *git.Manager) *Server {
	s := &Server{
		DB:           db,
		WIs:          core.NewWIManager(db),
		Sessions:     core.NewSessionManager(db),
		Admin:        core.NewAdminManager(db),
		Messages:     core.NewMessageManager(db),
		Mems:         memory.NewStore(db),
		Git:          gitMgr,
		DataDir:      dataDir,
		Leases:       core.NewLeaseManager(db),
		Repos:        core.NewRepoIdentities(db),
		Alerts:       core.NewAlertManager(db),
		Followups:    core.NewFollowupManager(db),
		RunSummaries: core.NewRunSummaryManager(db),
		pending:      newQueryRegistry(),
		relay:        newRelayBudget(relayHolderQuota, relayMemberQuota, relayWindow),
		replay:       machinesign.NewReplayCache(),
		mail:         newMailWakes(inboxMailQuota, machinesign.ReplayTTL),
		live:         newLiveTable(),
	}
	s.WIs.SetLeases(s.Leases)
	s.Messages.DataDir = dataDir
	s.routes()
	return s
}

func (s *Server) routes() {
	m := http.NewServeMux()

	// Reachability: a step agent reaches none of these routes directly. It holds
	// no aihub key and no machine key, the station's /aihub proxy refuses a step
	// or task agent, and the CLI refuses the data and management commands inside
	// a step. What it does reach goes through its station, on the station's
	// credentials: memories, work items (`pf step hub`), attrs, notes, follow-ups
	// and a shared environment's lease. Notes and follow-ups are written for the
	// step's own work item only; an attrs write may name another.
	m.HandleFunc("POST /api/v1/work-items", s.auth(s.hCreateWI))
	m.HandleFunc("GET /api/v1/work-items", s.auth(s.hListWIs))
	m.HandleFunc("GET /api/v1/work-items/summary", s.auth(s.hListWISummaries))
	m.HandleFunc("GET /api/v1/work-items/{id}", s.auth(s.hGetWI))
	m.HandleFunc("PATCH /api/v1/work-items/{id}", s.auth(s.hPatchWI))
	m.HandleFunc("POST /api/v1/work-items/{id}/cancel", s.auth(s.hCancelWI))
	// Only for a work item with no bundle or a parked one: any other execution
	// ticket is wrapped through its session end.
	m.HandleFunc("POST /api/v1/work-items/{id}/wrap", s.auth(s.hWrapWI))
	m.HandleFunc("POST /api/v1/work-items/{id}/claim", s.auth(s.hSessionClaim))
	m.HandleFunc("POST /api/v1/work-items/{id}/session-verify", s.auth(s.hSessionVerify))
	m.HandleFunc("POST /api/v1/work-items/{id}/session-attach", s.auth(s.hSessionAttach))
	m.HandleFunc("POST /api/v1/work-items/{id}/session-end", s.auth(s.hSessionEnd))
	m.HandleFunc("POST /api/v1/work-items/{id}/force-end-session", s.auth(s.hForceEndSession))
	m.HandleFunc("POST /api/v1/work-items/{id}/resume-parked", s.auth(s.hResumeParkedWI))
	m.HandleFunc("POST /api/v1/work-items/{id}/transition", s.auth(s.hTransitionWI))
	m.HandleFunc("POST /api/v1/work-items/{id}/known-red/waive", s.auth(s.hWaiveKnownRed))
	m.HandleFunc("POST /api/v1/work-items/{id}/dependencies", s.auth(s.hAddDep))
	m.HandleFunc("GET /api/v1/work-items/{id}/dependencies", s.auth(s.hDeps))
	m.HandleFunc("DELETE /api/v1/work-items/{id}/dependencies/{blocking}/{kind}", s.auth(s.hDelDep))
	m.HandleFunc("POST /api/v1/work-items/{id}/comments", s.auth(s.hAddWIComment))
	m.HandleFunc("GET /api/v1/projects/{project}/ready-queue", s.auth(s.hReadyQueue))
	m.HandleFunc("POST /api/v1/machines/heartbeat", s.auth(s.hHeartbeat))
	m.HandleFunc("GET /api/v1/fleet/live", s.auth(s.hFleetLive))
	m.HandleFunc("GET /api/v1/machines", s.authAdmin(s.hListMachines))
	m.HandleFunc("POST /api/v1/machines/{id}/rekey", s.authAdmin(s.hRekeyMachine))
	m.HandleFunc("PUT /api/v1/machines/{id}/primary", s.auth(s.hPrimaryMachine))
	// Signed routes: each records its signatures in its own replay lane.
	m.HandleFunc("GET /api/v1/machines/inbox", s.signedMachine(laneInbox, s.hMachineInbox))
	m.HandleFunc("POST /api/v1/queries/{qid}/answer", s.signedMachine(laneAnswer, s.hQueryAnswer))
	m.HandleFunc("POST /api/v1/work-items/{id}/progress-query", s.signedMachine(laneQuery, s.hProgressQuery))
	m.HandleFunc("POST /api/v1/work-items/{id}/artifact-query", s.signedMachine(laneQuery, s.hArtifactQuery))
	// A step's `pf step hub attrs` write arrives here from its daemon, when the
	// step's round hands off done.
	m.HandleFunc("PATCH /api/v1/work-items/{id}/attrs", s.signedMachine(laneAttrs, s.hWriteAttrs))
	m.HandleFunc("PUT /api/v1/work-items/{id}/analysis-facts", s.signedMachine(laneAnalysisFacts, s.hWriteAnalysisFacts))
	m.HandleFunc("POST /api/v1/work-items/{id}/notes", s.signedMachine(laneNotes, s.hAddNote))
	m.HandleFunc("POST /api/v1/work-items/{id}/notes/{nid}/mark", s.signedMachine(laneNotes, s.hMarkNote))
	m.HandleFunc("GET /api/v1/work-items/{id}/notes", s.auth(s.hWorkItemNotes))
	m.HandleFunc("GET /api/v1/notes", s.auth(s.hListNotes))
	m.HandleFunc("GET /api/v1/notes/{nid}", s.auth(s.hGetNote))
	// The first is a workflow step's report, signed by the machine that holds the
	// work item's session while it wraps up.
	m.HandleFunc("POST /api/v1/work-items/{id}/followups", s.signedMachine(laneFollowups, s.hStepAddFollowup))
	m.HandleFunc("GET /api/v1/followups", s.auth(s.hListFollowups))
	m.HandleFunc("POST /api/v1/followups", s.auth(s.hAddFollowup))
	m.HandleFunc("POST /api/v1/followups/{id}/claim", s.auth(s.hClaimFollowup))
	m.HandleFunc("POST /api/v1/followups/{id}/dismiss", s.auth(s.hDismissFollowup))
	m.HandleFunc("PUT /api/v1/work-items/{id}/run-summary", s.signedMachine(laneRunSummary, s.hWriteRunSummary))
	m.HandleFunc("GET /api/v1/run-summaries", s.auth(s.hListRunSummaries))
	// A kind that requires it (landing) needs the machine to hold the ticket's
	// current session; the analysis kind serves an unclaimed ticket.
	m.HandleFunc("POST /api/v1/leases/{kind}/acquire", s.signedMachineScoped(laneLeasePoll, leaseBodyScope, s.hLeaseAcquire))
	m.HandleFunc("POST /api/v1/leases/{kind}/renew", s.signedMachineScoped(laneLeaseManage, leaseBodyScope, s.hLeaseRenew))
	m.HandleFunc("POST /api/v1/leases/{kind}/release", s.signedMachineScoped(laneLeaseManage, leaseBodyScope, s.hLeaseRelease))
	m.HandleFunc("GET /api/v1/leases/requests/{rid}", s.signedMachine(laneLeaseManage, s.hLeaseLookup))
	m.HandleFunc("POST /api/v1/messages", s.auth(s.hSendMessage))
	m.HandleFunc("POST /api/v1/messages/ack", s.auth(s.hAckMessage))
	m.HandleFunc("GET /api/v1/messages/{id}", s.auth(s.hGetMessage))
	m.HandleFunc("GET /api/v1/messages/{id}/images/{image}", s.auth(s.hGetMessageImage))
	m.HandleFunc("DELETE /api/v1/messages/{id}/images/{image}", s.auth(s.hDeleteMessageImage))
	m.HandleFunc("GET /api/v1/conversations", s.auth(s.hListConversations))
	m.HandleFunc("POST /api/v1/conversations", s.auth(s.hCreateGroup))
	m.HandleFunc("GET /api/v1/conversations/{id}", s.auth(s.hGetConversation))
	m.HandleFunc("DELETE /api/v1/conversations/{id}", s.auth(s.hDeleteGroup))
	m.HandleFunc("GET /api/v1/conversations/{id}/messages", s.auth(s.hListMessages))
	m.HandleFunc("POST /api/v1/conversations/{id}/members", s.auth(s.hAddGroupMembers))
	m.HandleFunc("DELETE /api/v1/conversations/{id}/members/{user}", s.auth(s.hRemoveGroupMember))
	m.HandleFunc("POST /api/v1/conversations/{id}/leave", s.auth(s.hLeaveGroup))
	s.agentMailRoutes(m)
	m.HandleFunc("GET /api/v1/alerts", s.auth(s.hListAlerts))
	m.HandleFunc("POST /api/v1/alerts", s.authAdmin(s.hOpenAlert))
	m.HandleFunc("POST /api/v1/alerts/{id}/clear", s.authAdmin(s.hClearAlert))
	m.HandleFunc("GET /api/v1/alerts/settings", s.auth(s.hAlertSettings))
	m.HandleFunc("PUT /api/v1/alerts/settings", s.authAdmin(s.hPutAlertSettings))

	m.HandleFunc("POST /api/v1/memories", s.auth(s.hCreateMemory))
	m.HandleFunc("GET /api/v1/memories/search", s.auth(s.hSearchMemory))
	m.HandleFunc("GET /api/v1/memories/{id}", s.auth(s.hGetMemory))
	m.HandleFunc("POST /api/v1/memories/{id}/redact", s.auth(s.hRedactMemory))

	m.HandleFunc("GET /api/v1/me", s.auth(s.hMe))
	m.HandleFunc("GET /api/v1/users/search", s.auth(s.hSearchUsers))
	m.HandleFunc("POST /api/v1/users", s.authAdmin(s.hCreateUser))
	m.HandleFunc("GET /api/v1/users", s.authAdmin(s.hListUsers))
	m.HandleFunc("GET /api/v1/users/{id}", s.authAdmin(s.hGetUser))
	m.HandleFunc("PATCH /api/v1/users/{id}", s.authAdmin(s.hPatchUser))
	m.HandleFunc("POST /api/v1/api-keys", s.authAdmin(s.hCreateAPIKey))
	m.HandleFunc("GET /api/v1/api-keys", s.authAdmin(s.hListAPIKeys))
	m.HandleFunc("DELETE /api/v1/api-keys/{id}", s.authAdmin(s.hRevokeAPIKey))
	m.HandleFunc("POST /api/v1/projects", s.auth(s.hCreateProject))
	m.HandleFunc("GET /api/v1/projects", s.auth(s.hListProjects))
	m.HandleFunc("GET /api/v1/projects/{id}", s.auth(s.hGetProject))
	m.HandleFunc("PATCH /api/v1/projects/{id}", s.auth(s.hPatchProject))
	m.HandleFunc("PUT /api/v1/projects/{id}/settings", s.auth(s.hPutProjectSettings))
	// These two require a maintainer or admin in the handler.
	m.HandleFunc("POST /api/v1/projects/{id}/deactivate", s.auth(s.hDeactivateProject))
	m.HandleFunc("POST /api/v1/projects/{id}/restore", s.auth(s.hRestoreProject))
	s.registryRoutes(m)
	m.HandleFunc("GET /api/v1/projects/{id}/members", s.auth(s.hProjectMemberContacts))
	// authAdmin, plus the key's project scope inside the handler.
	m.HandleFunc("DELETE /api/v1/projects/{id}", s.authAdmin(s.hDeleteProject))
	m.HandleFunc("POST /api/v1/admin/backup", s.authAdmin(s.hBackup))

	// Own auth: a session-scoped Basic credential.
	m.Handle("/git/", http.HandlerFunc(s.Git.HandleGit))

	s.mux = m
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// The git mount streams its own protocol as it is.
	if strings.HasPrefix(r.URL.Path, "/api/v1/") {
		serveCompressed(w, r, s.mux)
		return
	}
	s.mux.ServeHTTP(w, r)
}

// Errors and JSON

func writeErr(w http.ResponseWriter, err error) {
	switch e := err.(type) {
	case *api.Error:
		writeJSON(w, e.HTTPStatus(), e)
	case *memory.APIError:
		ae := &api.Error{Code: e.Code, Detail: e.Detail, Extra: reasonExtra(e.Reason)}
		writeJSON(w, ae.HTTPStatus(), ae)
	default:
		writeJSON(w, http.StatusInternalServerError, &api.Error{Code: api.ErrCoreInternal, Detail: err.Error()})
	}
}

func reasonExtra(reason string) json.RawMessage {
	if reason == "" {
		return nil
	}
	raw, _ := json.Marshal(map[string]string{"reason": reason})
	return raw
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	_ = enc.Encode(v)
}

func decodeBody(r *http.Request, v any) error {
	dec := json.NewDecoder(io.LimitReader(r.Body, 16<<20))
	if err := dec.Decode(v); err != nil {
		return core.Fail(api.ErrCoreBadInput, "", "invalid JSON body: %v", err)
	}
	return nil
}

// Authentication and authorization

type identity struct {
	UserID   string
	Role     string // admin|writer
	UserType string // human|machine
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

// keyIdentity finds the key by its hash: only the hash is stored.
func (s *Server) keyIdentity(token string) (*identity, error) {
	var id identity
	var scope sql.NullString
	err := s.DB.QueryRow(`SELECT u.id, u.role, u.kind, k.project_id
		FROM api_keys k JOIN users u ON u.id = k.user_id
		WHERE k.key_hash=?1 AND k.revoked_at IS NULL`, core.Sha256Hex(token)).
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

// handler writes its answer and returns nil, or writes nothing and returns the
// error its wrapper renders.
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

func reply(w http.ResponseWriter, status int, v any) error {
	writeJSON(w, status, v)
	return nil
}

// memberRole answers "" for a caller who is not a member.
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

// canRead: membership or global admin.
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

// canWrite: a writer or maintainer, or global admin.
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

// refuseDeactivated is the read-only refusal of a deactivated project: every write
// that does work on it answers CORE-403 PROJECT_DEACTIVATED while the reads keep
// answering. Call it after the route's own authorization, so a caller without
// access keeps that route's refusal (the concealed 404, the membership 403).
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

// mustRead hides the object behind the caller-supplied not-found detail on denial.
func (s *Server) mustRead(idn *identity, projectID, notFound string, args ...any) error {
	ok, err := s.canRead(idn, projectID)
	if err == nil && !ok {
		err = core.Fail(api.ErrCoreNotFound, "", notFound, args...)
	}
	return err
}

// wiGrant is the resolved authorization of one work-item request. For a caller
// without access its gates answer the missing-work-item CORE-404 before any body
// decoding or state change, so the refusal is indistinguishable from a missing
// reference. A member whose role is too low gets the route's AUTH-403.
type wiGrant struct {
	id         string
	ref        string // the reference the caller sent (echoed in refusals)
	projectID  string
	status     string // when the grant was resolved
	bundle     string // when the grant was resolved ("" = none)
	caller     string // the caller's user id
	role       string // project role ("" = not a member)
	admin      bool
	reporter   bool
	scopedAway bool
}

// resolveWIGrant answers a missing reference with the same CORE-404, byte for byte,
// as a concealed one.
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
	var bundle sql.NullString
	if err := s.DB.QueryRow(`SELECT project_id, reporter, status, bundle_name FROM work_items WHERE id=?1`, id).
		Scan(&projectID, &reporter, &status, &bundle); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, core.Fail(api.ErrCoreNotFound, "", "work item %s", ref)
		}
		return nil, err
	}
	g := &wiGrant{id: id, ref: ref, projectID: projectID, status: status, bundle: bundle.String, caller: idn.UserID,
		admin: idn.Role == "admin", reporter: reporter == idn.UserID,
		scopedAway: idn.KeyScope != nil && *idn.KeyScope != projectID}
	if !g.admin {
		if g.role, err = s.memberRole(projectID, idn.UserID); err != nil {
			return nil, err
		}
	}
	return g, nil
}

// hidden is exactly what the route answers for a reference that does not exist.
func (g *wiGrant) hidden() error {
	return core.Fail(api.ErrCoreNotFound, "", "work item %s", g.ref)
}

// requireRead conceals the work item from a non-member and from a key scoped to
// another project.
func (g *wiGrant) requireRead() error {
	if g.scopedAway || (!g.admin && g.role == "") {
		return g.hidden()
	}
	return nil
}

// requireWrite conceals the work item from a non-member; a member whose role is too
// low gets AUTH-403.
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

// requireOwnerDecision conceals the work item from a caller with no relationship to
// it. A reporter keeps the cancel, wrap and resume-parked right even after losing
// project membership.
func (g *wiGrant) requireOwnerDecision() error {
	if g.scopedAway {
		return g.hidden()
	}
	if g.admin || g.role != "" || g.reporter {
		return nil
	}
	return g.hidden()
}

// ownerDecision is the verdict on the human decision doors (cancel, wrap,
// resume-parked) after concealment.
func (g *wiGrant) ownerDecision() bool {
	return g.admin || g.reporter || g.role == "maintainer"
}

// parkedDecision is the verdict of cancel and resume-parked: ownerDecision, or, on
// a parked work item only, the current operator of the machine that last held it
// (no liveness test) while that operator is a project writer or maintainer. basis
// and machine are set only when holding the machine is the caller's sole basis, for
// the event's audit. A refused member of a parked work item is told the holding
// machine's id, never its operator's user id.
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

// forceEndGuard answers the basis the caller rests on: admin or project maintainer
// outright; a project writer only as the holding machine's current operator, or with
// holder_offline evidence, both judged in the force-end's transaction. Evidence a
// caller sends is checked whatever its basis.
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

// requireMaintainer does not admit a reporter; what names the action in the refusal.
func (g *wiGrant) requireMaintainer(what string) error {
	if err := g.requireRead(); err != nil {
		return err
	}
	if g.admin || g.role == "maintainer" {
		return nil
	}
	return core.Fail(api.ErrAuthForbidden, "", "%s requires admin or project maintainer", what)
}

// Work items

func (s *Server) hCreateWI(w http.ResponseWriter, r *http.Request, idn *identity) error {
	// The source is the station's stamp: trusted only on a create the station's
	// machine key signed (checked before the body is read, as the signature covers
	// it), else human whatever the body said.
	signed := r.Header.Get(machinesign.HeaderMachineID) != ""
	if signed {
		if _, err := s.verifyMachine(r, idn, laneCreate, nil); err != nil {
			return err
		}
	}
	var body struct {
		core.CreateRequest
		// A removed field, refused by name and never silently dropped (absent,
		// null and [] mean "no bases").
		RepoInventoryBase json.RawMessage `json:"repo_inventory_base"`
	}
	if err := decodeBody(r, &body); err != nil {
		return err
	}
	if b := strings.TrimSpace(string(body.RepoInventoryBase)); b != "" && b != "null" && b != "[]" {
		return core.Fail(api.ErrCoreBadInput, "INVENTORY_BASE_UNSUPPORTED",
			"repo_inventory_base is not supported; omit it (the work machine clones each repo's default branch)")
	}
	req := body.CreateRequest
	if err := releaseCreateDoor(req.BundleName); err != nil {
		return err
	}
	req.Reporter = idn.UserID
	if !signed {
		req.Source = api.SourceHuman
	}
	projectID, err := s.projectIDOf(req.Project)
	if err != nil {
		return err
	}
	if err := s.mustWrite(idn, projectID); err != nil {
		return err
	}
	if err := s.refuseDeactivated(projectID); err != nil {
		return err
	}
	for _, ref := range req.After {
		if _, err := s.visibleWI(idn, ref); err != nil {
			return err
		}
	}
	for _, rel := range req.Relations {
		if _, err := s.visibleWI(idn, rel.From); err != nil {
			return err
		}
	}
	wi, created, err := s.WIs.CreateIdempotent(req)
	if err != nil {
		return err
	}
	if req.IdempotencyKey != "" {
		// tells the caller this AIHub kept the key: an older one ignores it and
		// files every time
		if !created {
			w.Header().Set(api.HeaderIdempotency, api.IdempotencyReplayed)
			return reply(w, http.StatusOK, wi)
		}
		w.Header().Set(api.HeaderIdempotency, api.IdempotencyCreated)
	}
	return reply(w, http.StatusCreated, wi)
}

// visibleWI answers a work item in a project the caller cannot read exactly like an
// unknown one, so dependency writes are no existence oracle across projects.
func (s *Server) visibleWI(idn *identity, ref string) (string, error) {
	notFound := core.Fail(api.ErrCoreNotFound, "", "work item %s", ref)
	id, err := s.WIs.Resolve(ref)
	var ae *api.Error
	if err != nil {
		if errors.As(err, &ae) && ae.Code == api.ErrCoreNotFound {
			return "", notFound
		}
		return "", err
	}
	var projectID string
	if err := s.DB.QueryRow(`SELECT project_id FROM work_items WHERE id=?1`, id).Scan(&projectID); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", notFound
		}
		return "", err
	}
	ok, err := s.canRead(idn, projectID)
	if err != nil && !errors.As(err, &ae) {
		return "", err // a store failure stays a 5xx
	}
	if err != nil || !ok {
		return "", notFound
	}
	return id, nil
}

// replyWI answers the work item with its public session block, never the session
// hash or the secret.
func (s *Server) replyWI(w http.ResponseWriter, id string) error {
	wi, err := s.WIs.Get(id, core.GetOptions{})
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, wi)
}

// hListWIs: next_cursor is always present, so a client knows this AIHub pages, and
// "" on the last page. mine echoes the ?mine= applied: a client that asked and
// finds none is talking to an AIHub that ignored it, and refuses.
func (s *Server) hListWIs(w http.ResponseWriter, r *http.Request, idn *identity) error {
	items, next, err := s.listWIs(r, idn)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, struct {
		Items      []core.WIView `json:"items"`
		Total      int           `json:"total"`
		NextCursor string        `json:"next_cursor"`
		Mine       string        `json:"mine,omitempty"`
	}{Items: items, Total: len(items), NextCursor: next, Mine: r.URL.Query().Get("mine")})
}

// hListWISummaries answers hListWIs's page with the bodies cut out.
func (s *Server) hListWISummaries(w http.ResponseWriter, r *http.Request, idn *identity) error {
	items, next, err := s.listWIs(r, idn)
	if err != nil {
		return err
	}
	ids := make([]string, len(items))
	for i := range items {
		ids[i] = items[i].ID
	}
	children, err := s.WIs.ChildCounts(ids)
	if err != nil {
		return err
	}
	rows := make([]api.WorkItemSummary, len(items))
	for i := range items {
		rows[i] = core.SummaryOf(items[i], children[items[i].ID])
	}
	return reply(w, http.StatusOK, struct {
		Items      []api.WorkItemSummary `json:"items"`
		Total      int                   `json:"total"`
		NextCursor string                `json:"next_cursor"`
		Mine       string                `json:"mine,omitempty"`
	}{Items: rows, Total: len(rows), NextCursor: next, Mine: r.URL.Query().Get("mine")})
}

func (s *Server) listWIs(r *http.Request, idn *identity) ([]core.WIView, string, error) {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit")) // 0/absent = the core's default; clamped there
	// Narrowed inside the list SQL, so the page is filtered before the limit and
	// no row costs a membership lookup.
	readable, err := s.readableProjects(idn)
	if err != nil {
		return nil, "", err
	}
	// attr=<path>:<value>, repeatable: the attr at path is that string.
	attrs, err := core.ParseAttrFilters(q["attr"])
	if err != nil {
		return nil, "", err
	}
	items, next, err := s.WIs.List(core.ListFilters{
		Project:          q.Get("project"),
		Parent:           q.Get("parent"),
		Status:           q.Get("status"),
		Source:           q.Get("source"),
		Assignee:         q.Get("assignee"),
		Priority:         q.Get("priority"),
		Milestone:        q.Get("milestone"),
		Bundle:           q.Get("bundle"),
		Attrs:            attrs,
		Limit:            limit,
		After:            q.Get("after"),
		ReadableProjects: readable,
		Mine:             q.Get("mine"),
		Me:               idn.UserID,
	})
	if err != nil {
		return nil, "", err
	}
	s.decorateLeaseProjections(items)
	return items, next, nil
}

func (s *Server) hGetWI(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireRead(); err != nil {
		return err
	}
	opts := core.GetOptions{}
	for _, inc := range strings.Split(r.URL.Query().Get("include"), ",") {
		switch strings.TrimSpace(inc) {
		case "events":
			opts.IncludeEvents = true
		case "":
		default:
			return core.Fail(api.ErrCoreBadInput, "", "unknown include value %q", inc)
		}
	}
	wi, err := s.WIs.Get(g.id, opts)
	if err != nil {
		return err
	}
	one := []core.WIView{*wi}
	s.decorateLeaseProjections(one)
	wi.LeaseProjection = one[0].LeaseProjection
	return reply(w, http.StatusOK, wi)
}

func (s *Server) hPatchWI(w http.ResponseWriter, r *http.Request, idn *identity) error {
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
	var fields map[string]json.RawMessage
	if err := decodeBody(r, &fields); err != nil {
		return err
	}
	approve, err := releasePatchDoor(g, fields)
	if err != nil {
		return err
	}
	basis := ""
	if raw, moves := fields["transition"]; moves || approve {
		var move struct {
			Approve bool `json:"approve"`
		}
		if moves {
			_ = json.Unmarshal(raw, &move) // a malformed move is the core's CORE-400
		}
		if basis, err = g.transitionGate(g.status, approve || move.Approve); err != nil {
			return err
		}
	}
	wi, err := s.WIs.PatchJudged(g.id, fields, idn.UserID, basis)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, wi)
}

func (s *Server) hCancelWI(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireOwnerDecision(); err != nil {
		return err
	}
	basis, machine, err := s.parkedDecision(g, "cancel", "cancel", "cancel requires reporter, maintainer or admin")
	if err != nil {
		return err
	}
	if err := s.refuseDeactivated(g.projectID); err != nil {
		return err
	}
	// Optional body: the reason and the owner message it rests on ride the event.
	var req api.CancelRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		return core.Fail(api.ErrCoreBadInput, "", "invalid JSON body: %v", err)
	}
	req.Basis, req.MachineID = basis, machine
	wi, err := s.WIs.Cancel(g.id, idn.UserID, req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, wi)
}

// hWrapWI refuses an unknown field, so a client asking for the removed failed
// verdict never closes the work item done.
func (s *Server) hWrapWI(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireOwnerDecision(); err != nil {
		return err
	}
	if !g.ownerDecision() {
		return core.Fail(api.ErrAuthForbidden, "", "wrap requires reporter, maintainer or admin")
	}
	if err := s.refuseDeactivated(g.projectID); err != nil {
		return err
	}
	var req api.WrapRequest
	dec := json.NewDecoder(io.LimitReader(r.Body, 1<<16))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil && !errors.Is(err, io.EOF) {
		return core.Fail(api.ErrCoreBadInput, "", "invalid JSON body: %v", err)
	}
	wi, err := s.WIs.Wrap(g.id, idn.UserID, req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, wi)
}

// Session endpoints

// sessionClaimEnvelope is api.SessionClaimResponse with the work item as its audit
// view, which carries the public session block.
type sessionClaimEnvelope struct {
	Claim    api.SessionClaim `json:"claim"`
	WorkItem core.WIView      `json:"work_item"`
}

// ensureBare runs before the session transaction: a claim or attach that commits
// always finds its chain, and a failure here refuses the call with nothing committed.
func (s *Server) ensureBare(id string) error {
	if err := s.Git.EnsureBare(id); err != nil {
		return core.Fail(api.ErrCoreInternal, "", "create bare repo: %v", err)
	}
	return nil
}

func (s *Server) sessionClaimResponse(w http.ResponseWriter, id string, claim *api.SessionClaim, err error) error {
	if err != nil {
		return err
	}
	wi, err := s.WIs.Get(id, core.GetOptions{})
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, sessionClaimEnvelope{Claim: *claim, WorkItem: *wi})
}

func (s *Server) hSessionClaim(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireWrite(); err != nil {
		return err
	}
	// Before the claim gate, so a refused claim creates no bare repo.
	if err := s.refuseDeactivated(g.projectID); err != nil {
		return err
	}
	var req api.SessionClaimRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	req.WorkItemID = g.id
	// the gate first: a refused claim never creates the bare repo
	if err := s.Sessions.ClaimGate(g.id, req.SessionID, req.MachineID); err != nil {
		return err
	}
	if err := s.ensureBare(g.id); err != nil {
		return err
	}
	claim, err := s.Sessions.Claim(g.id, req, idn.UserID)
	return s.sessionClaimResponse(w, g.id, claim, err)
}

// hSessionVerify only compares: the hub stores the hash, and the secret is never
// echoed. Read access is required, so the answer is no existence oracle and a leaked
// secret changes nothing.
func (s *Server) hSessionVerify(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireRead(); err != nil {
		return err
	}
	var req api.SessionVerifyRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	resp, err := s.Sessions.Verify(g.id, req.SessionID)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, resp)
}

// hSessionAttach resumes a paused work item under the same session.
func (s *Server) hSessionAttach(w http.ResponseWriter, r *http.Request, idn *identity) error {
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
	var req api.SessionAttachRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	req.WorkItemID = g.id
	if err := s.Sessions.AttachGate(g.id, req.SessionID); err != nil {
		return err
	}
	if err := s.ensureBare(g.id); err != nil {
		return err
	}
	claim, err := s.Sessions.Attach(g.id, req, idn.UserID)
	return s.sessionClaimResponse(w, g.id, claim, err)
}

// hForceEndSession clears a held session and fences its secret: a person's recovery
// decision, a host ending its own stuck session, or a host returning a silent
// holder's work item.
func (s *Server) hForceEndSession(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireRead(); err != nil {
		return err
	}
	if err := s.refuseDeactivated(g.projectID); err != nil {
		return err
	}
	var req api.ForceEndSessionRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	fg, err := g.forceEndGuard(&req, s.machinesStaleAfter())
	if err != nil {
		return err
	}
	if err := s.Sessions.ForceEndGuarded(g.id, req.Reason, idn.UserID, fg); err != nil {
		return err
	}
	return s.replyWI(w, g.id)
}

// hSessionEnd serves the session-fenced verdicts; "paused" keeps the session. Write
// access is required: a leaked session secret does not lift the membership gate.
// Reachability: only the daemon's close.
func (s *Server) hSessionEnd(w http.ResponseWriter, r *http.Request, idn *identity) error {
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
	var req api.SessionEndRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	if err := s.Sessions.End(g.id, req, idn.UserID); err != nil {
		return err
	}
	return s.replyWI(w, g.id)
}

func (s *Server) hWriteAttrs(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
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
	var req api.AttrsWriteRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	wi, err := s.WIs.WriteAttr(g.id, req, idn.UserID, m.MachineID)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, wi)
}

// hResumeParkedWI is gated by parkedDecision, as a parked cancel is;
// accept_lost_work clears the parked seal under the same gate.
func (s *Server) hResumeParkedWI(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireOwnerDecision(); err != nil {
		return err
	}
	basis, machine, err := s.parkedDecision(g, "resume-parked", "resume",
		"resume-parked requires the work item's reporter, a project maintainer or admin")
	if err != nil {
		return err
	}
	if err := s.refuseDeactivated(g.projectID); err != nil {
		return err
	}
	var req api.ResumeParkedRequest
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	if approve, err := releaseMoveDoor(g, api.StatusParked, req.To); err != nil {
		return err
	} else if approve {
		if _, err := g.transitionGate(g.status, true); err != nil {
			return err
		}
	}
	req.Basis, req.MachineID = basis, machine
	wi, err := s.WIs.ResumeParked(g.id, idn.UserID, req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, wi)
}

func (s *Server) hTransitionWI(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	// Judged on the row's current status (the compare-and-set on from refuses a
	// stale one inside the write), and before the body is read, so a caller with
	// no access learns nothing from a malformed one.
	basis, err := g.transitionGate(g.status, false)
	if err != nil {
		return err
	}
	if err := s.refuseDeactivated(g.projectID); err != nil {
		return err
	}
	var req api.TransitionRequest
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	releaseConfirm, err := releaseMoveDoor(g, req.From, req.To)
	if err != nil {
		return err
	}
	if req.Approve || releaseConfirm {
		if basis, err = g.transitionGate(g.status, true); err != nil {
			return err
		}
	}
	req.Basis = basis
	wi, err := s.WIs.Transition(g.id, idn.UserID, req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, wi)
}

// Dependencies

func (s *Server) hAddDep(w http.ResponseWriter, r *http.Request, idn *identity) error {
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
	blocked := g.id
	var req struct {
		BlockingWIID string `json:"blocking_wi_id"`
		Kind         string `json:"kind,omitempty"`
	}
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	blocking, err := s.visibleWI(idn, req.BlockingWIID)
	if err != nil {
		return err
	}
	if err := s.WIs.AddDependency(blocking, blocked, req.Kind); err != nil {
		return err
	}
	return s.replyDeps(w, http.StatusCreated, blocked)
}

func (s *Server) hDeps(w http.ResponseWriter, r *http.Request, idn *identity) error {
	g, err := s.resolveWIGrant(idn, r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := g.requireRead(); err != nil {
		return err
	}
	return s.replyDeps(w, http.StatusOK, g.id)
}

// replyDeps answers a query failure as a 5xx, never as a false "no edges".
func (s *Server) replyDeps(w http.ResponseWriter, status int, wiID string) error {
	deps, err := s.WIs.Dependencies(wiID)
	if err != nil {
		return err
	}
	return reply(w, status, deps)
}

func (s *Server) hDelDep(w http.ResponseWriter, r *http.Request, idn *identity) error {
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
	blocked := g.id
	blocking, err := s.visibleWI(idn, r.PathValue("blocking"))
	if err != nil {
		return err
	}
	if err := s.WIs.RemoveDependency(blocking, blocked, r.PathValue("kind")); err != nil {
		return err
	}
	return s.replyDeps(w, http.StatusOK, blocked)
}

// Ready queue

// hReadyQueue answers the three segments, or with ?view=items the executable one
// alone, slimmed; &machine=<id> judges each held_by as that machine would claim.
func (s *Server) hReadyQueue(w http.ResponseWriter, r *http.Request, idn *identity) error {
	project := r.PathValue("project")
	projectID, err := s.projectIDOf(project)
	if err != nil {
		return err
	}
	if err := s.mustRead(idn, projectID, "project %q", project); err != nil {
		return err
	}
	machine, forMachine := r.URL.Query()["machine"]
	switch view := r.URL.Query().Get("view"); view {
	case "":
		if forMachine {
			return core.Fail(api.ErrCoreBadInput, "", "machine is read only with view=%s", core.ReadyQueueViewItems)
		}
	case core.ReadyQueueViewItems:
		// The auto-pull's poll.
		q, err := s.WIs.ReadyQueueItems(project)
		if forMachine {
			q, err = s.WIs.ReadyQueueItemsFor(project, machine[0])
		}
		if err != nil {
			return err
		}
		s.decorateLeaseProjections(q.Items)
		return reply(w, http.StatusOK, core.SlimReadyItems(q))
	default:
		return core.Fail(api.ErrCoreBadInput, "", "view must be %s or absent (got %q)", core.ReadyQueueViewItems, view)
	}
	q, err := s.WIs.ReadyQueue(project)
	if err != nil {
		return err
	}
	s.decorateLeaseProjections(q.Items)
	s.decorateLeaseProjections(q.Running)
	s.decorateLeaseProjections(q.Paused)
	return reply(w, http.StatusOK, q)
}

// Machines

// defaultMachinesStaleAfter is five missed heartbeats (60s each).
const defaultMachinesStaleAfter = 5 * time.Minute

// authorizeMachineRegistration gates the heartbeat's two registration acts: a
// machine_id with no row, and the claim of a row without an operator. A member of
// any project, whatever the role, or a global admin may. A refresh is not gated by
// membership.
func (s *Server) authorizeMachineRegistration(idn *identity) error {
	if idn.Role == "admin" {
		return nil
	}
	var member int
	if err := s.DB.QueryRow(`SELECT 1 FROM project_members WHERE user_id=?1 LIMIT 1`,
		idn.UserID).Scan(&member); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if member == 1 {
		return nil
	}
	return core.Fail(api.ErrAuthForbidden, "", "machine registration requires a project membership or a global admin")
}

// hHeartbeat reads the body once: the bytes the signature covers are the bytes sent.
// The caller must be the machine's operator, and an unsigned beat is refused.
func (s *Server) hHeartbeat(w http.ResponseWriter, r *http.Request, idn *identity) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, 16<<20))
	if err != nil {
		return core.Fail(api.ErrCoreBadInput, "", "unreadable request body")
	}
	var req core.MachineHeartbeat
	if err := json.Unmarshal(body, &req); err != nil {
		return core.Fail(api.ErrCoreBadInput, "", "invalid JSON body: %v", err)
	}
	// Refuse anyone but the operator here, before a signature they may not hold is
	// checked, so a machine_id collision is AUTH-403 whatever the beat looks like.
	// The message names no one.
	if err := s.Admin.HeartbeatCallerCheck(req.MachineID, idn.UserID); err != nil {
		return err
	}
	proof, err := s.heartbeatProof(r, body, req, idn)
	if err != nil {
		return err
	}
	// A live summary the table cannot keep refuses the whole beat before
	// anything is written.
	var liveAsOf time.Time
	if req.Live != nil {
		if liveAsOf, err = checkLive(req.Live); err != nil {
			return err
		}
	}
	// Evaluated here, by value: inside the core's heartbeat transaction the store's
	// single connection is held, so the membership query could never run.
	gate := s.authorizeMachineRegistration(idn)
	res, err := s.Admin.HeartbeatAuthorized(req, proof, gate)
	if err != nil {
		return err
	}
	// Only once the beat committed, and outside the store transaction.
	if req.Live != nil {
		s.live.put(req.MachineID, res.OperatorID, liveAsOf, *req.Live, s.machinesStaleAfter())
	}
	res.TelemetryVersion = api.TelemetryVersion
	return reply(w, http.StatusOK, res)
}

// hRekeyMachine keeps no key history: the old key simply stops verifying.
func (s *Server) hRekeyMachine(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.RekeyRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	if err := s.Admin.Rekey(r.PathValue("id"), req.PublicKey); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

// hPrimaryMachine names the caller's primary machine, one they operate, and answers
// their identity.
func (s *Server) hPrimaryMachine(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if err := s.Admin.SetPrimaryMachine(idn.UserID, r.PathValue("id")); err != nil {
		return err
	}
	return s.hMe(w, r, idn)
}

func (s *Server) machinesStaleAfter() time.Duration {
	if s.StaleAfter <= 0 {
		return defaultMachinesStaleAfter
	}
	return s.StaleAfter
}

// An unparseable heartbeat carries neither an age nor a stale mark.
func machineHeartbeat(lastHeartbeatAt string, now time.Time, staleAfter time.Duration) (age int64, stale, ok bool) {
	hb, err := time.Parse(time.RFC3339, lastHeartbeatAt)
	if err != nil {
		return 0, false, false
	}
	age = int64(now.Sub(hb).Seconds())
	if age < 0 {
		age = 0
	}
	return age, time.Duration(age)*time.Second > staleAfter, true
}

func (s *Server) hListMachines(w http.ResponseWriter, r *http.Request, idn *identity) error {
	rows, err := s.Admin.Machines()
	if err != nil {
		return err
	}
	staleAfter := s.machinesStaleAfter()
	now := time.Now()
	out := make([]api.MachineStatus, 0, len(rows))
	for _, m := range rows {
		st := api.MachineStatus{
			ID:              m.ID,
			RuntimeVersion:  m.RuntimeVersion,
			Mode:            m.Mode,
			LiveWIIDs:       m.LiveWIIDs,
			LastHeartbeatAt: m.LastHeartbeatAt,
			PublicKey:       m.PublicKey,
			Launcher:        m.Launcher,
			Role:            m.Role,
			OperatorID:      m.OperatorID,
		}
		if age, stale, ok := machineHeartbeat(m.LastHeartbeatAt, now, staleAfter); ok {
			st.HeartbeatAgeSeconds = &age
			st.Stale = stale
		}
		out = append(out, st)
	}
	return reply(w, http.StatusOK, api.MachinesList{
		Count:             len(out),
		Machines:          out,
		StaleAfterSeconds: int64(staleAfter.Seconds()),
	})
}

// Readable-project set

// readableProjects answers the project ids the caller may read, in one query that
// the multi-object reads narrow their SQL with. nil = no narrowing (a global admin
// with an unscoped key); a non-nil empty slice = nothing readable.
func (s *Server) readableProjects(idn *identity) ([]string, error) {
	if idn.Role == "admin" {
		if idn.KeyScope == nil {
			return nil, nil
		}
		// The admin's membership is irrelevant, but a scoped key never reads
		// past its scope.
		return []string{*idn.KeyScope}, nil
	}
	rows, err := s.DB.Query(`SELECT project_id FROM project_members WHERE user_id=?1`, idn.UserID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	// Never nil from here on: nil would mean "no narrowing".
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

// Memory

// memVisible judges the visibility tier alone; project membership is enforced by
// the readable-project set of a search, or by memAllowed for a single read.
func (s *Server) memVisible(idn *identity) func(*memory.Entry) bool {
	return func(e *memory.Entry) bool {
		switch e.Visibility {
		case "admin":
			return idn.Role == "admin"
		case "private":
			return e.OwnerUserID == idn.UserID || idn.Role == "admin"
		default: // project | team | public: any project reader
			return true
		}
	}
}

// memAllowed is memVisible plus the project gate, for reading one memory by id.
func (s *Server) memAllowed(idn *identity) func(*memory.Entry) bool {
	visible := s.memVisible(idn)
	return func(e *memory.Entry) bool {
		if e.Visibility != "admin" && e.Visibility != "private" {
			if idn.Role == "admin" {
				return true
			}
			ok, err := s.canRead(idn, e.ProjectID)
			return err == nil && ok
		}
		return visible(e)
	}
}

// memReadAllowed answers a denied read as MEM-404 with the memory's own id, the
// same as a missing memory and memRead's visibility 404: existence must not leak.
// Only writes answer 403 (memWriteAllowed); real storage errors still propagate.
func (s *Server) memReadAllowed(idn *identity, projectID, memID string) error {
	if idn.Role == "admin" {
		return nil
	}
	if err := scopeCheck(idn, projectID); err != nil {
		return core.Fail(api.ErrMemNotFound, "", "memory %q", memID)
	}
	role, err := s.memberRole(projectID, idn.UserID)
	if err != nil {
		return err
	}
	if role == "" {
		return core.Fail(api.ErrMemNotFound, "", "memory %q", memID)
	}
	return nil
}

func (s *Server) hCreateMemory(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req memory.CreateRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	projectID, err := s.projectIDOf(req.Project)
	if err != nil {
		return err
	}
	if err := s.memWriteAllowed(idn, projectID); err != nil {
		return err
	}
	if err := s.refuseDeactivated(projectID); err != nil {
		return err
	}
	// The attributing work item may be an id or a slug and is stored as the id. An
	// unreadable one (a non-member, or a key scoped to another project) answers
	// like an unknown one, so the field is no existence oracle. One of another
	// project is bad input, checked after the read gate for the same reason.
	if req.WorkItemID != nil && *req.WorkItemID == "" {
		req.WorkItemID = nil
	}
	if req.WorkItemID != nil {
		g, err := s.resolveWIGrant(idn, *req.WorkItemID)
		if err != nil {
			return err
		}
		if err := g.requireRead(); err != nil {
			return err
		}
		if g.projectID != projectID {
			return core.Fail(api.ErrCoreBadInput, "",
				"work item %s belongs to another project than %s", *req.WorkItemID, req.Project)
		}
		req.WorkItemID = &g.id
	}
	e, err := s.Mems.Create(req, idn.UserID)
	if err != nil {
		return err
	}
	return reply(w, http.StatusCreated, e)
}

func (s *Server) memWriteAllowed(idn *identity, projectID string) error {
	if err := scopeCheck(idn, projectID); err != nil {
		return err
	}
	if idn.Role == "admin" {
		return nil
	}
	role, err := s.memberRole(projectID, idn.UserID)
	if err != nil {
		return err
	}
	if role != "writer" && role != "maintainer" {
		return core.Fail(api.ErrMemForbidden, "", "writer role on the project required")
	}
	return nil
}

func (s *Server) hGetMemory(w http.ResponseWriter, r *http.Request, idn *identity) error {
	e, content, err := s.memRead(r.PathValue("id"), idn)
	if err != nil {
		return err
	}
	if r.URL.Query().Get("format") == "content" {
		w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(memory.Body(content)))
		return nil
	}
	return reply(w, http.StatusOK, e)
}

func (s *Server) memRead(idOrSlug string, idn *identity) (*memory.Entry, []byte, error) {
	memID := idOrSlug
	if !strings.HasPrefix(memID, "mem_") {
		// Memories are addressed by id only.
		return nil, nil, core.Fail(api.ErrMemNotFound, "", "memory %q", idOrSlug)
	}
	e, err := s.Mems.Get(memID)
	if err != nil {
		return nil, nil, err
	}
	if err := s.memReadAllowed(idn, e.ProjectID, memID); err != nil {
		return nil, nil, err
	}
	allowed := s.memAllowed(idn)
	if !allowed(e) {
		return nil, nil, core.Fail(api.ErrMemNotFound, "", "memory %q", memID)
	}
	content, err := s.Mems.Content(memID)
	if err != nil {
		return nil, nil, err
	}
	return e, content, nil
}

func (s *Server) hRedactMemory(w http.ResponseWriter, r *http.Request, idn *identity) error {
	memID := r.PathValue("id")
	e, _, err := s.memRead(memID, idn)
	if err != nil {
		return err
	}
	if e.OwnerUserID != idn.UserID && idn.Role != "admin" {
		return core.Fail(api.ErrMemForbidden, "", "only the owner (or admin) can redact")
	}
	if err := s.refuseDeactivated(e.ProjectID); err != nil {
		return err
	}
	if err := s.Mems.Redact(memID); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]string{"id": memID, "status": "redacted"})
}

func (s *Server) hSearchMemory(w http.ResponseWriter, r *http.Request, idn *identity) error {
	q := r.URL.Query()
	var tags []string
	if t := q.Get("tags"); t != "" {
		tags = strings.Split(t, ",")
	}
	limit, _ := strconv.Atoi(q.Get("limit"))
	excerpt, _ := strconv.Atoi(q.Get("excerpt"))
	// project= narrows the search in addition to, never instead of, the
	// readable-set and visibility layers. An unresolvable and an inaccessible
	// project answer identically.
	project := ""
	if p := q.Get("project"); p != "" {
		projectID, err := s.projectIDOf(p)
		if err != nil {
			return err
		}
		if err := s.mustRead(idn, projectID, "project %q", p); err != nil {
			return err
		}
		project = projectID
	}
	// match= is "all" (the default: every token must match) or "any" (ranked, for
	// the daemon's recall over a whole task description); an unknown mode is
	// refused by the store, never silently ANDed.
	//
	// A blank q lists the caller's readable memories. Cursor and sort belong to
	// that browse mode alone: beside a non-empty q even an empty one is refused.
	if strings.TrimSpace(q.Get("q")) == "" {
		return s.hBrowseMemory(w, r, tags, project, q.Get("writer_kind"), idn)
	}
	if q.Has("after") || q.Has("sort") {
		return core.Fail(api.ErrMemBadInput, "",
			"after and sort are browse parameters and cannot be combined with q")
	}
	return s.hSearchRun(w, q.Get("match"), q.Get("q"), q.Get("type"), q.Get("writer_kind"), tags, project, limit, excerpt, idn)
}

// The keyword path has its own limit, 50.
const (
	defaultBrowseLimit = 20
	maxBrowseLimit     = 200
)

// browseResponse: Total counts the whole walk, not the page; NextCursor is omitted
// on the last page.
type browseResponse struct {
	Items      []memory.Entry `json:"items"`
	Total      int            `json:"total"`
	NextCursor string         `json:"next_cursor,omitempty"`
}

// hBrowseMemory refuses a limit outside 1..200 and, through the store, a malformed or
// sort-mismatched cursor: neither is silently replaced.
func (s *Server) hBrowseMemory(w http.ResponseWriter, r *http.Request, tags []string, project, writerKind string, idn *identity) error {
	q := r.URL.Query()
	limit := defaultBrowseLimit
	if q.Has("limit") {
		n, err := strconv.Atoi(q.Get("limit"))
		if err != nil || n < 1 || n > maxBrowseLimit {
			return core.Fail(api.ErrMemBadInput, "", "limit must be between 1 and %d", maxBrowseLimit)
		}
		limit = n
	}
	readable, err := s.readableProjects(idn)
	if err != nil {
		return err
	}
	projects := readable
	if project != "" {
		// The read gate above already proved this one readable.
		projects = []string{project}
	}
	visible := s.memVisible(idn)
	items, next, err := s.Mems.Browse(projects, q.Get("sort"), q.Get("after"), q.Get("type"), writerKind, tags, limit, visible)
	if err != nil {
		return err
	}
	total, err := s.Mems.BrowseTotal(projects, q.Get("type"), writerKind, tags, visible)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, browseResponse{Items: items, Total: total, NextCursor: next})
}

// maxMemoryExcerptRunes keeps a search from becoming a full-content dump.
const maxMemoryExcerptRunes = 8192

// memoryHit is served only to a caller that asked for an excerpt.
type memoryHit struct {
	memory.Entry
	ContentExcerpt string `json:"content_excerpt,omitempty"`
}

type memoryHitList struct {
	Items []memoryHit `json:"items"`
	Total int         `json:"total"`
}

func (s *Server) hSearchRun(w http.ResponseWriter, match, query, memType, writerKind string, tags []string, project string, limit, excerpt int, idn *identity) error {
	// nil = no narrowing; empty = answer the empty result without a query.
	readable, err := s.readableProjects(idn)
	if err != nil {
		return err
	}
	projects := readable
	if project != "" {
		// hSearchMemory's read gate already proved this one readable.
		projects = []string{project}
	}
	if projects != nil && len(projects) == 0 {
		return reply(w, http.StatusOK, api.ListResponse[memory.Entry]{Items: []memory.Entry{}, Total: 0})
	}
	items, err := s.Mems.SearchMode(match, projects, query, memType, writerKind, tags, limit, s.memVisible(idn))
	if err != nil {
		return err
	}
	if items == nil {
		items = []memory.Entry{}
	}
	if excerpt > 0 {
		if excerpt > maxMemoryExcerptRunes {
			excerpt = maxMemoryExcerptRunes
		}
		hits := make([]memoryHit, 0, len(items))
		for i := range items {
			h := memoryHit{Entry: items[i]}
			if content, cerr := s.Mems.Content(items[i].ID); cerr == nil {
				h.ContentExcerpt = excerptBody(string(content), excerpt)
			}
			hits = append(hits, h)
		}
		return reply(w, http.StatusOK, memoryHitList{Items: hits, Total: len(hits)})
	}
	return reply(w, http.StatusOK, api.ListResponse[memory.Entry]{Items: items, Total: len(items)})
}

// excerptBody skips the document's frontmatter, which the hit already carries as
// fields.
func excerptBody(doc string, n int) string {
	return firstRunes(strings.TrimLeft(memory.Body([]byte(doc)), "\n"), n)
}

func firstRunes(s string, n int) string {
	if n <= 0 {
		return ""
	}
	c := 0
	for i := range s {
		if c == n {
			return s[:i]
		}
		c++
	}
	return s
}

// Admin face

func (s *Server) hCreateUser(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.UserCreateRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	u, err := s.Admin.CreateUser(req.DisplayName, req.Email, req.Role, req.UserType)
	if err != nil {
		return err
	}
	return reply(w, http.StatusCreated, u)
}

func (s *Server) hListUsers(w http.ResponseWriter, r *http.Request, idn *identity) error {
	// one capped page (200, no cursor); total is the true count
	users, total, err := s.Admin.ListUsers()
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, api.ListResponse[api.User]{Items: users, Total: total})
}

func (s *Server) hCreateAPIKey(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.APIKeyCreateRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	scope := ""
	if req.ProjectID != nil {
		scope = *req.ProjectID
	}
	key, err := s.Admin.CreateAPIKey(req.UserID, req.Name, scope)
	if err != nil {
		return err
	}
	return reply(w, http.StatusCreated, key) // the plaintext travels once, here
}

func (s *Server) hRevokeAPIKey(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if err := s.Admin.RevokeAPIKey(r.PathValue("id")); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]string{"status": "revoked"})
}

// hCreateProject needs a global admin, or a human's unscoped key; the creator
// becomes the first maintainer in the same transaction.
func (s *Server) hCreateProject(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if idn.Role != "admin" {
		if idn.UserType != "human" {
			return core.Fail(api.ErrAuthForbidden, "", "project creation requires a human user or an admin (a machine user cannot create projects)")
		}
		if idn.KeyScope != nil {
			return core.Fail(api.ErrAuthForbidden, "", "project creation requires an unscoped api key (this key is scoped to one project)")
		}
	}
	var req core.CreateProjectRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	p, err := s.Admin.CreateProject(req, idn.UserID)
	if err != nil {
		return err
	}
	return reply(w, http.StatusCreated, p)
}

func (s *Server) hMe(w http.ResponseWriter, r *http.Request, idn *identity) error {
	me, err := s.Admin.Me(idn.UserID)
	if err != nil {
		return err
	}
	if idn.KeyScope != nil {
		me.ProjectScope = *idn.KeyScope
	}
	return reply(w, http.StatusOK, me)
}

// hSearchUsers is the member picker's search over human users' display names. Only
// someone who staffs a working project may: a global admin, or a human maintaining
// an active project its key may reach.
func (s *Server) hSearchUsers(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if idn.Role != "admin" {
		denied := core.Fail(api.ErrAuthForbidden, "", "user search requires admin or a human maintainer of an active project")
		if idn.UserType != "human" {
			return denied
		}
		scope := ""
		if idn.KeyScope != nil {
			scope = *idn.KeyScope
		}
		var one int
		err := s.DB.QueryRow(`SELECT 1 FROM project_members m JOIN projects p ON p.id = m.project_id
			WHERE m.user_id=?1 AND m.role='maintainer' AND p.status='active' AND (?2='' OR m.project_id=?2)
			LIMIT 1`,
			idn.UserID, scope).Scan(&one)
		if errors.Is(err, sql.ErrNoRows) {
			return denied
		}
		if err != nil {
			return err
		}
	}
	users, total, err := s.Admin.SearchUsers(r.URL.Query().Get("q"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, api.ListResponse[api.UserSummary]{Items: users, Total: total})
}

// hListProjects answers the caller's readable projects, each without its settings.
func (s *Server) hListProjects(w http.ResponseWriter, r *http.Request, idn *identity) error {
	readable, err := s.readableProjects(idn)
	if err != nil {
		return err
	}
	// one capped page (200, no cursor); total is the true count
	projects, total, err := s.Admin.ListProjects(r.URL.Query().Get("include_deactivated") == "1", readable)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, api.ListResponse[api.Project]{Items: projects, Total: total})
}

func (s *Server) hGetProject(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := s.mustRead(idn, projectID, "project %q", r.PathValue("id")); err != nil {
		return err
	}
	p, err := s.Admin.GetProject(r.PathValue("id"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, p)
}

func (s *Server) hGetUser(w http.ResponseWriter, r *http.Request, idn *identity) error {
	u, err := s.Admin.GetUser(r.PathValue("id"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, u)
}

func (s *Server) hPatchUser(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.UserPatchRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	u, err := s.Admin.PatchUser(r.PathValue("id"), req.DisplayName, req.Role)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, u)
}

func (s *Server) hListAPIKeys(w http.ResponseWriter, r *http.Request, idn *identity) error {
	// one capped page (500, no cursor); total is the true count
	keys, total, err := s.Admin.ListAPIKeys()
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, api.ListResponse[core.APIKeyInfo]{Items: keys, Total: total})
}

// hPatchProject refuses a patch that would leave the project with no maintainer
// (LAST_MAINTAINER).
func (s *Server) hPatchProject(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := scopeCheck(idn, projectID); err != nil {
		return err
	}
	if idn.Role != "admin" {
		role, merr := s.memberRole(projectID, idn.UserID)
		if merr != nil || role != "maintainer" {
			return core.Fail(api.ErrAuthForbidden, "", "project patch requires admin or project maintainer")
		}
	}
	var req core.ProjectPatchRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	p, err := s.Admin.PatchProject(r.PathValue("id"), req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, p)
}

// hPutProjectSettings replaces the settings object under the revision the request
// read; a stale revision answers CORE-409.
func (s *Server) hPutProjectSettings(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := s.requireProjectMaintainer(idn, projectID, "project settings"); err != nil {
		return err
	}
	var req core.ProjectSettingsRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	p, err := s.Admin.PutProjectSettings(r.PathValue("id"), req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, p)
}

// requireProjectMaintainer lets a global admin or a maintainer of this project
// through, both within the key's project scope.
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

// hDeactivateProject deletes nothing. It is refused, naming them, while the project has
// work items that are not terminal: the caller settles the work first.
func (s *Server) hDeactivateProject(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := s.requireProjectMaintainer(idn, projectID, "project deactivation"); err != nil {
		return err
	}
	p, err := s.Admin.DeactivateProject(r.PathValue("id"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, p)
}

// hRestoreProject answers NOT_DEACTIVATED for an active project.
func (s *Server) hRestoreProject(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := s.requireProjectMaintainer(idn, projectID, "project restore"); err != nil {
		return err
	}
	p, err := s.Admin.RestoreProject(r.PathValue("id"))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, p)
}

func (s *Server) hBackup(w http.ResponseWriter, r *http.Request, idn *identity) error {
	name, err := s.Admin.Backup(s.DataDir)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]string{"backup": name})
}

// Project hard delete

// hDeleteProject deletes every project-owned row in one transaction, then the bare
// repos from disk after the commit: no I/O while the store's single connection is
// held. It takes no backup; the docs tell the admin to take one first.
func (s *Server) hDeleteProject(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := scopeCheck(idn, projectID); err != nil {
		return err
	}
	dryRun := r.URL.Query().Get("dry_run") == "1"
	res, wiIDs, err := s.Admin.DeleteProject(r.PathValue("id"), idn.UserID, dryRun)
	if err != nil {
		return err
	}
	if !dryRun {
		// Committed: a repo that cannot be removed answers CORE-500 naming it,
		// and the next aihub start retries.
		if failed := s.removeRepos(wiIDs); len(failed) > 0 {
			return core.Fail(api.ErrCoreInternal, "",
				"project %s deleted but removing its git repos failed: %s (the delete is complete; the next aihub start retries)",
				res.Name, strings.Join(failed, ", "))
		}
	}
	return reply(w, http.StatusOK, res)
}

// removeRepos runs only after the delete committed. A missing dir is no error, so a
// retry is idempotent.
func (s *Server) removeRepos(wiIDs []string) []string {
	var failed []string
	for _, id := range wiIDs {
		if err := os.RemoveAll(s.Git.RepoDir(id)); err != nil {
			failed = append(failed, s.Git.RepoDir(id))
		}
	}
	return failed
}

// ReplayDeletedRepos removes the bare repos of deletes that died between their commit
// and the removal. Errors are logged; the next start retries.
func (s *Server) ReplayDeletedRepos() {
	ids, err := s.Admin.DeletedWorkItemIDs()
	if err != nil {
		log.Printf("server: deleted-repo replay: %v", err)
		return
	}
	if failed := s.removeRepos(ids); len(failed) > 0 {
		log.Printf("server: deleted-repo replay: removing %s failed (the next start retries)", strings.Join(failed, ", "))
	}
}
