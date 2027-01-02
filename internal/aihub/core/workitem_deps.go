package core

import (
	"database/sql"
	"errors"
	"strconv"

	"github.com/silgrid/polyforge/internal/common/api"
)

type Deps struct {
	Blocking  []Edge `json:"blocking"`
	BlockedBy []Edge `json:"blocked_by"`
}

type Edge struct {
	WI     string `json:"wi_id"`
	Kind   string `json:"kind"`
	Slug   string `json:"slug"`
	Status string `json:"status"`
}

func (m *WIManager) Dependencies(wiID string) (*Deps, error) {
	out := &Deps{Blocking: []Edge{}, BlockedBy: []Edge{}}
	rows, err := m.db.Query(`SELECT d.blocking_wi_id, d.blocked_wi_id, d.kind, p.name, o.seq, o.status
		FROM wi_dependencies d
		JOIN work_items o ON o.id = CASE WHEN d.blocking_wi_id=?1 THEN d.blocked_wi_id ELSE d.blocking_wi_id END
		JOIN projects p ON p.id = o.project_id
		WHERE d.blocking_wi_id=?1 OR d.blocked_wi_id=?1
		ORDER BY o.seq, d.kind`, wiID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var blocking, blocked, kind, project, status string
		var seq int64
		if err := rows.Scan(&blocking, &blocked, &kind, &project, &seq, &status); err != nil {
			return nil, err
		}
		slug := project + "#" + strconv.FormatInt(seq, 10)
		if blocking == wiID {
			out.Blocking = append(out.Blocking, Edge{WI: blocked, Kind: kind, Slug: slug, Status: status})
		} else {
			out.BlockedBy = append(out.BlockedBy, Edge{WI: blocking, Kind: kind, Slug: slug, Status: status})
		}
	}
	return out, rows.Err()
}

func (m *WIManager) AddDependency(blocking, blocked, kind string) error {
	if kind == "" {
		kind = "blocks"
	}
	switch kind {
	case api.KindBlocks, api.KindSupersedes, api.KindRelated, api.KindFixes, api.KindFollowsUp:
	default:
		return Fail(api.ErrCoreBadInput, "", "bad kind %q", kind)
	}
	if blocking == blocked {
		return Fail(api.ErrCoreBadInput, "", "a work item cannot depend on itself")
	}
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var projBlocking, projBlocked string
	err = tx.QueryRow(`SELECT project_id FROM work_items WHERE id=?1`, blocking).Scan(&projBlocking)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "work item %s", blocking)
	}
	if err != nil {
		return err
	}
	err = tx.QueryRow(`SELECT project_id FROM work_items WHERE id=?1`, blocked).Scan(&projBlocked)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "work item %s", blocked)
	}
	if err != nil {
		return err
	}
	if projBlocking != projBlocked {
		return Fail(api.ErrCoreBadInput, "", "dependency edges cannot cross projects")
	}
	if kind == "blocks" {
		if err := checkBlockerTx(tx, blocking, blocking, projBlocked); err != nil {
			return err
		}
	}
	if kind == api.KindBlocks || kind == api.KindSupersedes {
		reaches, err := reachesTx(tx, blocked, blocking, kind)
		if err != nil {
			return err
		}
		if reaches {
			return Fail(api.ErrCoreConflict, "DEPENDENCY_CYCLE", "edge would close a dependency cycle")
		}
	}
	if _, err := tx.Exec(`INSERT OR IGNORE INTO wi_dependencies(blocking_wi_id, blocked_wi_id, kind, created_at)
		VALUES (?1,?2,?3,?4)`, blocking, blocked, kind, Now()); err != nil {
		return err
	}
	return tx.Commit()
}

func (m *WIManager) RemoveDependency(blocking, blocked, kind string) error {
	res, err := m.db.Exec(`DELETE FROM wi_dependencies WHERE blocking_wi_id=?1 AND blocked_wi_id=?2 AND kind=?3`,
		blocking, blocked, kind)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Fail(api.ErrCoreNotFound, "", "no such dependency edge")
	}
	return nil
}

// For `blocks` it follows waitEdgesSQL: a child's implicit wait on its bound parent counts.
func reachesTx(tx *sql.Tx, src, dst, kind string) (bool, error) {
	next, extra := `SELECT blocked_wi_id FROM wi_dependencies WHERE blocking_wi_id=?1 AND kind=?2`, []any{kind}
	if kind == "blocks" {
		next, extra = `SELECT e.blocked_id FROM (`+waitEdgesSQL+`) e
			JOIN work_items b ON b.id = e.blocker_id
			WHERE e.blocker_id=?1 AND (e.via='' OR b.status <> 'done')`, nil
	}
	seen := map[string]bool{}
	queue := []string{src}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		if cur == dst {
			return true, nil
		}
		if seen[cur] {
			continue
		}
		seen[cur] = true
		rows, err := tx.Query(next, append([]any{cur}, extra...)...)
		if err != nil {
			return false, err
		}
		for rows.Next() {
			var n string
			if err := rows.Scan(&n); err != nil {
				rows.Close()
				return false, err
			}
			queue = append(queue, n)
		}
		rows.Close()
	}
	return false, nil
}

func checkBlockerTx(q queryRower, blockingID, ref, projectID string) error {
	var proj string
	var bundle sql.NullString
	err := q.QueryRow(`SELECT project_id, bundle_name FROM work_items WHERE id=?1`, blockingID).Scan(&proj, &bundle)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreNotFound, "", "work item %s", ref)
	}
	if err != nil {
		return err
	}
	if proj != projectID {
		return Fail(api.ErrCoreBadInput, "", "dependency edges cannot cross projects")
	}
	if !bundle.Valid || bundle.String == "" {
		return Fail(api.ErrCoreBadInput, "BLOCKER_NOT_EXECUTABLE",
			"blocker %s must be an execution ticket — bind a bundle first (a ticket with no bundle runs nothing; it closes only when someone runs `pf wrap` on it, so nothing would release the edge)", ref)
	}
	return nil
}
