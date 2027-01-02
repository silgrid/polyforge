package server

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/jira/jiratest"
	"github.com/silgrid/polyforge/internal/common/api"
)

func snapshotDatabase(t *testing.T, db *sql.DB, maskCols map[string]map[string]bool) map[string][]string {
	t.Helper()
	trows, err := db.Query(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
	if err != nil {
		t.Fatalf("list tables: %v", err)
	}
	var tables []string
	for trows.Next() {
		var name string
		if err := trows.Scan(&name); err != nil {
			trows.Close()
			t.Fatalf("scan table name: %v", err)
		}
		tables = append(tables, name)
	}
	trows.Close()
	if err := trows.Err(); err != nil {
		t.Fatalf("tables err: %v", err)
	}

	snap := make(map[string][]string, len(tables))
	for _, tbl := range tables {
		rows, err := db.Query(`SELECT * FROM "` + strings.ReplaceAll(tbl, `"`, `""`) + `"`)
		if err != nil {
			t.Fatalf("query table %s: %v", tbl, err)
		}
		cols, err := rows.Columns()
		if err != nil {
			rows.Close()
			t.Fatalf("columns %s: %v", tbl, err)
		}
		masked := maskCols[tbl]
		var lines []string
		for rows.Next() {
			vals := make([]any, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			if err := rows.Scan(ptrs...); err != nil {
				rows.Close()
				t.Fatalf("scan %s: %v", tbl, err)
			}
			parts := make([]string, len(cols))
			for i, col := range cols {
				if masked[col] {
					parts[i] = col + "=<masked>"
					continue
				}
				switch v := vals[i].(type) {
				case nil:
					parts[i] = col + "=NULL"
				case []byte:
					parts[i] = fmt.Sprintf("%s=0x%x", col, v)
				default:
					parts[i] = fmt.Sprintf("%s=%v", col, v)
				}
			}
			lines = append(lines, strings.Join(parts, "|"))
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			t.Fatalf("rows %s: %v", tbl, err)
		}
		slices.Sort(lines)
		snap[tbl] = lines
	}
	return snap
}

func assertSnapshotsEqual(t *testing.T, label string, want, got map[string][]string) {
	t.Helper()
	if len(want) != len(got) {
		t.Fatalf("%s: table count = %d, want %d", label, len(got), len(want))
	}
	for tbl, wRows := range want {
		gRows, ok := got[tbl]
		if !ok {
			t.Fatalf("%s: missing table %s", label, tbl)
		}
		if !slices.Equal(wRows, gRows) {
			t.Errorf("%s: table %s changed:\nwant (%d rows): %v\ngot  (%d rows): %v",
				label, tbl, len(wRows), wRows, len(gRows), gRows)
		}
	}
}

func seedBareRepoCommit(t *testing.T, bareDir string) string {
	t.Helper()
	work := t.TempDir()
	runGit := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=tester", "GIT_AUTHOR_EMAIL=tester@example.invalid",
			"GIT_COMMITTER_NAME=tester", "GIT_COMMITTER_EMAIL=tester@example.invalid",
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	runGit(work, "init", "-q", "-b", "main")
	if err := os.WriteFile(filepath.Join(work, "note.txt"), []byte("kept\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(work, "add", "note.txt")
	runGit(work, "commit", "-q", "-m", "seed commit")
	runGit(work, "remote", "add", "origin", bareDir)
	runGit(work, "push", "-q", "origin", "main")
	return runGit(bareDir, "show-ref")
}

func gitRefs(t *testing.T, bareDir string) string {
	t.Helper()
	cmd := exec.Command("git", "--git-dir", bareDir, "show-ref")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git show-ref %s: %v\n%s", bareDir, err, out)
	}
	return strings.TrimSpace(string(out))
}

func TestSoftDeleteAndRestorePreservesAllUserData(t *testing.T) {
	e := newSlackEnv(t, (*Server).receiveSlack)
	e.connect(t)

	doomed, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "doomed", Description: "keep everything"}, e.adminID)
	if err != nil {
		t.Fatalf("create doomed: %v", err)
	}
	memberID, memberKey := memberUser(t, e.srvEnv, "writer-user", "writer")
	if err := e.admin.AddMember(doomed.ID, memberID, "writer"); err != nil {
		t.Fatalf("add member: %v", err)
	}
	scopedKey, err := e.admin.CreateAPIKey(memberID, "doomed-scoped", doomed.ID)
	if err != nil {
		t.Fatalf("scoped key: %v", err)
	}
	e.bind(t, memberKey, "UDOOMED")
	e.srv.sendSlack(t.Context())

	wi1 := deleteTerminalWI(t, e.srvEnv, "doomed", "done 20 days ago")
	wi2 := deleteTerminalWI(t, e.srvEnv, "doomed", "second terminal wi")
	oldClosed := time.Now().UTC().AddDate(0, 0, -20).Format(time.RFC3339Nano)
	e.sql(t, `UPDATE work_items SET closed_at=?2 WHERE id=?1`, wi1, oldClosed)

	repo1 := filepath.Join(e.dataDir, "git", wi1+".git")
	repo2 := filepath.Join(e.dataDir, "git", wi2+".git")
	refs1Before := seedBareRepoCommit(t, repo1)
	refs2Before := seedBareRepoCommit(t, repo2)

	e.call(t, http.StatusCreated, "POST", "/api/v1/work-items/"+wi1+"/comments", e.key,
		map[string]any{"body": "auto record kept"}, nil)
	var tc1 api.ThreadComment
	e.call(t, http.StatusCreated, "POST", "/api/v1/work-items/"+wi1+"/thread", memberKey,
		api.ThreadCommentRequest{Body: "human comment kept"}, &tc1)

	var mem struct {
		ID string `json:"id"`
	}
	e.call(t, http.StatusCreated, "POST", "/api/v1/memories", memberKey, map[string]any{
		"project": "doomed", "type": "fact.note", "title": "kept memory",
		"content": "memory content preserved across soft delete", "visibility": "project", "work_item_id": wi1,
	}, &mem)
	e.call(t, http.StatusCreated, "POST", "/api/v1/memories/"+mem.ID+"/thread", memberKey,
		api.ThreadCommentRequest{Body: "memory thread kept"}, nil)

	e.call(t, http.StatusCreated, "POST", "/api/v1/work-items/"+wi2+"/dependencies", e.key,
		map[string]any{"blocking_wi_id": wi1, "kind": "related"}, nil)

	now := core.Now()
	e.sql(t, `INSERT INTO wi_notes(id, work_item_id, kind, title, body, machine_id, dedup, noted_at, created_at)
		VALUES ('note_doomed', ?1, 'decision', 'kept note', 'details', 'm-del', 'd1', ?2, ?2)`, wi1, now)
	e.sql(t, `INSERT INTO followups(id, project_id, fp, title, body, created_by, created_at, updated_at)
		VALUES ('fu_doomed', ?1, 'fp1', 'kept followup', 'body', ?2, ?3, ?3)`, doomed.ID, memberID, now)
	e.sql(t, `INSERT INTO followup_sources(followup_id, work_item_id, note_id, step, machine_id, created_by, created_at)
		VALUES ('fu_doomed', ?1, 'note_doomed', 'build', 'm-del', ?2, ?3)`, wi1, memberID, now)
	e.sql(t, `INSERT INTO run_summaries(id, work_item_id, project_id, capsule_id, session_fingerprint, outcome, lane_name, lane_source, session_ended_at, written_at, machine_id, summary, created_at, updated_at)
		VALUES ('rs_doomed', ?1, ?2, 'cap1', 'fp1234', 'done', 'develop', 'builtin', ?3, ?3, 'm-del', '{"ok":true}', ?3, ?3)`, wi1, doomed.ID, now)
	e.sql(t, `INSERT INTO wi_idempotency(project_id, key, work_item_id, created_at)
		VALUES (?1, 'idem-doomed', ?2, ?3)`, doomed.ID, wi1, now)
	e.sql(t, `INSERT INTO workflows(name, publisher_user_id, status, project_id, created_at)
		VALUES ('wf-doomed', ?1, 'active', ?2, ?3)`, e.adminID, doomed.ID, now)
	e.sql(t, `INSERT INTO workflow_versions(name, version, content_hash, contract, manifest, archive, size, published_at)
		VALUES ('wf-doomed', 1, 'hash1', 1, '[]', X'00', 1, ?1)`, now)
	e.sql(t, `INSERT INTO workflow_installs(project_id, name, version, installed_by, installed_at)
		VALUES (?1, 'wf-doomed', 1, ?2, ?3)`, doomed.ID, e.adminID, now)

	past := time.Now().UTC().Add(-time.Hour).Format(time.RFC3339Nano)
	e.sql(t, `INSERT INTO jira_users(user_id, name, since, broken) VALUES (?1, 'root', ?2, 0), (?3, 'writer', ?2, 0)`,
		e.adminID, past, memberID)
	e.sql(t, `INSERT INTO jira_projects(project_id, cloud_id, site_url, jira_id, jira_key, jira_name, type_id, type_name, since)
		VALUES (?1, 'c1', 'https://jira.invalid', '100', 'DM', 'Doomed', '1', 'Task', ?2)`, doomed.ID, past)
	e.sql(t, `INSERT INTO jira_issues(work_item_id, jira_id, issue_id, issue_key, url, seen)
		VALUES (?1, 'c1/100', 'iss-1', 'DM-1', 'https://jira.invalid/browse/DM-1', '')`, wi1)
	e.sql(t, `INSERT INTO jira_comments(comment_id, sent, retry_at, error) VALUES (?1, 0, '', '')`, tc1.ID)

	e.sql(t, `INSERT INTO slack_questions(user_id, machine_id, question_id, work_item_id, text, options, ts, answer, state)
		VALUES (?1, 'm-doomed', 'q-doomed', ?2, 'waiting question', '["yes","no"]', '123.456', '', 'waiting')`, memberID, wi1)
	var sqID int64
	if err := e.db.QueryRow(`SELECT id FROM slack_questions WHERE question_id='q-doomed'`).Scan(&sqID); err != nil {
		t.Fatalf("slack question id: %v", err)
	}

	dueBefore, err := e.srv.Jira.Due(core.Now())
	if err != nil || len(dueBefore) == 0 {
		t.Fatalf("jira due before delete: %v %+v", err, dueBefore)
	}
	dueCommentsBefore, err := e.srv.Jira.DueComments(core.Now())
	if err != nil || len(dueCommentsBefore) == 0 {
		t.Fatalf("jira due comments before delete: %v %+v", err, dueCommentsBefore)
	}

	mask := map[string]map[string]bool{
		"projects": {"status": true, "deleted_at": true, "updated_at": true},
	}
	baseline := snapshotDatabase(t, e.db.DB, mask)
	requiredTables := []string{
		"sqlite_sequence",
		"work_items", "wi_events", "wi_comments", "thread_comments", "wi_notes",
		"wi_dependencies", "followups", "followup_sources", "run_summaries", "wi_idempotency",
		"memories", "memory_fts", "project_members", "api_keys", "workflow_installs",
		"workflows", "jira_projects", "jira_issues", "jira_comments", "slack_questions",
	}
	for _, tbl := range requiredTables {
		if len(baseline[tbl]) == 0 {
			t.Fatalf("fixture left table %s empty", tbl)
		}
	}

	var delRes api.ProjectDeleteResult
	code, raw := e.do(t, "POST", "/api/v1/projects/doomed/delete", e.key, nil, nil)
	if code != http.StatusOK {
		t.Fatalf("soft delete: %d %s", code, raw)
	}
	if err := json.Unmarshal(raw, &delRes); err != nil || delRes.DryRun || delRes.Name != "doomed" || delRes.WorkItems != 2 {
		t.Fatalf("soft delete body: %s (err=%v)", raw, err)
	}
	assertSnapshotsEqual(t, "after soft delete", baseline, snapshotDatabase(t, e.db.DB, mask))

	var wfProj sql.NullString
	if err := e.db.QueryRow(`SELECT project_id FROM workflows WHERE name='wf-doomed'`).Scan(&wfProj); err != nil || !wfProj.Valid || wfProj.String != doomed.ID {
		t.Fatalf("workflows.project_id after delete: %v %v", wfProj, err)
	}
	if got := gitRefs(t, repo1); got != refs1Before {
		t.Fatalf("git refs1 after delete: %q, want %q", got, refs1Before)
	}
	if got := gitRefs(t, repo2); got != refs2Before {
		t.Fatalf("git refs2 after delete: %q, want %q", got, refs2Before)
	}
	if code, raw := e.do(t, "GET", "/api/v1/me", scopedKey.Plain, nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("scoped key while deleted: %d %s, want 401", code, raw)
	}

	if _, err := e.srv.Slack.SaveQuestions("m-doomed", memberID, []api.MachineQuestion{}); err != nil {
		t.Fatalf("empty heartbeat SaveQuestions: %v", err)
	}
	who, err := e.srv.Slack.User(memberID)
	if err != nil || who == nil {
		t.Fatalf("slack user: %v %v", who, err)
	}
	if err := e.srv.sendSlackQuestions(t.Context(), e.srv.connectedSlack(), *who, time.Now()); err != nil {
		t.Fatalf("sendSlackQuestions: %v", err)
	}
	if err := e.srv.Slack.DeleteQuestion(sqID); err != nil {
		t.Fatalf("DeleteQuestion: %v", err)
	}
	var sqState string
	if err := e.db.QueryRow(`SELECT state FROM slack_questions WHERE id=?1`, sqID).Scan(&sqState); err != nil || sqState != core.QuestionWaiting {
		t.Fatalf("slack_questions state after cleanup & DeleteQuestion: %q err=%v, want waiting", sqState, err)
	}
	assertSnapshotsEqual(t, "after slack cleanup", baseline, snapshotDatabase(t, e.db.DB, mask))

	e.srv.RemoveClosedRepos()
	if got := gitRefs(t, repo1); got != refs1Before {
		t.Fatalf("git refs1 after RemoveClosedRepos: %q, want %q", got, refs1Before)
	}
	if got := gitRefs(t, repo2); got != refs2Before {
		t.Fatalf("git refs2 after RemoveClosedRepos: %q, want %q", got, refs2Before)
	}
	assertSnapshotsEqual(t, "after RemoveClosedRepos", baseline, snapshotDatabase(t, e.db.DB, mask))

	dueDeleted, err := e.srv.Jira.Due(core.Now())
	if err != nil {
		t.Fatalf("jira due while deleted: %v", err)
	}
	for _, item := range dueDeleted {
		if item.Project == "doomed" {
			t.Fatalf("jira Due returned soft-deleted project ticket: %+v", item)
		}
	}
	dueCommentsDeleted, err := e.srv.Jira.DueComments(core.Now())
	if err != nil {
		t.Fatalf("jira due comments while deleted: %v", err)
	}
	for _, item := range dueCommentsDeleted {
		if item.ID == tc1.ID {
			t.Fatalf("jira DueComments returned soft-deleted project comment: %+v", item)
		}
	}

	var restored struct {
		ID        string `json:"id"`
		Status    string `json:"status"`
		DeletedAt string `json:"deleted_at"`
	}
	code, raw = e.do(t, "POST", "/api/v1/projects/doomed/restore", e.key, nil, &restored)
	if code != http.StatusOK || restored.Status != api.ProjectStatusActive || restored.DeletedAt != "" {
		t.Fatalf("admin restore: %d %s", code, raw)
	}
	assertSnapshotsEqual(t, "after restore", baseline, snapshotDatabase(t, e.db.DB, mask))

	if err := e.db.QueryRow(`SELECT state FROM slack_questions WHERE id=?1`, sqID).Scan(&sqState); err != nil || sqState != core.QuestionWaiting {
		t.Fatalf("slack_questions state after restore: %q err=%v, want waiting", sqState, err)
	}
	if got := gitRefs(t, repo1); got != refs1Before {
		t.Fatalf("git refs1 after restore: %q, want %q", got, refs1Before)
	}
	if got := gitRefs(t, repo2); got != refs2Before {
		t.Fatalf("git refs2 after restore: %q, want %q", got, refs2Before)
	}
	var wiResp struct {
		ID     string              `json:"id"`
		Goal   string              `json:"goal"`
		Thread []api.ThreadComment `json:"thread"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/work-items/"+wi1, memberKey, nil, &wiResp); code != http.StatusOK {
		t.Fatalf("work item after restore: %d %s", code, raw)
	}
	if wiResp.ID != wi1 || wiResp.Goal != "done 20 days ago" ||
		len(wiResp.Thread) != 1 || wiResp.Thread[0].ID != tc1.ID || wiResp.Thread[0].Body != "human comment kept" {
		t.Fatalf("work item body after restore: %+v", wiResp)
	}
	if wiComments := w284GetComments(t, e.srvEnv, memberKey, wi1, ""); len(wiComments) != 1 || wiComments[0].Body != "auto record kept" {
		t.Fatalf("work item comments after restore: %+v", wiComments)
	}
	var memResp struct {
		ID     string              `json:"id"`
		Title  string              `json:"title"`
		Thread []api.ThreadComment `json:"thread"`
	}
	if code, raw := e.do(t, "GET", "/api/v1/memories/"+mem.ID, memberKey, nil, &memResp); code != http.StatusOK {
		t.Fatalf("memory after restore: %d %s", code, raw)
	}
	if memResp.ID != mem.ID || memResp.Title != "kept memory" ||
		len(memResp.Thread) != 1 || memResp.Thread[0].Body != "memory thread kept" {
		t.Fatalf("memory body after restore: %+v", memResp)
	}
	var projResp api.Project
	if code, raw := e.do(t, "GET", "/api/v1/projects/doomed", scopedKey.Plain, nil, &projResp); code != http.StatusOK {
		t.Fatalf("scoped key after restore: %d %s", code, raw)
	}
	if projResp.ID != doomed.ID || projResp.Name != "doomed" || projResp.Status != api.ProjectStatusActive {
		t.Fatalf("project body after restore: %+v", projResp)
	}
	dueAfter, err := e.srv.Jira.Due(core.Now())
	if err != nil || len(dueAfter) == 0 {
		t.Fatalf("jira Due after restore: %v %+v", err, dueAfter)
	}
	dueCommentsAfter, err := e.srv.Jira.DueComments(core.Now())
	if err != nil || len(dueCommentsAfter) == 0 {
		t.Fatalf("jira DueComments after restore: %v %+v", err, dueCommentsAfter)
	}
}

func TestSoftDeletedProjectVisibility(t *testing.T) {
	e := newSrvEnv(t)
	doomed, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "doomed"}, e.adminID)
	if err != nil {
		t.Fatalf("create doomed: %v", err)
	}
	memberID, memberKey := memberUser(t, e, "member", "writer")
	if err := e.admin.AddMember(doomed.ID, memberID, "writer"); err != nil {
		t.Fatalf("add member: %v", err)
	}
	_, outsiderKey := memberUser(t, e, "outsider", "writer")
	scopedAdmin, err := e.admin.CreateUser("scoped-admin", "sa@example.invalid", "admin", "human")
	if err != nil {
		t.Fatalf("scoped admin: %v", err)
	}
	alphaID := e.adminProjectID(t, "alpha")
	scopedAdminKey, err := e.admin.CreateAPIKey(scopedAdmin.ID, "alpha-scoped-admin", alphaID)
	if err != nil {
		t.Fatalf("scoped admin key: %v", err)
	}

	doomedWI := deleteTerminalWI(t, e, "doomed", "doomed ticket")
	alphaWI := deleteTerminalWI(t, e, "alpha", "alpha ticket")
	now := time.Now().UTC()
	nowStr := now.Format(time.RFC3339Nano)
	fromStr := now.Add(-24 * time.Hour).Format(time.RFC3339)
	toStr := now.Add(24 * time.Hour).Format(time.RFC3339)

	e.sql(t, `INSERT INTO wi_notes(id, work_item_id, kind, title, body, machine_id, dedup, noted_at, created_at)
		VALUES ('note_vis_d', ?1, 'decision', 'doomed note', 'body', 'm-vis', 'd1', ?2, ?2),
		       ('note_vis_a', ?3, 'decision', 'alpha note', 'body', 'm-vis', 'd2', ?2, ?2)`, doomedWI, nowStr, alphaWI)
	e.sql(t, `INSERT INTO run_summaries(id, work_item_id, project_id, capsule_id, session_fingerprint, outcome, lane_name, lane_source, session_ended_at, written_at, machine_id, summary, created_at, updated_at)
		VALUES ('rs_vis_d', ?1, ?2, 'c1', 'f1', 'done', 'develop', 'builtin', ?3, ?3, 'm-vis', '{}', ?3, ?3),
		       ('rs_vis_a', ?4, ?5, 'c2', 'f2', 'done', 'develop', 'builtin', ?3, ?3, 'm-vis', '{}', ?3, ?3)`,
		doomedWI, doomed.ID, nowStr, alphaWI, alphaID)

	if code, raw := e.do(t, "POST", "/api/v1/memories", memberKey, map[string]any{
		"project": "doomed", "type": "fact.note", "title": "doomed mem",
		"content": "uniquedoomedkw memory body", "visibility": "project",
	}, nil); code != http.StatusCreated {
		t.Fatalf("create doomed memory: %d %s", code, raw)
	}
	if code, raw := e.do(t, "POST", "/api/v1/memories", memberKey, map[string]any{
		"project": "alpha", "type": "fact.note", "title": "alpha mem",
		"content": "uniquedoomedkw alpha body", "visibility": "project",
	}, nil); code != http.StatusCreated {
		t.Fatalf("create alpha memory: %d %s", code, raw)
	}

	host := newMailHost(t, e, memberID, memberKey, "m-vis")
	host.must(t, "PUT", "/api/v1/machines/agents", api.AgentsReport{Agents: []api.AgentRow{{
		ID: "ag-doomed", Name: "Doomed Agent", Public: true, Projects: []string{"doomed"},
		Harness: "claude", Model: "sonnet", LastActiveAt: nowStr,
		StartedAt: nowStr, Starter: "user", Agent: "coder", Project: "doomed",
	}}}, nil)

	code, raw := e.do(t, "POST", "/api/v1/projects/doomed/delete", e.key, nil, nil)
	if code != http.StatusOK {
		t.Fatalf("soft delete doomed: %d %s", code, raw)
	}

	callers := []struct{ name, key string }{
		{"admin", e.key},
		{"member", memberKey},
	}
	for _, caller := range callers {
		for _, path := range []string{"/api/v1/projects", "/api/v1/projects?include_deactivated=1"} {
			var res api.ListResponse[api.Project]
			c, b := e.do(t, "GET", path, caller.key, nil, &res)
			if c != http.StatusOK {
				t.Fatalf("%s %s: %d %s", caller.name, path, c, b)
			}
			for _, p := range res.Items {
				if p.Name == "doomed" {
					t.Errorf("%s %s leaked deleted project", caller.name, path)
				}
			}
		}

		for _, path := range []string{"/api/v1/work-items", "/api/v1/work-items/summary"} {
			var res struct {
				Items []struct{ ID, Project string } `json:"items"`
			}
			c, b := e.do(t, "GET", path, caller.key, nil, &res)
			if c != http.StatusOK {
				t.Fatalf("%s %s: %d %s", caller.name, path, c, b)
			}
			for _, it := range res.Items {
				if it.ID == doomedWI || it.Project == "doomed" {
					t.Errorf("%s %s leaked deleted project item %+v", caller.name, path, it)
				}
			}
		}

		var dwi api.DashboardWorkItems
		c, b := e.do(t, "GET", "/api/v1/dashboard/work-items?from="+fromStr+"&to="+toStr, caller.key, nil, &dwi)
		if c != http.StatusOK {
			t.Fatalf("%s dashboard/work-items: %d %s", caller.name, c, b)
		}
		if slices.Contains(dwi.Projects, "doomed") {
			t.Errorf("%s dashboard/work-items projects leaked doomed: %v", caller.name, dwi.Projects)
		}
		for _, it := range dwi.Items {
			if it.Project == "doomed" || it.ID == doomedWI {
				t.Errorf("%s dashboard/work-items items leaked doomed: %+v", caller.name, it)
			}
		}

		var dl api.DashboardLinks
		c, b = e.do(t, "GET", "/api/v1/dashboard/links?from="+fromStr+"&to="+toStr, caller.key, nil, &dl)
		if c != http.StatusOK {
			t.Fatalf("%s dashboard/links: %d %s", caller.name, c, b)
		}
		for _, st := range dl.Starts {
			if st.Project == "doomed" {
				t.Errorf("%s dashboard/links starts leaked doomed: %+v", caller.name, st)
			}
		}

		var notes api.RunNotesList
		c, b = e.do(t, "GET", "/api/v1/notes", caller.key, nil, &notes)
		if c != http.StatusOK {
			t.Fatalf("%s notes: %d %s", caller.name, c, b)
		}
		for _, n := range notes.Notes {
			if n.WorkItemID == doomedWI {
				t.Errorf("%s notes leaked doomed note: %+v", caller.name, n)
			}
		}

		var rs struct {
			Items []struct{ Project, WorkItemID string } `json:"items"`
		}
		c, b = e.do(t, "GET", "/api/v1/run-summaries?lane=develop", caller.key, nil, &rs)
		if c != http.StatusOK {
			t.Fatalf("%s run-summaries: %d %s", caller.name, c, b)
		}
		for _, r := range rs.Items {
			if r.Project == "doomed" || r.WorkItemID == doomedWI {
				t.Errorf("%s run-summaries leaked doomed: %+v", caller.name, r)
			}
		}

		var agents api.AgentsList
		c, b = e.do(t, "GET", "/api/v1/agents", caller.key, nil, &agents)
		if c != http.StatusOK {
			t.Fatalf("%s agents: %d %s", caller.name, c, b)
		}
		for _, a := range agents.Agents {
			if slices.Contains(a.Projects, "doomed") {
				t.Errorf("%s agents leaked doomed project: %+v", caller.name, a)
			}
		}
		var agentsByProj api.AgentsList
		c, b = e.do(t, "GET", "/api/v1/agents?project=doomed", caller.key, nil, &agentsByProj)
		if c != http.StatusOK {
			t.Fatalf("%s agents?project=doomed: %d %s", caller.name, c, b)
		}
		if len(agentsByProj.Agents) != 0 {
			t.Errorf("%s agents?project=doomed returned %+v, want empty", caller.name, agentsByProj.Agents)
		}

		for _, path := range []string{"/api/v1/memories/search?q=uniquedoomedkw", "/api/v1/memories/search"} {
			var mems struct {
				Items []struct {
					ProjectID string `json:"project_id"`
				} `json:"items"`
			}
			c, b = e.do(t, "GET", path, caller.key, nil, &mems)
			if c != http.StatusOK {
				t.Fatalf("%s %s: %d %s", caller.name, path, c, b)
			}
			for _, m := range mems.Items {
				if m.ProjectID == doomed.ID {
					t.Errorf("%s %s leaked doomed memory", caller.name, path)
				}
			}
		}

		if c, b = e.do(t, "GET", "/api/v1/projects/doomed", caller.key, nil, nil); c != http.StatusNotFound {
			t.Errorf("%s GET /projects/doomed: %d %s, want 404", caller.name, c, b)
		}
		if c, b = e.do(t, "GET", "/api/v1/projects/doomed/ready-queue", caller.key, nil, nil); c != http.StatusNotFound {
			t.Errorf("%s GET /projects/doomed/ready-queue: %d %s, want 404", caller.name, c, b)
		}

		c, b = e.do(t, "GET", "/api/v1/work-items/"+doomedWI, caller.key, nil, nil)
		if c != http.StatusGone {
			t.Errorf("%s GET deleted WI: %d %s, want 410", caller.name, c, b)
		}
		var ae api.Error
		if err := json.Unmarshal(b, &ae); err != nil || ae.Code != api.ErrCoreGone {
			t.Errorf("%s GET deleted WI error: %s, want CORE-410", caller.name, b)
		}
		var extra struct {
			Reason string `json:"reason"`
		}
		if err := json.Unmarshal(ae.Extra, &extra); err != nil || extra.Reason != "PROJECT_DELETED" {
			t.Errorf("%s GET deleted WI extra: %s, want reason=PROJECT_DELETED", caller.name, ae.Extra)
		}
	}

	if c, b := e.do(t, "GET", "/api/v1/work-items/"+doomedWI, outsiderKey, nil, nil); c != http.StatusNotFound {
		t.Errorf("outsider GET deleted WI: %d %s, want 404", c, b)
	}

	var deletedList struct {
		Items []struct {
			Name      string `json:"name"`
			DeletedAt string `json:"deleted_at"`
		} `json:"items"`
		Total int `json:"total"`
	}
	c, b := e.do(t, "GET", "/api/v1/projects?deleted=1", e.key, nil, &deletedList)
	if c != http.StatusOK || deletedList.Total != 1 || len(deletedList.Items) != 1 ||
		deletedList.Items[0].Name != "doomed" || deletedList.Items[0].DeletedAt == "" {
		t.Fatalf("admin GET /projects?deleted=1: %d %s", c, b)
	}
	for _, tc := range []struct{ name, key string }{
		{"member", memberKey},
		{"scoped admin", scopedAdminKey.Plain},
	} {
		c, b := e.do(t, "GET", "/api/v1/projects?deleted=1", tc.key, nil, nil)
		if c != http.StatusForbidden {
			t.Errorf("%s GET /projects?deleted=1: %d %s, want 403", tc.name, c, b)
		}
		if code, _ := deleteEnvelope(t, b); code != api.ErrAuthForbidden {
			t.Errorf("%s GET /projects?deleted=1 code=%q, want AUTH-403", tc.name, code)
		}
	}
}

type hookBody struct {
	*bytes.Reader
	once   sync.Once
	before func()
}

func (b *hookBody) Read(p []byte) (int, error) {
	b.once.Do(b.before)
	return b.Reader.Read(p)
}

type lockCheckWriter struct {
	*httptest.ResponseRecorder
	check func()
	once  sync.Once
}

func (w *lockCheckWriter) Write(p []byte) (int, error) {
	w.once.Do(w.check)
	return w.ResponseRecorder.Write(p)
}

func TestSoftDeleteJiraBatchStopsAfterDelete(t *testing.T) {
	t.Run("issues", func(t *testing.T) {
		e := newJiraEnv(t)
		_, k := e.member(t, "zhang")
		e.pick(t, "alpha", platform(nil))
		for _, goal := range []string{"one", "two"} {
			e.moves(t, e.files(t, k, goal), "done")
		}
		var once sync.Once
		e.fake.Fault(func(c jiratest.Call) *jiratest.Answer {
			if c.Op == "create" {
				once.Do(func() {
					e.call(t, http.StatusOK, "POST", "/api/v1/projects/alpha/delete", e.key, nil, nil)
				})
			}
			return nil
		})
		e.sync()
		if got := len(e.fake.Issues()); got != 1 {
			t.Fatalf("issues created during delete = %d (%s), want 1", got, e.titles())
		}
		e.call(t, http.StatusOK, "POST", "/api/v1/projects/alpha/restore", e.key, nil, nil)
		e.sync()
		if got := len(e.fake.Issues()); got != 2 {
			t.Fatalf("issues after restore = %d (%s), want 2", got, e.titles())
		}
	})

	t.Run("comments", func(t *testing.T) {
		e, k, wi := synced(t)
		e.moves(t, wi, "done")
		key := e.shown(t, wi).Key
		for _, body := range []string{"one", "two"} {
			e.says(t, k, wi, body, "")
		}
		var once sync.Once
		e.fake.Fault(func(c jiratest.Call) *jiratest.Answer {
			if c.Op == "say" {
				once.Do(func() {
					e.call(t, http.StatusOK, "POST", "/api/v1/projects/alpha/delete", e.key, nil, nil)
				})
			}
			return nil
		})
		e.sync()
		if got := len(e.fake.Said(key)); got != 1 {
			t.Fatalf("comments sent during delete = %d (%v), want 1", got, e.fake.Said(key))
		}
		e.call(t, http.StatusOK, "POST", "/api/v1/projects/alpha/restore", e.key, nil, nil)
		e.sync()
		if got := len(e.fake.Said(key)); got != 2 {
			t.Fatalf("comments after restore = %d (%v), want 2", got, e.fake.Said(key))
		}
	})

	for _, tc := range []struct{ before, after string }{
		{"search", "create"},
		{"transitions", "move"},
		{"token", "create"},
		{"token", "say"},
	} {
		t.Run(tc.before+"-"+tc.after, func(t *testing.T) {
			e := newJiraEnv(t)
			_, k := e.member(t, "zhang")
			e.pick(t, "alpha", platform(nil))
			wi := e.files(t, k, "ticket")
			e.moves(t, wi, "done")
			if tc.before == "search" {
				e.fake.Fault(func(c jiratest.Call) *jiratest.Answer {
					if c.Op == "create" {
						return &jiratest.Answer{Status: 500, Body: "{}"}
					}
					return nil
				})
				e.sync()
				e.fake.Heal()
				e.wait(jiraRetry)
			}
			if tc.after == "say" {
				e.sync()
				e.says(t, k, wi, "kept comment", "")
			}
			if tc.before == "token" {
				e.wait(2 * time.Hour)
			}
			var deleted, sentAfterDelete atomic.Bool
			e.fake.Fault(func(c jiratest.Call) *jiratest.Answer {
				if c.Op == tc.before && !deleted.Load() {
					e.call(t, http.StatusOK, "POST", "/api/v1/projects/alpha/delete", e.key, nil, nil)
					deleted.Store(true)
				}
				if c.Op == tc.after && deleted.Load() {
					sentAfterDelete.Store(true)
				}
				return nil
			})
			e.sync()
			if !deleted.Load() {
				t.Fatal("fixture did not trigger deletion")
			}
			if sentAfterDelete.Load() {
				t.Fatalf("new Jira %s issued after project deletion committed during %s", tc.after, tc.before)
			}

			e.fake.Heal()
			e.call(t, http.StatusOK, "POST", "/api/v1/projects/alpha/restore", e.key, nil, nil)
			var afterRestore atomic.Int32
			e.fake.Fault(func(c jiratest.Call) *jiratest.Answer {
				if c.Op == tc.after {
					afterRestore.Add(1)
				}
				return nil
			})
			e.sync()
			e.sync()
			if got := afterRestore.Load(); got != 1 {
				t.Fatalf("Jira %s after restore = %d, want 1", tc.after, got)
			}
		})
	}
}

func TestSoftDeleteSlackQuestionMutationsBlocked(t *testing.T) {
	h := newQuestionHost(t)
	wi1 := deleteTerminalWI(t, h.srvEnv, "alpha", "answered question")
	wi2 := deleteTerminalWI(t, h.srvEnv, "alpha", "waiting question")
	wi3 := deleteTerminalWI(t, h.srvEnv, "alpha", "pending ts")
	h.asks(t,
		api.MachineQuestion{ID: "q1", WorkItem: wi1, Text: "ok?", Options: []string{"A"}},
		api.MachineQuestion{ID: "q2", WorkItem: wi2, Text: "next?", Options: []string{"B"}},
	)
	h.sql(t, `INSERT INTO slack_questions(user_id, machine_id, question_id, work_item_id, text, options, ts, answer, state)
		VALUES (?1, ?2, 'q3', ?3, 'unsent?', '[]', '', '', 'waiting')`, h.user, h.id, wi3)

	qid := func(questionID string) int64 {
		t.Helper()
		var id int64
		if err := h.db.QueryRow(`SELECT id FROM slack_questions WHERE question_id=?1`, questionID).Scan(&id); err != nil {
			t.Fatalf("question %s: %v", questionID, err)
		}
		return id
	}
	id1, id2, id3 := qid("q1"), qid("q2"), qid("q3")
	if kept, err := h.srv.Slack.Answer(id1, "A"); err != nil || !kept {
		t.Fatalf("seed answer: kept=%v err=%v", kept, err)
	}
	if code, raw := h.do(t, "POST", "/api/v1/projects/alpha/delete", h.srvEnv.key, nil, nil); code != http.StatusOK {
		t.Fatalf("delete: %d %s", code, raw)
	}

	if refused, err := h.srv.Slack.Refuse(id1); err != nil || refused {
		t.Fatalf("Refuse while deleted: refused=%v err=%v, want false nil", refused, err)
	}
	if kept, err := h.srv.Slack.Answer(id2, "late"); err != nil || kept {
		t.Fatalf("Answer while deleted: kept=%v err=%v, want false nil", kept, err)
	}
	if err := h.srv.Slack.SetQuestionTS(id3, "999.111"); err != nil {
		t.Fatalf("SetQuestionTS while deleted: %v", err)
	}

	checkRow := func(id int64, wantState, wantAnswer, wantTS string) {
		t.Helper()
		var state, answer, ts string
		if err := h.db.QueryRow(`SELECT state, answer, ts FROM slack_questions WHERE id=?1`, id).Scan(&state, &answer, &ts); err != nil {
			t.Fatal(err)
		}
		if state != wantState || answer != wantAnswer || (wantTS != "*" && ts != wantTS) {
			t.Fatalf("row %d = (state=%q answer=%q ts=%q), want (%q %q %q)", id, state, answer, ts, wantState, wantAnswer, wantTS)
		}
	}
	checkRow(id1, "answered", "A", "*")
	checkRow(id2, core.QuestionWaiting, "", "*")
	checkRow(id3, core.QuestionWaiting, "", "")

	if code, raw := h.do(t, "POST", "/api/v1/projects/alpha/restore", h.srvEnv.key, nil, nil); code != http.StatusOK {
		t.Fatalf("restore: %d %s", code, raw)
	}
	if err := h.srv.Slack.SetQuestionTS(id3, "999.111"); err != nil {
		t.Fatalf("SetQuestionTS after restore: %v", err)
	}
	if kept, err := h.srv.Slack.Answer(id2, "B"); err != nil || !kept {
		t.Fatalf("Answer after restore: kept=%v err=%v", kept, err)
	}
	if refused, err := h.srv.Slack.Refuse(id1); err != nil || !refused {
		t.Fatalf("Refuse after restore: refused=%v err=%v", refused, err)
	}
	checkRow(id1, core.QuestionRefused, "", "*")
	checkRow(id2, "answered", "B", "*")
	checkRow(id3, core.QuestionWaiting, "", "999.111")
}

func TestSoftDeleteBlocksConcurrentProjectWrites(t *testing.T) {
	t.Run("jira_put_and_unset", func(t *testing.T) {
		e := newJiraEnv(t)
		e.pick(t, "alpha", platform(nil))
		alphaID := e.adminProjectID(t, "alpha")
		wi := deleteTerminalWI(t, e.srvEnv, "alpha", "draft")
		e.sql(t, `INSERT INTO jira_issues(work_item_id, jira_id, issue_id) VALUES (?1, 'c1/10000', '')`, wi)

		raw, _ := json.Marshal(platform(func(p *api.ProjectJira) { p.JiraID = "10001" }))
		req := httptest.NewRequest("PUT", "/api/v1/projects/alpha/jira", &hookBody{
			Reader: bytes.NewReader(raw),
			before: func() { e.call(t, http.StatusOK, "POST", "/api/v1/projects/alpha/delete", e.key, nil, nil) },
		})
		req.Header.Set("Authorization", "Bearer "+e.key)
		rec := httptest.NewRecorder()
		e.srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("stale PUT /jira = %d %s, want 404", rec.Code, rec.Body.String())
		}
		p, err := e.srv.Jira.Project(alphaID)
		if err != nil {
			t.Fatal(err)
		}
		if p.JiraID != "10000" || deleteCount(t, e.srvEnv, `SELECT COUNT(*) FROM jira_issues`) != 1 {
			t.Fatalf("stale PUT /jira mutated deleted project: binding=%q drafts=%d", p.JiraID, deleteCount(t, e.srvEnv, `SELECT COUNT(*) FROM jira_issues`))
		}
		var ae *api.Error
		if err := e.srv.Jira.UnsetProject(alphaID); !errors.As(err, &ae) || ae.Code != api.ErrCoreNotFound {
			t.Fatalf("UnsetProject on deleted project = %v, want CORE-404", err)
		}
		p, err = e.srv.Jira.Project(alphaID)
		if err != nil || p.JiraID != "10000" || deleteCount(t, e.srvEnv, `SELECT COUNT(*) FROM jira_issues`) != 1 {
			t.Fatalf("UnsetProject mutated deleted project: %+v err=%v", p, err)
		}
	})

	t.Run("thread_comment", func(t *testing.T) {
		e := newSrvEnv(t)
		wi := deleteTerminalWI(t, e, "alpha", "thread race")
		var mem struct {
			ID string `json:"id"`
		}
		if c, b := e.do(t, "POST", "/api/v1/memories", e.key, map[string]any{
			"project": "alpha", "type": "fact.note", "title": "m", "content": "body", "visibility": "project",
		}, &mem); c != http.StatusCreated {
			t.Fatalf("create memory: %d %s", c, b)
		}
		raw, _ := json.Marshal(api.ThreadCommentRequest{Body: "late"})
		req := httptest.NewRequest("POST", "/api/v1/work-items/"+wi+"/thread", &hookBody{
			Reader: bytes.NewReader(raw),
			before: func() {
				if c, b := e.do(t, "POST", "/api/v1/projects/alpha/delete", e.key, nil, nil); c != http.StatusOK {
					t.Errorf("delete: %d %s", c, b)
				}
			},
		})
		req.Header.Set("Authorization", "Bearer "+e.key)
		rec := httptest.NewRecorder()
		e.srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusGone {
			t.Fatalf("stale thread POST = %d %s, want 410", rec.Code, rec.Body.String())
		}
		if n := deleteCount(t, e, `SELECT COUNT(*) FROM thread_comments`); n != 0 {
			t.Fatalf("stale thread POST inserted %d comments", n)
		}
		var ae *api.Error
		if _, err := e.db.AddThreadComment(core.MemoryThread(mem.ID), e.adminID, api.ThreadCommentRequest{Body: "late mem"}, nil); !errors.As(err, &ae) || ae.Code != api.ErrCoreGone {
			t.Fatalf("memory AddThreadComment on deleted project = %v, want CORE-410", err)
		}
		if n := deleteCount(t, e, `SELECT COUNT(*) FROM thread_comments`); n != 0 {
			t.Fatalf("memory AddThreadComment inserted %d comments", n)
		}
	})

	t.Run("settings_put", func(t *testing.T) {
		e := newSrvEnv(t)
		raw, _ := json.Marshal(api.ProjectSettingsRequest{Settings: json.RawMessage(`{"k":"v"}`), ExpectedRev: 0})
		req := httptest.NewRequest("PUT", "/api/v1/projects/alpha/settings", &hookBody{
			Reader: bytes.NewReader(raw),
			before: func() {
				if c, b := e.do(t, "POST", "/api/v1/projects/alpha/delete", e.key, nil, nil); c != http.StatusOK {
					t.Errorf("delete: %d %s", c, b)
				}
			},
		})
		req.Header.Set("Authorization", "Bearer "+e.key)
		rec := httptest.NewRecorder()
		e.srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("stale PUT /settings = %d %s, want 404", rec.Code, rec.Body.String())
		}
		var settings string
		var rev int
		if err := e.db.QueryRow(`SELECT settings, settings_rev FROM projects WHERE name='alpha'`).Scan(&settings, &rev); err != nil {
			t.Fatal(err)
		}
		if settings != "{}" || rev != 0 {
			t.Fatalf("stale PUT /settings mutated deleted project: settings=%s rev=%d", settings, rev)
		}
	})

	t.Run("deactivated_not_deleted_still_allows_config_writes", func(t *testing.T) {
		e := newJiraEnv(t)
		e.call(t, http.StatusOK, "POST", "/api/v1/projects/alpha/deactivate", e.key, nil, nil)
		e.call(t, http.StatusOK, "PUT", "/api/v1/projects/alpha/jira", e.key, platform(nil), nil)
		e.call(t, http.StatusOK, "PUT", "/api/v1/projects/alpha/settings", e.key,
			api.ProjectSettingsRequest{Settings: json.RawMessage(`{"ok":true}`), ExpectedRev: 0}, nil)
	})
}

func TestSoftDeleteHidesMachineLiveWorkItems(t *testing.T) {
	e := newSrvEnv(t)
	wi := deleteTerminalWI(t, e, "alpha", "heartbeat ticket")
	e.sql(t, `INSERT INTO machines(id, operator_id, last_heartbeat_at, live_wi_ids)
		VALUES ('m-stale', ?1, '2026-01-01T00:00:00Z', json_array(?2, 'wi_unknown'))`, e.adminID, wi)
	e.srv.live.put("m-stale", e.adminID, time.Now(), api.MachineLive{
		AsOf: core.Now(),
		Jobs: []api.MachineLiveJob{{WI: wi}},
	}, time.Hour)
	if c, b := e.do(t, "POST", "/api/v1/projects/alpha/delete", e.key, nil, nil); c != http.StatusOK {
		t.Fatalf("delete: %d %s", c, b)
	}

	var machines api.MachinesList
	if c, b := e.do(t, "GET", "/api/v1/machines", e.key, nil, &machines); c != http.StatusOK {
		t.Fatalf("GET /machines: %d %s", c, b)
	}
	found := false
	for _, m := range machines.Machines {
		if m.ID != "m-stale" {
			continue
		}
		found = true
		if slices.Contains(m.LiveWIIDs, wi) {
			t.Errorf("GET /machines leaked soft-deleted WI %s: %v", wi, m.LiveWIIDs)
		}
		if !slices.Contains(m.LiveWIIDs, "wi_unknown") {
			t.Errorf("GET /machines dropped genuinely unknown WI: %v", m.LiveWIIDs)
		}
	}
	if !found {
		t.Fatalf("machine m-stale missing from %+v", machines.Machines)
	}

	var fleet api.FleetLive
	if c, b := e.do(t, "GET", "/api/v1/fleet/live", e.key, nil, &fleet); c != http.StatusOK {
		t.Fatalf("GET /fleet/live: %d %s", c, b)
	}
	for _, m := range fleet.Machines {
		for _, j := range m.Jobs {
			if j.WI == wi {
				t.Errorf("GET /fleet/live leaked soft-deleted WI %s", wi)
			}
		}
	}
}

func TestSoftDeleteRecoveryListReturnsAllDeletedProjects(t *testing.T) {
	e := newSrvEnv(t)
	if c, b := e.do(t, "POST", "/api/v1/projects/alpha/delete", e.key, nil, nil); c != http.StatusOK {
		t.Fatalf("delete alpha: %d %s", c, b)
	}
	e.sql(t, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200)
		INSERT INTO projects(id, name, status, created_at, updated_at, deleted_at)
		SELECT 'proj_'||i, 'del_'||i, 'deactivated', '2025-01-01T00:00:00Z', '2099-01-01T00:00:00Z', '2099-01-01T00:00:00Z' FROM n`)

	var res api.ListResponse[api.Project]
	if c, b := e.do(t, "GET", "/api/v1/projects?deleted=1", e.key, nil, &res); c != http.StatusOK {
		t.Fatalf("GET /projects?deleted=1: %d %s", c, b)
	}
	if res.Total != 201 || len(res.Items) != 201 {
		t.Fatalf("recovery list returned %d items (total %d), want 201", len(res.Items), res.Total)
	}
	foundAlpha := false
	for _, p := range res.Items {
		if p.Name == "alpha" {
			foundAlpha = true
			break
		}
	}
	if !foundAlpha {
		t.Fatalf("recovery list omitted oldest deleted project alpha")
	}
}

func TestDeleteProjectReleasesRepoLockBeforeReply(t *testing.T) {
	e := newSrvEnv(t)
	req := httptest.NewRequest("POST", "/api/v1/projects/alpha/delete", nil)
	req.Header.Set("Authorization", "Bearer "+e.key)
	checked := false
	w := &lockCheckWriter{
		ResponseRecorder: httptest.NewRecorder(),
		check: func() {
			checked = true
			if !e.srv.repoMu.TryLock() {
				t.Error("hDeleteProject held repoMu across HTTP reply")
				return
			}
			e.srv.repoMu.Unlock()
		},
	}
	e.srv.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("delete: %d %s", w.Code, w.Body.String())
	}
	if !checked {
		t.Fatal("HTTP reply writer was never invoked")
	}
}
