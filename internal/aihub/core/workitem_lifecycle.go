package core

import (
	"database/sql"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/silgrid/polyforge/internal/common/api"
)

func (m *WIManager) Cancel(idOrSlug string, actor string, req api.CancelRequest) (*WIView, error) {
	id, err := m.Resolve(idOrSlug)
	if err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var status string
	if err := tx.QueryRow(`SELECT status FROM work_items WHERE id=?1`, id).Scan(&status); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "work item %s", id)
		}
		return nil, err
	}
	if isTerminal(status) {
		return nil, Fail(api.ErrCoreGone, "TERMINAL_STATE", "work item is already terminal (%s)", status)
	}
	if status == api.StatusRunning || status == api.StatusWrapping {
		return nil, Fail(api.ErrCoreConflict, "", "%s work item: end its session (pause or force-end) before cancelling", status)
	}
	if err := legalTransition(doorCancel, status, api.StatusCanceled); err != nil {
		return nil, err
	}
	cancelable := fromStatuses(doorCancel, api.StatusCanceled)
	if req.Basis == api.BasisHolderOperator {
		if status != api.StatusParked {
			return nil, Fail(api.ErrCoreConflict, "", "state changed concurrently")
		}
		cancelable = []any{api.StatusParked}
	}
	now := Now()
	// The session is cleared with the status: a terminal work item must never stay held.
	res, err := tx.Exec(`UPDATE work_items SET status=?, closed_at=?, updated_at=?,
		waiting_on=NULL, session_hash=NULL, session_fingerprint=NULL, session_machine=NULL,
		session_started_at=NULL, clean_pause=0
		WHERE id=? AND status IN (`+placeholders(len(cancelable))+`)`,
		append([]any{api.StatusCanceled, now, now, id}, cancelable...)...)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, Fail(api.ErrCoreConflict, "", "state changed concurrently")
	}
	if err := dropAttrsTx(tx, id, api.CurrentStepKey, parkedSealKey); err != nil {
		return nil, err
	}
	var body map[string]any
	if req.Reason != "" || req.QuestionID != "" {
		body = map[string]any{"reason": req.Reason, "question_id": req.QuestionID}
	}
	body = withHolderBasis(body, req.Basis, req.MachineID)
	if err := appendEventTx(tx, id, now, actor, "work_item_canceled", body); err != nil {
		return nil, err
	}
	if err := settleClosedTx(tx, id, api.StatusCanceled, actor, now); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.load(id)
}

func placeholders(n int) string {
	return strings.TrimSuffix(strings.Repeat("?,", n), ",")
}

func (m *WIManager) Wrap(idOrSlug, actor string, opts api.WrapRequest) (*WIView, error) {
	id, err := m.Resolve(idOrSlug)
	if err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var status string
	var bundle, session sql.NullString
	if err := tx.QueryRow(`SELECT status, bundle_name, session_hash FROM work_items WHERE id=?1`, id).
		Scan(&status, &bundle, &session); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "work item %s", id)
		}
		return nil, err
	}
	if isTerminal(status) {
		return nil, Fail(api.ErrCoreGone, "TERMINAL_STATE", "work item is already terminal (%s)", status)
	}
	if isHeldStatus(status) || session.Valid {
		return nil, Fail(api.ErrCoreConflict, "", "a session holds this work item (%s): its daemon wraps it", status)
	}
	if bundle.Valid && bundle.String != "" && status != api.StatusParked {
		return nil, Fail(api.ErrCoreConflict, "",
			"work item has bundle %q: an execution ticket is wrapped by the daemon running it, not by the hub", bundle.String)
	}
	var open int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM work_items WHERE parent_id=?1 AND status NOT IN (?2,?3,?4)`,
		id, api.StatusDone, api.StatusFailed, api.StatusCanceled).Scan(&open); err != nil {
		return nil, err
	}
	if open > 0 {
		return nil, Fail(api.ErrCoreConflict, "OPEN_CHILDREN",
			"work item has %d child ticket(s) that are not terminal: wrap it after they are done, failed or canceled", open)
	}
	to := api.StatusDone
	if err := legalTransition(doorWrap, status, to); err != nil {
		return nil, err
	}
	wrappable := fromStatuses(doorWrap, to)
	now := Now()
	res, err := tx.Exec(`UPDATE work_items SET status=?, closed_at=?, updated_at=?,
		waiting_on=NULL, clean_pause=0
		WHERE id=? AND status IN (`+placeholders(len(wrappable))+`) AND session_hash IS NULL
		AND (bundle_name IS NULL OR bundle_name='' OR status=?)`,
		append(append([]any{to, now, now, id}, wrappable...), api.StatusParked)...)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, Fail(api.ErrCoreConflict, "", "state changed concurrently")
	}
	if err := dropAttrsTx(tx, id, api.CurrentStepKey, parkedSealKey); err != nil {
		return nil, err
	}
	payload := map[string]any{"status": to}
	if opts.Note != "" {
		payload["note"] = opts.Note
	}
	if err := appendEventTx(tx, id, now, actor, "work_item_closed", payload); err != nil {
		return nil, err
	}
	if err := settleClosedTx(tx, id, to, actor, now); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.load(id)
}

func (m *WIManager) HolderMachine(wiID string) (machineID, operatorID string, err error) {
	err = m.db.QueryRow(`SELECT COALESCE(json_extract(payload,'$.machine_id'),'') FROM wi_events
		WHERE work_item_id=?1 AND event_type IN ('session_claimed','session_attached')
		ORDER BY id DESC LIMIT 1`, wiID).Scan(&machineID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && machineID == "") {
		return "", "", nil
	}
	if err != nil {
		return "", "", err
	}
	err = m.db.QueryRow(`SELECT COALESCE(operator_id,'') FROM machines WHERE id=?1`, machineID).Scan(&operatorID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && operatorID == "") {
		return "", "", nil
	}
	if err != nil {
		return "", "", err
	}
	return machineID, operatorID, nil
}

func withHolderBasis(body map[string]any, basis, machineID string) map[string]any {
	if basis != api.BasisHolderOperator || machineID == "" {
		return body
	}
	if body == nil {
		body = map[string]any{}
	}
	body["basis"] = basis
	body["machine_id"] = machineID
	return body
}

func (m *WIManager) ResumeParked(idOrSlug string, actor string, opts api.ResumeParkedRequest) (*WIView, error) {
	id, err := m.Resolve(idOrSlug)
	if err != nil {
		return nil, err
	}
	if opts.To != api.StatusReady && opts.To != api.StatusDraft {
		return nil, Fail(api.ErrCoreBadInput, "", "to must be ready or draft (got %q)", opts.To)
	}
	if utf8.RuneCountInString(opts.Note) > api.ResumeNoteMaxRunes {
		return nil, Fail(api.ErrCoreBadInput, "", "note is over %d characters", api.ResumeNoteMaxRunes)
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var status string
	var session sql.NullString
	if err := tx.QueryRow(`SELECT status, session_hash FROM work_items WHERE id=?1`, id).
		Scan(&status, &session); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "work item %s", id)
		}
		return nil, err
	}
	if isTerminal(status) {
		return nil, Fail(api.ErrCoreGone, "TERMINAL_STATE", "work item is in terminal state %s", status)
	}
	if status != api.StatusParked {
		return nil, Fail(api.ErrCoreConflict, "NOT_PARKED",
			"resume-parked requires a parked work item (got %s)", status)
	}
	if err := legalTransition(doorResumeParked, status, opts.To); err != nil {
		return nil, err
	}
	if session.Valid && session.String != "" {
		return nil, Fail(api.ErrCoreConflict, "SESSION_HELD",
			"a parked work item must carry no session; refuse rather than orphan the holder")
	}
	now := Now()
	res, err := tx.Exec(`UPDATE work_items SET status=?, waiting_on=NULL, updated_at=?
		WHERE id=? AND status=?`, opts.To, now, id, api.StatusParked)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, Fail(api.ErrCoreConflict, "", "state changed concurrently")
	}
	payload := map[string]any{"from": api.StatusParked, "to": opts.To}
	if opts.Note != "" {
		payload["note"] = opts.Note
	}
	head, machine := parkedSealTx(tx, id)
	switch {
	case head != "" && opts.To == api.StatusDraft:
		if err := dropAttrsTx(tx, id, parkedSealKey); err != nil {
			return nil, err
		}
		payload["seal_cleared"] = true
	case head != "" && opts.AcceptLostWork:
		if err := dropAttrsTx(tx, id, parkedSealKey); err != nil {
			return nil, err
		}
		if err := appendEventTx(tx, id, now, actor, "parked_seal_abandoned",
			map[string]any{"head_sha": head, "machine_id": machine}); err != nil {
			return nil, err
		}
	}
	if err := appendEventTx(tx, id, now, actor, "wi_resumed", withHolderBasis(payload, opts.Basis, opts.MachineID)); err != nil {
		return nil, err
	}
	if opts.To == api.StatusReady {
		if err := settleReadyTx(tx, id, actor, now); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.load(id)
}

func (m *WIManager) Transition(idOrSlug, actor string, req api.TransitionRequest) (*WIView, error) {
	id, err := m.Resolve(idOrSlug)
	if err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	now := Now()
	if err := transitionTx(tx, id, req, actor, now); err != nil {
		return nil, err
	}
	if req.To == api.StatusReady {
		if err := settleReadyTx(tx, id, actor, now); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.load(id)
}

func transitionTx(tx *sql.Tx, id string, req api.TransitionRequest, actor, now string) error {
	if !api.ValidStatus(req.From) || !api.ValidStatus(req.To) {
		return Fail(api.ErrCoreBadInput, "", "transition from %q to %q: unknown status", req.From, req.To)
	}
	if err := legalTransition(doorTransition, req.From, req.To); err != nil {
		return err
	}
	var status string
	err := tx.QueryRow(`SELECT status FROM work_items WHERE id=?1`, id).Scan(&status)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "work item %s", id)
	}
	if err != nil {
		return err
	}
	if status != req.From {
		return Fail(api.ErrCoreConflict, "STATUS_CHANGED", "work item %s is %s, not %s", id, status, req.From)
	}
	res, err := tx.Exec(`UPDATE work_items SET status=?1, updated_at=?2,
		waiting_on = CASE WHEN ?1='needs_owner' THEN 'owner' WHEN waiting_on='owner' THEN NULL ELSE waiting_on END
		WHERE id=?3 AND status=?4 AND session_hash IS NULL`, req.To, now, id, req.From)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Fail(api.ErrCoreConflict, "STATUS_CHANGED", "work item %s changed concurrently", id)
	}
	payload := map[string]any{"from": req.From, "to": req.To}
	if req.Note != "" {
		payload["note"] = req.Note
	}
	if req.Basis != "" {
		payload["basis"] = req.Basis
	}
	if req.Approve {
		payload["approved"] = true
	}
	return appendEventTx(tx, id, now, actor, "status_changed", payload)
}
