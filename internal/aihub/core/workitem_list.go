package core

import (
	"encoding/base64"
	"strconv"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

type ListFilters struct {
	Project   string
	Status    string
	Source    string
	Assignee  string
	Priority  string
	Milestone string
	Bundle    string
	Attrs     []AttrMatch
	Parent    string
	Limit     int
	After     string
	// nil = no narrowing, a non-nil empty set = nothing readable.
	ReadableProjects []string
	Mine             string
	Me               string
}

func CheckMine(mine string) error {
	switch mine {
	case "", api.MineReported, api.MineAssigned, api.MineRan, api.MineAny:
		return nil
	}
	return Fail(api.ErrCoreBadInput, "", "mine must be %s, %s, %s or %s (got %q)",
		api.MineReported, api.MineAssigned, api.MineRan, api.MineAny, mine)
}

const mineRanSQL = `w.session_machine IN (SELECT id FROM machines WHERE operator_id=?)`

const maxListLimit = 1000

const defaultListLimit = 500

// Paging is a keyset walk on (created_at, id), both fixed at create; the readable-project narrowing runs before the
// LIMIT, or newer unreadable rows could fill the page.
func (m *WIManager) List(f ListFilters) ([]WIView, string, error) {
	var afterAt, afterID string
	if f.After != "" {
		var ok bool
		if afterAt, afterID, ok = decodeListCursor(f.After); !ok {
			return nil, "", Fail(api.ErrCoreBadInput, "", "invalid cursor: pass the next_cursor of a previous page")
		}
	}
	if err := CheckMine(f.Mine); err != nil {
		return nil, "", err
	}
	if f.ReadableProjects != nil && len(f.ReadableProjects) == 0 {
		return []WIView{}, "", nil
	}
	q := wiSelectCols + wiFrom + ` WHERE p.deleted_at IS NULL`
	var args []any
	if f.Project != "" {
		q += ` AND (p.name=? OR p.id=?)`
		args = append(args, f.Project, f.Project)
	}
	if f.Status != "" {
		if !api.ValidStatus(f.Status) {
			return nil, "", Fail(api.ErrCoreBadInput, "", "unknown status %q (one of %s)", f.Status, strings.Join(api.Statuses, ", "))
		}
		q += ` AND w.status=?`
		args = append(args, f.Status)
	}
	if f.Source != "" {
		switch {
		case f.Source == "schedule":
			q += ` AND w.source GLOB 'schedule:*'`
		case api.KnownSource(f.Source):
			q += ` AND w.source=?`
			args = append(args, f.Source)
		default:
			return nil, "", Fail(api.ErrCoreBadInput, "", "unknown source %q (human, ai, butler, schedule or schedule:<name>)", f.Source)
		}
	}
	if f.Assignee != "" {
		q += ` AND w.assignee=?`
		args = append(args, f.Assignee)
	}
	if f.Priority != "" {
		q += ` AND w.priority=?`
		args = append(args, f.Priority)
	}
	if f.Milestone != "" {
		q += ` AND w.milestone=?`
		args = append(args, f.Milestone)
	}
	if f.Bundle != "" {
		q += ` AND w.bundle_name=?`
		args = append(args, f.Bundle)
	}
	if f.Parent != "" {
		q += ` AND w.parent_id=?`
		args = append(args, f.Parent)
	}
	for _, a := range f.Attrs {
		q += ` AND json_extract(w.attrs, ?)=?`
		args = append(args, jsonPath(a.Path), a.Value)
	}
	switch f.Mine {
	case api.MineReported:
		q += ` AND w.reporter=?`
		args = append(args, f.Me)
	case api.MineAssigned:
		q += ` AND w.assignee=?`
		args = append(args, f.Me)
	case api.MineRan:
		q += ` AND ` + mineRanSQL
		args = append(args, f.Me)
	case api.MineAny:
		q += ` AND (w.reporter=? OR w.assignee=? OR ` + mineRanSQL + `)`
		args = append(args, f.Me, f.Me, f.Me)
	}
	if f.ReadableProjects != nil {
		q += ` AND w.project_id IN (`
		for i, p := range f.ReadableProjects {
			if i > 0 {
				q += `,`
			}
			q += `?`
			args = append(args, p)
		}
		q += `)`
	}
	if f.After != "" {
		q += ` AND (w.created_at < ? OR (w.created_at = ? AND w.id < ?))`
		args = append(args, afterAt, afterAt, afterID)
	}
	q += ` ORDER BY w.created_at DESC, w.id DESC LIMIT ?`
	limit := f.Limit
	if limit <= 0 {
		limit = defaultListLimit
	}
	if limit > maxListLimit {
		limit = maxListLimit
	}
	args = append(args, limit+1)
	rows, err := m.db.Query(q, args...)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	out := []WIView{}
	ids := []string{}
	for rows.Next() {
		v, err := scanWorkItem(rows.Scan)
		if err != nil {
			return nil, "", err
		}
		out = append(out, *v)
		ids = append(ids, v.ID)
	}
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	rows.Close()
	next := ""
	if len(out) > limit {
		out, ids = out[:limit], ids[:limit]
		next = encodeListCursor(out[limit-1].CreatedAt, out[limit-1].ID)
	}
	waiting, err := m.db.waitingForBatch(ids)
	if err != nil {
		return nil, "", err
	}
	for i := range out {
		out[i].WaitingFor = waiting[out[i].ID]
	}
	return out, next, nil
}

// Versions the cursor's encoding, so another list's cursor is refused, never misread.
const listCursorTag = "wil1"

func encodeListCursor(createdAt, id string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(listCursorTag + "|" + createdAt + "|" + id))
}

func decodeListCursor(cursor string) (createdAt, id string, ok bool) {
	raw, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil {
		return "", "", false
	}
	parts := strings.Split(string(raw), "|")
	if len(parts) != 3 || parts[0] != listCursorTag || !strings.HasPrefix(parts[2], "wi_") {
		return "", "", false
	}
	if _, err := time.Parse(time.RFC3339Nano, parts[1]); err != nil {
		return "", "", false
	}
	return parts[1], parts[2], true
}

func (m *WIManager) ChildCounts(ids []string) (map[string]int, error) {
	out := map[string]int{}
	if len(ids) == 0 {
		return out, nil
	}
	placeholders := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		placeholders[i] = "?" + strconv.Itoa(i+1)
		args[i] = id
	}
	rows, err := m.db.Query(`SELECT parent_id, COUNT(*) FROM work_items
		WHERE parent_id IN (`+strings.Join(placeholders, ",")+`) GROUP BY parent_id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var n int
		if err := rows.Scan(&id, &n); err != nil {
			return nil, err
		}
		out[id] = n
	}
	return out, rows.Err()
}

type WIOwner struct {
	ProjectID   string
	ProjectName string
	Seq         int64
	Reporter    string
	Assignee    string
	Deleted     bool
}

const ownersChunk = 500

func (m *WIManager) Owners(ids []string) (map[string]WIOwner, error) {
	out := map[string]WIOwner{}
	for len(ids) > 0 {
		n := min(len(ids), ownersChunk)
		chunk := ids[:n]
		ids = ids[n:]
		placeholders := make([]string, len(chunk))
		args := make([]any, len(chunk))
		for i, id := range chunk {
			placeholders[i] = "?" + strconv.Itoa(i+1)
			args[i] = id
		}
		rows, err := m.db.Query(`SELECT w.id, w.project_id, p.name, w.seq, w.reporter, COALESCE(w.assignee,''), p.deleted_at IS NOT NULL
			FROM work_items w JOIN projects p ON p.id = w.project_id
			WHERE w.id IN (`+strings.Join(placeholders, ",")+`)`, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id string
			var o WIOwner
			if err := rows.Scan(&id, &o.ProjectID, &o.ProjectName, &o.Seq, &o.Reporter, &o.Assignee, &o.Deleted); err != nil {
				rows.Close()
				return nil, err
			}
			out[id] = o
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

func SummaryOf(v WIView, children int) api.WorkItemSummary {
	content := ""
	if v.Content != nil {
		content = *v.Content
	}
	waitingOn := ""
	if v.WaitingOn != nil {
		waitingOn = *v.WaitingOn
	}
	return api.WorkItemSummary{
		ID: v.ID, Slug: v.Slug, Seq: v.Seq, ProjectName: v.ProjectName, Goal: v.Goal,
		Status: v.Status, Priority: v.Priority, ParentID: v.ParentID,
		Reporter: v.Reporter, Assignee: v.Assignee, BundleName: v.BundleName, Source: v.Source,
		CreatedAt: v.CreatedAt, UpdatedAt: v.UpdatedAt, ClosedAt: v.ClosedAt,
		SessionFingerprint: v.SessionFingerprint, SessionMachine: v.SessionMachine,
		SessionStartedAt: v.SessionStartedAt, LeaseProjection: v.LeaseProjection,
		WaitingOn: waitingOn, WaitingFor: v.WaitingFor, ContentFacts: api.ContentFactsOf(content), ChildCount: children,
	}
}
