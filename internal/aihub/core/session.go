package core

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

type SessionManager struct{ db *DB }

func NewSessionManager(db *DB) *SessionManager { return &SessionManager{db: db} }

type queryRower interface {
	QueryRow(query string, args ...any) *sql.Row
}

type sessionRow struct {
	Status      string
	Hash        sql.NullString
	Fingerprint sql.NullString
	Machine     sql.NullString
	StartedAt   sql.NullString
	CleanPause  bool
	BundleName  sql.NullString
	ProjectID   string
}

func sessionHeld(r *sessionRow) bool { return r.Hash.Valid && r.Hash.String != "" }

func loadSessionRow(q queryRower, wiID string) (*sessionRow, error) {
	var r sessionRow
	err := q.QueryRow(`SELECT status, session_hash, session_fingerprint, session_machine,
		session_started_at, clean_pause, bundle_name, project_id
		FROM work_items WHERE id=?1`, wiID).
		Scan(&r.Status, &r.Hash, &r.Fingerprint, &r.Machine, &r.StartedAt,
			&r.CleanPause, &r.BundleName, &r.ProjectID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "work item %s", wiID)
	}
	if err != nil {
		return nil, err
	}
	return &r, nil
}

type SessionPublic struct {
	SessionFingerprint string `json:"session_fingerprint,omitempty"`
	SessionMachine     string `json:"session_machine,omitempty"`
	SessionStartedAt   string `json:"session_started_at,omitempty"`
	CleanPause         bool   `json:"clean_pause"`
}

type WIView struct {
	api.WorkItem
	SessionPublic
	RepoInventory []RepoDecl       `json:"repo_inventory,omitempty"`
	WaitingFor    []WaitingBlocker `json:"waiting_for,omitempty"`
	Comments      []api.Comment    `json:"comments"`
	Jira          *api.JiraIssue   `json:"jira,omitempty"`
	inv           string
}

type WaitingBlocker = api.WaitingBlocker

// The relation and release predicate must be unfinishedBlockers'.
func (db *DB) waitingForBatch(ids []string) (map[string][]WaitingBlocker, error) {
	out := map[string][]WaitingBlocker{}
	if len(ids) == 0 {
		return out, nil
	}
	var placeholders []string
	var args []any
	for i, id := range ids {
		placeholders = append(placeholders, "?"+strconv.Itoa(i+1))
		args = append(args, id)
	}
	rows, err := db.Query(`SELECT e.blocked_id, p.name, b.seq, b.status, e.via
		FROM (`+waitEdgesSQL+`) e
		JOIN work_items w ON w.id = e.blocked_id
		JOIN work_items b ON b.id = e.blocker_id
		JOIN projects p ON p.id = b.project_id
		WHERE w.status='ready' AND b.status <> 'done'
		AND e.blocked_id IN (`+strings.Join(placeholders, ",")+`)
		ORDER BY b.seq, e.via DESC`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var blocked, project, status, via string
		var seq int64
		if err := rows.Scan(&blocked, &project, &seq, &status, &via); err != nil {
			return nil, err
		}
		slug := project + "#" + strconv.FormatInt(seq, 10)
		if list := out[blocked]; len(list) > 0 && list[len(list)-1].Slug == slug {
			continue
		}
		out[blocked] = append(out[blocked], WaitingBlocker{Slug: slug, Status: status, Via: via})
	}
	return out, rows.Err()
}

func resolveSessionMachine(q queryRower, machineID, callerID string) (string, error) {
	if machineID == "" {
		return "", nil
	}
	var operator string
	err := q.QueryRow(`SELECT COALESCE(operator_id,'') FROM machines WHERE id=?1`, machineID).Scan(&operator)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	if operator == "" || operator == callerID {
		return machineID, nil
	}
	return "", Fail(api.ErrAuthForbidden, "",
		"machine %s is registered to another operator; claim or attach with a --machine-id you operate", machineID)
}

// The session secret is the replay key: a claim whose answer was lost is repeated with the same secret.
func (m *SessionManager) Claim(wiID string, req api.SessionClaimRequest, callerIdentity string) (*api.SessionClaim, error) {
	if strings.TrimSpace(req.SessionID) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "session_id required (the client-minted secret)")
	}
	hash := api.SessionHashHex(req.SessionID)
	fp := api.SessionFingerprint(req.SessionID)
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	row, replay, err := claimGate(tx, wiID, req.SessionID, req.MachineID)
	if err != nil {
		return nil, err
	}
	if replay {
		return claimAnswerTx(tx, wiID, row)
	}

	machine, err := resolveSessionMachine(tx, req.MachineID, callerIdentity)
	if err != nil {
		return nil, err
	}
	now := Now()
	var machineAny any
	if machine != "" {
		machineAny = machine
	}
	res, err := tx.Exec(`UPDATE work_items SET status='running', session_hash=?1, session_fingerprint=?2,
		session_machine=?3, session_started_at=?4, clean_pause=0, assignee=?5,
		waiting_on=NULL, updated_at=?4
		WHERE id=?6 AND status='ready' AND session_hash IS NULL`,
		hash, fp, machineAny, now, callerIdentity, wiID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, Fail(api.ErrCoreConflict, "RACE_LOST", "state changed concurrently")
	}
	if err := dropAttrsTx(tx, wiID, api.ClaimForKey); err != nil {
		return nil, err
	}
	// The first-claim check must precede the session_claimed event.
	if req.LanePin != nil {
		if err := backfillLanePinTx(tx, wiID, req.LanePin, now); err != nil {
			return nil, err
		}
	}
	if err := appendEventTx(tx, wiID, now, callerIdentity, "session_claimed",
		map[string]any{"session_fingerprint": fp, "machine_id": machine}); err != nil {
		return nil, err
	}
	row, err = loadSessionRow(tx, wiID)
	if err != nil {
		return nil, err
	}
	claim, err := claimAnswerTx(tx, wiID, row)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return claim, nil
}

// Asked before the bare repo is created, so a refused claim leaves none; Claim's own transaction stays the authority.
func (m *SessionManager) ClaimGate(wiID, sessionID, machineID string) error {
	if strings.TrimSpace(sessionID) == "" {
		return Fail(api.ErrCoreBadInput, "", "session_id required (the client-minted secret)")
	}
	_, _, err := claimGate(m.db, wiID, sessionID, machineID)
	return err
}

func claimGate(q holdQuerier, wiID, sessionID, machineID string) (*sessionRow, bool, error) {
	hash := api.SessionHashHex(sessionID)
	fp := api.SessionFingerprint(sessionID)
	row, err := loadSessionRow(q, wiID)
	if err != nil {
		return nil, false, err
	}
	if sessionHeld(row) && row.Hash.String == hash {
		return row, true, nil
	}
	if claimed, err := sessionClaimedBefore(q, wiID, fp); err != nil {
		return nil, false, err
	} else if claimed {
		return nil, false, Fail(api.ErrCoreForbidden, "STALE_SESSION",
			"session %s no longer holds the work item (current holder %s)", fp, row.Fingerprint.String)
	}
	if err := diagnoseClaimGate(row); err != nil {
		return nil, false, err
	}
	if blocked, err := unfinishedBlockers(q, wiID); err != nil {
		return nil, false, err
	} else if blocked {
		return nil, false, Fail(api.ErrCoreConflict, "DEPENDENCY_BLOCKED", dependencyBlockedDetail)
	}
	if err := diagnoseClaimBundle(row); err != nil {
		return nil, false, err
	}
	if err := claimHold(q, row.ProjectID, wiID, machineID); err != nil {
		return nil, false, err
	}
	return row, false, nil
}

func claimAnswerTx(tx *sql.Tx, wiID string, row *sessionRow) (*api.SessionClaim, error) {
	claim := &api.SessionClaim{
		WorkItemID:         wiID,
		SessionFingerprint: row.Fingerprint.String,
		MachineID:          row.Machine.String,
		BundleName:         row.BundleName.String,
		ClaimedAt:          row.StartedAt.String,
	}
	var err error
	claim.Repos, err = claimReposTx(tx, wiID, row.ProjectID)
	if err != nil {
		return nil, err
	}
	claim.SealedHead, claim.SealedMachine = parkedSealTx(tx, wiID)
	return claim, nil
}

func sessionClaimedBefore(q queryRower, wiID, fp string) (bool, error) {
	var one int
	err := q.QueryRow(`SELECT 1 FROM wi_events WHERE work_item_id=?1 AND event_type='session_claimed'
		AND json_extract(payload, '$.session_fingerprint')=?2 LIMIT 1`, wiID, fp).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

const dependencyBlockedDetail = "work item has an unfinished blocking dependency or child " +
	"(only a done blocker releases; see waiting_for: remove an edge with `pf file dep rm`, " +
	"detach a child with `pf file edit <child> --parent \"\"`)"

// The order matters: terminal, then held, then status.
func diagnoseClaimGate(row *sessionRow) error {
	if isTerminal(row.Status) {
		return Fail(api.ErrCoreGone, "TERMINAL_STATE", "work item is in terminal state %s", row.Status)
	}
	if sessionHeld(row) {
		return Fail(api.ErrCoreConflict, "ALREADY_HELD",
			"the work item is already held by session %s", row.Fingerprint.String)
	}
	if row.Status != api.StatusReady {
		return Fail(api.ErrCoreConflict, "NOT_CLAIMABLE",
			"claim requires a ready work item (got %s)", row.Status)
	}
	return nil
}

func diagnoseClaimBundle(row *sessionRow) error {
	if !row.BundleName.Valid || row.BundleName.String == "" {
		return Fail(api.ErrCoreConflict, "NOT_CLAIMABLE",
			"registration-only work item (no workflow bundle) is not claimable")
	}
	return nil
}

func projectReposTx(tx queryRower, projectID string) ([]api.ProjectRepo, error) {
	var reposJSON string
	err := tx.QueryRow(`SELECT repos FROM projects WHERE id=?1`, projectID).Scan(&reposJSON)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "project %s of the work item not found", projectID)
	}
	if err != nil {
		return nil, err
	}
	repos := []api.ProjectRepo{}
	if reposJSON != "" {
		if err := json.Unmarshal([]byte(reposJSON), &repos); err != nil {
			return nil, err
		}
		if repos == nil {
			repos = []api.ProjectRepo{}
		}
	}
	return repos, nil
}

func (m *SessionManager) Verify(wiID, sessionID string) (*api.SessionVerifyResponse, error) {
	if strings.TrimSpace(sessionID) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "session_id required")
	}
	row, err := loadSessionRow(m.db, wiID)
	if err != nil {
		return nil, err
	}
	resp := &api.SessionVerifyResponse{
		WorkItemID: wiID,
		Status:     row.Status,
		CleanPause: row.CleanPause,
	}
	if sessionHeld(row) {
		resp.CurrentFingerprint = row.Fingerprint.String
		resp.Matches = api.SessionHashHex(sessionID) == row.Hash.String
	}
	return resp, nil
}

func (m *SessionManager) Attach(wiID string, req api.SessionAttachRequest, callerIdentity string) (*api.SessionClaim, error) {
	if strings.TrimSpace(req.SessionID) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "session_id required")
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	row, err := attachGate(tx, wiID, req.SessionID)
	if err != nil {
		return nil, err
	}
	machine := row.Machine.String
	if req.MachineID != "" {
		if machine, err = resolveSessionMachine(tx, req.MachineID, callerIdentity); err != nil {
			return nil, err
		}
	}
	now := Now()
	var machineAny any
	if machine != "" {
		machineAny = machine
	}
	res, err := tx.Exec(`UPDATE work_items SET status='running', session_machine=?1,
		assignee=?2, updated_at=?3
		WHERE id=?4 AND status='paused' AND session_hash=?5 AND clean_pause=0`,
		machineAny, callerIdentity, now, wiID, row.Hash.String)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, Fail(api.ErrCoreConflict, "NOT_ATTACHABLE", "state changed concurrently")
	}
	if err := appendEventTx(tx, wiID, now, callerIdentity, "session_attached",
		map[string]any{"session_fingerprint": row.Fingerprint.String, "machine_id": machine}); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &api.SessionClaim{
		WorkItemID:         wiID,
		SessionFingerprint: row.Fingerprint.String,
		MachineID:          machine,
		BundleName:         row.BundleName.String,
		ClaimedAt:          row.StartedAt.String,
	}, nil
}

func (m *SessionManager) AttachGate(wiID, sessionID string) error {
	if strings.TrimSpace(sessionID) == "" {
		return Fail(api.ErrCoreBadInput, "", "session_id required")
	}
	_, err := attachGate(m.db, wiID, sessionID)
	return err
}

func attachGate(q queryRower, wiID, sessionID string) (*sessionRow, error) {
	row, err := loadSessionRow(q, wiID)
	if err != nil {
		return nil, err
	}
	if !sessionHeld(row) || api.SessionHashHex(sessionID) != row.Hash.String {
		return nil, Fail(api.ErrCoreForbidden, "STALE_SESSION",
			"session does not match the current holder %s", row.Fingerprint.String)
	}
	if row.Status != api.StatusPaused || row.CleanPause {
		return nil, Fail(api.ErrCoreConflict, "NOT_ATTACHABLE",
			"attach requires a paused, non-clean-paused work item (got status %s, clean_pause %v)",
			row.Status, row.CleanPause)
	}
	return row, nil
}

type ForceEndGuard struct {
	Basis          string
	HolderOperator string
	Offline        *api.HolderOffline
	OfflineFloor   time.Duration
}

func (m *SessionManager) ForceEndGuarded(wiID, reason, callerIdentity string, g ForceEndGuard) error {
	if strings.TrimSpace(reason) == "" {
		return Fail(api.ErrCoreBadInput, "", "reason required")
	}
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	row, err := loadSessionRow(tx, wiID)
	if err != nil {
		return err
	}
	if isTerminal(row.Status) {
		return Fail(api.ErrCoreGone, "TERMINAL_STATE", "work item is in terminal state %s", row.Status)
	}
	if !sessionHeld(row) || !isHeldStatus(row.Status) {
		return Fail(api.ErrCoreConflict, "NOT_HELD",
			"end-session requires a running, paused or wrapping work item holding a session (got %s)", row.Status)
	}
	if err := legalTransition(doorForceEnd, row.Status, api.StatusReady); err != nil {
		return err
	}
	evidence, err := checkForceEndGuard(tx, row, g)
	if err != nil {
		return err
	}
	now := Now()
	// Fenced on the hash read above: a concurrent end or swap refuses instead of ending someone else's fresh session.
	res, err := tx.Exec(`UPDATE work_items SET status='ready', session_hash=NULL, session_fingerprint=NULL,
		session_machine=NULL, session_started_at=NULL, clean_pause=0,
		waiting_on=NULL, updated_at=?1
		WHERE id=?2 AND session_hash=?3 AND status=?4`, now, wiID, row.Hash.String, row.Status)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Fail(api.ErrCoreConflict, "RACE_LOST", "state changed concurrently")
	}
	if err := dropAttrsTx(tx, wiID, api.CurrentStepKey, parkedSealKey); err != nil {
		return err
	}
	payload := map[string]any{
		"old_session_fingerprint": row.Fingerprint.String,
		"old_machine_id":          row.Machine.String,
		"from":                    row.Status,
		"to":                      api.StatusReady,
		"reason":                  reason,
	}
	if g.Basis != "" {
		payload["basis"] = g.Basis
	}
	if evidence != nil {
		payload["evidence"] = evidence
	}
	if err := appendEventTx(tx, wiID, now, callerIdentity, "session_superseded", payload); err != nil {
		return err
	}
	if err := settleReadyTx(tx, wiID, callerIdentity, now); err != nil {
		return err
	}
	return tx.Commit()
}

func checkForceEndGuard(tx txExecer, row *sessionRow, g ForceEndGuard) (map[string]any, error) {
	if g.HolderOperator != "" {
		var operator sql.NullString
		err := tx.QueryRow(`SELECT operator_id FROM machines WHERE id=?1`, row.Machine.String).Scan(&operator)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		if row.Machine.String == "" || operator.String != g.HolderOperator {
			return nil, Fail(api.ErrAuthForbidden, "",
				"end-session requires admin, a project maintainer, the current operator of the holding machine, or holder_offline evidence of a silent holder")
		}
	}
	if g.Offline == nil {
		return nil, nil
	}
	if g.Offline.ExpectMachine != row.Machine.String || g.Offline.SessionFingerprint != row.Fingerprint.String {
		return nil, Fail(api.ErrCoreConflict, "SESSION_CHANGED",
			"the work item is held by session %s on machine %q, not the one named", row.Fingerprint.String, row.Machine.String)
	}
	var last sql.NullString
	err := tx.QueryRow(`SELECT last_heartbeat_at FROM machines WHERE id=?1`, row.Machine.String).Scan(&last)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	hb, perr := time.Parse(time.RFC3339, last.String)
	if !last.Valid || perr != nil {
		return nil, Fail(api.ErrCoreConflict, "HOLDER_NOT_OFFLINE", "machine %q has no heartbeat record to judge", row.Machine.String)
	}
	if age := time.Since(hb); age < g.OfflineFloor {
		return nil, Fail(api.ErrCoreConflict, "HOLDER_NOT_OFFLINE",
			"machine %q last heartbeat %s ago, under the %s an offline holder needs", row.Machine.String,
			age.Round(time.Second), g.OfflineFloor)
	}
	return map[string]any{
		"machine_id":        row.Machine.String,
		"last_heartbeat_at": last.String,
		"floor_seconds":     int64(g.OfflineFloor / time.Second),
	}, nil
}

const parkedSealKey = "parked_seal"

type txExecer interface {
	QueryRow(query string, args ...any) *sql.Row
	Exec(query string, args ...any) (sql.Result, error)
}

func loadAttrsTx(tx txExecer, wiID string) (map[string]any, error) {
	var raw sql.NullString
	if err := tx.QueryRow(`SELECT attrs FROM work_items WHERE id=?1`, wiID).Scan(&raw); err != nil {
		return nil, err
	}
	attrs := map[string]any{}
	if raw.Valid && raw.String != "" {
		_ = json.Unmarshal([]byte(raw.String), &attrs)
	}
	if attrs == nil {
		attrs = map[string]any{}
	}
	return attrs, nil
}

func updateAttrsTx(tx txExecer, wiID string, change func(attrs map[string]any) error) error {
	attrs, err := loadAttrsTx(tx, wiID)
	if err != nil {
		return err
	}
	before, err := json.Marshal(attrs)
	if err != nil {
		return err
	}
	if err := change(attrs); err != nil {
		return err
	}
	after, err := json.Marshal(attrs)
	if err != nil || bytes.Equal(before, after) {
		return err
	}
	_, err = tx.Exec(`UPDATE work_items SET attrs=?1 WHERE id=?2`, string(after), wiID)
	return err
}

func dropAttrsTx(tx txExecer, wiID string, keys ...string) error {
	return updateAttrsTx(tx, wiID, func(attrs map[string]any) error {
		for _, k := range keys {
			delete(attrs, k)
		}
		return nil
	})
}

func mergeAttrs(attrs, set map[string]any) {
	for k, v := range set {
		if v == nil {
			delete(attrs, k)
			continue
		}
		if k == knownRedKey {
			v = keepKnownRedWaiver(attrs, v)
		}
		attrs[k] = v
	}
}

func parkedSealTx(tx txExecer, wiID string) (head, machine string) {
	attrs, err := loadAttrsTx(tx, wiID)
	if err != nil {
		return "", ""
	}
	m, _ := attrs[parkedSealKey].(map[string]any)
	head, _ = m["head"].(string)
	machine, _ = m["machine"].(string)
	return head, machine
}

func (m *SessionManager) End(wiID string, req api.SessionEndRequest, callerIdentity string) error {
	switch req.Status {
	case api.StatusDone, api.StatusFailed, api.StatusParked, api.StatusWrapping, api.StatusDraft:
	case api.StatusPaused:
		return m.Pause(wiID, req.SessionID, req.CleanPause, req.Note, callerIdentity)
	default:
		return Fail(api.ErrCoreBadInput, "", "status must be one of wrapping|done|failed|parked|paused|draft (got %q)", req.Status)
	}
	if len(req.Attrs) > 0 {
		if req.Status != api.StatusDone {
			return Fail(api.ErrCoreBadInput, "", "attrs ride the done verdict only (got %s)", req.Status)
		}
		if err := checkAttrs(req.Attrs); err != nil {
			return err
		}
	}
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	row, err := loadSessionRow(tx, wiID)
	if err != nil {
		return err
	}
	if !sessionHeld(row) || api.SessionHashHex(req.SessionID) != row.Hash.String {
		return Fail(api.ErrCoreForbidden, "STALE_SESSION",
			"session does not match the current holder %s", row.Fingerprint.String)
	}
	if req.Status == api.StatusWrapping && row.Status == api.StatusWrapping {
		return nil
	}
	if err := legalTransition(doorSessionEnd, row.Status, req.Status); err != nil {
		return err
	}
	if req.Status == api.StatusWrapping && row.Status == api.StatusPaused && row.CleanPause {
		return Fail(api.ErrCoreConflict, "ILLEGAL_TRANSITION",
			"an operator-paused work item does not move to wrapping: resume it first")
	}
	now := Now()
	keep := req.Status == api.StatusWrapping
	sets := []string{"status=?", "updated_at=?"}
	args := []any{req.Status, now}
	if !keep {
		sets = append(sets, "session_hash=NULL", "session_fingerprint=NULL", "session_machine=NULL",
			"session_started_at=NULL", "clean_pause=0")
	}
	if isTerminal(req.Status) {
		sets = append(sets, "closed_at=?")
		args = append(args, now)
	}
	if req.Status == api.StatusParked {
		sets = append(sets, "waiting_on='owner'")
	}
	// The hash and status in the WHERE are the fence against a concurrent swap or move.
	args = append(args, wiID, row.Hash.String, row.Status)
	res, err := tx.Exec(`UPDATE work_items SET `+strings.Join(sets, ",")+` WHERE id=? AND session_hash=? AND status=?`, args...)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Fail(api.ErrCoreForbidden, "STALE_SESSION", "the session changed concurrently")
	}
	payload := map[string]any{
		"status":              req.Status,
		"session_fingerprint": row.Fingerprint.String,
	}
	if req.Note != "" {
		payload["note"] = req.Note
	}
	if keep {
		if err := appendEventTx(tx, wiID, now, callerIdentity, "session_wrapping", payload); err != nil {
			return err
		}
		return tx.Commit()
	}
	if err := updateAttrsTx(tx, wiID, func(attrs map[string]any) error {
		if err := checkKnownRedWaiver(req.Attrs, attrs); err != nil {
			return err
		}
		delete(attrs, api.CurrentStepKey)
		if req.HeadSHA != "" {
			attrs[parkedSealKey] = map[string]any{"head": req.HeadSHA, "machine": row.Machine.String}
		} else if req.Status != api.StatusParked {
			delete(attrs, parkedSealKey)
		}
		mergeAttrs(attrs, req.Attrs)
		return nil
	}); err != nil {
		return err
	}
	if req.HeadSHA != "" && req.Status == api.StatusParked {
		payload["head_sha"] = req.HeadSHA
	}
	if len(req.Attrs) > 0 {
		payload["attrs"] = slices.Sorted(maps.Keys(req.Attrs))
	}
	if err := appendEventTx(tx, wiID, now, callerIdentity, "session_ended", payload); err != nil {
		return err
	}
	if isTerminal(req.Status) {
		if err := settleClosedTx(tx, wiID, req.Status, callerIdentity, now); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (m *SessionManager) Pause(wiID, sessionID string, cleanPause bool, note, callerIdentity string) error {
	if strings.TrimSpace(sessionID) == "" {
		return Fail(api.ErrCoreBadInput, "", "session_id required")
	}
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	row, err := loadSessionRow(tx, wiID)
	if err != nil {
		return err
	}
	if !sessionHeld(row) || api.SessionHashHex(sessionID) != row.Hash.String {
		return Fail(api.ErrCoreForbidden, "STALE_SESSION",
			"session does not match the current holder %s", row.Fingerprint.String)
	}
	if row.Status != api.StatusRunning {
		return Fail(api.ErrCoreConflict, "ILLEGAL_TRANSITION",
			"pause requires a running work item (got %s)", row.Status)
	}
	now := Now()
	var cp int
	if cleanPause {
		cp = 1
	}
	res, err := tx.Exec(`UPDATE work_items SET status='paused', clean_pause=?1, updated_at=?2
		WHERE id=?3 AND session_hash=?4 AND status='running'`, cp, now, wiID, row.Hash.String)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Fail(api.ErrCoreForbidden, "STALE_SESSION", "the session changed concurrently")
	}
	if err := dropAttrsTx(tx, wiID, parkedSealKey); err != nil {
		return err
	}
	payload := map[string]any{
		"session_fingerprint": row.Fingerprint.String,
		"clean_pause":         cleanPause,
	}
	if note != "" {
		payload["note"] = note
	}
	if err := appendEventTx(tx, wiID, now, callerIdentity, "session_paused", payload); err != nil {
		return err
	}
	return tx.Commit()
}
