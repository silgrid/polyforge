package core

// followups.go: the follow-up ledger. AIHub judges nothing here: a host
// (a workflow's wrap step through its station, or a member) reports an
// item, a person or a host's schedule claims it into a work item, a
// person dismisses it. The (project, fingerprint) key makes a report of
// an item already in the ledger a new source of that row, so concurrent
// reports of one item never make two rows.

import (
	"database/sql"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/silgrid/polyforge/internal/common/api"
)

// followupStepStatuses are the statuses in which a workflow step may
// report an item: its work item is wrapping up.
var followupStepStatuses = map[string]bool{api.StatusRunning: true}

// FollowupManager owns the followups and followup_sources tables.
type FollowupManager struct{ db *DB }

// NewFollowupManager answers the manager over db.
func NewFollowupManager(db *DB) *FollowupManager { return &FollowupManager{db: db} }

// FollowupFingerprint answers an item's identity within its project, by
// the ledger's ordered rule: drop a leading list marker, lowercase, drop
// leading f<N> labels and <project>#<seq> references, drop every character
// that is not a letter, a digit or white space, and join the first eight
// words with "-"; "" when no word remains. The order is part of the rule.
func FollowupFingerprint(text string) string {
	s := fpListMarker.ReplaceAllString(text, "")
	s = strings.ToLower(s)
	words := strings.Fields(s)
	for len(words) > 0 && (fpLabel.MatchString(words[0]) || fpReference.MatchString(words[0])) {
		words = words[1:]
	}
	s = strings.Map(func(r rune) rune {
		if unicode.IsLetter(r) || unicode.IsDigit(r) || unicode.IsSpace(r) {
			return r
		}
		return -1
	}, strings.Join(words, " "))
	words = strings.Fields(s)
	if len(words) > 8 {
		words = words[:8]
	}
	return strings.Join(words, "-")
}

var (
	fpListMarker = regexp.MustCompile(`^\s*(?:[-*+]|[0-9]+[.)])\s+`)
	fpLabel      = regexp.MustCompile(`^f[0-9]+\pP*$`)
	fpReference  = regexp.MustCompile(`^[a-z0-9._-]+#[0-9]+\pP*$`)
)

// followupText checks one field: its byte bound, one line unless
// multiline (a newline and a tab are then allowed), no other control.
func followupText(field, v string, maxBytes int, multiline bool) error {
	if len(v) > maxBytes {
		return Fail(api.ErrCoreBadInput, "", "%s is %d bytes; the bound is %d", field, len(v), maxBytes)
	}
	if !utf8.ValidString(v) {
		return Fail(api.ErrCoreBadInput, "", "%s is not UTF-8", field)
	}
	if strings.IndexFunc(v, func(r rune) bool {
		return unicode.IsControl(r) && !(multiline && (r == '\n' || r == '\t' || r == '\r'))
	}) >= 0 {
		return Fail(api.ErrCoreBadInput, "", "%s holds a control character", field)
	}
	return nil
}

func checkFollowupAdd(req *api.FollowupAdd) (string, error) {
	req.Title = strings.TrimSpace(req.Title)
	if req.Title == "" {
		return "", Fail(api.ErrCoreBadInput, "", "title is required")
	}
	for _, c := range []struct {
		field, v  string
		max       int
		multiline bool
	}{
		{"title", req.Title, api.FollowupTitleMaxBytes, false},
		{"body", req.Body, api.FollowupBodyMaxBytes, true},
		{"area", req.Area, api.FollowupAreaMaxBytes, false},
		{"severity", req.Severity, api.FollowupSeverityMaxBytes, false},
		{"note_id", req.NoteID, api.FollowupRefMaxBytes, false},
		{"step", req.Step, api.FollowupRefMaxBytes, false},
		{"recurs", req.Recurs, api.FollowupRefMaxBytes, false},
	} {
		if err := followupText(c.field, c.v, c.max, c.multiline); err != nil {
			return "", err
		}
	}
	req.Area = strings.TrimSpace(req.Area)
	req.Severity = strings.TrimSpace(req.Severity)
	if req.Severity == "" {
		req.Severity = api.FollowupSeverityUnrated
	}
	fp := FollowupFingerprint(req.Title)
	if fp == "" {
		return "", Fail(api.ErrCoreBadInput, "", "title %q has no word to fingerprint", req.Title)
	}
	return fp, nil
}

// FollowupReporter names who reports: the user, and for a workflow step's
// report through the machine face the signing machine, which must hold
// the work item's session while it wraps up.
type FollowupReporter struct {
	UserID    string
	MachineID string
	ViaStep   bool
}

// Add reports one item for work item wiID. A report of an item the
// project's ledger has (by fingerprint, or the item Recurs names) adds
// wiID as its source; a recurrence of an item whose claiming work item
// finished puts it back to unclaimed.
func (m *FollowupManager) Add(wiID string, who FollowupReporter, req api.FollowupAdd) (*api.FollowupAddResult, error) {
	fp, err := checkFollowupAdd(&req)
	if err != nil {
		return nil, err
	}
	if !who.ViaStep && req.Step != "" {
		return nil, Fail(api.ErrCoreBadInput, "", "step is stamped by a station on the machine face only")
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var projectID, status string
	var holder sql.NullString
	err = tx.QueryRow(`SELECT project_id, status, session_machine FROM work_items WHERE id=?1`, wiID).Scan(&projectID, &status, &holder)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "work item %s", wiID)
	}
	if err != nil {
		return nil, err
	}
	if who.ViaStep {
		if !holder.Valid || holder.String != who.MachineID {
			return nil, Fail(api.ErrCoreConflict, "NOT_SESSION_MACHINE",
				"machine %s does not hold the session of work item %s", who.MachineID, wiID)
		}
		if !followupStepStatuses[status] {
			return nil, Fail(api.ErrCoreConflict, "NOT_WRAPPING",
				"work item %s is %s: a step reports follow-ups only while it wraps up", wiID, status)
		}
	}

	now := Now()
	var id string
	created := false
	if req.Recurs != "" {
		err = tx.QueryRow(`SELECT id FROM followups WHERE id=?1 AND project_id=?2`, req.Recurs, projectID).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "follow-up %s is not in this work item's project", req.Recurs)
		}
	} else {
		err = tx.QueryRow(`SELECT id FROM followups WHERE project_id=?1 AND fp=?2`, projectID, fp).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			if id, err = NewID("fu_"); err != nil {
				return nil, err
			}
			_, err = tx.Exec(`INSERT INTO followups(id, project_id, fp, title, body, area, severity, created_by, created_at, updated_at)
				VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)`, id, projectID, fp, req.Title, req.Body, req.Area, req.Severity, who.UserID, now)
			created = true
		}
	}
	if err != nil {
		return nil, err
	}

	var one int
	linked := false
	err = tx.QueryRow(`SELECT 1 FROM followup_sources WHERE followup_id=?1 AND work_item_id=?2`, id, wiID).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		var n int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM followup_sources WHERE work_item_id=?1`, wiID).Scan(&n); err != nil {
			return nil, err
		}
		if n >= api.FollowupSourcesPerWI {
			return nil, Fail(api.ErrCoreTooMany, "", "work item %s already reported %d follow-ups", wiID, n)
		}
		machine := ""
		if who.ViaStep {
			machine = who.MachineID
		}
		if _, err := tx.Exec(`INSERT INTO followup_sources(followup_id, work_item_id, note_id, step, machine_id, created_by, created_at)
			VALUES (?1,?2,?3,?4,?5,?6,?7)`, id, wiID, req.NoteID, req.Step, machine, who.UserID, now); err != nil {
			return nil, err
		}
		linked = true
	} else if err != nil {
		return nil, err
	}
	if linked && !created {
		if _, err := tx.Exec(`UPDATE followups SET state='unclaimed', claim_wi_id=NULL, updated_at=?2
			WHERE id=?1 AND state='claimed'
			AND (SELECT status FROM work_items WHERE id=followups.claim_wi_id)=?3`, id, now, api.StatusWrapped); err != nil {
			return nil, err
		}
	}
	f, err := loadFollowup(tx, id)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &api.FollowupAddResult{Followup: *f, Created: created, Linked: linked}, nil
}

// followupEffective is the effective state: a claim whose work item was
// canceled or failed never became work.
const followupEffective = `CASE WHEN f.state='claimed' AND cw.status IN ('` + api.StatusCanceled + `','` + api.StatusFailed + `')
	THEN 'unclaimed' ELSE f.state END`

const followupSelect = `SELECT f.id, p.name, f.fp, f.title, f.body, f.area, f.severity, ` + followupEffective + `,
	COALESCE(f.claim_wi_id,''), COALESCE(cp.name||'#'||cw.seq,''), f.reason, f.created_by, f.created_at, f.updated_at,
	COALESCE(f.resolved_by,''), COALESCE(f.resolved_at,'')
	FROM followups f JOIN projects p ON p.id=f.project_id
	LEFT JOIN work_items cw ON cw.id=f.claim_wi_id
	LEFT JOIN projects cp ON cp.id=cw.project_id`

func scanFollowup(row interface{ Scan(...any) error }) (api.Followup, error) {
	var f api.Followup
	err := row.Scan(&f.ID, &f.Project, &f.FP, &f.Title, &f.Body, &f.Area, &f.Severity, &f.State,
		&f.ClaimWI, &f.ClaimSlug, &f.Reason, &f.CreatedBy, &f.CreatedAt, &f.UpdatedAt, &f.ResolvedBy, &f.ResolvedAt)
	if f.State != api.FollowupClaimed {
		f.ClaimWI, f.ClaimSlug = "", ""
	}
	return f, err
}

type rowsQuerier interface {
	queryRower
	Query(query string, args ...any) (*sql.Rows, error)
}

func loadFollowup(q rowsQuerier, id string) (*api.Followup, error) {
	f, err := scanFollowup(q.QueryRow(followupSelect+` WHERE f.id=?1`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "follow-up %s", id)
	}
	if err != nil {
		return nil, err
	}
	list := []api.Followup{f}
	if err := attachSources(q, list); err != nil {
		return nil, err
	}
	return &list[0], nil
}

// attachSources fills each item's sources (oldest first) and occurrences.
func attachSources(q rowsQuerier, list []api.Followup) error {
	for i := range list {
		rows, err := q.Query(`SELECT s.work_item_id, p.name||'#'||w.seq, s.note_id, s.step, s.machine_id, s.created_at
			FROM followup_sources s JOIN work_items w ON w.id=s.work_item_id JOIN projects p ON p.id=w.project_id
			WHERE s.followup_id=?1 ORDER BY s.created_at, s.work_item_id`, list[i].ID)
		if err != nil {
			return err
		}
		list[i].Sources = []api.FollowupSource{}
		for rows.Next() {
			var s api.FollowupSource
			if err := rows.Scan(&s.WorkItemID, &s.Slug, &s.NoteID, &s.Step, &s.MachineID, &s.CreatedAt); err != nil {
				rows.Close()
				return err
			}
			list[i].Sources = append(list[i].Sources, s)
		}
		if err := rows.Close(); err != nil {
			return err
		}
		list[i].Occurrences = len(list[i].Sources)
	}
	return nil
}

// FollowupFilter narrows a list: State "" or "all" for every state, Area
// and Source ("" = any; Source is a work item id), a page of Limit after
// the item After.
type FollowupFilter struct {
	State, Area, Source, After string
	Limit                      int
}

// List answers one page of the project's items, oldest first.
func (m *FollowupManager) List(projectID string, f FollowupFilter) (*api.FollowupsList, error) {
	where := []string{"f.project_id=?1"}
	args := []any{projectID}
	switch f.State {
	case "", "all":
	case api.FollowupUnclaimed, api.FollowupClaimed, api.FollowupDismissed:
		args = append(args, f.State)
		where = append(where, followupEffective+"=?"+strconv.Itoa(len(args)))
	default:
		return nil, Fail(api.ErrCoreBadInput, "", "state %q is not one of unclaimed, claimed, dismissed, all", f.State)
	}
	if f.Area != "" {
		args = append(args, f.Area)
		where = append(where, "f.area=?"+strconv.Itoa(len(args)))
	}
	if f.Source != "" {
		args = append(args, f.Source)
		where = append(where, "EXISTS (SELECT 1 FROM followup_sources s WHERE s.followup_id=f.id AND s.work_item_id=?"+strconv.Itoa(len(args))+")")
	}
	cond := " WHERE " + strings.Join(where, " AND ")
	out := &api.FollowupsList{Followups: []api.Followup{}}
	if err := m.db.QueryRow(`SELECT COUNT(*) FROM followups f LEFT JOIN work_items cw ON cw.id=f.claim_wi_id`+cond, args...).Scan(&out.Total); err != nil {
		return nil, err
	}
	limit := f.Limit
	if limit <= 0 || limit > api.FollowupListMax {
		limit = api.FollowupListMax
	}
	if f.After != "" {
		args = append(args, f.After)
		n := strconv.Itoa(len(args))
		cond += " AND (f.created_at, f.id) > (SELECT created_at, id FROM followups WHERE id=?" + n + ")"
	}
	args = append(args, limit+1)
	rows, err := m.db.Query(followupSelect+cond+" ORDER BY f.created_at, f.id LIMIT ?"+strconv.Itoa(len(args)), args...)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		it, err := scanFollowup(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out.Followups = append(out.Followups, it)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if len(out.Followups) > limit {
		out.Followups = out.Followups[:limit]
		out.Next = out.Followups[limit-1].ID
	}
	if err := attachSources(m.db, out.Followups); err != nil {
		return nil, err
	}
	return out, nil
}

// FollowupScope answers an item's project and the reporters of the work
// items that reported it (the authorization inputs of a decision on it).
func (m *FollowupManager) FollowupScope(id string) (projectID string, reporters []string, err error) {
	err = m.db.QueryRow(`SELECT project_id FROM followups WHERE id=?1`, id).Scan(&projectID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil, Fail(api.ErrCoreNotFound, "", "follow-up %s", id)
	}
	if err != nil {
		return "", nil, err
	}
	rows, err := m.db.Query(`SELECT DISTINCT w.reporter FROM followup_sources s JOIN work_items w ON w.id=s.work_item_id WHERE s.followup_id=?1`, id)
	if err != nil {
		return "", nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var r string
		if err := rows.Scan(&r); err != nil {
			return "", nil, err
		}
		reporters = append(reporters, r)
	}
	return projectID, reporters, rows.Err()
}

// Claim marks the item claimed by work item wiRef of its project. A claim
// by the same work item again changes nothing.
func (m *FollowupManager) Claim(id, callerID, wiRef string) (*api.Followup, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var projectID string
	if err := tx.QueryRow(`SELECT project_id FROM followups WHERE id=?1`, id).Scan(&projectID); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "follow-up %s", id)
		}
		return nil, err
	}
	wiID, err := resolveWith(tx, strings.TrimSpace(wiRef))
	if err != nil {
		return nil, err
	}
	if err := claimFollowupsTx(tx, []string{id}, projectID, wiID, callerID, Now()); err != nil {
		return nil, err
	}
	f, err := loadFollowup(tx, id)
	if err != nil {
		return nil, err
	}
	return f, tx.Commit()
}

// claimFollowupsTx claims ids for wiID inside tx: each must be an item of
// projectID that is unclaimed, or already claimed by wiID; one that is not
// refuses them all.
func claimFollowupsTx(tx *sql.Tx, ids []string, projectID, wiID, callerID, now string) error {
	if len(ids) > api.FollowupClaimsMax {
		return Fail(api.ErrCoreBadInput, "", "%d follow-ups claimed at once; the bound is %d", len(ids), api.FollowupClaimsMax)
	}
	var wiProject string
	err := tx.QueryRow(`SELECT project_id FROM work_items WHERE id=?1`, wiID).Scan(&wiProject)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "work item %s", wiID)
	}
	if err != nil {
		return err
	}
	if wiProject != projectID {
		return Fail(api.ErrCoreBadInput, "", "a follow-up is claimed by a work item of its own project")
	}
	for _, id := range ids {
		var proj, state, claim string
		err := tx.QueryRow(`SELECT f.project_id, `+followupEffective+`, COALESCE(f.claim_wi_id,'')
			FROM followups f LEFT JOIN work_items cw ON cw.id=f.claim_wi_id WHERE f.id=?1`, id).Scan(&proj, &state, &claim)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && proj != projectID) {
			return Fail(api.ErrCoreNotFound, "", "follow-up %s is not in this project", id)
		}
		if err != nil {
			return err
		}
		switch {
		case state == api.FollowupClaimed && claim == wiID:
			continue
		case state == api.FollowupClaimed:
			return FailExtra(api.ErrCoreConflict, "FOLLOWUP_CLAIMED", map[string]string{"followup": id, "claim_wi": claim},
				"follow-up %s is claimed by work item %s", id, claim)
		case state == api.FollowupDismissed:
			return FailExtra(api.ErrCoreConflict, "FOLLOWUP_DISMISSED", map[string]string{"followup": id},
				"follow-up %s was dismissed", id)
		}
		if _, err := tx.Exec(`UPDATE followups SET state='claimed', claim_wi_id=?2, resolved_by=?3, resolved_at=?4, updated_at=?4
			WHERE id=?1`, id, wiID, callerID, now); err != nil {
			return err
		}
	}
	return nil
}

// Dismiss marks an unclaimed item dismissed with the caller's reason; a
// dismissed one answers as it stands.
func (m *FollowupManager) Dismiss(id, callerID string, req api.FollowupDismiss) (*api.Followup, error) {
	req.Reason = strings.TrimSpace(req.Reason)
	if req.Reason == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "reason is required")
	}
	if err := followupText("reason", req.Reason, api.FollowupReasonMaxBytes, true); err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	f, err := loadFollowup(tx, id)
	if err != nil {
		return nil, err
	}
	switch f.State {
	case api.FollowupDismissed:
		return f, nil
	case api.FollowupClaimed:
		return nil, FailExtra(api.ErrCoreConflict, "FOLLOWUP_CLAIMED", map[string]string{"followup": id, "claim_wi": f.ClaimWI},
			"follow-up %s is claimed by %s", id, f.ClaimSlug)
	}
	now := Now()
	if _, err := tx.Exec(`UPDATE followups SET state='dismissed', claim_wi_id=NULL, reason=?2, resolved_by=?3, resolved_at=?4, updated_at=?4
		WHERE id=?1`, id, req.Reason, callerID, now); err != nil {
		return nil, err
	}
	if f, err = loadFollowup(tx, id); err != nil {
		return nil, err
	}
	return f, tx.Commit()
}
