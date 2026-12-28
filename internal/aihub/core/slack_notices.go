package core

import (
	"encoding/json"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/secretpat"
)

// SlackNotice is one end or passed plan review of a work item. Outcome is done, failed or needs_owner; Detail is the
// first line of its wrap report or why it failed, and Secret says that it was left out for looking like a credential.
type SlackNotice struct {
	EventID                int64
	Outcome, Title, Detail string
	Secret                 bool
}

// Notices is what userID has not been told yet, and the last event it covers: 0 when nothing happened since.
func (m *SlackManager) Notices(userID string) ([]SlackNotice, int64, error) {
	var from, upTo int64
	if err := m.db.QueryRow(`SELECT event_id, (SELECT COALESCE(MAX(id),0) FROM wi_events) FROM slack_users WHERE user_id=?1`,
		userID).Scan(&from, &upTo); err != nil {
		return nil, 0, err
	}
	if from >= upTo {
		return nil, 0, nil
	}
	rows, err := m.db.Query(`SELECT e.id, w.id, COALESCE(json_extract(e.payload,'$.to'), json_extract(e.payload,'$.status')),
			`+slackTitleSQL+`, w.reporter, COALESCE(w.assignee,''), w.attrs,
			COALESCE((SELECT json_extract(r.summary,'$.outcome.reason') FROM run_summaries r WHERE r.work_item_id=w.id
				AND r.outcome='failed' AND r.session_fingerprint=json_extract(e.payload,'$.session_fingerprint')),'')
		FROM wi_events e JOIN work_items w ON w.id=e.work_item_id JOIN projects p ON p.id=w.project_id
		JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=?1
		WHERE e.id>?2 AND e.id<=?3 AND (
			(e.event_type='session_ended' AND json_extract(e.payload,'$.status') IN ('done','failed')) OR
			(e.event_type='status_changed' AND json_extract(e.payload,'$.note')='plan review' AND json_extract(e.payload,'$.to')='needs_owner'))
		ORDER BY e.id`, userID, from, upTo)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	type event struct {
		SlackNotice
		wi, executor string
	}
	var events []event
	for rows.Next() {
		var e event
		var reporter, assignee, attrsText, reason string
		if err := rows.Scan(&e.EventID, &e.wi, &e.Outcome, &e.Title, &reporter, &assignee, &attrsText, &reason); err != nil {
			return nil, 0, err
		}
		attrs := map[string]any{}
		_ = json.Unmarshal([]byte(attrsText), &attrs)
		e.executor = executorOf(reporter, &assignee, attrs)
		switch e.Outcome {
		case api.StatusDone:
			e.Detail = conclusionOf(attrsText)
		case api.StatusFailed:
			e.Detail = reason
		}
		if _, e.Secret = secretpat.Scan(e.Detail); e.Secret {
			e.Detail = ""
		}
		events = append(events, e)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	var out []SlackNotice
	for _, e := range events {
		who := e.executor
		if e.Outcome != api.StatusNeedsOwner {
			_, operator, err := (&WIManager{db: m.db}).HolderMachine(e.wi)
			if err != nil {
				return nil, 0, err
			}
			if operator != "" {
				who = operator
			}
		}
		if who == userID {
			out = append(out, e.SlackNotice)
		}
	}
	return out, upTo, nil
}

// Told records that p knows of everything up to eventID.
func (m *SlackManager) Told(p SlackPerson, eventID int64) error {
	_, err := m.db.Exec(`UPDATE slack_users SET event_id=?2 WHERE user_id=?1 AND event_id<?2`, p.UserID, eventID)
	return err
}
