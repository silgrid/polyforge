package server

// landinglock.go: the signed machine face of the generic lease base
// (polyforge#245, 245-lease). Four routes, all signed machine requests
// (the Bearer user must speak for the machine's operator):
//
//	POST /api/v1/leases/{kind}/acquire   acquire or poll (the waiter's own transaction grants)
//	POST /api/v1/leases/{kind}/renew     extend the holder's lease
//	POST /api/v1/leases/{kind}/release   release the holder, or withdraw a queued request
//	GET  /api/v1/leases/requests/{rid}   look a grant up (no token; release by request id)
//
// Every route requires write access to the ticket's project and the
// ticket to be live (not deactivated) — a project-keyed kind (schedule, env)
// names the project itself and needs write access to it; a kind that requires it (landing)
// also needs the signing machine to hold the ticket's current session,
// while the analysis kind serves an unclaimed ticket and is keyed by the
// ticket's own id. A step or task agent holds neither an aihub key nor a
// machine key, so it reaches none of them directly; the daemon is the
// only caller.
//
// The poll lane and the manage lane are separate anti-replay buckets. The
// POST routes are scoped by the ticket the signed body names, so one
// waiting ticket's traffic never spends another ticket's or the holder's
// quota (decided Q12); the lookup is a read and keeps the machine-wide
// manage bucket, so its unsigned query never decides a bucket.

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// leaseAuthorize resolves one lease request's authorization: the work
// item must be writable by the machine's operator and the project live;
// for a kind that requires the session, the signing machine must hold the
// ticket's current session too. A force-ended or reclaimed session
// therefore refuses the old machine.
func (s *Server) leaseAuthorize(idn *identity, m machineAuth, wiRef string, requireSession bool) (*wiGrant, error) {
	g, err := s.resolveWIGrant(idn, wiRef)
	if err != nil {
		return nil, err
	}
	if err := g.requireWrite(); err != nil {
		return nil, err
	}
	if err := s.refuseDeactivated(g.projectID); err != nil {
		return nil, err
	}
	if !requireSession {
		return g, nil
	}
	return g, s.leaseRequireSession(m, g)
}

// leaseRequireSession refuses a machine that does not hold the ticket's
// current session.
func (s *Server) leaseRequireSession(m machineAuth, g *wiGrant) error {
	var sessionMachine string
	if err := s.DB.QueryRow(`SELECT COALESCE(session_machine,'') FROM work_items WHERE id=?1`, g.id).
		Scan(&sessionMachine); err != nil {
		return err
	}
	if sessionMachine == "" || sessionMachine != m.MachineID {
		return core.Fail(api.ErrAuthForbidden, "LEASE_SESSION_NOT_HELD",
			"machine %s does not hold the current session of %s", m.MachineID, g.ref)
	}
	return nil
}

// leaseHolder resolves the holder side of one lease call: the ticket's
// grant for a ticket kind, or for a project-keyed kind the project (write
// access, active) with the holder recorded as "project:<id>" and the key
// set to "<project id>/<name>" — so a caller can lock only its own
// projects' names.
func (s *Server) leaseHolder(idn *identity, m machineAuth, cfg core.LeaseConfig, wiRef, project, key string) (holder, managedKey string, g *wiGrant, err error) {
	if !cfg.ProjectKey {
		g, err = s.leaseAuthorize(idn, m, wiRef, cfg.RequireSession)
		if err != nil {
			return "", "", nil, err
		}
		return g.id, leaseManagedKey(cfg, g, key), g, nil
	}
	if strings.TrimSpace(project) == "" {
		return "", "", nil, core.Fail(api.ErrCoreBadInput, "LEASE_BAD_REQUEST", "a project-keyed lease names its project")
	}
	if !api.WorkflowNameRe.MatchString(key) {
		return "", "", nil, core.Fail(api.ErrCoreBadInput, "LEASE_BAD_REQUEST", "a project-keyed lease's key is a name (^[a-z][a-z0-9-]{0,39}$)")
	}
	projectID, err := s.projectWriteGate(idn, project)
	if err != nil {
		return "", "", nil, err
	}
	return "project:" + projectID, projectID + "/" + key, nil, nil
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

// leaseKind answers one route's kind and its envelope (CORE-400 for a
// kind the server does not serve).
func (s *Server) leaseKind(r *http.Request) (string, core.LeaseConfig, error) {
	kind := r.PathValue("kind")
	cfg, err := s.Leases.KindConfig(kind)
	return kind, cfg, err
}

// leaseManagedKey answers the key a renew or release names: the ticket's
// own id for a WorkItemKey kind, else the caller's key.
func leaseManagedKey(cfg core.LeaseConfig, g *wiGrant, key string) string {
	if cfg.WorkItemKey {
		return g.id
	}
	return key
}

// leaseRequest is the common identity of one lease call.
func leaseRequest(kind, key, requestID, workItem, machineID, operatorID string) core.LeaseRequest {
	return core.LeaseRequest{Kind: kind, Key: key, RequestID: requestID,
		MachineID: machineID, WorkItemID: workItem, OperatorID: operatorID}
}

// leaseGrantWire maps the core grant onto the shared wire type.
func leaseGrantWire(g *core.LeaseGrant) *api.LeaseGrant {
	if g == nil {
		return nil
	}
	return &api.LeaseGrant{Kind: g.Kind, Key: g.Key, RequestID: g.RequestID,
		Status: g.Status, Token: g.Token, Position: g.Position,
		HeldSince: g.HeldSince, ExpiresAt: g.ExpiresAt, QueuedMS: g.QueuedMS}
}

// hLeaseAcquire serves POST /leases/{kind}/acquire: a new request queues
// or grants, and an existing one polls (the grant happens in this
// request's own transaction).
func (s *Server) hLeaseAcquire(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	var req api.LeaseAcquire
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	kind, cfg, err := s.leaseKind(r)
	if err != nil {
		return err
	}
	holder, key, g, err := s.leaseHolder(idn, m, cfg, req.WorkItem, req.Project, req.Key)
	if err != nil {
		return err
	}
	if g != nil {
		if key, err = s.leaseKey(g, kind, cfg, req); err != nil {
			return err
		}
	}
	out, err := s.Leases.Acquire(leaseRequest(kind, key, req.RequestID, holder, m.MachineID, idn.UserID))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, leaseGrantWire(out))
}

// leaseKey answers the key of one acquire. The landing kind derives it on
// the server from the repository the ticket's project declares plus the
// target branch (已定 Q2): the URL is normalized (ssh / https / a name
// collapse), the explicit alias table applies, and a repository the
// project does not declare is refused — so no caller can take another
// project's repository lock by naming it. A WorkItemKey kind is keyed by
// the ticket's canonical id whatever the body says. Kinds that carry
// their own opaque key pass it through.
func (s *Server) leaseKey(g *wiGrant, kind string, cfg core.LeaseConfig, req api.LeaseAcquire) (string, error) {
	if cfg.WorkItemKey {
		return g.id, nil
	}
	if kind != "landing" {
		if strings.TrimSpace(req.Key) == "" {
			return "", core.Fail(api.ErrCoreBadInput, "LEASE_BAD_REQUEST",
				"a lease request carries a key")
		}
		return req.Key, nil
	}
	repo := strings.TrimSpace(req.Repo)
	branch := strings.TrimSpace(req.Branch)
	if repo == "" || branch == "" {
		return "", core.Fail(api.ErrCoreBadInput, "LEASE_BAD_REQUEST",
			"the landing kind requires the repository and the target branch")
	}
	canonical, err := s.landingRepo(g.projectID, repo)
	if err != nil {
		return "", err
	}
	return canonical + "\n" + branch, nil
}

// landingRepo normalizes one repository through the ticket's project
// declaration: a declared name resolves to its URL, the normalized
// identity must be one the project declares, and the explicit alias table
// then answers the canonical key (an ambiguous alias is CORE-403, never a
// silent pick).
func (s *Server) landingRepo(projectID, repo string) (string, error) {
	var raw string
	if err := s.DB.QueryRow(`SELECT repos FROM projects WHERE id=?1`, projectID).Scan(&raw); err != nil {
		return "", err
	}
	var declared []api.ProjectRepo
	if err := json.Unmarshal([]byte(raw), &declared); err != nil {
		return "", core.Fail(api.ErrCoreInternal, "",
			"project %s repositories are not JSON: %v", projectID, err)
	}
	for _, r := range declared {
		if r.Name == repo && strings.TrimSpace(r.URL) != "" {
			repo = r.URL
			break
		}
	}
	id, err := core.NormalizeRepoURL(repo)
	if err != nil {
		return "", err
	}
	trusted := false
	for _, r := range declared {
		if strings.TrimSpace(r.URL) == "" {
			continue
		}
		d, err := core.NormalizeRepoURL(r.URL)
		if err == nil && d.Key() == id.Key() {
			trusted = true
			break
		}
	}
	if !trusted {
		return "", core.Fail(api.ErrAuthForbidden, "LEASE_REPO_NOT_DECLARED",
			"repository %q is not declared by project %s", id.Key(), projectID)
	}
	return s.Repos.Key(repo)
}

// hLeaseRenew serves POST /leases/{kind}/renew.
func (s *Server) hLeaseRenew(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	var req api.LeaseRenew
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	kind, cfg, err := s.leaseKind(r)
	if err != nil {
		return err
	}
	holder, key, _, err := s.leaseHolder(idn, m, cfg, req.WorkItem, req.Project, req.Key)
	if err != nil {
		return err
	}
	out, err := s.Leases.Renew(leaseRequest(kind, key, req.RequestID, holder, m.MachineID, idn.UserID), req.Token)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, leaseGrantWire(out))
}

// hLeaseRelease serves POST /leases/{kind}/release: a token releases the
// holder, an empty token withdraws the queued request (or releases a
// recovered daemon's own grant by request id).
func (s *Server) hLeaseRelease(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	var req api.LeaseRelease
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	kind, cfg, err := s.leaseKind(r)
	if err != nil {
		return err
	}
	holder, key, _, err := s.leaseHolder(idn, m, cfg, req.WorkItem, req.Project, req.Key)
	if err != nil {
		return err
	}
	out, err := s.Leases.Release(leaseRequest(kind, key, req.RequestID, holder, m.MachineID, idn.UserID), req.Token)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, leaseGrantWire(out))
}

// hLeaseLookup serves GET /leases/requests/{rid}?work_item=<id>: the
// grant (or queue position) this machine and ticket hold for the request
// id, never the plaintext token.
func (s *Server) hLeaseLookup(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
	workItem := strings.TrimSpace(r.URL.Query().Get("work_item"))
	if workItem == "" {
		return core.Fail(api.ErrCoreBadInput, "", "work_item is required")
	}
	// The session check follows the kind the request id names; an id that
	// names nothing keeps the session check, as before the kinds differed.
	rid := r.PathValue("rid")
	requireSession := true
	if kind, err := s.Leases.LookupKind(rid); err != nil {
		return err
	} else if kind != "" {
		if cfg, err := s.Leases.KindConfig(kind); err == nil {
			if cfg.ProjectKey {
				return core.Fail(api.ErrCoreBadInput, "", "a project-keyed lease is not looked up: its holder releases it, or it lapses")
			}
			requireSession = cfg.RequireSession
		}
	}
	g, err := s.leaseAuthorize(idn, m, workItem, requireSession)
	if err != nil {
		return err
	}
	out, err := s.Leases.Lookup(rid, m.MachineID, g.id)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, leaseGrantWire(out))
}

// leaseBodyScope is the replay bucket's scope for the POST routes: the
// ticket the body names, so each ticket polls in its own bucket.
func leaseBodyScope(_ *http.Request, body []byte) string {
	var req struct {
		WorkItem string `json:"work_item"`
		Project  string `json:"project"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		return ""
	}
	if p := strings.TrimSpace(req.Project); p != "" && strings.TrimSpace(req.WorkItem) == "" {
		return "project:" + p
	}
	return strings.TrimSpace(req.WorkItem)
}

// decorateLeaseProjections fills each work item's read-only landing-lock
// projection (polyforge#245 epic 3/3, Q11) from one batch read. It runs on
// the read paths only, never on a write, and a row it cannot project keeps
// no field (unknown) instead of failing the read.
func (s *Server) decorateLeaseProjections(items []core.WIView) {
	if s.Leases == nil || len(items) == 0 {
		return
	}
	ids := make([]string, 0, len(items))
	for i := range items {
		ids = append(ids, items[i].ID)
	}
	locks, err := s.Leases.LandingSnapshots(ids)
	if err != nil {
		return
	}
	for i := range items {
		if p := locks[items[i].ID]; p != nil {
			items[i].LeaseProjection = p
		}
	}
}
