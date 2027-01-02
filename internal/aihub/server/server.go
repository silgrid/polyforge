package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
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

	Leases       *core.LeaseManager
	Repos        *core.RepoIdentities
	Alerts       *core.AlertManager
	Followups    *core.FollowupManager
	RunSummaries *core.RunSummaryManager
	Slack        *core.SlackManager
	Jira         *core.JiraManager
	Shares       *core.SharedManager

	StaleAfter time.Duration

	pending *queryRegistry
	relay   *relayBudget
	replay  *machinesign.ReplayCache
	mail    *mailWakes
	live    *liveTable
	slack   *slackLink
	jira    *jiraLink

	repoMu                 sync.Mutex
	beforeRemoveClosedRepo func(string)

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
		Slack:        core.NewSlackManager(db),
		Jira:         core.NewJiraManager(db),
		Shares:       core.NewSharedManager(db),
		pending:      newQueryRegistry(),
		relay:        newRelayBudget(relayHolderQuota, relayMemberQuota, relayWindow),
		replay:       machinesign.NewReplayCache(),
		mail:         newMailWakes(inboxMailQuota, machinesign.ReplayTTL),
		live:         newLiveTable(),
		slack:        newSlackLink(),
		jira:         newJiraLink(dataDir),
	}
	s.WIs.SetLeases(s.Leases)
	s.Messages.DataDir = dataDir
	s.routes()
	return s
}

func (s *Server) routes() {
	m := http.NewServeMux()

	m.HandleFunc("POST /api/v1/work-items", s.auth(s.hCreateWI))
	m.HandleFunc("GET /api/v1/work-items", s.auth(s.hListWIs))
	m.HandleFunc("GET /api/v1/work-items/summary", s.auth(s.hListWISummaries))
	m.HandleFunc("GET /api/v1/work-items/{id}", s.auth(s.hGetWI))
	m.HandleFunc("PATCH /api/v1/work-items/{id}", s.auth(s.hPatchWI))
	m.HandleFunc("POST /api/v1/work-items/{id}/cancel", s.auth(s.hCancelWI))
	m.HandleFunc("POST /api/v1/work-items/{id}/wrap", s.auth(s.hWrapWI))
	m.HandleFunc("POST /api/v1/work-items/{id}/claim", s.auth(s.hSessionClaim))
	m.HandleFunc("POST /api/v1/work-items/{id}/session-verify", s.auth(s.hSessionVerify))
	m.HandleFunc("POST /api/v1/work-items/{id}/session-attach", s.auth(s.hSessionAttach))
	m.HandleFunc("POST /api/v1/work-items/{id}/session-end", s.auth(s.hSessionEnd))
	m.HandleFunc("POST /api/v1/work-items/{id}/force-end-session", s.auth(s.hForceEndSession))
	m.HandleFunc("POST /api/v1/work-items/{id}/resume-parked", s.auth(s.hResumeParkedWI))
	m.HandleFunc("POST /api/v1/work-items/{id}/transition", s.auth(s.hTransitionWI))
	m.HandleFunc("POST /api/v1/work-items/{id}/dependencies", s.auth(s.hAddDep))
	m.HandleFunc("GET /api/v1/work-items/{id}/dependencies", s.auth(s.hDeps))
	m.HandleFunc("DELETE /api/v1/work-items/{id}/dependencies/{blocking}/{kind}", s.auth(s.hDelDep))
	m.HandleFunc("POST /api/v1/work-items/{id}/comments", s.auth(s.hAddWIComment))
	m.HandleFunc("POST /api/v1/work-items/{id}/thread", s.auth(s.hCommentWI))
	m.HandleFunc("GET /api/v1/work-items/{id}/jira", s.auth(s.hReadWIJira))
	m.HandleFunc("GET /api/v1/projects/{project}/ready-queue", s.auth(s.hReadyQueue))
	m.HandleFunc("POST /api/v1/machines/heartbeat", s.auth(s.hHeartbeat))
	m.HandleFunc("GET /api/v1/fleet/live", s.auth(s.hFleetLive))
	m.HandleFunc("GET /api/v1/machines", s.auth(s.hListMachines))
	m.HandleFunc("DELETE /api/v1/machines/{id}", s.authAdmin(s.hRemoveMachine))
	m.HandleFunc("POST /api/v1/machines/{id}/rekey", s.authAdmin(s.hRekeyMachine))
	m.HandleFunc("PUT /api/v1/machines/{id}/primary", s.auth(s.hPrimaryMachine))
	m.HandleFunc("GET /api/v1/machines/inbox", s.signedMachine(laneInbox, s.hMachineInbox))
	m.HandleFunc("POST /api/v1/queries/{qid}/answer", s.signedMachine(laneAnswer, s.hQueryAnswer))
	m.HandleFunc("POST /api/v1/work-items/{id}/progress-query", s.signedMachine(laneQuery, s.hProgressQuery))
	m.HandleFunc("POST /api/v1/work-items/{id}/artifact-query", s.signedMachine(laneQuery, s.hArtifactQuery))
	m.HandleFunc("PATCH /api/v1/work-items/{id}/attrs", s.signedMachine(laneAttrs, s.hWriteAttrs))
	m.HandleFunc("PUT /api/v1/work-items/{id}/analysis-facts", s.signedMachine(laneAnalysisFacts, s.hWriteAnalysisFacts))
	m.HandleFunc("POST /api/v1/work-items/{id}/notes", s.signedMachine(laneNotes, s.hAddNote))
	m.HandleFunc("POST /api/v1/work-items/{id}/notes/{nid}/mark", s.signedMachine(laneNotes, s.hMarkNote))
	m.HandleFunc("GET /api/v1/work-items/{id}/notes", s.auth(s.hWorkItemNotes))
	m.HandleFunc("GET /api/v1/notes", s.auth(s.hListNotes))
	m.HandleFunc("GET /api/v1/notes/{nid}", s.auth(s.hGetNote))
	m.HandleFunc("POST /api/v1/work-items/{id}/followups", s.signedMachine(laneFollowups, s.hStepAddFollowup))
	m.HandleFunc("GET /api/v1/followups", s.auth(s.hListFollowups))
	m.HandleFunc("POST /api/v1/followups", s.auth(s.hAddFollowup))
	m.HandleFunc("POST /api/v1/followups/{id}/claim", s.auth(s.hClaimFollowup))
	m.HandleFunc("POST /api/v1/followups/{id}/dismiss", s.auth(s.hDismissFollowup))
	m.HandleFunc("PUT /api/v1/work-items/{id}/run-summary", s.signedMachine(laneRunSummary, s.hWriteRunSummary))
	m.HandleFunc("GET /api/v1/run-summaries", s.auth(s.hListRunSummaries))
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
	m.HandleFunc("PUT /api/v1/conversations/{id}/slack", s.auth(s.hGroupSlack))
	s.agentMailRoutes(m)
	s.dashboardRoutes(m)
	s.slackRoutes(m)
	s.jiraRoutes(m)
	m.HandleFunc("GET /api/v1/alerts", s.auth(s.hListAlerts))
	m.HandleFunc("POST /api/v1/alerts", s.authAdmin(s.hOpenAlert))
	m.HandleFunc("POST /api/v1/alerts/{id}/clear", s.authAdmin(s.hClearAlert))
	m.HandleFunc("GET /api/v1/alerts/settings", s.auth(s.hAlertSettings))
	m.HandleFunc("PUT /api/v1/alerts/settings", s.authAdmin(s.hPutAlertSettings))

	m.HandleFunc("POST /api/v1/memories", s.auth(s.hCreateMemory))
	m.HandleFunc("GET /api/v1/memories/search", s.auth(s.hSearchMemory))
	m.HandleFunc("GET /api/v1/memories/{id}", s.auth(s.hGetMemory))
	m.HandleFunc("POST /api/v1/memories/{id}/redact", s.auth(s.hRedactMemory))
	m.HandleFunc("POST /api/v1/memories/{id}/thread", s.auth(s.hCommentMemory))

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
	m.HandleFunc("POST /api/v1/projects/{id}/deactivate", s.auth(s.hDeactivateProject))
	m.HandleFunc("POST /api/v1/projects/{id}/restore", s.auth(s.hRestoreProject))
	m.HandleFunc("POST /api/v1/projects/{id}/delete", s.authAdmin(s.hDeleteProject))
	s.registryRoutes(m)
	s.shareRoutes(m)
	m.HandleFunc("GET /api/v1/projects/{id}/members", s.auth(s.hProjectMemberContacts))
	m.HandleFunc("DELETE /api/v1/projects/{id}", s.authAdmin(s.hDeleteProject))
	m.HandleFunc("POST /api/v1/admin/backup", s.authAdmin(s.hBackup))

	m.Handle("/git/", http.HandlerFunc(s.Git.HandleGit))

	s.mux = m
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/v1/") {
		serveCompressed(w, r, s.mux)
		return
	}
	s.mux.ServeHTTP(w, r)
}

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

func reply(w http.ResponseWriter, status int, v any) error {
	writeJSON(w, status, v)
	return nil
}

type sessionClaimEnvelope struct {
	Claim    api.SessionClaim `json:"claim"`
	WorkItem core.WIView      `json:"work_item"`
}

// Before the session transaction: a claim that commits always finds its chain.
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
	if err := s.refuseDeactivated(g.projectID); err != nil {
		return err
	}
	var req api.SessionClaimRequest
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	req.WorkItemID = g.id
	if err := s.Sessions.ClaimGate(g.id, req.SessionID, req.MachineID); err != nil {
		return err
	}
	if err := s.ensureBare(g.id); err != nil {
		return err
	}
	claim, err := s.Sessions.Claim(g.id, req, idn.UserID)
	return s.sessionClaimResponse(w, g.id, claim, err)
}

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

const defaultMachinesStaleAfter = 5 * time.Minute

// The body is read once: the bytes the signature covers are the bytes sent.
func (s *Server) hHeartbeat(w http.ResponseWriter, r *http.Request, idn *identity) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, 16<<20))
	if err != nil {
		return core.Fail(api.ErrCoreBadInput, "", "unreadable request body")
	}
	var req core.MachineHeartbeat
	if err := json.Unmarshal(body, &req); err != nil {
		return core.Fail(api.ErrCoreBadInput, "", "invalid JSON body: %v", err)
	}
	// Before a signature the caller may not hold is checked, so a machine_id collision is AUTH-403 whatever the beat
	// looks like.
	if err := s.Admin.HeartbeatCallerCheck(req.MachineID, idn.UserID); err != nil {
		return err
	}
	proof, err := s.heartbeatProof(r, body, req, idn)
	if err != nil {
		return err
	}
	var liveAsOf time.Time
	if req.Live != nil {
		if liveAsOf, err = checkLive(req.Live); err != nil {
			return err
		}
	}
	res, err := s.Admin.HeartbeatAuthorized(req, proof)
	if err != nil {
		return err
	}
	if req.Live != nil {
		s.live.put(req.MachineID, res.OperatorID, liveAsOf, *req.Live, s.machinesStaleAfter())
	}
	if req.Questions != nil {
		if err := s.noteSlackQuestions(req.MachineID, res.OperatorID, req.Questions); err != nil {
			return err
		}
	}
	res.TelemetryVersion = api.TelemetryVersion
	return reply(w, http.StatusOK, res)
}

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

func (s *Server) hRemoveMachine(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if idn.KeyScope != nil {
		return core.Fail(api.ErrAuthForbidden, "", "api key is scoped to one project; removing a machine takes an unscoped admin key")
	}
	lost := func(lastHeartbeatAt string) bool {
		_, stale, _ := machineHeartbeat(lastHeartbeatAt, time.Now(), s.machinesStaleAfter())
		return stale
	}
	if err := s.Admin.RemoveMachine(r.PathValue("id"), lost); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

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
	readable, err := s.readableProjects(idn)
	if err != nil {
		return err
	}
	var wis []string
	for _, m := range rows {
		wis = append(wis, m.LiveWIIDs...)
	}
	owners, err := s.WIs.Owners(wis)
	if err != nil {
		return err
	}
	unreadable := func(wi string) bool {
		o, ok := owners[wi]
		if ok && o.Deleted {
			return true
		}
		return readable != nil && !slices.Contains(readable, o.ProjectID)
	}
	staleAfter := s.machinesStaleAfter()
	now := time.Now()
	out := make([]api.MachineStatus, 0, len(rows))
	for _, m := range rows {
		if m.Mode == core.MachineRemoved || (idn.Role != "admin" && m.OperatorID != idn.UserID) {
			continue
		}
		st := api.MachineStatus{
			ID:              m.ID,
			RuntimeVersion:  m.RuntimeVersion,
			Mode:            m.Mode,
			LiveWIIDs:       slices.DeleteFunc(m.LiveWIIDs, unreadable),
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

func (s *Server) memVisible(idn *identity) func(*memory.Entry) bool {
	return func(e *memory.Entry) bool {
		switch e.Visibility {
		case "admin":
			return idn.Role == "admin"
		case "private":
			return e.OwnerUserID == idn.UserID || idn.Role == "admin"
		default:
			return true
		}
	}
}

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
	// An unreadable one answers like an unknown one, so the field is no existence oracle.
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
	thread, err := s.DB.Thread(core.MemoryThread(e.ID))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, struct {
		*memory.Entry
		Thread []api.ThreadComment `json:"thread"`
	}{e, thread})
}

func (s *Server) memRead(idOrSlug string, idn *identity) (*memory.Entry, []byte, error) {
	memID := idOrSlug
	if !strings.HasPrefix(memID, "mem_") {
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
	// An unresolvable and an inaccessible project answer identically.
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
	if strings.TrimSpace(q.Get("q")) == "" {
		return s.hBrowseMemory(w, r, tags, project, q.Get("writer_kind"), idn)
	}
	if q.Has("after") || q.Has("sort") {
		return core.Fail(api.ErrMemBadInput, "",
			"after and sort are browse parameters and cannot be combined with q")
	}
	return s.hSearchRun(w, q.Get("match"), q.Get("q"), q.Get("type"), q.Get("writer_kind"), tags, project, limit, excerpt, idn)
}

const (
	defaultBrowseLimit = 20
	maxBrowseLimit     = 200
)

type browseResponse struct {
	Items      []memory.Entry `json:"items"`
	Total      int            `json:"total"`
	NextCursor string         `json:"next_cursor,omitempty"`
}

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

const maxMemoryExcerptRunes = 8192

type memoryHit struct {
	memory.Entry
	ContentExcerpt string `json:"content_excerpt,omitempty"`
}

type memoryHitList struct {
	Items []memoryHit `json:"items"`
	Total int         `json:"total"`
}

func (s *Server) hSearchRun(w http.ResponseWriter, match, query, memType, writerKind string, tags []string, project string, limit, excerpt int, idn *identity) error {
	readable, err := s.readableProjects(idn)
	if err != nil {
		return err
	}
	projects := readable
	if project != "" {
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
	return reply(w, http.StatusCreated, key)
}

func (s *Server) hRevokeAPIKey(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if err := s.Admin.RevokeAPIKey(r.PathValue("id")); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]string{"status": "revoked"})
}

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

func (s *Server) hListProjects(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if r.URL.Query().Get("deleted") == "1" {
		if idn.Role != "admin" || idn.KeyScope != nil {
			return core.Fail(api.ErrAuthForbidden, "", "listing deleted projects requires an unscoped admin")
		}
		projects, total, err := s.Admin.ListDeletedProjects(nil)
		if err != nil {
			return err
		}
		return reply(w, http.StatusOK, api.ListResponse[api.Project]{Items: projects, Total: total})
	}
	readable, err := s.readableProjects(idn)
	if err != nil {
		return err
	}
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
	keys, total, err := s.Admin.ListAPIKeys()
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, api.ListResponse[core.APIKeyInfo]{Items: keys, Total: total})
}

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

func (s *Server) hRestoreProject(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOfAny(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := s.requireProjectMaintainer(idn, projectID, "project restore"); err != nil {
		return err
	}
	var p *api.Project
	if idn.Role == "admin" && idn.KeyScope == nil {
		p, err = s.Admin.RestoreProjectAsAdmin(projectID)
	} else {
		p, err = s.Admin.RestoreProject(projectID)
	}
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

func (s *Server) hDeleteProject(w http.ResponseWriter, r *http.Request, idn *identity) error {
	projectID, err := s.projectIDOf(r.PathValue("id"))
	if err != nil {
		return err
	}
	if err := scopeCheck(idn, projectID); err != nil {
		return err
	}
	dryRun := r.URL.Query().Get("dry_run") == "1"
	if !dryRun {
		s.repoMu.Lock()
	}
	res, err := s.Admin.DeleteProject(projectID, dryRun)
	if !dryRun {
		s.repoMu.Unlock()
	}
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, res)
}

const closedRepoKeep = 14 * 24 * time.Hour

func (s *Server) RemoveClosedRepos() {
	ids, err := s.Admin.WorkItemIDsClosedBefore(time.Now().Add(-closedRepoKeep))
	if err != nil {
		log.Printf("server: closed tickets' repos: %v", err)
		return
	}
	ids = slices.DeleteFunc(ids, func(id string) bool {
		_, err := os.Stat(s.Git.RepoDir(id))
		return os.IsNotExist(err)
	})
	removed := 0
	var failed []string
	for _, id := range ids {
		if s.beforeRemoveClosedRepo != nil {
			s.beforeRemoveClosedRepo(id)
		}
		s.repoMu.Lock()
		deleted, derr := s.Admin.WorkItemProjectDeleted(id)
		var rerr error
		if derr == nil && !deleted {
			rerr = os.RemoveAll(s.Git.RepoDir(id))
		}
		s.repoMu.Unlock()
		if derr != nil {
			log.Printf("server: closed tickets' repos: check %s: %v", id, derr)
			continue
		}
		if deleted {
			continue
		}
		if rerr != nil {
			failed = append(failed, s.Git.RepoDir(id))
		} else {
			removed++
		}
	}
	if removed > 0 {
		log.Printf("server: closed tickets' repos: removed %d", removed)
	}
	if len(failed) > 0 {
		log.Printf("server: closed tickets' repos: removing %s failed (the next pass retries)", strings.Join(failed, ", "))
	}
}
