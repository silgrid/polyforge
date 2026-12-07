package core

// runsummaries.go: the run summaries. AIHub keeps what the holding host
// summed up and judges only its envelope: the schema tag, the size, that
// it is this work item's, and the fields the queries read. Writes come
// from the machine holding the session, before its session end clears
// the session; the same end written again replaces its row.

import (
	"bytes"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

// runSummaryWritable are the statuses a holder writes a summary in: a
// session end leaves each of them.
var runSummaryWritable = map[string]bool{api.StatusRunning: true, api.StatusPaused: true, api.StatusWrapping: true}

// RunSummaryManager owns the run_summaries table.
type RunSummaryManager struct{ db *DB }

// NewRunSummaryManager answers the manager over db.
func NewRunSummaryManager(db *DB) *RunSummaryManager { return &RunSummaryManager{db: db} }

// runSummaryEnvelope is the part of a pf-run-summary/1 document AIHub
// reads; the rest is stored as sent.
type runSummaryEnvelope struct {
	Schema    string `json:"schema"`
	WrittenAt string `json:"written_at"`
	WorkItem  struct {
		ID string `json:"id"`
	} `json:"work_item"`
	Lane struct {
		Source  string `json:"source"`
		Name    string `json:"name"`
		Version *int64 `json:"version"`
		Hash    string `json:"hash"`
	} `json:"lane"`
	Capsule struct {
		ID             string `json:"id"`
		Machine        string `json:"machine"`
		SessionEndedAt string `json:"session_ended_at"`
	} `json:"capsule"`
	Outcome struct {
		Status string `json:"status"`
	} `json:"outcome"`
}

func checkRunSummary(raw json.RawMessage, wiID, machineID string) (*runSummaryEnvelope, error) {
	if len(raw) > api.RunSummaryMaxBytes {
		return nil, Fail(api.ErrCoreTooLarge, "", "the summary is %d bytes; the bound is %d", len(raw), api.RunSummaryMaxBytes)
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, Fail(api.ErrCoreBadInput, "", "summary must be a JSON object")
	}
	var env runSummaryEnvelope
	if err := json.Unmarshal(trimmed, &env); err != nil {
		return nil, Fail(api.ErrCoreBadInput, "", "summary: %v", err)
	}
	bad := func(format string, args ...any) error {
		return Fail(api.ErrCoreBadInput, "", "summary: "+format, args...)
	}
	switch {
	case env.Schema != api.RunSummarySchema:
		return nil, bad("schema %q is not %s", env.Schema, api.RunSummarySchema)
	case env.WorkItem.ID != wiID:
		return nil, bad("work_item.id %q is not the work item written, %s", env.WorkItem.ID, wiID)
	case env.Capsule.ID == "":
		return nil, bad("capsule.id is required")
	case env.Capsule.Machine != machineID:
		return nil, bad("capsule.machine %q is not the signing machine %s", env.Capsule.Machine, machineID)
	case env.Lane.Name == "":
		return nil, bad("lane.name is required")
	case env.Lane.Source != "builtin" && env.Lane.Source != "workspace" && env.Lane.Source != "public":
		return nil, bad("lane.source %q is not builtin, workspace or public", env.Lane.Source)
	case env.Outcome.Status != api.StatusDone && env.Outcome.Status != api.StatusParked && env.Outcome.Status != api.StatusFailed:
		return nil, bad("outcome.status %q is not done, parked or failed", env.Outcome.Status)
	}
	for field, v := range map[string]string{"written_at": env.WrittenAt, "capsule.session_ended_at": env.Capsule.SessionEndedAt} {
		if _, err := time.Parse(time.RFC3339Nano, v); err != nil {
			return nil, bad("%s %q is not an RFC 3339 time", field, v)
		}
	}
	return &env, nil
}

// Write stores the summary of work item wiID that machineID, the holder
// of its session, sends: the row of the same session and outcome is
// replaced, any other end keeps its own row.
func (m *RunSummaryManager) Write(wiID, machineID string, raw json.RawMessage) (*api.RunSummaryRecord, error) {
	env, err := checkRunSummary(raw, wiID, machineID)
	if err != nil {
		return nil, err
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, raw); err != nil {
		return nil, Fail(api.ErrCoreBadInput, "", "summary: %v", err)
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var projectID, status string
	var holder, fp sql.NullString
	err = tx.QueryRow(`SELECT project_id, status, session_machine, session_fingerprint FROM work_items WHERE id=?1`, wiID).
		Scan(&projectID, &status, &holder, &fp)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "work item %s", wiID)
	}
	if err != nil {
		return nil, err
	}
	if !holder.Valid || holder.String != machineID || !fp.Valid || fp.String == "" {
		return nil, Fail(api.ErrCoreConflict, "NOT_SESSION_MACHINE", "machine %s does not hold the session of work item %s", machineID, wiID)
	}
	if !runSummaryWritable[status] {
		return nil, Fail(api.ErrCoreConflict, "", "work item %s is %s: no session end is due", wiID, status)
	}
	now := Now()
	var version any
	if env.Lane.Version != nil {
		version = *env.Lane.Version
	}
	rec := &api.RunSummaryRecord{WorkItemID: wiID, CapsuleID: env.Capsule.ID, Outcome: env.Outcome.Status, WrittenAt: env.WrittenAt}
	err = tx.QueryRow(`SELECT id FROM run_summaries WHERE work_item_id=?1 AND session_fingerprint=?2 AND outcome=?3`,
		wiID, fp.String, env.Outcome.Status).Scan(&rec.ID)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		if rec.ID, err = NewID("rsm_"); err != nil {
			return nil, err
		}
		_, err = tx.Exec(`INSERT INTO run_summaries(id, work_item_id, project_id, capsule_id, session_fingerprint, outcome,
			lane_name, lane_source, lane_version, lane_hash, session_ended_at, written_at, machine_id, summary, created_at, updated_at)
			VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?15)`,
			rec.ID, wiID, projectID, env.Capsule.ID, fp.String, env.Outcome.Status, env.Lane.Name, env.Lane.Source, version,
			env.Lane.Hash, env.Capsule.SessionEndedAt, env.WrittenAt, machineID, compact.String(), now)
		rec.Created = true
	case err == nil:
		_, err = tx.Exec(`UPDATE run_summaries SET capsule_id=?2, lane_name=?3, lane_source=?4, lane_version=?5, lane_hash=?6,
			session_ended_at=?7, written_at=?8, machine_id=?9, summary=?10, updated_at=?11 WHERE id=?1`,
			rec.ID, env.Capsule.ID, env.Lane.Name, env.Lane.Source, version, env.Lane.Hash, env.Capsule.SessionEndedAt,
			env.WrittenAt, machineID, compact.String(), now)
	}
	if err != nil {
		return nil, err
	}
	return rec, tx.Commit()
}

// RunSummaryFilter selects one lane's summaries. Projects nil reads every
// project; an empty non-nil list reads none. Since and Until bound the
// session end (inclusive, RFC 3339 text). After is a previous page's
// cursor.
type RunSummaryFilter struct {
	Lane         string
	Projects     []string
	Since, Until string
	After        string
	Limit        int
}

// RunSummaryRow is one stored summary with its work item's slug and
// project name; Summary is the document as the host sent it.
type RunSummaryRow struct {
	ID         string          `json:"id"`
	WorkItemID string          `json:"work_item_id"`
	Slug       string          `json:"slug"`
	Project    string          `json:"project"`
	CapsuleID  string          `json:"capsule_id"`
	WrittenAt  string          `json:"written_at"`
	Summary    json.RawMessage `json:"summary"`
}

// RunSummaryPageMax bounds one page.
const RunSummaryPageMax = 200

// List answers one page of the lane's summaries, newest session end first
// (ties by id), and the next page's cursor ("" on the last page).
func (m *RunSummaryManager) List(f RunSummaryFilter) ([]RunSummaryRow, string, error) {
	out := []RunSummaryRow{}
	if f.Projects != nil && len(f.Projects) == 0 {
		return out, "", nil
	}
	if f.Limit <= 0 || f.Limit > RunSummaryPageMax {
		f.Limit = RunSummaryPageMax
	}
	where := []string{"r.lane_name=?"}
	args := []any{f.Lane}
	if f.Since != "" {
		where, args = append(where, "r.session_ended_at>=?"), append(args, f.Since)
	}
	if f.Until != "" {
		where, args = append(where, "r.session_ended_at<=?"), append(args, f.Until)
	}
	if f.Projects != nil {
		where = append(where, "r.project_id IN (?"+strings.Repeat(",?", len(f.Projects)-1)+")")
		for _, p := range f.Projects {
			args = append(args, p)
		}
	}
	if f.After != "" {
		ended, id, err := runSummaryCursor(f.After)
		if err != nil {
			return nil, "", err
		}
		where = append(where, "(r.session_ended_at<? OR (r.session_ended_at=? AND r.id<?))")
		args = append(args, ended, ended, id)
	}
	rows, err := m.db.Query(`SELECT r.id, r.work_item_id, p.name, w.seq, r.capsule_id, r.written_at, r.session_ended_at, r.summary
		FROM run_summaries r JOIN work_items w ON w.id=r.work_item_id JOIN projects p ON p.id=r.project_id
		WHERE `+strings.Join(where, " AND ")+` ORDER BY r.session_ended_at DESC, r.id DESC LIMIT ?`, append(args, f.Limit+1)...)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	var ended []string
	for rows.Next() {
		var row RunSummaryRow
		var seq int64
		var at, summary string
		if err := rows.Scan(&row.ID, &row.WorkItemID, &row.Project, &seq, &row.CapsuleID, &row.WrittenAt, &at, &summary); err != nil {
			return nil, "", err
		}
		ended = append(ended, at)
		row.Slug = row.Project + "#" + strconv.FormatInt(seq, 10)
		row.Summary = json.RawMessage(summary)
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		return nil, "", err
	}
	if len(out) <= f.Limit {
		return out, "", nil
	}
	out = out[:f.Limit]
	last := f.Limit - 1
	return out, base64.RawURLEncoding.EncodeToString([]byte(ended[last] + "\n" + out[last].ID)), nil
}

// runSummaryCursor reads a cursor List made; anything else is CORE-400.
func runSummaryCursor(c string) (string, string, error) {
	raw, err := base64.RawURLEncoding.DecodeString(c)
	ended, id, ok := strings.Cut(string(raw), "\n")
	if err != nil || !ok || ended == "" || id == "" {
		return "", "", Fail(api.ErrCoreBadInput, "", "after %q is not a cursor this list made", c)
	}
	return ended, id, nil
}
