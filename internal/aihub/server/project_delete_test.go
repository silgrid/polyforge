package server

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

func deleteFixture(t *testing.T) *srvEnv {
	t.Helper()
	e := newSrvEnv(t)
	if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "doomed"}, e.adminID); err != nil {
		t.Fatalf("create doomed: %v", err)
	}
	return e
}

func deleteTerminalWI(t *testing.T, e *srvEnv, project, goal string) string {
	t.Helper()
	var created map[string]any
	code, body := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]any{"project": project, "goal": goal, "bundle_name": "autopilot"}, &created)
	if code != http.StatusCreated {
		t.Fatalf("create %s wi: %d %s", project, code, body)
	}
	id, _ := created["id"].(string)
	sess := "del-" + id
	code, body = e.do(t, "POST", "/api/v1/work-items/"+id+"/claim", e.key,
		map[string]string{"session_id": sess, "machine_id": "m-del"}, nil)
	if code != http.StatusOK {
		t.Fatalf("claim %s: %d %s", id, code, body)
	}
	code, body = e.do(t, "POST", "/api/v1/work-items/"+id+"/session-end", e.key,
		map[string]string{"session_id": sess, "status": "done"}, nil)
	if code != http.StatusOK {
		t.Fatalf("session-end %s: %d %s", id, code, body)
	}
	return id
}

func deleteQueuedWI(t *testing.T, e *srvEnv, project, goal string) (string, string) {
	t.Helper()
	var created struct {
		ID   string `json:"id"`
		Slug string `json:"slug"`
	}
	code, body := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]any{"project": project, "goal": goal, "bundle_name": "autopilot"}, &created)
	if code != http.StatusCreated {
		t.Fatalf("create %s wi: %d %s", project, code, body)
	}
	return created.ID, created.Slug
}

func deleteEnvelope(t *testing.T, raw []byte) (code, detail string) {
	t.Helper()
	var e struct {
		Code   string `json:"code"`
		Detail string `json:"detail"`
	}
	if err := json.Unmarshal(raw, &e); err != nil || e.Code == "" {
		t.Fatalf("body is not the typed envelope: %s", raw)
	}
	return e.Code, e.Detail
}

func TestDeleteProjectAuthMatrix(t *testing.T) {
	e := deleteFixture(t)
	doomedID := e.adminProjectID(t, "doomed")
	writer, err := e.admin.CreateUser("writer", "writer@example.com", "writer", "human")
	if err != nil {
		t.Fatalf("writer user: %v", err)
	}
	writerKey, err := e.admin.CreateAPIKey(writer.ID, "writer key", "")
	if err != nil {
		t.Fatalf("writer key: %v", err)
	}
	maint, err := e.admin.CreateUser("maint", "maint@example.com", "writer", "human")
	if err != nil {
		t.Fatalf("maint user: %v", err)
	}
	if err := e.admin.AddMember(doomedID, maint.ID, "maintainer"); err != nil {
		t.Fatalf("add maint: %v", err)
	}
	maintKey, err := e.admin.CreateAPIKey(maint.ID, "maint key", "")
	if err != nil {
		t.Fatalf("maint key: %v", err)
	}
	for _, methodPath := range [][2]string{
		{"DELETE", "/api/v1/projects/doomed"},
		{"POST", "/api/v1/projects/doomed/delete"},
	} {
		for _, caller := range []struct{ name, key string }{
			{"writer", writerKey.Plain},
			{"maintainer", maintKey.Plain},
		} {
			code, body := e.do(t, methodPath[0], methodPath[1], caller.key, nil, nil)
			if code != http.StatusForbidden {
				t.Fatalf("%s %s %s: %d %s, want 403", caller.name, methodPath[0], methodPath[1], code, body)
			}
			if c, _ := deleteEnvelope(t, body); c != api.ErrAuthForbidden {
				t.Fatalf("%s %s %s envelope: %s", caller.name, methodPath[0], methodPath[1], body)
			}
		}
	}

	admin2, err := e.admin.CreateUser("scoped admin", "scoped@example.com", "admin", "human")
	if err != nil {
		t.Fatalf("scoped admin user: %v", err)
	}
	other, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "elsewhere"}, e.adminID)
	if err != nil {
		t.Fatalf("other project: %v", err)
	}
	scopedKey, err := e.admin.CreateAPIKey(admin2.ID, "scoped elsewhere", other.ID)
	if err != nil {
		t.Fatalf("scoped key: %v", err)
	}
	code, body := e.do(t, "POST", "/api/v1/projects/doomed/delete", scopedKey.Plain, nil, nil)
	if code != http.StatusForbidden {
		t.Fatalf("scoped-admin delete: %d %s, want 403", code, body)
	}
	if c, _ := deleteEnvelope(t, body); c != api.ErrAuthForbidden {
		t.Fatalf("scoped-admin delete envelope: %s", body)
	}
	if code, _ := e.do(t, "GET", "/api/v1/projects/doomed", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("a 403 deleted the project: GET %d", code)
	}

	// Maintainer can deactivate and restore a non-deleted project.
	if code, body := e.do(t, "POST", "/api/v1/projects/doomed/deactivate", maintKey.Plain, nil, nil); code != http.StatusOK {
		t.Fatalf("maintainer deactivate: %d %s", code, body)
	}
	if code, body := e.do(t, "POST", "/api/v1/projects/doomed/restore", maintKey.Plain, nil, nil); code != http.StatusOK {
		t.Fatalf("maintainer restore deactivated: %d %s", code, body)
	}

	// Unrevoked project-scoped key does not block soft delete; key returns 401 while deleted and 200 after restore.
	targetKey, err := e.admin.CreateAPIKey(admin2.ID, "scoped to target", "doomed")
	if err != nil {
		t.Fatalf("target-scoped key: %v", err)
	}
	code, body = e.do(t, "POST", "/api/v1/projects/doomed/delete", e.key, nil, nil)
	if code != http.StatusOK {
		t.Fatalf("soft delete with unrevoked scoped key: %d %s, want 200", code, body)
	}
	if code, body = e.do(t, "GET", "/api/v1/me", targetKey.Plain, nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("scoped key while deleted: %d %s, want 401", code, body)
	}
	if code, body = e.do(t, "POST", "/api/v1/projects/doomed/restore", maintKey.Plain, nil, nil); code != http.StatusForbidden {
		t.Fatalf("maintainer restore deleted: %d %s, want 403", code, body)
	} else if c, _ := deleteEnvelope(t, body); c != api.ErrAuthForbidden {
		t.Fatalf("maintainer restore deleted envelope: %s", body)
	}

	// Creating a project with a deleted project's name returns CORE-409 PROJECT_DELETED.
	code, body = e.do(t, "POST", "/api/v1/projects", e.key, map[string]any{"name": "doomed"}, nil)
	if code != http.StatusConflict {
		t.Fatalf("create with deleted name: %d %s, want 409", code, body)
	}
	var createErr api.Error
	var createExtra struct {
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal(body, &createErr); err != nil || createErr.Code != api.ErrCoreConflict ||
		json.Unmarshal(createErr.Extra, &createExtra) != nil || createExtra.Reason != "PROJECT_DELETED" {
		t.Fatalf("create with deleted name envelope: %s", body)
	}

	// Admin restore succeeds and reactivates the scoped key.
	if code, body = e.do(t, "POST", "/api/v1/projects/doomed/restore", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("admin restore deleted: %d %s, want 200", code, body)
	}
	if code, body = e.do(t, "GET", "/api/v1/projects/doomed", targetKey.Plain, nil, nil); code != http.StatusOK {
		t.Fatalf("scoped key after restore: %d %s, want 200", code, body)
	}
}

func TestDeleteProjectTypedRefusals(t *testing.T) {
	e := deleteFixture(t)
	for _, mp := range [][2]string{
		{"DELETE", "/api/v1/projects/never-existed"},
		{"POST", "/api/v1/projects/never-existed/delete"},
	} {
		code, body := e.do(t, mp[0], mp[1], e.key, nil, nil)
		if code != http.StatusNotFound {
			t.Fatalf("unknown %s %s: %d %s, want 404", mp[0], mp[1], code, body)
		}
		if c, _ := deleteEnvelope(t, body); c != api.ErrCoreNotFound {
			t.Fatalf("unknown %s %s envelope: %s", mp[0], mp[1], body)
		}
	}
	queuedID, slug := deleteQueuedWI(t, e, "doomed", "queued blocks the delete")
	for _, mp := range [][2]string{
		{"DELETE", "/api/v1/projects/doomed"},
		{"POST", "/api/v1/projects/doomed/delete"},
	} {
		code, body := e.do(t, mp[0], mp[1], e.key, nil, nil)
		if code != http.StatusConflict {
			t.Fatalf("non-terminal %s %s: %d %s, want 409", mp[0], mp[1], code, body)
		}
		var ae api.Error
		var extra struct {
			Reason    string   `json:"reason"`
			WorkItems []string `json:"work_items"`
		}
		if err := json.Unmarshal(body, &ae); err != nil || ae.Code != api.ErrCoreConflict ||
			json.Unmarshal(ae.Extra, &extra) != nil || extra.Reason != "NON_TERMINAL_WORK_ITEMS" ||
			len(extra.WorkItems) != 1 || extra.WorkItems[0] != slug {
			t.Fatalf("non-terminal %s %s envelope: %s, want NON_TERMINAL_WORK_ITEMS with %s", mp[0], mp[1], body, slug)
		}
	}
	if code, _ := e.do(t, "GET", "/api/v1/projects/doomed", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("the 409 deleted the project: GET %d", code)
	}
	if code, _ := e.do(t, "GET", "/api/v1/work-items/"+queuedID, e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("the 409 removed the work item: GET %d", code)
	}
}

func TestDeleteProjectDryRunAndCascade(t *testing.T) {
	e := deleteFixture(t)
	wi := deleteTerminalWI(t, e, "doomed", "soft delete terminal ticket")
	repo := filepath.Join(e.dataDir, "git", wi+".git")
	if _, err := os.Stat(repo); err != nil {
		t.Fatalf("the claim did not create the bare repo %s: %v", repo, err)
	}

	for _, mp := range [][2]string{
		{"DELETE", "/api/v1/projects/doomed?dry_run=1"},
		{"POST", "/api/v1/projects/doomed/delete?dry_run=1"},
	} {
		var res api.ProjectDeleteResult
		code, body := e.do(t, mp[0], mp[1], e.key, nil, &res)
		if code != http.StatusOK {
			t.Fatalf("dry run %s %s: %d %s, want 200", mp[0], mp[1], code, body)
		}
		if !res.DryRun || res.Name != "doomed" || res.WorkItems != 1 {
			t.Fatalf("dry-run body: %s", body)
		}
	}
	if code, _ := e.do(t, "GET", "/api/v1/projects/doomed", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("the dry run deleted the project: GET %d", code)
	}
	if _, err := os.Stat(repo); err != nil {
		t.Fatalf("the dry run removed the bare repo: %v", err)
	}
	if n := deleteCount(t, e, `SELECT COUNT(*) FROM admin_audit`); n != 0 {
		t.Fatalf("the dry run wrote %d audit rows", n)
	}

	var res api.ProjectDeleteResult
	code, body := e.do(t, "DELETE", "/api/v1/projects/doomed", e.key, nil, &res)
	if code != http.StatusOK {
		t.Fatalf("delete: %d %s, want 200", code, body)
	}
	if res.DryRun || res.Name != "doomed" || res.WorkItems != 1 {
		t.Fatalf("delete body: %s", body)
	}
	if code, _ := e.do(t, "GET", "/api/v1/projects/doomed", e.key, nil, nil); code != http.StatusNotFound {
		t.Fatalf("the delete left the project visible: GET %d", code)
	}
	if _, err := os.Stat(repo); err != nil {
		t.Fatalf("soft delete removed the bare repo %s: %v", repo, err)
	}
	if n := deleteCount(t, e, `SELECT COUNT(*) FROM admin_audit`); n != 0 {
		t.Fatalf("admin_audit rows after soft delete: %d, want 0", n)
	}
	if code, _ := e.do(t, "GET", "/api/v1/projects/alpha", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("the delete touched the sibling project: GET %d", code)
	}
}

func TestDeleteProjectClosedReposConcurrentAndRetention(t *testing.T) {
	e := deleteFixture(t)
	doomedWI := deleteTerminalWI(t, e, "doomed", "doomed closed 15 days ago")
	alphaWI := deleteTerminalWI(t, e, "alpha", "alpha closed 15 days ago")
	old := time.Now().UTC().AddDate(0, 0, -15).Format(time.RFC3339Nano)
	for _, id := range []string{doomedWI, alphaWI} {
		if _, err := e.db.Exec(`UPDATE work_items SET closed_at=? WHERE id=?`, old, id); err != nil {
			t.Fatal(err)
		}
	}
	doomedRepo := filepath.Join(e.dataDir, "git", doomedWI+".git")
	alphaRepo := filepath.Join(e.dataDir, "git", alphaWI+".git")
	for _, path := range []string{doomedRepo, alphaRepo} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("fixture repo %s missing: %v", path, err)
		}
	}

	deletedOnce := false
	e.srv.beforeRemoveClosedRepo = func(id string) {
		if deletedOnce {
			return
		}
		deletedOnce = true
		code, body := e.do(t, "POST", "/api/v1/projects/doomed/delete", e.key, nil, nil)
		if code != http.StatusOK {
			t.Errorf("concurrent soft delete: %d %s", code, body)
		}
	}
	e.srv.RemoveClosedRepos()
	e.srv.beforeRemoveClosedRepo = nil

	if _, err := os.Stat(doomedRepo); err != nil {
		t.Fatalf("concurrent RemoveClosedRepos deleted soft-deleted project's repo: %v", err)
	}
	if _, err := os.Stat(alphaRepo); !os.IsNotExist(err) {
		t.Fatalf("RemoveClosedRepos kept active project's 15-day closed repo (err=%v)", err)
	}

	// Second pass after soft delete still preserves doomedRepo, and restore leaves it intact.
	e.srv.RemoveClosedRepos()
	if _, err := os.Stat(doomedRepo); err != nil {
		t.Fatalf("subsequent RemoveClosedRepos deleted soft-deleted project's repo: %v", err)
	}
	if code, body := e.do(t, "POST", "/api/v1/projects/doomed/restore", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("restore doomed: %d %s", code, body)
	}
	if _, err := os.Stat(doomedRepo); err != nil {
		t.Fatalf("doomed repo missing after restore: %v", err)
	}
}

func TestDeleteProjectJiraSkipAndResume(t *testing.T) {
	e := deleteFixture(t)
	doomedID := e.adminProjectID(t, "doomed")
	wi := deleteTerminalWI(t, e, "doomed", "jira synced ticket")
	var tc api.ThreadComment
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+wi+"/thread", e.key,
		api.ThreadCommentRequest{Body: "jira comment"}, &tc); code != http.StatusCreated {
		t.Fatalf("thread comment: %d %s", code, raw)
	}
	past := time.Now().UTC().Add(-time.Hour).Format(time.RFC3339Nano)
	e.sql(t, `INSERT INTO jira_users(user_id, name, since, broken) VALUES (?1, 'root', ?2, 0)`, e.adminID, past)
	e.sql(t, `INSERT INTO jira_projects(project_id, cloud_id, site_url, jira_id, jira_key, jira_name, type_id, type_name, since)
		VALUES (?1, 'c1', 'https://jira.invalid', '100', 'DM', 'Doomed', '1', 'Task', ?2)`, doomedID, past)
	e.sql(t, `INSERT INTO jira_issues(work_item_id, jira_id, issue_id, issue_key, url, seen)
		VALUES (?1, 'c1/100', 'iss-1', 'DM-1', 'https://jira.invalid/browse/DM-1', '')`, wi)

	if due, err := e.srv.Jira.Due(core.Now()); err != nil || len(due) != 1 {
		t.Fatalf("Due before delete: %v %+v", err, due)
	}
	if dueC, err := e.srv.Jira.DueComments(core.Now()); err != nil || len(dueC) != 1 || dueC[0].ID != tc.ID {
		t.Fatalf("DueComments before delete: %v %+v", err, dueC)
	}
	if code, raw := e.do(t, "POST", "/api/v1/projects/doomed/delete", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("soft delete: %d %s", code, raw)
	}
	if due, err := e.srv.Jira.Due(core.Now()); err != nil || len(due) != 0 {
		t.Fatalf("Due while deleted: %v %+v, want empty", err, due)
	}
	if dueC, err := e.srv.Jira.DueComments(core.Now()); err != nil || len(dueC) != 0 {
		t.Fatalf("DueComments while deleted: %v %+v, want empty", err, dueC)
	}
	if code, raw := e.do(t, "POST", "/api/v1/projects/doomed/restore", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("restore: %d %s", code, raw)
	}
	if due, err := e.srv.Jira.Due(core.Now()); err != nil || len(due) != 1 {
		t.Fatalf("Due after restore: %v %+v", err, due)
	}
	if dueC, err := e.srv.Jira.DueComments(core.Now()); err != nil || len(dueC) != 1 || dueC[0].ID != tc.ID {
		t.Fatalf("DueComments after restore: %v %+v", err, dueC)
	}
}

func TestClosedTicketRepos(t *testing.T) {
	e := newSrvEnv(t)
	queued := func(goal string) string {
		t.Helper()
		id, _ := deleteQueuedWI(t, e, "alpha", goal)
		return id
	}
	claimed := func(goal string) string {
		t.Helper()
		id := queued(goal)
		claimOn(t, e, id, "m-del", "del-"+id)
		return id
	}
	repo := func(id string) string { return filepath.Join(e.dataDir, "git", id+".git") }
	closedDaysAgo := func(id string, days int) {
		t.Helper()
		at := time.Now().UTC().AddDate(0, 0, -days).Format(time.RFC3339Nano)
		if _, err := e.db.Exec(`UPDATE work_items SET closed_at=? WHERE id=?`, at, id); err != nil {
			t.Fatal(err)
		}
	}

	done := deleteTerminalWI(t, e, "alpha", "done 15 days ago")
	failed := claimed("failed 15 days ago")
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+failed+"/session-end", e.key,
		map[string]string{"session_id": "del-" + failed, "status": api.StatusFailed}, nil); code != http.StatusOK {
		t.Fatalf("fail %s: %d %s", failed, code, raw)
	}
	canceled := queued("canceled 15 days ago")
	if err := e.srv.Git.EnsureBare(canceled); err != nil {
		t.Fatal(err)
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+canceled+"/cancel", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("cancel %s: %d %s", canceled, code, raw)
	}
	recent := deleteTerminalWI(t, e, "alpha", "done 13 days ago")
	open := claimed("still open")
	due := map[string]string{done: api.StatusDone, failed: api.StatusFailed, canceled: api.StatusCanceled}
	for id := range due {
		closedDaysAgo(id, 15)
	}
	closedDaysAgo(recent, 13)

	if code, raw := e.do(t, "POST", "/api/v1/work-items/"+done+"/comments", e.key,
		map[string]string{"body": "kept"}, nil); code != http.StatusCreated {
		t.Fatalf("comment: %d %s", code, raw)
	}
	var mem struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/memories", e.key, map[string]any{"project": "alpha", "type": "fact.note",
		"title": "kept", "content": "kept", "visibility": "project", "work_item_id": done}, &mem); code != http.StatusCreated {
		t.Fatalf("memory: %d %s", code, raw)
	}
	for _, id := range []string{done, failed, canceled, recent, open} {
		if _, err := os.Stat(repo(id)); err != nil {
			t.Fatalf("the fixture has no repo for %s: %v", id, err)
		}
	}

	logged := captureLog(t)
	e.srv.RemoveClosedRepos()

	for id, status := range due {
		if _, err := os.Stat(repo(id)); !os.IsNotExist(err) {
			t.Errorf("the repo of a ticket %s 15 days ago is still there (stat err %v)", status, err)
		}
		var wi struct {
			Status string `json:"status"`
		}
		if code, raw := e.do(t, "GET", "/api/v1/work-items/"+id, e.key, nil, &wi); code != http.StatusOK || wi.Status != status {
			t.Errorf("the %s ticket itself changed: %d %s", status, code, raw)
		}
	}
	for _, id := range []string{recent, open} {
		if _, err := os.Stat(repo(id)); err != nil {
			t.Errorf("a repo not due was removed: %v", err)
		}
	}
	if list := w284GetComments(t, e, e.key, done, ""); len(list) != 1 {
		t.Errorf("comments after the removal: %+v, want the one written", list)
	}
	if code, raw := e.do(t, "GET", "/api/v1/memories/"+mem.ID, e.key, nil, nil); code != http.StatusOK {
		t.Errorf("the ticket's memory is gone: %d %s", code, raw)
	}
	if !strings.Contains(logged.String(), "closed tickets' repos: removed 3\n") {
		t.Errorf("the removal logged %q, want the count 3", logged)
	}
	logged.Reset()
	e.srv.RemoveClosedRepos()
	if logged.Len() != 0 {
		t.Errorf("a pass with nothing to remove logged %q", logged)
	}
}

func deleteCount(t *testing.T, e *srvEnv, q string) int {
	t.Helper()
	var n int
	if err := e.db.QueryRow(q).Scan(&n); err != nil {
		t.Fatalf("count %q: %v", q, err)
	}
	return n
}
