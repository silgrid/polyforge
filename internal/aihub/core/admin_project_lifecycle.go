package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

func nonTerminalWorkItems(tx *sql.Tx, projectID, name, action string) error {
	var slugs []string
	rows, err := tx.Query(`SELECT seq FROM work_items WHERE project_id=?1
		AND status NOT IN ('done','failed','canceled') ORDER BY seq`, projectID)
	if err != nil {
		return err
	}
	for rows.Next() {
		var seq int
		if err := rows.Scan(&seq); err != nil {
			rows.Close()
			return err
		}
		slugs = append(slugs, fmt.Sprintf("%s#%d", name, seq))
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	if len(slugs) == 0 {
		return nil
	}
	extra, err := json.Marshal(struct {
		Reason    string   `json:"reason"`
		WorkItems []string `json:"work_items"`
	}{Reason: "NON_TERMINAL_WORK_ITEMS", WorkItems: slugs})
	if err != nil {
		return err
	}
	return &api.Error{
		Code: api.ErrCoreConflict,
		Detail: fmt.Sprintf("project %s cannot be %s while it has non-terminal work items (wrap, fail or cancel them first, or wait for them to finish): %s",
			name, action, strings.Join(slugs, ", ")),
		Extra: extra,
	}
}

func (m *AdminManager) DeactivateProject(idOrName string) (*api.Project, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var projectID, name, status string
	err = tx.QueryRow(`SELECT id, name, status FROM projects WHERE (id=?1 OR name=?1) AND deleted_at IS NULL`, idOrName).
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
	if err := nonTerminalWorkItems(tx, projectID, name, "deactivated"); err != nil {
		return nil, err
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
	return m.restoreProject(idOrName, false)
}

func (m *AdminManager) RestoreProjectAsAdmin(idOrName string) (*api.Project, error) {
	return m.restoreProject(idOrName, true)
}

func (m *AdminManager) restoreProject(idOrName string, allowDeleted bool) (*api.Project, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var projectID, name, status string
	var deletedAt sql.NullString
	err = tx.QueryRow(`SELECT id, name, status, deleted_at FROM projects WHERE id=?1 OR name=?1`, idOrName).
		Scan(&projectID, &name, &status, &deletedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "project %q", idOrName)
	}
	if err != nil {
		return nil, err
	}
	if deletedAt.Valid && !allowDeleted {
		return nil, Fail(api.ErrAuthForbidden, "", "restoring a deleted project requires admin")
	}
	if status != api.ProjectStatusDeactivated && !deletedAt.Valid {
		return nil, Fail(api.ErrCoreConflict, "NOT_DEACTIVATED",
			"project %s is not deactivated", name)
	}
	if _, err := tx.Exec(`UPDATE projects SET status='active', deleted_at=NULL, updated_at=?2 WHERE id=?1`,
		projectID, Now()); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.GetProject(projectID)
}

func (m *AdminManager) DeleteProject(idOrName string, dryRun bool) (*api.ProjectDeleteResult, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var projectID, name string
	err = tx.QueryRow(`SELECT id, name FROM projects WHERE (id=?1 OR name=?1) AND deleted_at IS NULL`, idOrName).Scan(&projectID, &name)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "project %q", idOrName)
	}
	if err != nil {
		return nil, err
	}
	if err := nonTerminalWorkItems(tx, projectID, name, "deleted"); err != nil {
		return nil, err
	}
	var wiCount int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM work_items WHERE project_id=?1`, projectID).Scan(&wiCount); err != nil {
		return nil, err
	}
	res := &api.ProjectDeleteResult{ID: projectID, Name: name, WorkItems: wiCount, DryRun: dryRun}
	if dryRun {
		return res, nil
	}
	now := Now()
	if _, err := tx.Exec(`UPDATE projects SET status='deactivated', deleted_at=?2, updated_at=?2 WHERE id=?1 AND deleted_at IS NULL`,
		projectID, now); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return res, nil
}

func (m *AdminManager) WorkItemIDsClosedBefore(t time.Time) ([]string, error) {
	rows, err := m.db.Query(`SELECT w.id FROM work_items w JOIN projects p ON p.id = w.project_id
		WHERE w.closed_at < ?1 AND p.deleted_at IS NULL`, t.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

func (m *AdminManager) WorkItemProjectDeleted(wiID string) (bool, error) {
	var deleted bool
	err := m.db.QueryRow(`SELECT p.deleted_at IS NOT NULL FROM work_items w JOIN projects p ON p.id = w.project_id WHERE w.id=?1`, wiID).
		Scan(&deleted)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return deleted, err
}
