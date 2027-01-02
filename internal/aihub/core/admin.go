package core

import (
	"database/sql"
	"errors"
	"strings"
	"sync"

	"github.com/silgrid/polyforge/internal/common/api"
)

type AdminManager struct {
	db *DB

	BackupKeep int
	backupMu   sync.Mutex
}

const DefaultBackupKeep = 3

func NewAdminManager(db *DB) *AdminManager {
	return &AdminManager{db: db}
}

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

const searchUsersCap = 20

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
		if err := m.db.QueryRow(`SELECT id FROM projects WHERE (id=?1 OR name=?1) AND deleted_at IS NULL`, projectScope).Scan(&scopeID); err != nil {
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

// Both positions are numbered: SQLite gives a bare `?` the number after the highest used, so mixing `?` and `?1` binds
// one argument twice.
func (m *AdminManager) RevokeAPIKey(keyID string) error {
	res, err := m.db.Exec(`UPDATE api_keys SET revoked_at=?1 WHERE id=?2 AND revoked_at IS NULL`,
		Now(), keyID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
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

func nullableText(v string) any {
	if v == "" {
		return nil
	}
	return v
}
