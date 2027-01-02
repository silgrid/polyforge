package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

func (s *Server) hCreateWI(w http.ResponseWriter, r *http.Request, idn *identity) error {
	signed := r.Header.Get(machinesign.HeaderMachineID) != ""
	if signed {
		if _, err := s.verifyMachine(r, idn, laneCreate, nil); err != nil {
			return err
		}
	}
	var body struct {
		core.CreateRequest
		// a removed field, refused by name rather than silently dropped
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
		// tells the caller this AIHub kept the key: an older one ignores it and files every time
		if !created {
			w.Header().Set(api.HeaderIdempotency, api.IdempotencyReplayed)
			return reply(w, http.StatusOK, wi)
		}
		w.Header().Set(api.HeaderIdempotency, api.IdempotencyCreated)
	}
	return reply(w, http.StatusCreated, wi)
}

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
		return "", err
	}
	if err != nil || !ok {
		return "", notFound
	}
	return id, nil
}

func (s *Server) replyWI(w http.ResponseWriter, id string) error {
	wi, err := s.WIs.Get(id, core.GetOptions{})
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, wi)
}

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
	limit, _ := strconv.Atoi(q.Get("limit"))
	readable, err := s.readableProjects(idn)
	if err != nil {
		return nil, "", err
	}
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
	var pName string
	var deletedAt sql.NullString
	if err := s.DB.QueryRow(`SELECT name, deleted_at FROM projects WHERE id=?1`, g.projectID).Scan(&pName, &deletedAt); err != nil {
		return err
	}
	if deletedAt.Valid {
		return core.Fail(api.ErrCoreGone, "PROJECT_DELETED", "project %s has been deleted", pName)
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
	thread, err := s.DB.Thread(core.WorkItemThread(g.id))
	if err != nil {
		return err
	}
	return reply(w, http.StatusOK, struct {
		*core.WIView
		Thread []api.ThreadComment `json:"thread"`
	}{wi, thread})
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
	basis := ""
	if raw, moves := fields["transition"]; moves {
		var move struct {
			Approve bool `json:"approve"`
		}
		_ = json.Unmarshal(raw, &move)
		if basis, err = g.transitionGate(g.status, move.Approve); err != nil {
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
	if req.Approve {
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
