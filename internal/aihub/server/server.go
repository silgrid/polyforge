package server

import (
	"encoding/json"
	"io"
	"net/http"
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
