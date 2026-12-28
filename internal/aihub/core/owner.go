package core

import (
	"database/sql"
	"errors"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
)

type OwnerManager struct{ db *DB }

func NewOwnerManager(db *DB) *OwnerManager { return &OwnerManager{db: db} }

func (m *OwnerManager) CheckSessionCredential(wiID, username, secret string) error {
	if wiID == "" || username != wiID || secret == "" {
		return Fail(api.ErrGitUnauthorized, "BAD_CREDENTIAL", "credential rejected")
	}
	var hash, fp sql.NullString
	var status string
	err := m.db.QueryRow(`SELECT session_hash, session_fingerprint, status FROM work_items WHERE id=?1`, wiID).
		Scan(&hash, &fp, &status)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrGitUnauthorized, "NO_SESSION", "credential rejected: no live session")
	}
	if err != nil {
		return err
	}
	if !hash.Valid || hash.String == "" {
		return Fail(api.ErrGitUnauthorized, "NO_SESSION", "credential rejected: no live session")
	}
	if api.SessionHashHex(secret) != hash.String {
		return Fail(api.ErrGitUnauthorized, "BAD_CREDENTIAL",
			"credential rejected: the work item is held by session %s", fp.String)
	}
	if status != api.StatusRunning && status != api.StatusWrapping {
		return Fail(api.ErrGitForbidden, "PAUSED",
			"pushes are refused while the work item is %s (session holder %s)", status, fp.String)
	}
	return nil
}

// The one "runs after" relation every waiting judgment reads: (blocked_id, blocker_id, via), via "" for a `blocks` edge,
// "child" for a child of a bundle-bound parent.
const waitEdgesSQL = `SELECT d.blocked_wi_id AS blocked_id, d.blocking_wi_id AS blocker_id, '' AS via
	FROM wi_dependencies d WHERE d.kind='blocks'
	UNION ALL
	SELECT c.parent_id, c.id, 'child' FROM work_items c
	JOIN work_items par ON par.id = c.parent_id
	WHERE par.bundle_name IS NOT NULL AND par.bundle_name <> ''`

// A failed or canceled blocker keeps the dependent waiting until a person removes the edge or detaches the child.
func unfinishedBlockers(q queryRower, wiID string) (bool, error) {
	var n int
	err := q.QueryRow(`SELECT COUNT(*) FROM (`+waitEdgesSQL+`) e
		JOIN work_items b ON b.id = e.blocker_id
		WHERE e.blocked_id=?1 AND b.status <> 'done'`, wiID).Scan(&n)
	return n > 0, err
}

func isUniqueViolation(err error) bool {
	return err != nil && strings.Contains(strings.ToUpper(err.Error()), "UNIQUE CONSTRAINT")
}
