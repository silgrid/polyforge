package core

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
)

var projectNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-_]{0,39}$`)

const MaxProjectSettingsBytes = 64 * 1024

type CreateProjectRequest = api.ProjectCreateRequest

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
			var deletedAt sql.NullString
			if qerr := tx.QueryRow(`SELECT deleted_at FROM projects WHERE name=?1`, req.Name).Scan(&deletedAt); qerr == nil && deletedAt.Valid {
				return nil, Fail(api.ErrCoreConflict, "PROJECT_DELETED", "project %q is a deleted project; an admin can restore it", req.Name)
			}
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
	return m.getProject(idOrName, false)
}

func (m *AdminManager) getProject(idOrName string, includeDeleted bool) (*api.Project, error) {
	var p api.Project
	var repos, settings string
	var deletedAt sql.NullString
	q := `SELECT id, name, description, status, repos, created_at, updated_at, max_running, settings, settings_rev, deleted_at
		FROM projects WHERE (id=?1 OR name=?1)`
	if !includeDeleted {
		q += ` AND deleted_at IS NULL`
	}
	err := m.db.QueryRow(q, idOrName).
		Scan(&p.ID, &p.Name, &p.Description, &p.Status, &repos, &p.CreatedAt, &p.UpdatedAt, &p.MaxRunning, &settings, &p.SettingsRev, &deletedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "project %q", idOrName)
	}
	if err != nil {
		return nil, err
	}
	if deletedAt.Valid {
		p.DeletedAt = deletedAt.String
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

func (m *AdminManager) ListProjectMemberContacts(projectID, callerID string, includeCaller bool) ([]api.ProjectMemberContact, error) {
	who := `u.id<>?2 AND ` + colleaguesSQL("?2", "u.id")
	if includeCaller {
		who += ` OR u.id=?2`
	}
	rows, err := m.db.Query(`SELECT u.id, u.display_name
		FROM project_members pm JOIN users u ON u.id=pm.user_id
		WHERE pm.project_id=?1 AND u.kind='human' AND (`+who+`)
		ORDER BY u.display_name, u.id`, projectID, callerID)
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

// readable nil = every project, a non-nil empty set = nothing.
func (m *AdminManager) ListProjects(includeDeactivated bool, readable []string) ([]api.Project, int, error) {
	extra := ""
	if !includeDeactivated {
		extra = " AND status='active'"
	}
	return m.listProjects("deleted_at IS NULL", extra, "created_at", listProjectsCap, false, readable)
}

func (m *AdminManager) ListDeletedProjects(readable []string) ([]api.Project, int, error) {
	return m.listProjects("deleted_at IS NOT NULL", "", "deleted_at DESC, name", 0, true, readable)
}

func (m *AdminManager) listProjects(scope, extraFilter, orderBy string, limit int, includeDeleted bool, readable []string) ([]api.Project, int, error) {
	if readable != nil && len(readable) == 0 {
		return []api.Project{}, 0, nil
	}
	args := []any{}
	if readable != nil {
		scope += " AND id IN (" + strings.TrimSuffix(strings.Repeat("?,", len(readable)), ",") + ")"
		for _, id := range readable {
			args = append(args, id)
		}
	}
	var total int
	if err := m.db.QueryRow(`SELECT COUNT(*) FROM projects WHERE `+scope, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	q := `SELECT id FROM projects WHERE ` + scope + extraFilter + ` ORDER BY ` + orderBy
	qArgs := args
	if limit > 0 {
		q += ` LIMIT ?`
		qArgs = append(append([]any{}, args...), limit)
	}
	rows, err := m.db.Query(q, qArgs...)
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
		p, err := m.getProject(id, includeDeleted)
		var ae *api.Error
		if errors.As(err, &ae) && ae.Code == api.ErrCoreNotFound {
			continue
		}
		if err != nil {
			return nil, 0, err
		}
		if includeDeleted && p.DeletedAt == "" {
			continue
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

// Removal runs after the upserts, so it wins when a user is in both lists.
func (m *AdminManager) PatchProject(idOrName string, req ProjectPatchRequest) (*api.Project, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var projectID string
	err = tx.QueryRow(`SELECT id FROM projects WHERE (id=?1 OR name=?1) AND deleted_at IS NULL`, idOrName).Scan(&projectID)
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
	err = m.db.QueryRow(`SELECT id FROM projects WHERE (id=?1 OR name=?1) AND deleted_at IS NULL`, idOrName).Scan(&projectID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "project %q", idOrName)
	}
	if err != nil {
		return nil, err
	}
	res, err := m.db.Exec(`UPDATE projects SET settings=?1, settings_rev=settings_rev+1, updated_at=?2
		WHERE id=?3 AND settings_rev=?4 AND deleted_at IS NULL`, settings, Now(), projectID, req.ExpectedRev)
	if err != nil {
		return nil, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return nil, err
	}
	if n == 0 {
		var rev int
		var deletedAt sql.NullString
		err = m.db.QueryRow(`SELECT settings_rev, deleted_at FROM projects WHERE id=?1`, projectID).Scan(&rev, &deletedAt)
		if errors.Is(err, sql.ErrNoRows) || deletedAt.Valid {
			return nil, Fail(api.ErrCoreNotFound, "", "project %q", idOrName)
		}
		if err != nil {
			return nil, err
		}
		return nil, Fail(api.ErrCoreConflict, "", "project %q settings_rev is %d, not expected_rev %d", idOrName, rev, req.ExpectedRev)
	}
	return m.GetProject(projectID)
}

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
