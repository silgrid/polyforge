package core

// One transaction of its own: the AdminManager methods each commit, and a kill between them would leave a
// half-initialized hub.

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
)

type WorkstationInitRequest struct {
	Email       string
	DisplayName string
	Role        string
	ProjectName string
	KeyName     string
	UserID      string
}

type WorkstationInitResult struct {
	UserID         string
	UserCreated    bool
	ProjectID      string
	ProjectCreated bool
	KeyID          string
	PlainKey       string
}

func (m *AdminManager) EnsureRole(email, role string) (bool, error) {
	if strings.TrimSpace(email) == "" {
		return false, Fail(api.ErrCoreBadInput, "", "email required")
	}
	if role != "admin" && role != "writer" {
		return false, Fail(api.ErrCoreBadInput, "", "role must be admin or writer, got %q", role)
	}
	var id, current string
	err := m.db.QueryRow(`SELECT id, role FROM users WHERE email=?1`, email).Scan(&id, &current)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if current == role {
		return true, nil
	}
	if _, err := m.db.Exec(`UPDATE users SET role=?1 WHERE id=?2`, role, id); err != nil {
		return false, err
	}
	return true, nil
}

func (m *AdminManager) WorkstationInit(req WorkstationInitRequest) (*WorkstationInitResult, error) {
	if strings.TrimSpace(req.DisplayName) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "display_name required")
	}
	if strings.TrimSpace(req.Email) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "email required (the fixed business identity a retry finds the user by)")
	}
	if strings.TrimSpace(req.KeyName) == "" {
		return nil, Fail(api.ErrCoreBadInput, "", "key_name required (the fixed name a retry revokes and reissues)")
	}
	if req.Role != "admin" && req.Role != "writer" {
		return nil, Fail(api.ErrCoreBadInput, "", "role must be admin or writer, got %q", req.Role)
	}
	if req.ProjectName != "" && !projectNameRe.MatchString(req.ProjectName) {
		return nil, Fail(api.ErrCoreBadInput, "", "project name must be 1-40 chars of [a-z0-9-_]")
	}

	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	res := &WorkstationInitResult{}
	if err := tx.QueryRow(`SELECT id FROM users WHERE email=?1`, req.Email).Scan(&res.UserID); err != nil {
		if !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		id := req.UserID
		if id == "" {
			if id, err = NewID("usr_"); err != nil {
				return nil, err
			}
		} else {
			var email string
			if err := tx.QueryRow(`SELECT email FROM users WHERE id=?1`, id).Scan(&email); err == nil {
				return nil, fmt.Errorf("aihub-identity-mismatch: the user id %s belongs to %s, not %s — nothing was written", id, email, req.Email)
			} else if !errors.Is(err, sql.ErrNoRows) {
				return nil, err
			}
		}
		if _, err := tx.Exec(`INSERT INTO users(id, display_name, email, kind, role, created_at)
			VALUES (?1,?2,?3,'human',?4,?5)`, id, req.DisplayName, req.Email, req.Role, Now()); err != nil {
			return nil, err
		}
		res.UserID, res.UserCreated = id, true
	} else if req.UserID != "" && res.UserID != req.UserID {
		return nil, fmt.Errorf("aihub-identity-mismatch: %s is the user %s, not %s — nothing was written", req.Email, res.UserID, req.UserID)
	}

	if req.ProjectName != "" {
		if err := tx.QueryRow(`SELECT id FROM projects WHERE name=?1`, req.ProjectName).Scan(&res.ProjectID); err != nil {
			if !errors.Is(err, sql.ErrNoRows) {
				return nil, err
			}
			id, err := NewID("prj_")
			if err != nil {
				return nil, err
			}
			if _, err := tx.Exec(`INSERT INTO projects(id, name, description, status, repos, created_at, updated_at)
				VALUES (?1,?2,'','active','[]',?3,?3)`, id, req.ProjectName, Now()); err != nil {
				if isUniqueViolation(err) {
					if err := tx.QueryRow(`SELECT id FROM projects WHERE name=?1`, req.ProjectName).Scan(&res.ProjectID); err != nil {
						return nil, err
					}
				} else {
					return nil, err
				}
			} else {
				res.ProjectID, res.ProjectCreated = id, true
			}
		}

		if err := upsertMember(tx, res.ProjectID, res.UserID, "maintainer"); err != nil {
			return nil, err
		}
	}

	if _, err := tx.Exec(`UPDATE api_keys SET revoked_at=?1 WHERE user_id=?2 AND name=?3 AND revoked_at IS NULL`,
		Now(), res.UserID, req.KeyName); err != nil {
		return nil, err
	}
	keyID, err := NewID("key_")
	if err != nil {
		return nil, err
	}
	plain, err := NewSecret(24)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`INSERT INTO api_keys(id, user_id, project_id, name, key_hash, created_at)
		VALUES (?1,?2,NULL,?3,?4,?5)`, keyID, res.UserID, req.KeyName, Sha256Hex(plain), Now()); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	res.KeyID, res.PlainKey = keyID, plain
	return res, nil
}
