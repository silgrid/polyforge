package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

type MachineHeartbeat = api.MachineHeartbeat

type HeartbeatResult = api.MachineHeartbeatResult

// Must match the server's 5×60s heartbeat window.
const machineStaleDefault = 5 * time.Minute

type HeartbeatProof struct {
	CallerID string
	KeyB64   string
	// Runs once, right before the write: a refused beat must not burn its signature, an accepted one can never be
	// replayed.
	Commit func() error
}

func commitProof(proof HeartbeatProof) error {
	if proof.Commit != nil {
		return proof.Commit()
	}
	return nil
}

func (m *AdminManager) HeartbeatCallerCheck(machineID, callerID string) error {
	var operator string
	err := m.db.QueryRow(`SELECT COALESCE(operator_id,'') FROM machines WHERE id=?1`, machineID).Scan(&operator)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if operator == "" || operator == callerID {
		return nil
	}
	return m.machineCollisionError(machineID)
}

func (m *AdminManager) machineCollisionError(machineID string) error {
	return Fail(api.ErrAuthForbidden, "",
		"machine %q is registered to another operator; choose a different --machine-id (a heartbeat cannot move a machine to another operator)", machineID)
}

func (m *AdminManager) HeartbeatAuthorized(req MachineHeartbeat, proof HeartbeatProof) (*HeartbeatResult, error) {
	if strings.TrimSpace(req.MachineID) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "machine_id required")
	}
	if req.Role != "" && req.Role != api.MachineRoleInteractive && req.Role != api.MachineRoleRunner {
		return nil, Fail(api.ErrCoreBadInput, "", "role must be interactive or runner")
	}
	if req.Mode == MachineRemoved {
		return nil, Fail(api.ErrCoreBadInput, "", "mode %q is not one a machine may report", req.Mode)
	}
	live := nullableJSON(req.LiveWIIDs)
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var curRole, curSuperseded, curOperator, curPublicKey string
	err = tx.QueryRow(`SELECT COALESCE(role,'runner'),
		COALESCE(superseded_at,''), COALESCE(operator_id,''),
		COALESCE(public_key,'')
		FROM machines WHERE id=?1`, req.MachineID).
		Scan(&curRole, &curSuperseded, &curOperator, &curPublicKey)
	switch {
	case err == nil:
		if curOperator != "" && curOperator != proof.CallerID {
			return nil, m.machineCollisionError(req.MachineID)
		}
		if curOperator == "" {
			if req.PublicKey == "" || proof.KeyB64 != req.PublicKey {
				return nil, Fail(api.ErrAuthUnauthorized, "", "claiming machine %q requires a signature by the public key it presents", req.MachineID)
			}
		}
		res, rerr := m.refreshMachine(tx, req, proof, curRole, curSuperseded, curOperator, curPublicKey, live)
		if rerr != nil {
			return nil, rerr
		}
		if curOperator == "" {
			if err := firstPrimaryTx(tx, res.OperatorID, req.MachineID); err != nil {
				return nil, err
			}
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		res.MultiMachine = m.operatorHasPeer(res.OperatorID, req.MachineID, machineStaleDefault)
		return res, nil
	case errors.Is(err, sql.ErrNoRows):
		if proof.CallerID == "" {
			return nil, Fail(api.ErrCoreBadInput, "", "machine registration requires an authenticated caller")
		}
		if req.PublicKey == "" || proof.KeyB64 != req.PublicKey {
			return nil, Fail(api.ErrAuthUnauthorized, "", "machine registration requires a public key and a signature by it")
		}
		if err := commitProof(proof); err != nil {
			return nil, err
		}
		operator := proof.CallerID
		role := req.Role
		if role == "" {
			role = api.MachineRoleRunner
		}
		var refused string
		if role == api.MachineRoleInteractive {
			if req.Force {
				if err := m.supersedeOthersTx(tx, operator, req.MachineID); err != nil {
					return nil, err
				}
			} else {
				holder, herr := interactiveHolderTx(tx, operator, req.MachineID)
				if herr != nil {
					return nil, herr
				}
				if holder != "" {
					role = api.MachineRoleRunner
					refused = "interactive held by " + holder
				}
			}
		}
		if err := m.insertMachineRow(tx, req, operator, role, live); err != nil {
			return nil, err
		}
		if err := firstPrimaryTx(tx, operator, req.MachineID); err != nil {
			return nil, err
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		res := &HeartbeatResult{
			Registered:         true,
			MachineID:          req.MachineID,
			OperatorID:         operator,
			MachineFaceVersion: api.MachineFaceVersion,
			Role:               role,
			InteractiveRefused: refused,
		}
		res.MultiMachine = m.operatorHasPeer(operator, req.MachineID, machineStaleDefault)
		return res, nil
	default:
		return nil, err
	}
}

func (m *AdminManager) insertMachineRow(tx *sql.Tx, req MachineHeartbeat, operator, role string, live any) error {
	if _, err := tx.Exec(`INSERT INTO machines(id, runtime_version, mode, live_wi_ids, last_heartbeat_at,
		public_key, launcher, role, operator_id, capability)
		VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)`,
		req.MachineID, req.RuntimeVersion, req.Mode, live, Now(),
		nullableText(req.PublicKey), nullableText(req.Launcher), role, operator, capabilityJSON(req.Capability)); err != nil {
		if isUniqueViolation(err) {
			return Fail(api.ErrCoreConflict, "", "machine %q was registered concurrently", req.MachineID)
		}
		return err
	}
	return nil
}

func (m *AdminManager) refreshMachine(tx *sql.Tx, req MachineHeartbeat, proof HeartbeatProof, curRole, curSuperseded, curOperator, curPublicKey string, live any) (*HeartbeatResult, error) {
	operator := curOperator
	if operator == "" {
		operator = proof.CallerID
	}
	if req.PublicKey != "" && curPublicKey != "" && req.PublicKey != curPublicKey {
		return nil, Fail(api.ErrAuthForbidden, "", "machine %q is bound to a different public key; a heartbeat cannot rebind it (admin rekey only)", req.MachineID)
	}
	if curPublicKey == "" && (req.PublicKey == "" || proof.KeyB64 != req.PublicKey) {
		return nil, Fail(api.ErrAuthUnauthorized, "", "binding machine %q requires a signature by the public key it presents", req.MachineID)
	}
	if err := commitProof(proof); err != nil {
		return nil, err
	}
	role := curRole
	if role == "" {
		role = api.MachineRoleRunner
	}
	var refused, supersededAt string
	if req.Role == api.MachineRoleInteractive {
		if req.Force {
			if err := m.supersedeOthersTx(tx, operator, req.MachineID); err != nil {
				return nil, err
			}
			role = api.MachineRoleInteractive
			supersededAt = ""
		} else {
			holder, err := interactiveHolderTx(tx, operator, req.MachineID)
			if err != nil {
				return nil, err
			}
			if holder != "" && holder != req.MachineID {
				if curSuperseded != "" {
				} else {
					refused = "interactive held by " + holder
				}
				role = api.MachineRoleRunner
			} else if holder == "" {
				role = api.MachineRoleInteractive
				supersededAt = ""
			}
		}
	}
	resultSuperseded := ""
	if role == api.MachineRoleRunner {
		supersededAt = curSuperseded
		if supersededAt != "" {
			if by, err := interactiveHolderTx(tx, operator, req.MachineID); err == nil {
				resultSuperseded = by
			}
		}
	}
	var rv, md any
	if req.RuntimeVersion != "" {
		rv = req.RuntimeVersion
	}
	if req.Mode != "" {
		md = req.Mode
	}
	var cap any
	if req.Capability != nil {
		cap = capabilityJSON(req.Capability)
	}
	var launcher any
	if req.Launcher != "" {
		launcher = req.Launcher
	}
	var bindKey any
	if curPublicKey == "" {
		bindKey = nullableText(req.PublicKey)
	}
	if _, err := tx.Exec(`UPDATE machines SET last_heartbeat_at=?2,
		runtime_version=COALESCE(?3, runtime_version),
		mode=COALESCE(?4, NULLIF(mode, ?12)), live_wi_ids=COALESCE(?5, live_wi_ids),
		public_key=COALESCE(?6, public_key), launcher=COALESCE(?7, launcher),
		role=?8, operator_id=?9, superseded_at=?10, capability=COALESCE(?11, capability)
		WHERE id=?1`, req.MachineID, Now(), rv, md, live,
		bindKey, launcher, role, operator, nullableText(supersededAt), cap, MachineRemoved); err != nil {
		return nil, err
	}
	return &HeartbeatResult{
		MachineID:          req.MachineID,
		OperatorID:         operator,
		MachineFaceVersion: api.MachineFaceVersion,
		Role:               role,
		Superseded:         resultSuperseded != "",
		SupersededBy:       resultSuperseded,
		InteractiveRefused: refused,
	}, nil
}

func firstPrimaryTx(tx *sql.Tx, operator, machine string) error {
	_, err := tx.Exec(`UPDATE users SET primary_machine_id=?2 WHERE id=?1 AND primary_machine_id IS NULL`, operator, machine)
	return err
}

func (m *AdminManager) SetPrimaryMachine(userID, machineID string) error {
	if strings.TrimSpace(machineID) == "" {
		return Fail(api.ErrCoreBadInput, "", "machine id required")
	}
	var operator string
	err := m.db.QueryRow(`SELECT COALESCE(operator_id,'') FROM machines WHERE id=?1`, machineID).Scan(&operator)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "machine %q", machineID)
	}
	if err != nil {
		return err
	}
	if operator != userID {
		return Fail(api.ErrAuthForbidden, "", "machine %s is not operated by you; name a machine you operate", machineID)
	}
	_, err = m.db.Exec(`UPDATE users SET primary_machine_id=?2 WHERE id=?1`, userID, machineID)
	return err
}

func interactiveHolderTx(tx *sql.Tx, operatorID, except string) (string, error) {
	var id string
	err := tx.QueryRow(`SELECT id FROM machines WHERE operator_id=?1 AND role='interactive' AND id<>?2
		ORDER BY last_heartbeat_at DESC LIMIT 1`, operatorID, except).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return id, err
}

func (m *AdminManager) supersedeOthersTx(tx *sql.Tx, operatorID, except string) error {
	_, err := tx.Exec(`UPDATE machines SET role='runner', superseded_at=?1
		WHERE operator_id=?2 AND role='interactive' AND id<>?3`, Now(), operatorID, except)
	return err
}

func (m *AdminManager) operatorHasPeer(operatorID, machineID string, staleAfter time.Duration) bool {
	if operatorID == "" {
		return false
	}
	if staleAfter <= 0 {
		staleAfter = machineStaleDefault
	}
	cutoff := time.Now().UTC().Add(-staleAfter).Format(time.RFC3339Nano)
	var n int
	if err := m.db.QueryRow(`SELECT COUNT(*) FROM machines WHERE operator_id=?1 AND id<>?2
		AND last_heartbeat_at >= ?3`, operatorID, machineID, cutoff).Scan(&n); err != nil {
		return false
	}
	return n > 0
}

func (m *AdminManager) Rekey(machineID, publicKey string) error {
	if strings.TrimSpace(machineID) == "" {
		return Fail(api.ErrCoreBadInput, "", "machine id required")
	}
	if strings.TrimSpace(publicKey) == "" {
		return Fail(api.ErrCoreBadInput, "", "public_key required")
	}
	res, err := m.db.Exec(`UPDATE machines SET public_key=?2 WHERE id=?1`, machineID, publicKey)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Fail(api.ErrCoreNotFound, "", "machine %q", machineID)
	}
	return nil
}

func (m *AdminManager) RemoveMachine(id string, lost func(lastHeartbeatAt string) bool) error {
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var last string
	err = tx.QueryRow(`SELECT last_heartbeat_at FROM machines WHERE id=?1`, id).Scan(&last)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "machine %q", id)
	}
	if err != nil {
		return err
	}
	if !lost(last) {
		return Fail(api.ErrCoreConflict, "MACHINE_ONLINE", "machine %q is online: its last heartbeat was at %s", id, last)
	}
	var held string
	if err := tx.QueryRow(`SELECT COALESCE(group_concat(slug, ' '), '') FROM (SELECT p.name||'#'||w.seq AS slug
		FROM work_items w JOIN projects p ON p.id=w.project_id
		WHERE w.session_machine=?1 AND w.status IN ('running','paused','wrapping') ORDER BY p.name, w.seq)`, id).Scan(&held); err != nil {
		return err
	}
	if held != "" {
		return FailExtra(api.ErrCoreConflict, "MACHINE_HOLDS_WORK", map[string]string{"held_slugs": held},
			"machine %q still holds %s", id, held)
	}
	if _, err := tx.Exec(`UPDATE machines SET mode=?2 WHERE id=?1`, id, MachineRemoved); err != nil {
		return err
	}
	return tx.Commit()
}

func (m *AdminManager) ResolveHolder(wi string, staleAfter time.Duration) (*api.HolderInfo, error) {
	var id, status, machine, capJSON, lastHB string
	var known bool
	err := m.db.QueryRow(`SELECT w.id, w.status, COALESCE(w.session_machine,''),
		m.id IS NOT NULL, COALESCE(m.capability,''), COALESCE(m.last_heartbeat_at,'')
		FROM work_items w
		LEFT JOIN machines m ON m.id = w.session_machine
		WHERE w.id=?1 OR (SELECT p.name FROM projects p WHERE p.id=w.project_id)||'#'||w.seq=?1`, wi).
		Scan(&id, &status, &machine, &known, &capJSON, &lastHB)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "work item %q", wi)
	}
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(machine) == "" {
		return nil, Fail(api.ErrCoreGone, "", "work item %s has no registered holder machine (queued, terminal, or its machine was deregistered)", id)
	}
	if !known {
		return nil, Fail(api.ErrCoreGone, "", "holder machine %s of work item %s is deregistered or has not sent its first heartbeat", machine, id)
	}
	if staleAfter <= 0 {
		staleAfter = machineStaleDefault
	}
	h := &api.HolderInfo{MachineID: machine, Status: status}
	if hb, perr := time.Parse(time.RFC3339, lastHB); perr == nil {
		age := int64(time.Since(hb).Seconds())
		if age < 0 {
			age = 0
		}
		h.AgeSeconds = age
		h.Fresh = time.Duration(age)*time.Second <= staleAfter
	}
	if capJSON != "" {
		var c api.CapabilityCard
		if json.Unmarshal([]byte(capJSON), &c) == nil {
			h.Capability = &c
		}
	}
	return h, nil
}

const MachineRemoved = "removed"

type MachineRow struct {
	ID              string   `json:"id"`
	RuntimeVersion  string   `json:"runtime_version,omitempty"`
	Mode            string   `json:"mode,omitempty"`
	LiveWIIDs       []string `json:"live_wi_ids"`
	LastHeartbeatAt string   `json:"last_heartbeat_at"`
	PublicKey       string   `json:"public_key,omitempty"`
	Launcher        string   `json:"launcher,omitempty"`
	Role            string   `json:"role,omitempty"`
	OperatorID      string   `json:"operator_id,omitempty"`
	SupersededAt    string   `json:"superseded_at,omitempty"`
}

func (m *AdminManager) Machines() ([]MachineRow, error) {
	rows, err := m.db.Query(`SELECT id, COALESCE(runtime_version,''), COALESCE(mode,''),
		COALESCE(live_wi_ids,'[]'), last_heartbeat_at, COALESCE(public_key,''),
		COALESCE(launcher,''), COALESCE(role,'runner'), COALESCE(operator_id,''),
		COALESCE(superseded_at,'')
		FROM machines ORDER BY last_heartbeat_at ASC, id ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []MachineRow
	for rows.Next() {
		var r MachineRow
		var live string
		if err := rows.Scan(&r.ID, &r.RuntimeVersion, &r.Mode, &live, &r.LastHeartbeatAt,
			&r.PublicKey, &r.Launcher, &r.Role, &r.OperatorID, &r.SupersededAt); err != nil {
			return nil, err
		}
		r.LiveWIIDs = []string{}
		_ = json.Unmarshal([]byte(live), &r.LiveWIIDs)
		out = append(out, r)
	}
	return out, rows.Err()
}

func capabilityJSON(c *api.CapabilityCard) any {
	if c == nil {
		return nil
	}
	b, err := json.Marshal(c)
	if err != nil {
		return nil
	}
	return string(b)
}

func nullableJSON(ids []string) any {
	if ids == nil {
		return nil
	}
	b, err := json.Marshal(ids)
	if err != nil {
		return nil
	}
	return string(b)
}
