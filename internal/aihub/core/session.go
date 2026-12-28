package core

// Who holds a work item: the one session whose secret the hub knows only as
// hex(sha256(session_id)). The git push credential is checked against the same
// stored hash (owner.go), so only a claim here can make a push valid. No answer
// ever carries the secret or its hash; the fingerprint is the public handle.

import (
	"database/sql"
	"encoding/json"
	"errors"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

type SessionManager struct{ db *DB }

func NewSessionManager(db *DB) *SessionManager { return &SessionManager{db: db} }

// queryRower is *DB or *sql.Tx.
type queryRower interface {
	QueryRow(query string, args ...any) *sql.Row
}

// sessionRow is the session block of a work_items row, with what the claim
// reads beside it.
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

// SessionPublic rides every work item answer: NEVER a hash, never the secret.
type SessionPublic struct {
	SessionFingerprint string `json:"session_fingerprint,omitempty"`
	SessionMachine     string `json:"session_machine,omitempty"`
	SessionStartedAt   string `json:"session_started_at,omitempty"`
	CleanPause         bool   `json:"clean_pause"`
}

// WIView is a work item with its public session block and its repo inventory,
// flattened beside the api.WorkItem fields.
type WIView struct {
	api.WorkItem
	SessionPublic
	RepoInventory []RepoDecl `json:"repo_inventory,omitempty"`
	// WaitingFor is derived, never stored: whom a ready work item waits for,
	// its unfinished `blocks` blockers and a bound parent's children.
	WaitingFor []WaitingBlocker `json:"waiting_for,omitempty"`
	// Comments is the whole thread in insertion order; there is no edit or
	// delete.
	Comments []api.Comment `json:"comments"`
	// inv is the raw repo_inventory column.
	inv string
}

// WaitingBlocker's Via is "child" for a child of a bundle-bound parent, empty
// for a `blocks` edge.
// `blocks` dependency edge.
type WaitingBlocker = api.WaitingBlocker

// waitingForBatch derives the waiting_for lists of many work items in one
// query. Only ready ones carry one: a claim starts from no other status. The
// relation and release predicate must be unfinishedBlockers'. A child that is
// also a `blocks` blocker is listed once, as the child.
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
			continue // the same blocker by both relations: the child entry came first
		}
		out[blocked] = append(out[blocked], WaitingBlocker{Slug: slug, Status: status, Via: via})
	}
	return out, rows.Err()
}

// resolveSessionMachine refuses a machine another operator owns, admins
// included. A machine without a row or an operator yet is recorded too: a claim
// may land before its first heartbeat, and only the recorded name makes it the
// holder afterwards. An empty id (attach) means the recorded machine stays.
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

// Claim: the session secret is the replay key. A claim whose answer was lost is
// repeated with the same secret and answers the same claim while that session
// holds the work item; a superseded or ended session never claims again.
func (m *SessionManager) Claim(wiID string, req api.SessionClaimRequest, callerIdentity string) (*api.SessionClaim, error) {
	if strings.TrimSpace(req.SessionID) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "session_id required (the client-minted secret)")
	}
	hash := api.SessionHashHex(req.SessionID)
	fp := api.SessionFingerprint(req.SessionID)
	// The gate and the guarded UPDATE share a transaction on the store's
	// single connection, so nothing interleaves between the two.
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
		return claimAnswerTx(tx, wiID, row) // the holder's replay: no write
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
	// Whose host was to claim it is moot now.
	if err := dropAttrTx(tx, wiID, api.ClaimForKey); err != nil {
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

// ClaimGate answers the refusal a claim with this secret would meet now, with
// nothing written. The server asks it before creating the work item's bare
// repo, so a refused claim leaves no empty repo; Claim's own transaction stays
// the authority.
func (m *SessionManager) ClaimGate(wiID, sessionID, machineID string) error {
	if strings.TrimSpace(sessionID) == "" {
		return Fail(api.ErrCoreBadInput, "", "session_id required (the client-minted secret)")
	}
	_, _, err := claimGate(m.db, wiID, sessionID, machineID)
	return err
}

// claimGate is the claim's eligibility on one snapshot; replay is true for the
// session that already holds the work item.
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

// sessionClaimedBefore reads the durable record: the session_claimed event.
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

// diagnoseClaimGate: the order matters. Terminal first, then held, then status;
// the caller checks blockers and the bundle after these.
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

// diagnoseClaimBundle: a registration ticket never executes.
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

// Verify only compares: a superseded daemon learns who holds the work item now
// (public fingerprint) and can diagnose itself.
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

// Attach resumes a paused work item under the SAME session, so
// session_started_at keeps the claim's time.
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

// AttachGate is ClaimGate for the attach route.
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

// ForceEnd is the recovery door for a work item held by a dead or stuck daemon:
// it ends the session WITHOUT its secret and returns the work item to ready.
// The old holder is fenced, as its secret matches no stored hash. The
// session_superseded event carries the OLD fingerprint.
func (m *SessionManager) ForceEnd(wiID, reason, callerIdentity string) error {
	return m.ForceEndGuarded(wiID, reason, callerIdentity, ForceEndGuard{})
}

// ForceEndGuard is what a force-end must find in its own transaction: a session
// swapped or a heartbeat landed between the caller's read and this write
// refuses it.
type ForceEndGuard struct {
	// Basis is the right the caller rests on, recorded on the event.
	Basis string
	// HolderOperator, when set, must be the holding machine's current
	// operator.
	HolderOperator string
	// Offline, when set, must name the held session and its machine, silent
	// for at least OfflineFloor.
	Offline      *api.HolderOffline
	OfflineFloor time.Duration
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
	// Fenced on the hash read above: a concurrent end or swap refuses instead
	// of ending someone else's fresh session.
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
	if err := clearHeldAttrsTx(tx, wiID, true); err != nil {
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

// checkForceEndGuard answers the offline evidence the event records.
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

// parkedSealKey holds a parked work item's sealed capsule head, {"head": sha,
// "machine": id}, so that a continue on another machine can check its clone.
// Only this file writes it: checkAttrs refuses the key elsewhere. A missing or
// unreadable seal only disables the check.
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

// setParkedSealTx records the seal when head is set, else clears it if clear.
func setParkedSealTx(tx txExecer, wiID, head, machine string, clear bool) error {
	if head == "" && !clear {
		return nil
	}
	attrs, err := loadAttrsTx(tx, wiID)
	if err != nil {
		return err
	}
	if _, had := attrs[parkedSealKey]; !had && head == "" {
		return nil
	}
	if head != "" {
		attrs[parkedSealKey] = map[string]any{"head": head, "machine": machine}
	} else {
		delete(attrs, parkedSealKey)
	}
	blob, err := json.Marshal(attrs)
	if err != nil {
		return err
	}
	_, err = tx.Exec(`UPDATE work_items SET attrs=?1 WHERE id=?2`, string(blob), wiID)
	return err
}

// mergeAttrsTx merges set into the work item's attrs key by key; a nil value
// deletes the key.
func mergeAttrsTx(tx txExecer, wiID string, set map[string]any) error {
	attrs, err := loadAttrsTx(tx, wiID)
	if err != nil {
		return err
	}
	if err := checkKnownRedWaiver(set, attrs); err != nil {
		return err
	}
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
	blob, err := json.Marshal(attrs)
	if err != nil {
		return err
	}
	_, err = tx.Exec(`UPDATE work_items SET attrs=?1 WHERE id=?2`, string(blob), wiID)
	return err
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

// End: wrapping keeps the session; done, failed, parked and draft clear it. A
// repeated wrapping on a work item already wrapping writes nothing.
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
		// This move exists for a daemon replaying a close it had decided; an
		// operator's pause is never wrapped up past the owner.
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
	// The hash and status in the WHERE are the fence: a session swapped or a
	// status moved concurrently refuses.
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
	// A parked verdict without a head (an abandoned claim) keeps the standing
	// seal; any other verdict clears it.
	if err := setParkedSealTx(tx, wiID, req.HeadSHA, row.Machine.String, req.Status != api.StatusParked); err != nil {
		return err
	}
	if err := clearHeldAttrsTx(tx, wiID, false); err != nil {
		return err
	}
	if req.HeadSHA != "" && req.Status == api.StatusParked {
		payload["head_sha"] = req.HeadSHA
	}
	if len(req.Attrs) > 0 {
		if err := mergeAttrsTx(tx, wiID, req.Attrs); err != nil {
			return err
		}
		keys := make([]string, 0, len(req.Attrs))
		for k := range req.Attrs {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		payload["attrs"] = keys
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

func dropAttrTx(tx txExecer, wiID, key string) error {
	attrs, err := loadAttrsTx(tx, wiID)
	if err != nil {
		return err
	}
	if _, had := attrs[key]; !had {
		return nil
	}
	delete(attrs, key)
	blob, err := json.Marshal(attrs)
	if err != nil {
		return err
	}
	_, err = tx.Exec(`UPDATE work_items SET attrs=?1 WHERE id=?2`, string(blob), wiID)
	return err
}

// clearHeldAttrsTx drops the attrs a session's end leaves stale: the current
// step always, the parked seal too when seal is set.
func clearHeldAttrsTx(tx txExecer, wiID string, seal bool) error {
	attrs, err := loadAttrsTx(tx, wiID)
	if err != nil {
		return err
	}
	_, hadStep := attrs[api.CurrentStepKey]
	_, hadSeal := attrs[parkedSealKey]
	if !hadStep && !(seal && hadSeal) {
		return nil
	}
	delete(attrs, api.CurrentStepKey)
	if seal {
		delete(attrs, parkedSealKey)
	}
	blob, err := json.Marshal(attrs)
	if err != nil {
		return err
	}
	_, err = tx.Exec(`UPDATE work_items SET attrs=?1 WHERE id=?2`, string(blob), wiID)
	return err
}

// Pause KEEPS the session, so a same-machine restart attaches back.
// cleanPause records who paused: true = an operator, never auto-resumed;
// false = a daemon shutdown.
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
	if err := setParkedSealTx(tx, wiID, "", "", true); err != nil {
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
