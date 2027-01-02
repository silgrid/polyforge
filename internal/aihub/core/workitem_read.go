package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
)

func (m *WIManager) Resolve(idOrSlug string) (string, error) {
	return resolveWith(m.db, idOrSlug)
}

// A transaction must resolve on its own connection: the store has only one.
func resolveWith(q queryRower, idOrSlug string) (string, error) {
	if strings.HasPrefix(idOrSlug, "wi_") && !strings.ContainsAny(idOrSlug, "#-") {
		return idOrSlug, nil
	}
	project, seqStr, ok := splitSlug(idOrSlug, '#')
	if !ok {
		project, seqStr, ok = splitSlug(idOrSlug, '-')
	}
	if !ok {
		return "", Fail(api.ErrCoreNotFound, "", "work item %s", idOrSlug)
	}
	seq, err := strconv.ParseInt(seqStr, 10, 64)
	if err != nil {
		return "", Fail(api.ErrCoreNotFound, "", "work item %s", idOrSlug)
	}
	var id string
	err = q.QueryRow(`SELECT w.id FROM work_items w JOIN projects p ON p.id=w.project_id
		WHERE p.name=?1 AND w.seq=?2`, project, seq).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", Fail(api.ErrCoreNotFound, "", "work item %s", idOrSlug)
	}
	if err != nil {
		return "", err
	}
	return id, nil
}

// At the last separator: a project name may contain "-" itself.
func splitSlug(value string, sep byte) (string, string, bool) {
	i := strings.LastIndexByte(value, sep)
	if i <= 0 || i == len(value)-1 {
		return "", "", false
	}
	return value[:i], value[i+1:], true
}

type GetOptions struct {
	IncludeEvents bool
}

func (m *WIManager) Get(idOrSlug string, opts GetOptions) (*WIView, error) {
	id, err := m.Resolve(idOrSlug)
	if err != nil {
		return nil, err
	}
	wi, err := m.load(id)
	if err != nil {
		return nil, err
	}
	if opts.IncludeEvents {
		events, eerr := m.Events(id)
		if eerr != nil {
			return nil, eerr
		}
		wi.Attrs["events"] = events
	}
	return wi, nil
}

// The columns are in scanWorkItem's order.
const wiSelectCols = `SELECT w.id, w.seq, w.project_id, p.name, w.goal, w.content, w.parent_id,
	w.status, w.priority, w.milestone, w.labels, w.attrs, w.reporter, w.assignee, w.waiting_on,
	w.bundle_name, w.created_at, w.updated_at, w.closed_at,
	w.session_fingerprint, w.session_machine, w.session_started_at, w.clean_pause, w.source, w.repo_inventory, w.lane_pin`

const wiFrom = ` FROM work_items w JOIN projects p ON p.id=w.project_id`

func scanWorkItem(scan func(dest ...any) error, extra ...any) (*WIView, error) {
	var v WIView
	wi := &v.WorkItem
	var content, parent, milestone, assignee, waitingOn, bundle, closed sql.NullString
	var fp, machine, started, inv, pin sql.NullString
	var labels, attrs string
	dest := append([]any{&wi.ID, &wi.Seq, &wi.ProjectID, &wi.ProjectName, &wi.Goal, &content, &parent,
		&wi.Status, &wi.Priority, &milestone, &labels, &attrs, &wi.Reporter, &assignee, &waitingOn,
		&bundle, &wi.CreatedAt, &wi.UpdatedAt, &closed,
		&fp, &machine, &started, &v.CleanPause, &wi.Source, &inv, &pin}, extra...)
	if err := scan(dest...); err != nil {
		return nil, err
	}
	wi.Slug = wi.ProjectName + "#" + strconv.FormatInt(wi.Seq, 10)
	wi.Content = nullStringPtr(content)
	wi.ParentID = nullStringPtr(parent)
	wi.Milestone = nullStringPtr(milestone)
	wi.Assignee = nullStringPtr(assignee)
	wi.WaitingOn = nullStringPtr(waitingOn)
	wi.BundleName = nullStringPtr(bundle)
	wi.ClosedAt = nullStringPtr(closed)
	wi.LanePin = parseLanePin(pin)
	_ = json.Unmarshal([]byte(labels), &wi.Labels)
	if wi.Labels == nil {
		wi.Labels = []string{}
	}
	_ = json.Unmarshal([]byte(attrs), &wi.Attrs)
	if wi.Attrs == nil {
		wi.Attrs = map[string]any{}
	}
	v.SessionFingerprint, v.SessionMachine, v.SessionStartedAt = fp.String, machine.String, started.String
	v.inv = inv.String
	return &v, nil
}

func nullStringPtr(v sql.NullString) *string {
	if !v.Valid {
		return nil
	}
	s := v.String
	return &s
}

func (m *WIManager) load(id string) (*WIView, error) {
	v, err := scanWorkItem(m.db.QueryRow(wiSelectCols+wiFrom+` WHERE w.id=?1`, id).Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "work item %s", id)
	}
	if err != nil {
		return nil, err
	}
	if v.RepoInventory, err = parseInventory(v.inv); err != nil {
		return nil, err
	}
	waiting, err := m.db.waitingForBatch([]string{id})
	if err != nil {
		return nil, err
	}
	v.WaitingFor = waiting[id]
	if v.Comments, err = m.Comments(id); err != nil {
		return nil, err
	}
	if v.Jira, err = m.db.jiraIssue(id); err != nil {
		return nil, err
	}
	return v, nil
}

type Event struct {
	ID        int64           `json:"id"`
	CreatedAt string          `json:"created_at"`
	Actor     string          `json:"actor,omitempty"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
}

func (m *WIManager) Events(wiID string) ([]Event, error) {
	rows, err := m.db.Query(`SELECT id, created_at, COALESCE(actor,''), event_type, payload
		FROM wi_events WHERE work_item_id=?1 ORDER BY id`, wiID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Event
	for rows.Next() {
		var e Event
		var payload string
		if err := rows.Scan(&e.ID, &e.CreatedAt, &e.Actor, &e.Type, &payload); err != nil {
			return nil, err
		}
		e.Payload = json.RawMessage(payload)
		out = append(out, e)
	}
	return out, rows.Err()
}

func appendEventTx(tx *sql.Tx, wiID, at, actor, eventType string, payload map[string]any) error {
	var pb []byte
	if payload == nil {
		pb = []byte("{}")
	} else {
		pb, _ = json.Marshal(payload)
	}
	var actorAny any
	if actor != "" {
		actorAny = actor
	}
	_, err := tx.Exec(`INSERT INTO wi_events(work_item_id, created_at, actor, event_type, payload)
		VALUES (?1,?2,?3,?4,?5)`, wiID, at, actorAny, eventType, string(pb))
	return err
}
