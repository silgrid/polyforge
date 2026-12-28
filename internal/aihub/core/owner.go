package core

import (
	"database/sql"
	"errors"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
)

type OwnerManager struct{ db *DB }

func NewOwnerManager(db *DB) *OwnerManager { return &OwnerManager{db: db} }

// CheckSessionCredential validates a push's Basic pair: username must be the
// work item id and the password the secret of its LIVE session. Only a session
// claim can make a push valid, and pushes are refused while paused.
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
	// The mismatch names the CURRENT holder's public fingerprint, so a
	// superseded daemon can diagnose itself from the refusal alone.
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

// waitEdgesSQL is the ONE "runs after" relation every waiting judgment reads.
// A row is (blocked_id, blocker_id, via): a `blocks` dependency edge (via "")
// or a child of a bundle-bound parent (via "child"). An unbound parent runs
// nothing, so it gains no edge. Consumers apply the release predicate: only a
// DONE blocker releases.
const waitEdgesSQL = `SELECT d.blocked_wi_id AS blocked_id, d.blocking_wi_id AS blocker_id, '' AS via
	FROM wi_dependencies d WHERE d.kind='blocks'
	UNION ALL
	SELECT c.parent_id, c.id, 'child' FROM work_items c
	JOIN work_items par ON par.id = c.parent_id
	WHERE par.bundle_name IS NOT NULL AND par.bundle_name <> ''`

// unfinishedBlockers takes a queryRower so the session claim can recheck inside
// its own transaction.
//
// A failed or canceled blocker keeps the dependent waiting ("B runs after A
// succeeded") until a person removes the edge or detaches the child.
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
