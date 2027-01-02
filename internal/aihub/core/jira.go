package core

import (
	"database/sql"
	"errors"

	"github.com/silgrid/polyforge/internal/common/api"
)

// jiraSynced is whether work item w goes to Jira: its reporter is u, its project's Jira project j, its issue i.
const jiraSynced = `(w.source IN ('human','ai') AND CASE WHEN i.work_item_id IS NULL
	THEN w.created_at > u.since AND w.created_at > j.since
	ELSE i.jira_id = j.cloud_id || '/' || j.jira_id END)`

// jiraIssue is what a reader of the work item sees of its issue, nil when it has none and gets none.
func (db *DB) jiraIssue(wiID string) (*api.JiraIssue, error) {
	var out api.JiraIssue
	var reporter string
	var synced, broken bool
	err := db.QueryRow(`SELECT COALESCE(i.issue_key,''), COALESCE(i.url,''), COALESCE(i.error,''), r.display_name,
			COALESCE(u.broken,0), COALESCE(u.user_id IS NOT NULL AND `+jiraSynced+`, 0)
		FROM work_items w JOIN users r ON r.id=w.reporter
		LEFT JOIN jira_issues i ON i.work_item_id=w.id
		LEFT JOIN jira_users u ON u.user_id=w.reporter
		LEFT JOIN jira_projects j ON j.project_id=w.project_id
		WHERE w.id=?1`, wiID).Scan(&out.Key, &out.URL, &out.Error, &reporter, &broken, &synced)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	switch {
	case !synced && out.Key == "":
		return nil, nil
	case !synced:
		out.Error = ""
	case broken:
		out.Error = jiraBroken(reporter)
	}
	if out.Error == "" {
		out.Error, err = db.jiraCommentError(wiID)
	}
	return &out, err
}

func jiraBroken(name string) string {
	return name + "的 Jira 登录失效了，要他在设置里重新连接"
}

// jiraUnsent is every comment c that is still to go to its work item's issue i, written by a.
const jiraUnsent = ` FROM thread_comments c JOIN users a ON a.id=c.author
	JOIN work_items w ON w.id=c.work_item_id
	JOIN projects p ON p.id=w.project_id
	JOIN jira_issues i ON i.work_item_id=w.id AND i.issue_id<>''
	JOIN jira_projects j ON j.project_id=w.project_id AND i.jira_id=j.cloud_id||'/'||j.jira_id
	JOIN jira_users u ON u.user_id=c.author AND c.created_at>u.since
	LEFT JOIN jira_comments s ON s.comment_id=c.id
	WHERE COALESCE(s.sent,0)=0 AND p.deleted_at IS NULL `

// jiraCommentError is why the oldest comment that failed is not in Jira, "" when none did.
func (db *DB) jiraCommentError(wiID string) (string, error) {
	var writer, why string
	var broken bool
	err := db.QueryRow(`SELECT a.display_name, u.broken, COALESCE(s.error,'')`+jiraUnsent+`
		AND w.id=?1 AND (u.broken=1 OR s.error<>'') ORDER BY c.seq LIMIT 1`, wiID).Scan(&writer, &broken, &why)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if broken {
		why = jiraBroken(writer)
	}
	return "评论：" + why, err
}

type JiraManager struct{ db *DB }

func NewJiraManager(db *DB) *JiraManager { return &JiraManager{db: db} }

// Login is userID's name in Jira, "" when they are not connected, and whether Jira refuses their login.
func (m *JiraManager) Login(userID string) (name string, broken bool, err error) {
	err = m.db.QueryRow(`SELECT name, broken FROM jira_users WHERE user_id=?1`, userID).Scan(&name, &broken)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return name, broken, err
}

// Connect takes userID's new login. Renewing a broken one keeps since, so what was filed meanwhile is caught up.
func (m *JiraManager) Connect(userID, name string) error {
	_, err := m.db.Exec(`INSERT INTO jira_users(user_id, name, since) VALUES (?1,?2,?3)
		ON CONFLICT(user_id) DO UPDATE SET name=excluded.name, broken=0;
		UPDATE jira_issues SET retry_at='' WHERE work_item_id IN (SELECT id FROM work_items WHERE reporter=?1)`, userID, name, Now())
	return err
}

func (m *JiraManager) Break(userID string) error {
	_, err := m.db.Exec(`UPDATE jira_users SET broken=1 WHERE user_id=?1`, userID)
	return err
}

func (m *JiraManager) BreakAll() error {
	_, err := m.db.Exec(`UPDATE jira_users SET broken=1`)
	return err
}

func (m *JiraManager) Disconnect(userID string) error {
	_, err := m.db.Exec(`DELETE FROM jira_issues WHERE issue_id='' AND work_item_id IN (SELECT id FROM work_items WHERE reporter=?1);
		DELETE FROM jira_users WHERE user_id=?1`, userID)
	return err
}

// Clear disconnects everybody.
func (m *JiraManager) Clear() error {
	_, err := m.db.Exec(`DELETE FROM jira_issues WHERE issue_id=''; DELETE FROM jira_users`)
	return err
}

// Project is where projectID's work items go, the zero value for nowhere.
func (m *JiraManager) Project(projectID string) (p api.ProjectJira, err error) {
	err = m.db.QueryRow(`SELECT cloud_id, site_url, jira_id, jira_key, jira_name, type_id, type_name, done_id, done_name
		FROM jira_projects WHERE project_id=?1`, projectID).
		Scan(&p.CloudID, &p.SiteURL, &p.JiraID, &p.JiraKey, &p.JiraName, &p.TypeID, &p.TypeName, &p.DoneID, &p.DoneName)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return p, err
}

func projectLiveTx(tx *sql.Tx, projectID string) error {
	var deletedAt sql.NullString
	err := tx.QueryRow(`SELECT deleted_at FROM projects WHERE id=?1`, projectID).Scan(&deletedAt)
	if errors.Is(err, sql.ErrNoRows) || deletedAt.Valid {
		return Fail(api.ErrCoreNotFound, "", "project %q", projectID)
	}
	return err
}

// SetProject also lets every work item of the project try again now; one with no issue yet follows to another Jira
// project.
func (m *JiraManager) SetProject(projectID string, p api.ProjectJira) error {
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := projectLiveTx(tx, projectID); err != nil {
		return err
	}
	if _, err := tx.Exec(`INSERT INTO jira_projects(project_id, cloud_id, site_url, jira_id, jira_key, jira_name, type_id, type_name, done_id, done_name, since)
			VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
		ON CONFLICT(project_id) DO UPDATE SET cloud_id=excluded.cloud_id, site_url=excluded.site_url, jira_id=excluded.jira_id,
			jira_key=excluded.jira_key, jira_name=excluded.jira_name, type_id=excluded.type_id, type_name=excluded.type_name,
			done_id=excluded.done_id, done_name=excluded.done_name`,
		projectID, p.CloudID, p.SiteURL, p.JiraID, p.JiraKey, p.JiraName, p.TypeID, p.TypeName, p.DoneID, p.DoneName, Now()); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM jira_issues WHERE issue_id='' AND jira_id<>?2||'/'||?3 AND work_item_id IN (SELECT id FROM work_items WHERE project_id=?1)`,
		projectID, p.CloudID, p.JiraID); err != nil {
		return err
	}
	if _, err := tx.Exec(`UPDATE jira_issues SET retry_at='' WHERE work_item_id IN (SELECT id FROM work_items WHERE project_id=?1)`, projectID); err != nil {
		return err
	}
	return tx.Commit()
}

func (m *JiraManager) UnsetProject(projectID string) error {
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := projectLiveTx(tx, projectID); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM jira_issues WHERE issue_id='' AND work_item_id IN (SELECT id FROM work_items WHERE project_id=?1)`, projectID); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM jira_projects WHERE project_id=?1`, projectID); err != nil {
		return err
	}
	return tx.Commit()
}

// JiraTicket is a work item to be written to Jira, where it goes and its jira_issues row.
type JiraTicket struct {
	ID, Reporter, ReporterName, Project, Goal, Content, Status, UpdatedAt string

	Seq   int64
	To    api.ProjectJira
	Tried bool
	Issue JiraRow
}

type JiraRow struct{ ID, Key, URL, Title, Body, Category, Seen, RetryAt, Error string }

// Due is every work item Jira lacks something of, the oldest first, without those waiting for a retry after now.
func (m *JiraManager) Due(now string) ([]JiraTicket, error) {
	rows, err := m.db.Query(`SELECT w.id, w.reporter, r.display_name, p.name, w.goal, COALESCE(w.content,''), w.status, w.updated_at, w.seq,
			j.cloud_id, j.site_url, j.jira_id, j.type_id, j.done_id, j.done_name, i.work_item_id IS NOT NULL,
			COALESCE(i.issue_id,''), COALESCE(i.issue_key,''), COALESCE(i.url,''), COALESCE(i.title,''), COALESCE(i.body,''), COALESCE(i.category,'')
		FROM jira_projects j JOIN projects p ON p.id=j.project_id
		JOIN work_items w ON w.project_id=j.project_id
		JOIN users r ON r.id=w.reporter
		JOIN jira_users u ON u.user_id=w.reporter AND u.broken=0
		LEFT JOIN jira_issues i ON i.work_item_id=w.id
		WHERE `+jiraSynced+` AND p.deleted_at IS NULL AND COALESCE(i.retry_at,'') <= ?1 AND (COALESCE(i.seen,'') <> w.updated_at OR i.error <> '')
		ORDER BY w.created_at, w.seq`, now)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []JiraTicket
	for rows.Next() {
		var t JiraTicket
		if err := rows.Scan(&t.ID, &t.Reporter, &t.ReporterName, &t.Project, &t.Goal, &t.Content, &t.Status, &t.UpdatedAt, &t.Seq,
			&t.To.CloudID, &t.To.SiteURL, &t.To.JiraID, &t.To.TypeID, &t.To.DoneID, &t.To.DoneName, &t.Tried,
			&t.Issue.ID, &t.Issue.Key, &t.Issue.URL, &t.Issue.Title, &t.Issue.Body, &t.Issue.Category); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// Start records that the issue is about to be created.
func (m *JiraManager) Start(t *JiraTicket) (bool, error) {
	res, err := m.db.Exec(`INSERT INTO jira_issues(work_item_id, jira_id, retry_at)
		SELECT w.id, ?2, ?3 FROM work_items w JOIN projects p ON p.id=w.project_id
		WHERE w.id=?1 AND p.deleted_at IS NULL`,
		t.ID, t.To.CloudID+"/"+t.To.JiraID, t.Issue.RetryAt)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n == 1, err
}

// Save records t.Issue; a row a disconnect has deleted meanwhile stays deleted.
func (m *JiraManager) Save(t *JiraTicket) error {
	i := t.Issue
	_, err := m.db.Exec(`UPDATE jira_issues SET issue_id=?2, issue_key=?3, url=?4, title=?5, body=?6, category=?7, seen=?8, retry_at=?9, error=?10
		WHERE work_item_id=?1`, t.ID, i.ID, i.Key, i.URL, i.Title, i.Body, i.Category, i.Seen, i.RetryAt, i.Error)
	return err
}

// JiraRef is where a work item's issue is; IssueID is "" when it has none.
type JiraRef struct{ CloudID, IssueID, Key, URL string }

func (m *JiraManager) Ref(wiID string) (ref JiraRef, err error) {
	err = m.db.QueryRow(`SELECT substr(jira_id, 1, instr(jira_id,'/')-1), issue_id, issue_key, url FROM jira_issues WHERE work_item_id=?1`, wiID).
		Scan(&ref.CloudID, &ref.IssueID, &ref.Key, &ref.URL)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return ref, err
}

// JiraComment is a person's comment to be written under an issue.
type JiraComment struct{ ID, WorkItemID, Author, AuthorName, Body, ReplyTo, IssueID, CloudID, SiteURL string }

// DueComments is every comment Jira lacks, the oldest first, without those waiting for a retry after now.
func (m *JiraManager) DueComments(now string) ([]JiraComment, error) {
	rows, err := m.db.Query(`SELECT c.id, c.work_item_id, c.author, a.display_name, c.body, i.issue_id, j.cloud_id, j.site_url,
			COALESCE((SELECT o.display_name FROM thread_comments r JOIN users o ON o.id=r.author WHERE r.id=c.reply_to),'')`+jiraUnsent+`
		AND u.broken=0 AND COALESCE(s.retry_at,'') <= ?1 ORDER BY c.seq`, now)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []JiraComment
	for rows.Next() {
		var c JiraComment
		if err := rows.Scan(&c.ID, &c.WorkItemID, &c.Author, &c.AuthorName, &c.Body, &c.IssueID, &c.CloudID, &c.SiteURL, &c.ReplyTo); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// SaveComment records that a comment was sent, or why not and until when it waits.
func (m *JiraManager) SaveComment(id string, sent bool, why, retryAt string) error {
	_, err := m.db.Exec(`INSERT INTO jira_comments(comment_id, sent, error, retry_at) VALUES (?1,?2,?3,?4)
		ON CONFLICT(comment_id) DO UPDATE SET sent=excluded.sent, error=excluded.error, retry_at=excluded.retry_at`, id, sent, why, retryAt)
	return err
}
