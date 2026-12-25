package core

// alerts.go: the alert records and the team-wide alert settings. AIHub
// judges no condition: a host opens a record when it sees one and clears
// it when it sees it gone. The partial unique index on an open key makes
// an open atomic, and a clear is a conditional update, so of the hosts
// patrolling at once only one changes a record — and only that request
// posts the team message it carries, inside the same transaction.

import (
	"database/sql"
	"errors"
	"strings"
	"time"
	"unicode"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/secretpat"
)

// alertKeep is how long a cleared record stays listed (state=all).
const alertKeep = 30 * 24 * time.Hour

// alertListMax bounds one list answer.
const alertListMax = 200

// AlertManager owns the alerts and alert_settings tables.
type AlertManager struct{ db *DB }

// NewAlertManager answers the manager over db.
func NewAlertManager(db *DB) *AlertManager { return &AlertManager{db: db} }

const alertColumns = `id, key, kind, subject, detail, opened_at, opened_by, COALESCE(cleared_at,''), COALESCE(cleared_by,'')`

func scanAlert(row interface{ Scan(...any) error }) (api.Alert, error) {
	var a api.Alert
	err := row.Scan(&a.ID, &a.Key, &a.Kind, &a.Subject, &a.Detail, &a.OpenedAt, &a.OpenedBy, &a.ClearedAt, &a.ClearedBy)
	return a, err
}

func alertText(field, v string, maxBytes int, required bool) error {
	if required && strings.TrimSpace(v) == "" {
		return Fail(api.ErrCoreBadInput, "", "%s is required", field)
	}
	if len(v) > maxBytes {
		return Fail(api.ErrCoreBadInput, "", "%s is %d bytes; the bound is %d", field, len(v), maxBytes)
	}
	if strings.IndexFunc(v, unicode.IsControl) >= 0 {
		return Fail(api.ErrCoreBadInput, "", "%s holds a control character", field)
	}
	return nil
}

// Open opens the record of req's key unless one is open: Changed tells
// which happened, and only a record opened here posts req.Message.
func (m *AlertManager) Open(callerID string, req api.AlertOpen) (*api.AlertChange, error) {
	if req.Kind != api.AlertKindMachineLost && req.Kind != api.AlertKindRateLimit {
		return nil, Fail(api.ErrCoreBadInput, "", "kind %q is not one of %s, %s", req.Kind, api.AlertKindMachineLost, api.AlertKindRateLimit)
	}
	if err := alertText("subject", req.Subject, api.AlertSubjectMaxBytes, true); err != nil {
		return nil, err
	}
	if err := alertText("detail", req.Detail, api.AlertDetailMaxBytes, false); err != nil {
		return nil, err
	}
	if len(req.Message) > api.AlertMessageMaxBytes {
		return nil, Fail(api.ErrCoreTooLarge, "", "message is %d bytes; the bound is %d", len(req.Message), api.AlertMessageMaxBytes)
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	// machine_lost is visible to the machine's operator as well as admins;
	// the operator comes from the machines table, never from the caller.
	var operator any
	if req.Kind == api.AlertKindMachineLost {
		var op sql.NullString
		err := tx.QueryRow(`SELECT operator_id FROM machines WHERE id=?1`, req.Subject).Scan(&op)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "machine %q", req.Subject)
		}
		if err != nil {
			return nil, err
		}
		if op.Valid && op.String != "" {
			operator = op.String
		}
	}
	now := time.Now().UTC()
	if _, err := tx.Exec(`DELETE FROM alerts WHERE cleared_at IS NOT NULL AND cleared_at < ?1`,
		now.Add(-alertKeep).Format(time.RFC3339Nano)); err != nil {
		return nil, err
	}
	id, err := NewID("alr_")
	if err != nil {
		return nil, err
	}
	key := req.Kind + ":" + req.Subject
	stamp := now.Format(time.RFC3339Nano)
	res, err := tx.Exec(`INSERT OR IGNORE INTO alerts(id, key, kind, subject, operator_id, detail, opened_at, opened_by)
		VALUES (?1,?2,?3,?4,?5,?6,?7,?8)`, id, key, req.Kind, req.Subject, operator, req.Detail, stamp, callerID)
	if err != nil {
		return nil, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return nil, err
	}
	out := &api.AlertChange{Changed: n == 1}
	if out.Alert, err = scanAlert(tx.QueryRow(`SELECT `+alertColumns+` FROM alerts WHERE key=?1 AND cleared_at IS NULL`, key)); err != nil {
		return nil, err
	}
	if out.Changed && req.Message != "" {
		if out.MessageID, out.MessageSkipped, err = alertMessageTx(tx, callerID, req.Message, stamp); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return out, nil
}

// Clear clears the open record id: Changed is false when it was already
// cleared, and only a record cleared here posts req.Message.
func (m *AlertManager) Clear(callerID, id string, req api.AlertClear) (*api.AlertChange, error) {
	if len(req.Message) > api.AlertMessageMaxBytes {
		return nil, Fail(api.ErrCoreTooLarge, "", "message is %d bytes; the bound is %d", len(req.Message), api.AlertMessageMaxBytes)
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	stamp := Now()
	res, err := tx.Exec(`UPDATE alerts SET cleared_at=?2, cleared_by=?3 WHERE id=?1 AND cleared_at IS NULL`, id, stamp, callerID)
	if err != nil {
		return nil, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return nil, err
	}
	out := &api.AlertChange{Changed: n == 1}
	out.Alert, err = scanAlert(tx.QueryRow(`SELECT `+alertColumns+` FROM alerts WHERE id=?1`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "alert %q", id)
	}
	if err != nil {
		return nil, err
	}
	if out.Changed && req.Message != "" {
		if out.MessageID, out.MessageSkipped, err = alertMessageTx(tx, callerID, req.Message, stamp); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return out, nil
}

// alertMessageTx posts text to the settings' group as senderID, or answers
// why it did not (the record's change stands either way: a team message is
// a notice, the record is the state).
func alertMessageTx(tx *sql.Tx, senderID, text, now string) (id, skipped string, err error) {
	var group sql.NullString
	err = tx.QueryRow(`SELECT group_id FROM alert_settings WHERE id=1`).Scan(&group)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && (!group.Valid || group.String == "")) {
		return "", api.AlertMessageNoGroup, nil
	}
	if err != nil {
		return "", "", err
	}
	if _, hit := secretpat.Scan(text); hit {
		return "", api.AlertMessageSecret, nil
	}
	var n int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM conversations WHERE id=?1 AND kind='group'`, group.String).Scan(&n); err != nil {
		return "", "", err
	}
	if n == 0 {
		return "", api.AlertMessageGroupGone, nil
	}
	if err := tx.QueryRow(`SELECT COUNT(*) FROM conversation_members WHERE conversation_id=?1 AND user_id=?2`,
		group.String, senderID).Scan(&n); err != nil {
		return "", "", err
	}
	if n == 0 {
		return "", api.AlertMessageNotMember, nil
	}
	if id, err = NewID("msg_"); err != nil {
		return "", "", err
	}
	if _, err := tx.Exec(`INSERT INTO messages(id, conversation_id, sender_id, text, created_at) VALUES (?1,?2,?3,?4,?5)`,
		id, group.String, senderID, text, now); err != nil {
		return "", "", err
	}
	return id, "", nil
}

// List answers the open records (all: the cleared ones kept too), newest
// first: every rate_limit record, and a machine_lost one only to an admin
// or the machine's operator.
func (m *AlertManager) List(callerID string, isAdmin, all bool) ([]api.Alert, error) {
	rows, err := m.db.Query(`SELECT `+alertColumns+` FROM alerts
		WHERE (?1 OR cleared_at IS NULL) AND (?2 OR kind <> 'machine_lost' OR operator_id = ?3)
		ORDER BY opened_at DESC, id DESC LIMIT ?4`, all, isAdmin, callerID, alertListMax)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []api.Alert{}
	for rows.Next() {
		a, err := scanAlert(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// Settings answers the alert settings (the defaults before any write);
// the group's name only to one of its members, as a conversation's name is.
func (m *AlertManager) Settings(callerID string) (*api.AlertSettings, error) {
	s := &api.AlertSettings{MachineLostMinutes: api.DefaultMachineLostMinutes, RateLimitMinutes: api.DefaultRateLimitMinutes}
	err := m.db.QueryRow(`SELECT COALESCE(s.group_id,''), COALESCE(c.name,''), s.machine_lost_minutes, s.rate_limit_minutes, s.updated_by, s.updated_at
		FROM alert_settings s
		LEFT JOIN conversation_members cm ON cm.conversation_id = s.group_id AND cm.user_id = ?1
		LEFT JOIN conversations c ON c.id = cm.conversation_id
		WHERE s.id=1`, callerID).
		Scan(&s.GroupID, &s.GroupName, &s.MachineLostMinutes, &s.RateLimitMinutes, &s.UpdatedBy, &s.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	return s, nil
}

func minutesInRange(field string, v, lo, hi int) error {
	if v != 0 && (v < lo || v > hi) {
		return Fail(api.ErrCoreBadInput, "", "%s is %d: 0 (off) or %d–%d", field, v, lo, hi)
	}
	return nil
}

// PutSettings replaces the alert settings. The group must be a group
// conversation the writer is in, so the writer can see what it names.
func (m *AlertManager) PutSettings(callerID string, req api.AlertSettings) (*api.AlertSettings, error) {
	if err := minutesInRange("machine_lost_minutes", req.MachineLostMinutes, api.MachineLostMinutesMin, api.MachineLostMinutesMax); err != nil {
		return nil, err
	}
	if err := minutesInRange("rate_limit_minutes", req.RateLimitMinutes, api.RateLimitMinutesMin, api.RateLimitMinutesMax); err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var group any
	if req.GroupID != "" {
		var n int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM conversations c JOIN conversation_members cm ON cm.conversation_id = c.id
			WHERE c.id=?1 AND c.kind='group' AND cm.user_id=?2`, req.GroupID, callerID).Scan(&n); err != nil {
			return nil, err
		}
		if n == 0 {
			return nil, Fail(api.ErrCoreBadInput, "", "group_id %q is not a group conversation you are in", req.GroupID)
		}
		group = req.GroupID
	}
	if _, err := tx.Exec(`INSERT INTO alert_settings(id, group_id, machine_lost_minutes, rate_limit_minutes, updated_by, updated_at)
		VALUES (1, ?1, ?2, ?3, ?4, ?5)
		ON CONFLICT(id) DO UPDATE SET group_id=excluded.group_id, machine_lost_minutes=excluded.machine_lost_minutes,
			rate_limit_minutes=excluded.rate_limit_minutes, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
		group, req.MachineLostMinutes, req.RateLimitMinutes, callerID, Now()); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.Settings(callerID)
}
