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
		out.Error = reporter + "的 Jira 登录失效了，要他在设置里重新连接"
	}
	return &out, nil
}
