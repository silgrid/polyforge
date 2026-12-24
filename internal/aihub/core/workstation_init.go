package core

// workstation_init.go: the combined
// identity transaction behind `pf aihub init`. The four facts a boot
// needs — the daily user, its API key, the local project and the
// maintainer membership — are one all-or-nothing transaction, because
// the individual AdminManager methods each commit on their own and an
// interruption between them would leave a half-initialized hub (a user
// without a key, a project without its member).
//
// The retry semantics: the user is found by
// its fixed business identity (the email), never duplicated; the key
// carries a fixed name, and a retry revokes the same-named unrevoked
// keys before issuing a fresh one — the plaintext only exists once, at
// issuance, so a retry that lost it simply reissues.
//
// The role and the
// project are the caller's — the subcommand's defaults (the retired dist
// workstation's) are a writer and the `workstation` project, the host's
// built-in hub passes an admin and no project at all. The name keeps the
// retired workstation's history; the in-process `pf first-boot` caller
// is gone.
//
// UserID pins the user's id (the built-in hub's
// delete builds a new empty store for the same administrator, whom the
// daemon's Cell is bound to): a created user gets it, a user found by the
// email with another id — or the id held by another email — is refused
// aihub-identity-mismatch before anything is written.

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
)

// WorkstationInitRequest is the identity transaction's input. The only
// callers are the local init entry (internal/aihub) and the tests; every
// field is a fixed value of the caller's boot (the flags `pf aihub init`
// is run with).
type WorkstationInitRequest struct {
	// Email is the daily user's fixed identity: the find-or-create key.
	Email string
	// DisplayName is the created user's display name.
	DisplayName string
	// Role is the created user's role: admin or writer. A user found by
	// its email keeps the role it has.
	Role string
	// ProjectName is the local project's name (CreateProject's rules);
	// empty means no project and no membership.
	ProjectName string
	// KeyName is the API key's fixed name: the revoke-and-reissue target.
	KeyName string
	// UserID, when set, is the id the user must have (created with it,
	// or found with it); empty creates a fresh usr_ id.
	UserID string
}

// WorkstationInitResult is what one transaction established.
type WorkstationInitResult struct {
	// UserID is the daily user's id (found or created).
	UserID string
	// UserCreated says the user was created by this call (false: found).
	UserCreated bool
	// ProjectID is the project's id (found or created); empty when the
	// request named no project.
	ProjectID string
	// ProjectCreated says the project was created by this call.
	ProjectCreated bool
	// KeyID is the freshly issued key's id.
	KeyID string
	// PlainKey is the issued key's plaintext — it exists exactly here,
	// once, at issuance; the caller folds it into the machine's config
	// and never logs or persists it anywhere else.
	PlainKey string
}

// EnsureRole sets an existing user's role found by email. A user absent
// by that email changes nothing (found=false, err=nil). It never creates
// users, projects, memberships or keys and issues/revokes no key.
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

// WorkstationInit runs the combined identity transaction:
// the daily user (found by its fixed email, created as a human of the
// requested role when absent), the local project when one is named
// (found by name, created when absent) with the maintainer membership,
// and one fresh same-named API key — all inside ONE transaction, so an
// interruption at any point leaves none of them (or, on a retry, the
// user and project it already wrote, found again — never duplicated).
//
// The retry discipline is the ticket's settled Q2: the key's plaintext
// exists only at issuance, so a retry that lost it revokes the
// same-named unrevoked keys of the user and issues a fresh one.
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

	// the daily user: found by the fixed email, created when absent —
	// the same INSERT shape CreateUser uses (kind human, the requested
	// role: the dist workstation's 普通用户 is a writer, the host's
	// built-in hub's owner an admin).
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

	// the local project, when one is named: found by name, created when
	// absent. A same-named project inserted concurrently is adopted by
	// the re-read below (the unique violation is the CREATE-side race,
	// never a duplicate).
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

		// the maintainer membership (upsert: a retry keeps exactly one row).
		if err := upsertMember(tx, res.ProjectID, res.UserID, "maintainer"); err != nil {
			return nil, err
		}
	}

	// the key: revoke the same-named unrevoked keys of the user, then
	// issue a fresh one (Q2). The plaintext is returned in memory only.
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
