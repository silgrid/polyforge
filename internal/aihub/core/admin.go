package core

// Users, api keys, machines and projects. A secret is stored hash-only and
// returned in plaintext exactly once, at issuance.

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

type AdminManager struct {
	db *DB

	// flood is the anti-flood window (60 messages per sender per rolling
	// 60 s). In memory: a restart resetting it is accepted.
	floodMu sync.Mutex
	flood   map[string][]time.Time

	// DataDir holds chat-images/, the files of the messages' images.
	DataDir string

	// BackupKeep is how many snapshots Backup leaves in backups/, the one just
	// written always among them. Zero: DefaultBackupKeep.
	BackupKeep int
	backupMu   sync.Mutex // one Backup (write, then prune) at a time
}

const DefaultBackupKeep = 3

func NewAdminManager(db *DB) *AdminManager {
	return &AdminManager{db: db, flood: map[string][]time.Time{}}
}

// CreateUser requires an email for a human and generates one for a machine.
func (m *AdminManager) CreateUser(displayName, email, role, userType string) (*api.User, error) {
	if strings.TrimSpace(displayName) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "display_name required")
	}
	if role == "" {
		role = "writer"
	}
	if role != "admin" && role != "writer" {
		return nil, Fail(api.ErrCoreBadInput, "", "role must be admin or writer")
	}
	if userType == "" {
		userType = "human"
	}
	if userType != "human" && userType != "machine" {
		return nil, Fail(api.ErrCoreBadInput, "", "user_type must be human or machine")
	}
	if userType == "human" && strings.TrimSpace(email) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "email required for human users")
	}
	id, err := NewID("usr_")
	if err != nil {
		return nil, err
	}
	var emailAny any
	if email != "" {
		emailAny = email
	}
	if _, err := m.db.Exec(`INSERT INTO users(id, display_name, email, kind, role, created_at)
		VALUES (?1,?2,?3,?4,?5,?6)`, id, displayName, emailAny, userType, role, Now()); err != nil {
		return nil, err
	}
	return m.GetUser(id)
}

func (m *AdminManager) GetUser(id string) (*api.User, error) {
	var u api.User
	var email sql.NullString
	err := m.db.QueryRow(`SELECT id, display_name, email, kind, role, created_at FROM users WHERE id=?1`, id).
		Scan(&u.ID, &u.DisplayName, &email, &u.UserType, &u.Role, &u.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "user %s", id)
	}
	if err != nil {
		return nil, err
	}
	u.Email = email.String
	u.APITokens = []api.APIToken{}
	return &u, nil
}

// PatchUser: an empty field means "leave unchanged".
func (m *AdminManager) PatchUser(id, displayName, role string) (*api.User, error) {
	if strings.TrimSpace(displayName) == "" && role == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "nothing to update: display_name and/or role required")
	}
	if role != "" && role != "admin" && role != "writer" {
		return nil, Fail(api.ErrCoreBadInput, "", "role must be admin or writer")
	}
	res, err := m.db.Exec(`UPDATE users SET display_name=CASE WHEN ?1<>'' THEN ?1 ELSE display_name END,
		role=CASE WHEN ?2<>'' THEN ?2 ELSE role END WHERE id=?3`, displayName, role, id)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, Fail(api.ErrCoreNotFound, "", "user %s", id)
	}
	return m.GetUser(id)
}

// The admin lists answer one capped page (no cursor) beside the true
// row count, so a caller can tell a capped answer from a complete one.
const (
	listUsersCap    = 200
	listAPIKeysCap  = 500
	listProjectsCap = 200
)

func (m *AdminManager) countRows(table string) (int, error) {
	var n int
	err := m.db.QueryRow(`SELECT COUNT(*) FROM ` + table).Scan(&n)
	return n, err
}

func (m *AdminManager) ListUsers() ([]api.User, int, error) {
	total, err := m.countRows("users")
	if err != nil {
		return nil, 0, err
	}
	rows, err := m.db.Query(`SELECT id FROM users ORDER BY created_at DESC LIMIT ?1`, listUsersCap)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, 0, err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	out := []api.User{}
	for _, id := range ids {
		u, err := m.GetUser(id)
		if err != nil {
			return nil, 0, err
		}
		rows, err := m.db.Query(`SELECT id, name, created_at FROM api_keys WHERE user_id=?1 AND revoked_at IS NULL`, id)
		if err != nil {
			return nil, 0, err
		}
		for rows.Next() {
			var t api.APIToken
			if err := rows.Scan(&t.ID, &t.Name, &t.CreatedAt); err != nil {
				rows.Close()
				return nil, 0, err
			}
			u.APITokens = append(u.APITokens, t)
		}
		rows.Close()
		out = append(out, *u)
	}
	return out, total, nil
}

// searchUsersCap bounds one search answer: one page, no cursor.
const searchUsersCap = 20

// SearchUsers finds human users by a part of the display name
// (case-insensitive for ASCII only). Machine users never match, and a blank
// q is refused: the search never lists the whole directory.
func (m *AdminManager) SearchUsers(q string) ([]api.UserSummary, int, error) {
	q = strings.TrimSpace(q)
	if q == "" {
		return nil, 0, Fail(api.ErrCoreBadInput, "", "q required: a non-blank part of a display name")
	}
	const match = `FROM users WHERE kind='human' AND instr(lower(display_name), lower(?1)) > 0`
	var total int
	if err := m.db.QueryRow(`SELECT COUNT(*) `+match, q).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := m.db.Query(`SELECT id, display_name, kind `+match+` ORDER BY display_name, id LIMIT ?2`, q, searchUsersCap)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []api.UserSummary{}
	for rows.Next() {
		var u api.UserSummary
		if err := rows.Scan(&u.ID, &u.DisplayName, &u.UserType); err != nil {
			return nil, 0, err
		}
		out = append(out, u)
	}
	return out, total, rows.Err()
}

func (m *AdminManager) Me(userID string) (*api.Me, error) {
	var me api.Me
	err := m.db.QueryRow(`SELECT id, display_name, kind, role, COALESCE(primary_machine_id,'') FROM users WHERE id=?1`, userID).
		Scan(&me.ID, &me.DisplayName, &me.UserType, &me.Role, &me.PrimaryMachineID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "user %s", userID)
	}
	if err != nil {
		return nil, err
	}
	return &me, nil
}

type IssuedKey struct {
	Token api.APIToken `json:"token"`
	Plain string       `json:"plain"`
}

func (m *AdminManager) CreateAPIKey(userID, name, projectScope string) (*IssuedKey, error) {
	var one int
	if err := m.db.QueryRow(`SELECT 1 FROM users WHERE id=?1`, userID).Scan(&one); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "user %s", userID)
		}
		return nil, err
	}
	if projectScope != "" {
		var scopeID string
		if err := m.db.QueryRow(`SELECT id FROM projects WHERE id=?1 OR name=?1`, projectScope).Scan(&scopeID); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return nil, Fail(api.ErrCoreNotFound, "", "project %q", projectScope)
			}
			return nil, err
		}
		projectScope = scopeID
	}
	id, err := NewID("key_")
	if err != nil {
		return nil, err
	}
	plain, err := NewSecret(24)
	if err != nil {
		return nil, err
	}
	var scopeAny any
	if projectScope != "" {
		scopeAny = projectScope
	}
	if _, err := m.db.Exec(`INSERT INTO api_keys(id, user_id, project_id, name, key_hash, created_at)
		VALUES (?1,?2,?3,?4,?5,?6)`, id, userID, scopeAny, name, Sha256Hex(plain), Now()); err != nil {
		return nil, err
	}
	return &IssuedKey{
		Token: api.APIToken{ID: id, Name: name, CreatedAt: Now()},
		Plain: plain,
	}, nil
}

// RevokeAPIKey: both bind positions are numbered, as SQLite gives a bare `?`
// the number after the highest one used so far: mixing `?` and `?1` would
// bind the same argument twice.
func (m *AdminManager) RevokeAPIKey(keyID string) error {
	res, err := m.db.Exec(`UPDATE api_keys SET revoked_at=?1 WHERE id=?2 AND revoked_at IS NULL`,
		Now(), keyID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		// Either absent or already revoked; the second is no error.
		var one int
		if err := m.db.QueryRow(`SELECT 1 FROM api_keys WHERE id=?1`, keyID).Scan(&one); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return Fail(api.ErrCoreNotFound, "", "api key %s", keyID)
			}
			return err
		}
	}
	return nil
}

// APIKeyInfo is one admin-list row: metadata only, never the hash.
type APIKeyInfo struct {
	ID        string  `json:"id"`
	UserID    string  `json:"user_id"`
	ProjectID *string `json:"project_id"`
	Name      string  `json:"name"`
	CreatedAt string  `json:"created_at"`
	RevokedAt *string `json:"revoked_at"`
}

func (m *AdminManager) ListAPIKeys() ([]APIKeyInfo, int, error) {
	total, err := m.countRows("api_keys")
	if err != nil {
		return nil, 0, err
	}
	rows, err := m.db.Query(`SELECT id, user_id, project_id, name, created_at, revoked_at
		FROM api_keys ORDER BY created_at DESC, id LIMIT ?1`, listAPIKeysCap)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []APIKeyInfo{}
	for rows.Next() {
		var k APIKeyInfo
		var projectID, revoked sql.NullString
		if err := rows.Scan(&k.ID, &k.UserID, &projectID, &k.Name, &k.CreatedAt, &revoked); err != nil {
			return nil, 0, err
		}
		if projectID.Valid {
			p := projectID.String
			k.ProjectID = &p
		}
		if revoked.Valid {
			r := revoked.String
			k.RevokedAt = &r
		}
		out = append(out, k)
	}
	return out, total, rows.Err()
}

// MachineHeartbeat is the machines/heartbeat body. Authorization lives in the
// server. The caller's authenticated user id is the machine's operator_id,
// never a body field, and last_heartbeat_at is server-stamped.
type MachineHeartbeat = api.MachineHeartbeat

type HeartbeatResult = api.MachineHeartbeatResult

// machineStaleDefault must match the server's 5×60s heartbeat window.
const machineStaleDefault = 5 * time.Minute

// HeartbeatProof is the server's cryptographic verdict on one heartbeat. The
// server owns the verdict (signature, freshness, replay), this package the
// write decision; Signed=false is refused.
type HeartbeatProof struct {
	CallerID string
	Signed   bool
	KeyB64   string // the key the signature verified against
	// Commit records the signature in the server's anti-replay cache; its error
	// is the refusal (a replay, or a machine over its quota). It runs once,
	// immediately before the write: a refused beat must not burn its signature
	// (an eligible caller may retry with the same body and second), and an
	// accepted one can never be replayed byte-for-byte.
	Commit func() error
}

func commitProof(proof HeartbeatProof) error {
	if proof.Commit != nil {
		return proof.Commit()
	}
	return nil
}

// HeartbeatCallerCheck refuses a caller who does not operate the machine row.
// The server runs it before verifying a signature the caller may not even
// hold, so a machine_id collision is AUTH-403 signed or not. A row with no
// operator is open to a claim, and an absent row is a registration.
// absent row is a registration.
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

// machineCollisionError must not disclose the operator's id or display name.
func (m *AdminManager) machineCollisionError(machineID string) error {
	return Fail(api.ErrAuthForbidden, "",
		"machine %q is registered to another operator; choose a different --machine-id (a heartbeat cannot move a machine to another operator)", machineID)
}

// HeartbeatAuthorized is the one heartbeat write path; one beat is one
// transaction on the store's one connection, so concurrent beats serialize.
// registrationGate is evaluated by the server beforehand — its query cannot
// run while this transaction holds the connection — and is enforced only on
// a registration (a fresh machine_id, or the claim of a row with no
// operator). Refusal order: caller 403, signature 401, registration gate 403.
func (m *AdminManager) HeartbeatAuthorized(req MachineHeartbeat, proof HeartbeatProof, registrationGate error) (*HeartbeatResult, error) {
	if strings.TrimSpace(req.MachineID) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "machine_id required")
	}
	if req.Role != "" && req.Role != api.MachineRoleInteractive && req.Role != api.MachineRoleRunner {
		return nil, Fail(api.ErrCoreBadInput, "", "role must be interactive or runner")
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
			// Claiming a row with no operator is a registration too: the same
			// gate, and the beat must be signed by a key it presents.
			if registrationGate != nil {
				return nil, registrationGate
			}
			if !proof.Signed || req.PublicKey == "" || proof.KeyB64 != req.PublicKey {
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
		if registrationGate != nil {
			return nil, registrationGate
		}
		if proof.CallerID == "" {
			return nil, Fail(api.ErrCoreBadInput, "", "machine registration requires an authenticated caller")
		}
		if !proof.Signed || req.PublicKey == "" || proof.KeyB64 != req.PublicKey {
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

// insertMachineRow: the heartbeat's transaction already serializes two
// registrations of one id; the UNIQUE mapping is a backstop.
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

// refreshMachine updates an existing row the caller operates, inside the
// heartbeat's open transaction; the caller fills MultiMachine after the
// commit. A bound key is never rewritten by a heartbeat, only by an admin
// Rekey. An unsigned heartbeat is refused and writes nothing.
func (m *AdminManager) refreshMachine(tx *sql.Tx, req MachineHeartbeat, proof HeartbeatProof, curRole, curSuperseded, curOperator, curPublicKey string, live any) (*HeartbeatResult, error) {
	operator := curOperator
	if operator == "" {
		operator = proof.CallerID
	}
	if !proof.Signed {
		if curPublicKey == "" {
			return nil, Fail(api.ErrAuthUnauthorized, "", "machine %q has no bound public key; only a beat signed by the key it presents can bind one", req.MachineID)
		}
		return nil, Fail(api.ErrAuthUnauthorized, "", "machine %q unsigned heartbeat refused: every heartbeat must be signed by the machine's bound key", req.MachineID)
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
				// Refused either way: a superseded daemon stays a runner and is
				// told who holds the role.
				if curSuperseded != "" {
					// reported below from the interactive holder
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
	// A row with no key binds the key that signed this beat.
	var bindKey any
	if curPublicKey == "" {
		bindKey = nullableText(req.PublicKey)
	}
	if _, err := tx.Exec(`UPDATE machines SET last_heartbeat_at=?2,
		runtime_version=COALESCE(?3, runtime_version),
		mode=COALESCE(?4, mode), live_wi_ids=COALESCE(?5, live_wi_ids),
		public_key=COALESCE(?6, public_key), launcher=COALESCE(?7, launcher),
		role=?8, operator_id=?9, superseded_at=?10, capability=COALESCE(?11, capability)
		WHERE id=?1`, req.MachineID, Now(), rv, md, live,
		bindKey, launcher, role, operator, nullableText(supersededAt), cap); err != nil {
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

// firstPrimaryTx makes the first machine a user registers their primary: the
// one that claims their work items.
func firstPrimaryTx(tx *sql.Tx, operator, machine string) error {
	_, err := tx.Exec(`UPDATE users SET primary_machine_id=?2 WHERE id=?1 AND primary_machine_id IS NULL`, operator, machine)
	return err
}

// SetPrimaryMachine names the machine that claims the work items userID
// executes; it must be one the user operates.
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

// supersedeOthersTx demotes the operator's other interactive machines.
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

// Rekey overwrites a machine's bound public key; admin only, enforced by the
// server. The old key simply stops verifying.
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

// ResolveHolder answers the machine holding wi (id or slug). A running/blocked
// work item with no machine, or one whose machine has no row (deregistered, or
// no heartbeat yet), is CORE-410.
func (m *AdminManager) ResolveHolder(wi string, staleAfter time.Duration) (*api.HolderInfo, error) {
	var id, status, machine, capJSON, lastHB string
	err := m.db.QueryRow(`SELECT w.id, w.status, COALESCE(w.session_machine,''),
		COALESCE(m.capability,''), COALESCE(m.last_heartbeat_at,'')
		FROM work_items w
		LEFT JOIN machines m ON m.id = w.session_machine
		WHERE w.id=?1 OR (SELECT p.name FROM projects p WHERE p.id=w.project_id)||'#'||w.seq=?1`, wi).
		Scan(&id, &status, &machine, &capJSON, &lastHB)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "work item %q", wi)
	}
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(machine) == "" {
		return nil, Fail(api.ErrCoreGone, "", "work item %s has no registered holder machine (queued, terminal, or its machine was deregistered)", id)
	}
	var exists int
	if err := m.db.QueryRow(`SELECT COUNT(*) FROM machines WHERE id=?1`, machine).Scan(&exists); err != nil {
		return nil, err
	}
	if exists == 0 {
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

// Machines lists every machine oldest-heartbeat-first; the server computes
// staleness.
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

func nullableText(v string) any {
	if v == "" {
		return nil
	}
	return v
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

// nullableJSON: nil stays NULL ("keep the stored value" in the update's
// COALESCE), an empty slice stores [] ("nothing held live").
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

var projectNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-_]{0,39}$`)

const MaxProjectSettingsBytes = 64 * 1024

type CreateProjectRequest = api.ProjectCreateRequest

// CreateProject inserts a project and, in the same transaction, makes
// creatorID its first maintainer.
func (m *AdminManager) CreateProject(req CreateProjectRequest, creatorID string) (*api.Project, error) {
	if !projectNameRe.MatchString(req.Name) {
		return nil, Fail(api.ErrCoreBadInput, "", "project name must be 1-40 chars of [a-z0-9-_]")
	}
	if req.Repos == nil {
		req.Repos = []api.ProjectRepo{}
	}
	repos, err := json.Marshal(req.Repos)
	if err != nil {
		return nil, err
	}
	id, err := NewID("prj_")
	if err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	now := Now()
	if _, err := tx.Exec(`INSERT INTO projects(id, name, description, status, repos, created_at, updated_at)
		VALUES (?1,?2,?3,'active',?4,?5,?5)`,
		id, req.Name, req.Description, string(repos), now); err != nil {
		if isUniqueViolation(err) {
			return nil, Fail(api.ErrCoreConflict, "", "project %q already exists", req.Name)
		}
		return nil, err
	}
	if err := upsertMember(tx, id, creatorID, "maintainer"); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.GetProject(id)
}

func (m *AdminManager) GetProject(idOrName string) (*api.Project, error) {
	var p api.Project
	var repos, settings string
	err := m.db.QueryRow(`SELECT id, name, description, status, repos, created_at, updated_at, max_running, settings, settings_rev
		FROM projects WHERE id=?1 OR name=?1`, idOrName).
		Scan(&p.ID, &p.Name, &p.Description, &p.Status, &repos, &p.CreatedAt, &p.UpdatedAt, &p.MaxRunning, &settings, &p.SettingsRev)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "project %q", idOrName)
	}
	if err != nil {
		return nil, err
	}
	p.Settings = json.RawMessage(settings)
	_ = json.Unmarshal([]byte(repos), &p.Repos)
	if p.Repos == nil {
		p.Repos = []api.ProjectRepo{}
	}
	p.Members, err = m.projectMembers(p.ID)
	if err != nil {
		return nil, err
	}
	return &p, nil
}

func (m *AdminManager) projectMembers(projectID string) ([]api.ProjectMember, error) {
	rows, err := m.db.Query(`SELECT pm.user_id, pm.role, u.display_name, u.kind
		FROM project_members pm JOIN users u ON u.id=pm.user_id
		WHERE pm.project_id=?1 ORDER BY u.display_name, u.id`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []api.ProjectMember{}
	for rows.Next() {
		var mem api.ProjectMember
		if err := rows.Scan(&mem.UserID, &mem.Role, &mem.DisplayName, &mem.UserType); err != nil {
			return nil, err
		}
		out = append(out, mem)
	}
	return out, rows.Err()
}

// ListProjectMemberContacts returns the project's human members; callerID is
// left out unless includeCaller is set. Machine members never leave this
// function, so no client re-classifies peers. An empty display name is kept.
func (m *AdminManager) ListProjectMemberContacts(projectID, callerID string, includeCaller bool) ([]api.ProjectMemberContact, error) {
	excludeCaller, args := "", []any{projectID}
	if !includeCaller {
		excludeCaller, args = " AND u.id<>?2", append(args, callerID)
	}
	rows, err := m.db.Query(`SELECT u.id, u.display_name
		FROM project_members pm JOIN users u ON u.id=pm.user_id
		WHERE pm.project_id=?1 AND u.kind='human'`+excludeCaller+`
		ORDER BY u.display_name, u.id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []api.ProjectMemberContact{}
	for rows.Next() {
		var c api.ProjectMemberContact
		if err := rows.Scan(&c.ID, &c.DisplayName); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// ListProjects returns the oldest listProjectsCap projects of the readable
// set. readable nil = every project, non-nil = exactly those ids, and a
// non-nil EMPTY set = nothing. The total counts deactivated projects too,
// whether or not includeDeactivated lists them.
func (m *AdminManager) ListProjects(includeDeactivated bool, readable []string) ([]api.Project, int, error) {
	if readable != nil && len(readable) == 0 {
		return []api.Project{}, 0, nil
	}
	scope, args := "1=1", []any{}
	if readable != nil {
		scope = "id IN (" + strings.TrimSuffix(strings.Repeat("?,", len(readable)), ",") + ")"
		for _, id := range readable {
			args = append(args, id)
		}
	}
	var total int
	if err := m.db.QueryRow(`SELECT COUNT(*) FROM projects WHERE `+scope, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	filter := scope
	if !includeDeactivated {
		filter += " AND status='active'"
	}
	rows, err := m.db.Query(`SELECT id FROM projects WHERE `+filter+` ORDER BY created_at LIMIT ?`,
		append(args, listProjectsCap)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, 0, err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	out := []api.Project{}
	for _, id := range ids {
		p, err := m.GetProject(id)
		if err != nil {
			return nil, 0, err
		}
		p.Settings = nil
		out = append(out, *p)
	}
	return out, total, nil
}

func (m *AdminManager) AddMember(projectID, userID, role string) error {
	switch role {
	case "viewer", "writer", "maintainer":
	default:
		return Fail(api.ErrCoreBadInput, "", "role must be viewer|writer|maintainer")
	}
	return upsertMember(m.db, projectID, userID, role)
}

func upsertMember(ex interface {
	Exec(string, ...any) (sql.Result, error)
}, projectID, userID, role string) error {
	_, err := ex.Exec(`INSERT INTO project_members(project_id, user_id, role, created_at)
		VALUES (?1,?2,?3,?4) ON CONFLICT(project_id, user_id) DO UPDATE SET role=excluded.role`,
		projectID, userID, role, Now())
	return err
}

type ProjectPatchRequest = api.ProjectPatchRequest

// PatchProject applies a patch in one transaction: a refused entry leaves the
// project as it was. Removal runs after the upserts, so it wins when a user is
// in both lists. No version token is needed: every mutation names its user, so
// concurrent patches converge row by row. A project that has a maintainer
// keeps one, whoever asks; one that never had a maintainer is not held to it.
func (m *AdminManager) PatchProject(idOrName string, req ProjectPatchRequest) (*api.Project, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var projectID string
	err = tx.QueryRow(`SELECT id FROM projects WHERE id=?1 OR name=?1`, idOrName).Scan(&projectID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "project %q", idOrName)
	}
	if err != nil {
		return nil, err
	}
	maintainersBefore, err := countMaintainers(tx, projectID)
	if err != nil {
		return nil, err
	}
	if req.Members != nil {
		for _, mem := range *req.Members {
			switch mem.Role {
			case "viewer", "writer", "maintainer":
			default:
				return nil, Fail(api.ErrCoreBadInput, "", "member role must be viewer|writer|maintainer (got %q)", mem.Role)
			}
			// Checked first so a bad id answers 404, not an FK 500.
			var one int
			if err := tx.QueryRow(`SELECT 1 FROM users WHERE id=?1`, mem.UserID).Scan(&one); err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					return nil, Fail(api.ErrCoreNotFound, "", "user %s", mem.UserID)
				}
				return nil, err
			}
			if err := upsertMember(tx, projectID, mem.UserID, mem.Role); err != nil {
				return nil, err
			}
		}
	}
	if req.RemoveMembers != nil {
		for _, uid := range *req.RemoveMembers {
			if _, err := tx.Exec(`DELETE FROM project_members WHERE project_id=?1 AND user_id=?2`,
				projectID, uid); err != nil {
				return nil, err
			}
		}
	}
	if maintainersBefore > 0 {
		after, err := countMaintainers(tx, projectID)
		if err != nil {
			return nil, err
		}
		if after == 0 {
			return nil, Fail(api.ErrCoreConflict, "LAST_MAINTAINER",
				"project %q would be left without a maintainer: make another member maintainer first", idOrName)
		}
	}
	sets := []string{"updated_at=?"}
	args := []any{Now()}
	if req.Description != nil {
		sets = append(sets, "description=?")
		args = append(args, *req.Description)
	}
	if req.Repos != nil {
		blob, err := json.Marshal(*req.Repos)
		if err != nil {
			return nil, err
		}
		sets = append(sets, "repos=?")
		args = append(args, string(blob))
	}
	if req.MaxRunning != nil {
		if *req.MaxRunning < 1 || *req.MaxRunning > MaxProjectRunning {
			return nil, Fail(api.ErrCoreBadInput, "", "max_running must be 1..%d (got %d)", MaxProjectRunning, *req.MaxRunning)
		}
		sets = append(sets, "max_running=?")
		args = append(args, *req.MaxRunning)
	}
	args = append(args, projectID)
	if _, err := tx.Exec(`UPDATE projects SET `+strings.Join(sets, ",")+` WHERE id=?`, args...); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.GetProject(projectID)
}

type ProjectSettingsRequest = api.ProjectSettingsRequest

func (m *AdminManager) PutProjectSettings(idOrName string, req ProjectSettingsRequest) (*api.Project, error) {
	settings, err := projectSettingsText(req.Settings)
	if err != nil {
		return nil, err
	}
	var projectID string
	err = m.db.QueryRow(`SELECT id FROM projects WHERE id=?1 OR name=?1`, idOrName).Scan(&projectID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "project %q", idOrName)
	}
	if err != nil {
		return nil, err
	}
	res, err := m.db.Exec(`UPDATE projects SET settings=?1, settings_rev=settings_rev+1, updated_at=?2
		WHERE id=?3 AND settings_rev=?4`, settings, Now(), projectID, req.ExpectedRev)
	if err != nil {
		return nil, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return nil, err
	}
	if n == 0 {
		var rev int
		err = m.db.QueryRow(`SELECT settings_rev FROM projects WHERE id=?1`, projectID).Scan(&rev)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "project %q", idOrName)
		}
		if err != nil {
			return nil, err
		}
		return nil, Fail(api.ErrCoreConflict, "", "project %q settings_rev is %d, not expected_rev %d", idOrName, rev, req.ExpectedRev)
	}
	return m.GetProject(projectID)
}

// projectSettingsText validates raw and answers its compact text; the service
// stores it without reading its keys.
func projectSettingsText(raw json.RawMessage) (string, error) {
	trimmed := bytes.TrimSpace(raw)
	var value any
	if len(trimmed) == 0 || json.Unmarshal(trimmed, &value) != nil {
		return "", Fail(api.ErrCoreBadInput, "", "settings must be a JSON object")
	}
	if _, ok := value.(map[string]any); !ok {
		return "", Fail(api.ErrCoreBadInput, "", "settings must be a JSON object")
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, trimmed); err != nil {
		return "", Fail(api.ErrCoreBadInput, "", "settings must be a JSON object")
	}
	if compact.Len() > MaxProjectSettingsBytes {
		return "", Fail(api.ErrCoreTooLarge, "", "settings is %d bytes; the bound is %d", compact.Len(), MaxProjectSettingsBytes)
	}
	return compact.String(), nil
}

func countMaintainers(tx *sql.Tx, projectID string) (int, error) {
	var n int
	err := tx.QueryRow(`SELECT COUNT(*) FROM project_members WHERE project_id=?1 AND role='maintainer'`,
		projectID).Scan(&n)
	return n, err
}

// DeactivateProject makes the server refuse every write that does work on the
// project while its reads keep answering; nothing is deleted. The checks and
// the flip share one transaction. Any work item in a non-terminal status
// blocks it, as it does the hard delete: the caller settles the work first.
func (m *AdminManager) DeactivateProject(idOrName string) (*api.Project, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var projectID, name, status string
	err = tx.QueryRow(`SELECT id, name, status FROM projects WHERE id=?1 OR name=?1`, idOrName).
		Scan(&projectID, &name, &status)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "project %q", idOrName)
	}
	if err != nil {
		return nil, err
	}
	if status == api.ProjectStatusDeactivated {
		return nil, Fail(api.ErrCoreConflict, "ALREADY_DEACTIVATED",
			"project %s is already deactivated", name)
	}
	var slugs []string
	rows, err := tx.Query(`SELECT seq FROM work_items WHERE project_id=?1
		AND status NOT IN ('done','failed','canceled') ORDER BY seq`, projectID)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var seq int
		if err := rows.Scan(&seq); err != nil {
			rows.Close()
			return nil, err
		}
		slugs = append(slugs, fmt.Sprintf("%s#%d", name, seq))
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close() // the flip runs on the same connection
	if len(slugs) > 0 {
		extra, merr := json.Marshal(struct {
			Reason    string   `json:"reason"`
			WorkItems []string `json:"work_items"`
		}{Reason: "NON_TERMINAL_WORK_ITEMS", WorkItems: slugs})
		if merr != nil {
			return nil, merr
		}
		return nil, &api.Error{Code: api.ErrCoreConflict,
			Detail: fmt.Sprintf("project %s cannot be deactivated while it has non-terminal work items (wrap, fail or cancel them first, or wait for them to finish): %s",
				name, strings.Join(slugs, ", ")),
			Extra: extra}
	}
	if _, err := tx.Exec(`UPDATE projects SET status='deactivated', updated_at=?2 WHERE id=?1`,
		projectID, Now()); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.GetProject(projectID)
}

func (m *AdminManager) RestoreProject(idOrName string) (*api.Project, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var projectID, name, status string
	err = tx.QueryRow(`SELECT id, name, status FROM projects WHERE id=?1 OR name=?1`, idOrName).
		Scan(&projectID, &name, &status)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "project %q", idOrName)
	}
	if err != nil {
		return nil, err
	}
	if status != api.ProjectStatusDeactivated {
		return nil, Fail(api.ErrCoreConflict, "NOT_DEACTIVATED",
			"project %s is not deactivated", name)
	}
	if _, err := tx.Exec(`UPDATE projects SET status='active', updated_at=?2 WHERE id=?1`,
		projectID, Now()); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.GetProject(projectID)
}

// DeleteProject hard-deletes a project and everything it owns in one
// transaction with one admin_audit row. The per-WI bare git repos are the
// caller's to remove after the commit: no disk I/O while the single-writer
// connection is held. admin_audit.wi_ids is the durable intent from which the
// startup replay finishes a delete that died before the removal.
//
// Cross-project references cannot exist, so the delete list is complete; with
// foreign_keys(1) on, a reference it misses rolls everything back.
func (m *AdminManager) DeleteProject(idOrName, actorID string, dryRun bool) (*api.ProjectDeleteResult, []string, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, nil, err
	}
	defer tx.Rollback()
	var projectID, name string
	err = tx.QueryRow(`SELECT id, name FROM projects WHERE id=?1 OR name=?1`, idOrName).Scan(&projectID, &name)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, Fail(api.ErrCoreNotFound, "", "project %q", idOrName)
	}
	if err != nil {
		return nil, nil, err
	}
	var slugs []string
	rows, err := tx.Query(`SELECT seq FROM work_items WHERE project_id=?1
		AND status NOT IN ('done','failed','canceled') ORDER BY seq`, projectID)
	if err != nil {
		return nil, nil, err
	}
	for rows.Next() {
		var seq int
		if err := rows.Scan(&seq); err != nil {
			rows.Close()
			return nil, nil, err
		}
		slugs = append(slugs, fmt.Sprintf("%s#%d", name, seq))
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	if len(slugs) > 0 {
		return nil, nil, Fail(api.ErrCoreConflict, "",
			"project %s has non-terminal work items (move them to wrapped|failed|canceled first): %s",
			name, strings.Join(slugs, ", "))
	}
	// A project no key can reach must not strand a live key's scope.
	var keyIDs []string
	rows, err = tx.Query(`SELECT id FROM api_keys WHERE project_id=?1 AND revoked_at IS NULL ORDER BY id`, projectID)
	if err != nil {
		return nil, nil, err
	}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, nil, err
		}
		keyIDs = append(keyIDs, id)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	if len(keyIDs) > 0 {
		return nil, nil, Fail(api.ErrCoreConflict, "",
			"project %s has unrevoked project-scoped api keys (revoke them first): %s",
			name, strings.Join(keyIDs, ", "))
	}
	wiIDs := []string{}
	rows, err = tx.Query(`SELECT id FROM work_items WHERE project_id=?1`, projectID)
	if err != nil {
		return nil, nil, err
	}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return nil, nil, err
		}
		wiIDs = append(wiIDs, id)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	res := &api.ProjectDeleteResult{ID: projectID, Name: name, WorkItems: len(wiIDs), DryRun: dryRun}
	if dryRun {
		return res, wiIDs, nil // nothing written: the deferred rollback
	}
	// Children before parents. work_items go in ONE statement: SQLite checks
	// the parent_id self-references at statement end.
	for _, stmt := range []string{
		`DELETE FROM memory_fts WHERE mem_id IN (SELECT id FROM memories WHERE project_id=?1)`,
		`DELETE FROM memories WHERE project_id=?1`,
		`DELETE FROM wi_events WHERE work_item_id IN (SELECT id FROM work_items WHERE project_id=?1)`,
		`DELETE FROM wi_comments WHERE work_item_id IN (SELECT id FROM work_items WHERE project_id=?1)`,
		`DELETE FROM wi_notes WHERE work_item_id IN (SELECT id FROM work_items WHERE project_id=?1)`,
		`DELETE FROM wi_dependencies WHERE blocking_wi_id IN (SELECT id FROM work_items WHERE project_id=?1)
			OR blocked_wi_id IN (SELECT id FROM work_items WHERE project_id=?1)`,
		`DELETE FROM followup_sources WHERE followup_id IN (SELECT id FROM followups WHERE project_id=?1)
			OR work_item_id IN (SELECT id FROM work_items WHERE project_id=?1)`,
		`DELETE FROM followups WHERE project_id=?1`,
		`DELETE FROM run_summaries WHERE project_id=?1`,
		`DELETE FROM wi_idempotency WHERE project_id=?1`,
		`DELETE FROM work_items WHERE project_id=?1`,
		`DELETE FROM project_members WHERE project_id=?1`,
		// A workflow is every project's: a project_id an older store left on
		// one is only released (the foreign key).
		`DELETE FROM workflow_installs WHERE project_id=?1`,
		`UPDATE workflows SET project_id=NULL WHERE project_id=?1`,
		`DELETE FROM api_keys WHERE project_id=?1 AND revoked_at IS NOT NULL`,
		`DELETE FROM projects WHERE id=?1`,
	} {
		if _, err := tx.Exec(stmt, projectID); err != nil {
			return nil, nil, err
		}
	}
	// Plain text columns, no FK: the audit row survives the cascade.
	blob, err := json.Marshal(wiIDs)
	if err != nil {
		return nil, nil, err
	}
	if _, err := tx.Exec(`INSERT INTO admin_audit(actor, created_at, project_id, project_name, wi_ids)
		VALUES (?1,?2,?3,?4,?5)`, actorID, Now(), projectID, name, string(blob)); err != nil {
		return nil, nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, nil, err
	}
	return res, wiIDs, nil
}

// DeletedWorkItemIDs answers every work item a performed delete recorded; the
// startup replay removes those whose bare repos are left.
func (m *AdminManager) DeletedWorkItemIDs() ([]string, error) {
	rows, err := m.db.Query(`SELECT wi_ids FROM admin_audit`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	seen := map[string]bool{}
	out := []string{}
	for rows.Next() {
		var blob string
		if err := rows.Scan(&blob); err != nil {
			return nil, err
		}
		var ids []string
		if err := json.Unmarshal([]byte(blob), &ids); err != nil {
			return nil, fmt.Errorf("admin_audit: decode wi_ids %q: %v", blob, err)
		}
		for _, id := range ids {
			if !seen[id] {
				seen[id] = true
				out = append(out, id)
			}
		}
	}
	return out, rows.Err()
}

func sanitizeFilename(s string) string {
	out := make([]rune, 0, len(s))
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '.' {
			out = append(out, r)
		} else {
			out = append(out, '_')
		}
	}
	return string(out)
}

// Backup snapshots the SQLite database only (the chat image files are not in
// it) with VACUUM INTO under <dataDir>/backups, then prunes. A failed write
// removes nothing, and a failed removal still answers the snapshot.
func (m *AdminManager) Backup(dataDir string) (string, error) {
	if dataDir == "" {
		return "", Fail(api.ErrCoreInternal, "", "backup: data dir not configured")
	}
	m.backupMu.Lock()
	defer m.backupMu.Unlock()
	dir := filepath.Join(dataDir, "backups")
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return "", err
	}
	name := sanitizeFilename("aihub-" + Now() + ".db")
	target := filepath.Join(dir, name)
	if _, err := m.db.Exec(`VACUUM INTO ?1`, target); err != nil {
		return "", Fail(api.ErrCoreStorage, "", "vacuum into %s: %v", target, err)
	}
	keep := m.BackupKeep
	if keep < 1 {
		keep = DefaultBackupKeep
	}
	if err := pruneBackups(dir, name, keep); err != nil {
		log.Printf("aihub: backup %s written; removing the older snapshots: %v (the next backup retries)", name, err)
	}
	return name, nil
}

// backupNameRe matches the name Backup writes: the RFC 3339 UTC time with
// every ':' made '_'.
var backupNameRe = regexp.MustCompile(`^aihub-(\d{4}-\d{2}-\d{2}T\d{2}_\d{2}_\d{2}(?:\.\d+)?Z)\.db$`)

func backupTime(name string) (at time.Time, ok bool) {
	sub := backupNameRe.FindStringSubmatch(name)
	if sub == nil {
		return time.Time{}, false
	}
	at, err := time.Parse(time.RFC3339Nano, strings.ReplaceAll(sub[1], "_", ":"))
	return at, err == nil
}

// pruneBackups keeps the newest keep snapshots (keep >= 1) by the time in the
// name; justWritten always stays and counts as one. Nothing else in dir is
// touched.
func pruneBackups(dir, justWritten string, keep int) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	type snapshot struct {
		name string
		at   time.Time
	}
	var older []snapshot
	for _, e := range entries {
		if e.Name() == justWritten || !e.Type().IsRegular() {
			continue
		}
		if at, ok := backupTime(e.Name()); ok {
			older = append(older, snapshot{e.Name(), at})
		}
	}
	sort.Slice(older, func(a, b int) bool {
		if !older[a].at.Equal(older[b].at) {
			return older[a].at.After(older[b].at)
		}
		return older[a].name > older[b].name
	})
	var errs []error
	for i, s := range older {
		if i < keep-1 {
			continue
		}
		if err := os.Remove(filepath.Join(dir, s.name)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
