package core

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func deleteEnv(t *testing.T) *testEnv {
	t.Helper()
	env := newEnv(t)
	if _, err := env.Admin.CreateProject(CreateProjectRequest{Name: "doomed"}, env.UserID); err != nil {
		t.Fatalf("create doomed: %v", err)
	}
	return env
}

func execWI(t *testing.T, env *testEnv, project, goal string) string {
	t.Helper()
	wi, err := fileWI(env, CreateRequest{
		Project: project, Goal: goal, Reporter: env.UserID, BundleName: strPtrTest("demo-bundle"),
	})
	if err != nil {
		t.Fatalf("create exec wi in %s: %v", project, err)
	}
	return wi.ID
}

func driveTo(t *testing.T, env *testEnv, project, goal, status string) string {
	t.Helper()
	id := execWI(t, env, project, goal)
	sess := "del-" + id
	if _, err := NewSessionManager(env.DB).Claim(id, api.SessionClaimRequest{
		SessionID: sess, MachineID: "m-del",
	}, env.UserID); err != nil {
		t.Fatalf("claim %s: %v", id, err)
	}
	if status == api.StatusRunning {
		return id
	}
	if err := endAs(NewSessionManager(env.DB), id, api.SessionEndRequest{
		SessionID: sess, Status: status,
	}, env.UserID); err != nil {
		t.Fatalf("end %s as %s: %v", id, status, err)
	}
	return id
}

func TestDeleteProjectNonTerminalBlocked(t *testing.T) {
	env := deleteEnv(t)
	queued := execWI(t, env, "doomed", "queued bundled ticket")
	running := driveTo(t, env, "doomed", "running bundled ticket", api.StatusRunning)
	paused := driveTo(t, env, "doomed", "paused bundled ticket", api.StatusPaused)
	blocked := driveTo(t, env, "doomed", "blocked bundled ticket", api.StatusParked)
	less, err := fileWI(env, CreateRequest{Project: "doomed", Goal: "queued registry ticket", Reporter: env.UserID})
	if err != nil {
		t.Fatalf("bundle-less create: %v", err)
	}
	_, err = env.Admin.DeleteProject("doomed", false)
	if !IsCode(err, api.ErrCoreConflict) {
		t.Fatalf("delete doomed: %v, want CORE-409", err)
	}
	var ae *api.Error
	if !errors.As(err, &ae) || ae.Detail == "" {
		t.Fatalf("delete doomed: no detail")
	}
	var extra struct {
		Reason    string   `json:"reason"`
		WorkItems []string `json:"work_items"`
	}
	if err := json.Unmarshal(ae.Extra, &extra); err != nil || extra.Reason != "NON_TERMINAL_WORK_ITEMS" || len(extra.WorkItems) != 5 {
		t.Fatalf("CORE-409 extra = %s (err=%v), want NON_TERMINAL_WORK_ITEMS with 5 slugs", ae.Extra, err)
	}
	for _, seq := range []int{1, 2, 3, 4, 5} {
		if want := "doomed#" + strconv.Itoa(seq); !strings.Contains(ae.Detail, want) {
			t.Fatalf("CORE-409 detail %q does not list %s", ae.Detail, want)
		}
	}
	doomedID := projectIDOfTest(t, env, "doomed")
	if n := countOf(t, env, `SELECT COUNT(*) FROM work_items WHERE project_id=?`, doomedID); n != 5 {
		t.Fatalf("409 deleted work items: %d remain, want 5", n)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM projects WHERE name='doomed'`); n != 1 {
		t.Fatalf("409 deleted the project: %d remain, want 1", n)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM admin_audit`); n != 0 {
		t.Fatalf("a refused delete wrote %d audit rows", n)
	}
	for _, id := range []string{queued, running, paused, blocked, less.ID} {
		if _, err := env.WIs.Get(id, GetOptions{}); err != nil {
			t.Fatalf("409 removed work item %s: %v", id, err)
		}
	}
}

func TestDeleteProjectPreservesAllRows(t *testing.T) {
	env := deleteEnv(t)
	doomedID := projectIDOfTest(t, env, "doomed")
	unscoped, err := env.Admin.CreateAPIKey(env.UserID, "unscoped keeper key", "")
	if err != nil {
		t.Fatalf("mint unscoped key: %v", err)
	}
	parent := driveTo(t, env, "doomed", "cascade terminal bundled ticket", api.StatusDone)
	less, err := fileWI(env, CreateRequest{Project: "doomed", Goal: "cascade terminal registry ticket", Reporter: env.UserID})
	if err != nil {
		t.Fatalf("bundle-less create: %v", err)
	}
	if _, err := env.WIs.Wrap(less.ID, env.UserID, api.WrapRequest{}); err != nil {
		t.Fatalf("wrap bundle-less: %v", err)
	}
	child, err := fileWI(env, CreateRequest{Project: "doomed", Goal: "cascade child", Reporter: env.UserID,
		ParentID: strPtrTest(less.ID), BundleName: strPtrTest("demo-bundle")})
	if err != nil {
		t.Fatalf("child create: %v", err)
	}
	if _, err := env.WIs.Cancel(child.ID, env.UserID, api.CancelRequest{}); err != nil {
		t.Fatalf("child cancel: %v", err)
	}
	// Raw SQL: the memory store imports core, so its Create cannot run from a core test.
	memID := "mem_cascade"
	now := Now()
	if _, err := env.DB.Exec(`INSERT INTO memories(id, project_id, owner_user_id, work_item_id, type, title, visibility,
		authority_path, content_sha, content_len, tags, related, status, created_at, updated_at, content)
		VALUES (?1,?2,?3,NULL,'fact.note','cascade memory','project','memory/doomed/mem_cascade',?4,19,'[]','[]','active',?5,?5,'doc')`,
		memID, doomedID, env.UserID, strings.Repeat("c", 64), now); err != nil {
		t.Fatalf("memory row: %v", err)
	}
	if _, err := env.DB.Exec(`INSERT INTO memory_fts(mem_id, body) VALUES (?1,'cascade memory body')`, memID); err != nil {
		t.Fatalf("memory fts row: %v", err)
	}
	if err := env.WIs.AddDependency(parent, child.ID, "blocks"); err != nil {
		t.Fatalf("dependency edge: %v", err)
	}
	if err := env.Admin.AddMember(doomedID, env.UserIDB, "writer"); err != nil {
		t.Fatalf("membership: %v", err)
	}
	revoked, err := env.Admin.CreateAPIKey(env.UserIDB, "cascade revoked scoped", doomedID)
	if err != nil {
		t.Fatalf("mint revoked scoped key: %v", err)
	}
	if err := env.Admin.RevokeAPIKey(revoked.Token.ID); err != nil {
		t.Fatalf("revoke scoped key: %v", err)
	}
	if _, err := env.DB.Exec(`UPDATE projects SET repos='[{"name":"doomed-src","url":"https://example.invalid/doomed.git"}]' WHERE id=?`, doomedID); err != nil {
		t.Fatalf("repos json: %v", err)
	}
	for _, check := range []struct {
		name, q string
		args    []any
		want    int
	}{
		{"work items", `SELECT COUNT(*) FROM work_items WHERE project_id=?`, []any{doomedID}, 3},
		{"events", `SELECT COUNT(*) FROM wi_events WHERE work_item_id IN (?,?,?)`, []any{parent, less.ID, child.ID}, 1},
		{"dependency edges", `SELECT COUNT(*) FROM wi_dependencies WHERE blocking_wi_id=?`, []any{parent}, 1},
		{"memories", `SELECT COUNT(*) FROM memories WHERE project_id=?`, []any{doomedID}, 1},
		{"memory FTS rows", `SELECT COUNT(*) FROM memory_fts WHERE mem_id=?`, []any{memID}, 1},
		{"memberships", `SELECT COUNT(*) FROM project_members WHERE project_id=?`, []any{doomedID}, 1},
	} {
		if n := countOf(t, env, check.q, check.args...); n < check.want {
			t.Fatalf("pre-delete %s: %d, want at least %d", check.name, n, check.want)
		}
	}

	res, err := env.Admin.DeleteProject("doomed", false)
	if err != nil {
		t.Fatalf("delete doomed: %v", err)
	}
	if res.DryRun || res.Name != "doomed" || res.ID != doomedID || res.WorkItems != 3 {
		t.Fatalf("delete result: %+v, want {doomed 3 no-dry}", *res)
	}
	for _, check := range []struct {
		name, q string
		args    []any
		want    int
	}{
		{"the project row (soft-deleted)", `SELECT COUNT(*) FROM projects WHERE id=? AND status='deactivated' AND deleted_at IS NOT NULL`, []any{doomedID}, 1},
		{"work_items rows", `SELECT COUNT(*) FROM work_items WHERE project_id=?`, []any{doomedID}, 3},
		{"wi_dependencies edges", `SELECT COUNT(*) FROM wi_dependencies WHERE blocking_wi_id=? OR blocked_wi_id=?`, []any{parent, child.ID}, 1},
		{"memories rows", `SELECT COUNT(*) FROM memories WHERE project_id=?`, []any{doomedID}, 1},
		{"memory_fts rows", `SELECT COUNT(*) FROM memory_fts WHERE mem_id=?`, []any{memID}, 1},
		{"project_members rows", `SELECT COUNT(*) FROM project_members WHERE project_id=?`, []any{doomedID}, 2},
		{"the revoked scoped api_keys row", `SELECT COUNT(*) FROM api_keys WHERE id=?`, []any{revoked.Token.ID}, 1},
	} {
		if n := countOf(t, env, check.q, check.args...); n != check.want {
			t.Fatalf("soft delete changed %s: got %d, want %d", check.name, n, check.want)
		}
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM wi_events WHERE work_item_id IN (?,?,?)`, parent, less.ID, child.ID); n < 1 {
		t.Fatalf("soft delete removed wi_events: %d remain", n)
	}
	if err := env.DB.QueryRow(`PRAGMA foreign_key_check`).Scan(new(int)); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("foreign_key_check is not clean: %v", err)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM admin_audit`); n != 0 {
		t.Fatalf("admin_audit rows after soft delete: %d, want 0", n)
	}
	if _, err := env.Admin.GetProject("doomed"); !IsCode(err, api.ErrCoreNotFound) {
		t.Fatalf("GetProject deleted: %v, want CORE-404", err)
	}
	listed, total, err := env.Admin.ListProjects(true, nil)
	if err != nil || total != 1 || len(listed) != 1 || listed[0].Name != "alpha" {
		t.Fatalf("ListProjects after soft delete: %v total=%d items=%+v", err, total, listed)
	}
	deleted, delTotal, err := env.Admin.ListDeletedProjects(nil)
	if err != nil || delTotal != 1 || len(deleted) != 1 || deleted[0].Name != "doomed" || deleted[0].DeletedAt == "" {
		t.Fatalf("ListDeletedProjects: %v total=%d items=%+v", err, delTotal, deleted)
	}
	if _, err := env.Admin.CreateProject(CreateProjectRequest{Name: "doomed"}, env.UserID); !IsCode(err, api.ErrCoreConflict) || !strings.Contains(err.Error(), "deleted") {
		t.Fatalf("CreateProject with deleted name: %v, want CORE-409 PROJECT_DELETED", err)
	} else {
		var ae *api.Error
		var extra struct {
			Reason string `json:"reason"`
		}
		if !errors.As(err, &ae) || json.Unmarshal(ae.Extra, &extra) != nil || extra.Reason != "PROJECT_DELETED" {
			t.Fatalf("CreateProject deleted extra = %s, want PROJECT_DELETED", ae.Extra)
		}
	}
	if _, err := env.Admin.RestoreProject("doomed"); !IsCode(err, api.ErrAuthForbidden) {
		t.Fatalf("RestoreProject on deleted project: %v, want AUTH-403", err)
	}
	restored, err := env.Admin.RestoreProjectAsAdmin("doomed")
	if err != nil || restored.Status != api.ProjectStatusActive || restored.DeletedAt != "" {
		t.Fatalf("RestoreProjectAsAdmin: %v %+v", err, restored)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM projects WHERE name='alpha'`); n != 1 {
		t.Fatalf("soft delete touched the sibling project: %d remain", n)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM api_keys WHERE id=? AND revoked_at IS NULL`, unscoped.Token.ID); n != 1 {
		t.Fatalf("soft delete touched the unscoped admin key: %d remain, want 1", n)
	}
}

func TestDeleteProjectPreservesComments(t *testing.T) {
	env := deleteEnv(t)
	wi := driveTo(t, env, "doomed", "commented terminal ticket", api.StatusDone)
	first, err := env.WIs.AddComment(wi, env.UserID, api.AddCommentRequest{Body: "a comment"})
	if err != nil {
		t.Fatalf("comment: %v", err)
	}
	if _, err := env.WIs.AddComment(wi, env.UserID, api.AddCommentRequest{Body: "a reply", ReplyTo: first.ID}); err != nil {
		t.Fatalf("reply: %v", err)
	}
	keeper := execWI(t, env, "alpha", "keeper commented ticket")
	if _, err := env.WIs.AddComment(keeper, env.UserID, api.AddCommentRequest{Body: "keeper comment"}); err != nil {
		t.Fatalf("keeper comment: %v", err)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM wi_comments WHERE work_item_id=?`, wi); n != 2 {
		t.Fatalf("pre-delete comments: %d, want 2", n)
	}
	if _, err := env.Admin.DeleteProject("doomed", false); err != nil {
		t.Fatalf("delete a project whose ticket carries comments: %v", err)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM wi_comments WHERE work_item_id=?`, wi); n != 2 {
		t.Fatalf("soft delete lost the ticket's comments: %d remain, want 2", n)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM wi_comments WHERE work_item_id=?`, keeper); n != 1 {
		t.Fatalf("soft delete touched the sibling project's comments: %d remain, want 1", n)
	}
	if err := env.DB.QueryRow(`PRAGMA foreign_key_check`).Scan(new(int)); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("foreign_key_check is not clean: %v", err)
	}
}

func TestDeleteProjectWithButlerFiledTickets(t *testing.T) {
	env := deleteEnv(t)
	doomedID := projectIDOfTest(t, env, "doomed")
	for _, project := range []string{"doomed", "alpha"} {
		wi, _, err := env.WIs.CreateIdempotent(CreateRequest{Project: project, Goal: "sweep", Reporter: env.UserID,
			IdempotencyKey: "b1", Source: api.SourceButler})
		if err != nil {
			t.Fatalf("butler create in %s: %v", project, err)
		}
		if _, err := env.WIs.Cancel(wi.ID, env.UserID, api.CancelRequest{}); err != nil {
			t.Fatalf("cancel in %s: %v", project, err)
		}
	}
	for _, dryRun := range []bool{true, false} {
		if _, err := env.Admin.DeleteProject("doomed", dryRun); err != nil {
			t.Fatalf("delete doomed (dry run %v): %v", dryRun, err)
		}
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM wi_idempotency WHERE project_id=?`, doomedID); n != 1 {
		t.Fatalf("soft delete lost the project's create records: %d remain, want 1", n)
	}
	if n := countOf(t, env, `SELECT COUNT(*) FROM wi_idempotency WHERE project_id=?`, env.Project); n != 1 {
		t.Fatalf("the sibling project's create records: %d remain, want 1", n)
	}
}

func projectIDOfTest(t *testing.T, env *testEnv, name string) string {
	t.Helper()
	var id string
	if err := env.DB.QueryRow(`SELECT id FROM projects WHERE name=?`, name).Scan(&id); err != nil {
		t.Fatalf("project id of %s: %v", name, err)
	}
	return id
}

func countOf(t *testing.T, env *testEnv, q string, args ...any) int {
	t.Helper()
	var n int
	if err := env.DB.QueryRow(q, args...).Scan(&n); err != nil {
		t.Fatalf("count %q: %v", q, err)
	}
	return n
}
