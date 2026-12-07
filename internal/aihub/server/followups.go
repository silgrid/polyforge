package server

// followups.go: the follow-up ledger's HTTP face (core/followups.go).
// Who may do what: a workflow step reports through the machine face of the
// machine holding its work item's session; a member reports for a work
// item it may decide on (its reporter, a project maintainer, an admin);
// any reader lists; a project writer claims (a claim only ties the item to
// work); a dismissal is a decision — a reporter of one of the item's
// sources, a project maintainer or an admin. Reachability: see routes().

import (
	"net/http"
	"slices"
	"strconv"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

func (s *Server) hStepAddFollowup(w http.ResponseWriter, r *http.Request, idn *identity, m machineAuth) error {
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
	var req api.FollowupAdd
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	if req.WorkItem != "" {
		return core.Fail(api.ErrCoreBadInput, "", "work_item is the path's on this route")
	}
	out, err := s.Followups.Add(g.id, core.FollowupReporter{UserID: idn.UserID, MachineID: m.MachineID, ViaStep: true}, req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, out)
}

func (s *Server) hAddFollowup(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.FollowupAdd
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	if req.WorkItem == "" {
		return core.Fail(api.ErrCoreBadInput, "", "work_item is required")
	}
	g, err := s.resolveWIGrant(idn, req.WorkItem)
	if err != nil {
		return err
	}
	if err := g.requireOwnerDecision(); err != nil {
		return err
	}
	if !g.ownerDecision() {
		return core.Fail(api.ErrAuthForbidden, "", "reporting a follow-up requires the work item's reporter, a project maintainer or admin")
	}
	if err := s.refuseDeactivated(g.projectID); err != nil {
		return err
	}
	req.WorkItem = ""
	out, err := s.Followups.Add(g.id, core.FollowupReporter{UserID: idn.UserID}, req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, out)
}

func (s *Server) hListFollowups(w http.ResponseWriter, r *http.Request, idn *identity) error {
	q := r.URL.Query()
	project := q.Get("project")
	if project == "" {
		return core.Fail(api.ErrCoreBadInput, "", "project is required")
	}
	projectID, err := s.projectIDOf(project)
	if err != nil {
		return err
	}
	if err := s.mustRead(idn, projectID, "project %q", project); err != nil {
		return err
	}
	f := core.FollowupFilter{State: q.Get("state"), Area: q.Get("area"), After: q.Get("after")}
	if v := q.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			return core.Fail(api.ErrCoreBadInput, "", "limit %q is not a positive number", v)
		}
		f.Limit = n
	}
	if src := q.Get("source"); src != "" {
		g, err := s.resolveWIGrant(idn, src)
		if err != nil {
			return err
		}
		if err := g.requireRead(); err != nil {
			return err
		}
		f.Source = g.id
	}
	out, err := s.Followups.List(projectID, f)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, out)
}

// followupGate resolves an item's project for a decision on it, hiding an
// item of a project the caller cannot read.
func (s *Server) followupGate(idn *identity, id string) (projectID string, reporters []string, err error) {
	projectID, reporters, err = s.Followups.FollowupScope(id)
	if err != nil {
		return "", nil, err
	}
	if err := s.mustRead(idn, projectID, "follow-up %s", id); err != nil {
		return "", nil, err
	}
	return projectID, reporters, s.refuseDeactivated(projectID)
}

func (s *Server) hClaimFollowup(w http.ResponseWriter, r *http.Request, idn *identity) error {
	id := r.PathValue("id")
	projectID, _, err := s.followupGate(idn, id)
	if err != nil {
		return err
	}
	if err := s.mustWrite(idn, projectID); err != nil {
		return err
	}
	var req api.FollowupClaim
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	if req.WorkItem == "" {
		return core.Fail(api.ErrCoreBadInput, "", "work_item is required")
	}
	out, err := s.Followups.Claim(id, idn.UserID, req.WorkItem)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, out)
}

func (s *Server) hDismissFollowup(w http.ResponseWriter, r *http.Request, idn *identity) error {
	id := r.PathValue("id")
	projectID, reporters, err := s.followupGate(idn, id)
	if err != nil {
		return err
	}
	if idn.Role != "admin" && !slices.Contains(reporters, idn.UserID) {
		role, err := s.memberRole(projectID, idn.UserID)
		if err != nil {
			return err
		}
		if role != "maintainer" {
			return core.Fail(api.ErrAuthForbidden, "", "dismissing a follow-up requires a reporter of a work item that reported it, a project maintainer or admin")
		}
	}
	var req api.FollowupDismiss
	if err := decodeBodyStrict(r, &req); err != nil {
		return err
	}
	out, err := s.Followups.Dismiss(id, idn.UserID, req)
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, out)
}
