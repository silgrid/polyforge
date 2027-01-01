package server

import (
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

func sharePut(t *testing.T, e *srvEnv, key, kind, item string, req api.ShareRequest) api.SharedItem {
	t.Helper()
	var out api.SharedItem
	path := "/api/v1/shares/" + kind + "/" + url.PathEscape(item)
	if code, raw := e.do(t, "PUT", path, key, req, &out); code != http.StatusOK {
		t.Fatalf("PUT %s: %d %s", path, code, raw)
	}
	return out
}

func shareList(t *testing.T, e *srvEnv, key, kind string) (api.SharedItems, []byte) {
	t.Helper()
	var out api.SharedItems
	path := "/api/v1/shares"
	if kind != "" {
		path += "?kind=" + url.QueryEscape(kind)
	}
	code, raw := e.do(t, "GET", path, key, nil, &out)
	if code != http.StatusOK {
		t.Fatalf("GET %s: %d %s", path, code, raw)
	}
	return out, raw
}

func shareGet(t *testing.T, e *srvEnv, key, kind, user, item string) api.SharedItem {
	t.Helper()
	var out api.SharedItem
	path := "/api/v1/shares/" + kind + "/" + url.PathEscape(user) + "/" + url.PathEscape(item)
	if code, raw := e.do(t, "GET", path, key, nil, &out); code != http.StatusOK {
		t.Fatalf("GET %s: %d %s", path, code, raw)
	}
	return out
}

func TestSharesPublishReplacesOwnRowAndSeparatesUsers(t *testing.T) {
	e := newSrvEnv(t)
	peers := groupPeers(t, e, "alice", "bob")
	alice, bob := peers[0], peers[1]

	first := sharePut(t, e, alice.key, api.ShareKindAgent, "coder", api.ShareRequest{
		Name:    "代码助手",
		Note:    "写代码",
		Version: "20261231.1",
		Content: `{"note":"写代码","prompt":"v1"}`,
	})
	if first.Kind != api.ShareKindAgent || first.UserID != alice.id || first.Item != "coder" || !first.Mine || !first.Removable || first.Hash == "" {
		t.Fatalf("first put = %+v", first)
	}

	second := sharePut(t, e, alice.key, api.ShareKindAgent, "coder", api.ShareRequest{
		Name:    "代码专家",
		Note:    "写好代码",
		Version: "20261231.2",
		Content: `{"note":"写好代码","prompt":"v2"}`,
	})
	if second.Hash == first.Hash || second.Version != "20261231.2" || second.Name != "代码专家" {
		t.Fatalf("second put = %+v (first hash %s)", second, first.Hash)
	}

	other := sharePut(t, e, bob.key, api.ShareKindAgent, "coder", api.ShareRequest{
		Name:    "Bob Coder",
		Note:    "bob version",
		Version: "20261231.1",
		Content: `{"note":"bob version","prompt":"bob"}`,
	})
	if other.UserID != bob.id || other.Hash == second.Hash {
		t.Fatalf("bob put = %+v", other)
	}

	list, raw := shareList(t, e, alice.key, api.ShareKindAgent)
	if len(list.Items) != 2 {
		t.Fatalf("list len = %d, want 2: %+v", len(list.Items), list.Items)
	}
	if strings.Contains(string(raw), `"content"`) {
		t.Fatalf("list response must omit content: %s", raw)
	}
	if list.Items[0].UserID != bob.id || list.Items[1].UserID != alice.id {
		t.Fatalf("list order = [%s, %s], want newest first [%s, %s]", list.Items[0].UserID, list.Items[1].UserID, bob.id, alice.id)
	}
	if list.Items[0].Mine || list.Items[0].Removable {
		t.Fatalf("alice view of bob row = %+v, want mine=false removable=false", list.Items[0])
	}
	if !list.Items[1].Mine || !list.Items[1].Removable || list.Items[1].Version != "20261231.2" {
		t.Fatalf("alice view of own row = %+v", list.Items[1])
	}

	got := shareGet(t, e, bob.key, api.ShareKindAgent, alice.id, "coder")
	if got.Content != `{"note":"写好代码","prompt":"v2"}` || got.Version != "20261231.2" || got.Hash != second.Hash {
		t.Fatalf("get alice row = %+v", got)
	}
	if code, raw := e.do(t, "GET", "/api/v1/shares/agent/"+alice.id+"/missing", bob.key, nil, nil); code != http.StatusNotFound {
		t.Fatalf("get missing: %d %s, want 404", code, raw)
	}
}

func TestSharesSupportsChineseWorkflowNameAndKindFilter(t *testing.T) {
	e := newSrvEnv(t)
	alice := groupPeers(t, e, "wf-alice")[0]

	sharePut(t, e, alice.key, api.ShareKindWorkflow, "发布检查", api.ShareRequest{
		Name:    "发布检查",
		Note:    "发版前核对",
		Version: "20261231.1",
		Content: `{"files":{"LANE.md":"format: 1\nlane: 发布检查\n"}}`,
	})
	sharePut(t, e, alice.key, api.ShareKindSkill, "code-review", api.ShareRequest{
		Name:    "代码审查",
		Note:    "审代码",
		Version: "20261231.1",
		Content: `{"name":"代码审查","when":"review","text":"check"}`,
	})

	all, _ := shareList(t, e, alice.key, "")
	if len(all.Items) != 2 {
		t.Fatalf("all list = %d, want 2", len(all.Items))
	}
	wfs, _ := shareList(t, e, alice.key, api.ShareKindWorkflow)
	if len(wfs.Items) != 1 || wfs.Items[0].Item != "发布检查" {
		t.Fatalf("workflow list = %+v", wfs.Items)
	}
	got := shareGet(t, e, alice.key, api.ShareKindWorkflow, alice.id, "发布检查")
	if !strings.Contains(got.Content, "发布检查") {
		t.Fatalf("workflow content = %q", got.Content)
	}
	if code, raw := e.do(t, "GET", "/api/v1/shares?kind=unknown", alice.key, nil, nil); code != http.StatusBadRequest {
		t.Fatalf("bad kind filter: %d %s, want 400", code, raw)
	}
}

func TestSharesWithdrawPermissionsAndIdempotency(t *testing.T) {
	e := newSrvEnv(t)
	peers := groupPeers(t, e, "wd-alice", "wd-bob")
	alice, bob := peers[0], peers[1]

	sharePut(t, e, alice.key, api.ShareKindSkill, "my-skill", api.ShareRequest{
		Name:    "My Skill",
		Note:    "note",
		Version: "20261231.1",
		Content: `{"name":"My Skill","when":"always","text":"do it"}`,
	})
	sharePut(t, e, bob.key, api.ShareKindSkill, "bob-skill", api.ShareRequest{
		Name:    "Bob Skill",
		Note:    "note",
		Version: "20261231.1",
		Content: `{"name":"Bob Skill","when":"always","text":"do it"}`,
	})

	alicePath := "/api/v1/shares/skill/" + alice.id + "/my-skill"
	bobPath := "/api/v1/shares/skill/" + bob.id + "/bob-skill"

	if code, raw := e.do(t, "DELETE", alicePath, bob.key, nil, nil); code != http.StatusForbidden {
		t.Fatalf("bob delete alice share: %d %s, want 403", code, raw)
	}
	if code, raw := e.do(t, "DELETE", alicePath, alice.key, nil, nil); code != http.StatusOK {
		t.Fatalf("alice delete own share: %d %s, want 200", code, raw)
	}
	if code, raw := e.do(t, "DELETE", alicePath, alice.key, nil, nil); code != http.StatusOK {
		t.Fatalf("alice repeat delete: %d %s, want 200", code, raw)
	}
	if code, _ := e.do(t, "GET", alicePath, alice.key, nil, nil); code != http.StatusNotFound {
		t.Fatalf("get deleted share: %d, want 404", code)
	}

	adminList, _ := shareList(t, e, e.key, api.ShareKindSkill)
	if len(adminList.Items) != 1 || !adminList.Items[0].Removable || adminList.Items[0].Mine {
		t.Fatalf("admin view of bob row = %+v", adminList.Items)
	}
	if code, raw := e.do(t, "DELETE", bobPath, e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("admin delete bob share: %d %s, want 200", code, raw)
	}
	after, _ := shareList(t, e, e.key, api.ShareKindSkill)
	if len(after.Items) != 0 {
		t.Fatalf("list after admin delete = %+v, want empty", after.Items)
	}
}

func TestSharesAuthAndProjectScopedKey(t *testing.T) {
	e := newSrvEnv(t)
	alice := groupPeers(t, e, "sc-alice")[0]
	var proj api.Project
	if code, raw := e.do(t, "GET", "/api/v1/projects/alpha", e.key, nil, &proj); code != http.StatusOK {
		t.Fatalf("get project: %d %s", code, raw)
	}
	scopedAlice, err := e.admin.CreateAPIKey(alice.id, "scoped", proj.ID)
	if err != nil {
		t.Fatal(err)
	}
	scopedAdmin, err := e.admin.CreateAPIKey(e.adminID, "scoped-admin", proj.ID)
	if err != nil {
		t.Fatal(err)
	}

	req := api.ShareRequest{Name: "A", Note: "n", Version: "20261231.1", Content: `{"note":"n","prompt":"p"}`}
	sharePut(t, e, alice.key, api.ShareKindAgent, "a1", req)

	for _, call := range []struct{ method, path string }{
		{"GET", "/api/v1/shares"},
		{"GET", "/api/v1/shares/agent/" + alice.id + "/a1"},
		{"PUT", "/api/v1/shares/agent/a1"},
		{"DELETE", "/api/v1/shares/agent/" + alice.id + "/a1"},
	} {
		var body any
		if call.method == "PUT" {
			body = req
		}
		if code, raw := e.do(t, call.method, call.path, "", body, nil); code != http.StatusUnauthorized {
			t.Fatalf("%s %s without key: %d %s, want 401", call.method, call.path, code, raw)
		}
	}

	list, _ := shareList(t, e, scopedAlice.Plain, api.ShareKindAgent)
	if len(list.Items) != 1 || !list.Items[0].Mine || list.Items[0].Removable {
		t.Fatalf("scoped key list = %+v, want removable=false", list.Items)
	}
	got := shareGet(t, e, scopedAlice.Plain, api.ShareKindAgent, alice.id, "a1")
	if got.Content != req.Content || got.Removable {
		t.Fatalf("scoped key get = %+v", got)
	}

	if code, raw := e.do(t, "PUT", "/api/v1/shares/agent/a2", scopedAlice.Plain, req, nil); code != http.StatusForbidden {
		t.Fatalf("scoped key put: %d %s, want 403", code, raw)
	}
	if code, raw := e.do(t, "DELETE", "/api/v1/shares/agent/"+alice.id+"/a1", scopedAlice.Plain, nil, nil); code != http.StatusForbidden {
		t.Fatalf("scoped key delete own: %d %s, want 403", code, raw)
	}
	if code, raw := e.do(t, "PUT", "/api/v1/shares/agent/a3", scopedAdmin.Plain, req, nil); code != http.StatusForbidden {
		t.Fatalf("scoped admin put: %d %s, want 403", code, raw)
	}
	if code, raw := e.do(t, "DELETE", "/api/v1/shares/agent/"+alice.id+"/a1", scopedAdmin.Plain, nil, nil); code != http.StatusForbidden {
		t.Fatalf("scoped admin delete: %d %s, want 403", code, raw)
	}
}

func TestSharesRefusesOversizeSecretAndBadInputs(t *testing.T) {
	e := newSrvEnv(t)
	alice := groupPeers(t, e, "val-alice")[0]

	big := api.ShareRequest{
		Name:    "Huge",
		Note:    "too big",
		Version: "20261231.1",
		Content: strings.Repeat("a", api.ShareContentMaxBytes+1),
	}
	var errResp api.Error
	if code, raw := e.do(t, "PUT", "/api/v1/shares/workflow/huge", alice.key, big, &errResp); code != http.StatusRequestEntityTooLarge || errResp.Code != api.ErrCoreTooLarge {
		t.Fatalf("oversize put: %d %s, want 413 %s", code, raw, api.ErrCoreTooLarge)
	}

	secret := api.ShareRequest{
		Name:    "Leaky",
		Note:    "has key",
		Version: "20261231.1",
		Content: `{"prompt":"use pf_k1_ABCDEFGHIJKLMNOP"}`,
	}
	errResp = api.Error{}
	if code, raw := e.do(t, "PUT", "/api/v1/shares/agent/leaky", alice.key, secret, &errResp); code != http.StatusUnprocessableEntity || errResp.Code != api.ErrCoreSecret {
		t.Fatalf("secret put: %d %s, want 422 %s", code, raw, api.ErrCoreSecret)
	}
	if !strings.Contains(errResp.Detail, "polyforge_key") {
		t.Fatalf("secret detail = %q, want pattern name", errResp.Detail)
	}

	for _, bad := range []struct {
		name string
		kind string
		item string
		req  api.ShareRequest
	}{
		{"bad kind", "bogus", "x", api.ShareRequest{Name: "N", Version: "1", Content: "{}"}},
		{"long item", api.ShareKindAgent, strings.Repeat("a", api.ShareItemMaxRunes+1), api.ShareRequest{Name: "N", Version: "1", Content: "{}"}},
		{"backslash item", api.ShareKindAgent, `a\b`, api.ShareRequest{Name: "N", Version: "1", Content: "{}"}},
		{"empty name", api.ShareKindAgent, "x", api.ShareRequest{Name: "   ", Version: "1", Content: "{}"}},
		{"empty version", api.ShareKindAgent, "x", api.ShareRequest{Name: "N", Version: "", Content: "{}"}},
		{"empty content", api.ShareKindAgent, "x", api.ShareRequest{Name: "N", Version: "1", Content: ""}},
	} {
		path := "/api/v1/shares/" + bad.kind + "/" + url.PathEscape(bad.item)
		if code, raw := e.do(t, "PUT", path, alice.key, bad.req, nil); code != http.StatusBadRequest {
			t.Fatalf("%s: %d %s, want 400", bad.name, code, raw)
		}
	}

	exact := api.ShareRequest{
		Name:    "Exact 1MiB",
		Note:    "boundary",
		Version: "20261231.1",
		Content: strings.Repeat("x", api.ShareContentMaxBytes),
	}
	sharePut(t, e, alice.key, api.ShareKindWorkflow, "exact-max", exact)

	list, _ := shareList(t, e, alice.key, "")
	if len(list.Items) != 1 || list.Items[0].Item != "exact-max" {
		t.Fatalf("refused shares must not be stored; got %+v", list.Items)
	}
}

func TestSharesFollowsRenamedUserAndSurvivesRevokedKey(t *testing.T) {
	e := newSrvEnv(t)
	u, err := e.admin.CreateUser("小满", "xiaoman@example.com", "writer", "human")
	if err != nil {
		t.Fatal(err)
	}
	key, err := e.admin.CreateAPIKey(u.ID, "main", "")
	if err != nil {
		t.Fatal(err)
	}
	viewer := groupPeers(t, e, "viewer")[0]

	sharePut(t, e, key.Plain, api.ShareKindAgent, "helper", api.ShareRequest{
		Name:    "帮手",
		Note:    "说明",
		Version: "20261231.1",
		Content: `{"note":"说明","prompt":"hi"}`,
	})

	if code, raw := e.do(t, "PATCH", "/api/v1/users/"+u.ID, e.key, map[string]string{"display_name": "小满新名"}, nil); code != http.StatusOK {
		t.Fatalf("rename user: %d %s", code, raw)
	}
	list, _ := shareList(t, e, viewer.key, api.ShareKindAgent)
	if len(list.Items) != 1 || list.Items[0].UserName != "小满新名" {
		t.Fatalf("list after rename = %+v, want 小满新名", list.Items)
	}
	got := shareGet(t, e, viewer.key, api.ShareKindAgent, u.ID, "helper")
	if got.UserName != "小满新名" {
		t.Fatalf("get after rename = %+v", got)
	}

	if code, raw := e.do(t, "DELETE", "/api/v1/api-keys/"+key.Token.ID, e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("revoke key: %d %s", code, raw)
	}
	list, _ = shareList(t, e, viewer.key, api.ShareKindAgent)
	if len(list.Items) != 1 || list.Items[0].UserID != u.ID {
		t.Fatalf("share disappeared after key revoke: %+v", list.Items)
	}
	if code, raw := e.do(t, "DELETE", "/api/v1/shares/agent/"+u.ID+"/helper", e.key, nil, nil); code != http.StatusOK {
		t.Fatalf("admin withdraw after key revoke: %d %s", code, raw)
	}
}

func TestSharesSupportsAutomationAndIsolatesOldKindQueries(t *testing.T) {
	e := newSrvEnv(t)
	alice := groupPeers(t, e, "auto-alice")[0]

	sharePut(t, e, alice.key, api.ShareKindAgent, "coder", api.ShareRequest{
		Name:    "Coder",
		Note:    "writes code",
		Version: "20270101.1",
		Content: `{"note":"writes code","prompt":"code"}`,
	})
	autoBody := `{"name":"PR 巡检","note":"每分钟查 PR","script":"console.log('ok')\n","schedule":{"kind":"repeat","everyMinutes":5},"topics":["github.review"]}`
	put := sharePut(t, e, alice.key, api.ShareKindAutomation, "pr-watch", api.ShareRequest{
		Name:    "PR 巡检",
		Note:    "每分钟查 PR",
		Version: "20270101.1",
		Content: autoBody,
	})
	if put.Kind != api.ShareKindAutomation || put.Item != "pr-watch" || put.Hash == "" {
		t.Fatalf("put automation = %+v", put)
	}

	autos, raw := shareList(t, e, alice.key, api.ShareKindAutomation)
	if len(autos.Items) != 1 || autos.Items[0].Item != "pr-watch" || strings.Contains(string(raw), `"content"`) {
		t.Fatalf("automation list = %+v, raw=%s", autos.Items, raw)
	}
	got := shareGet(t, e, alice.key, api.ShareKindAutomation, alice.id, "pr-watch")
	if got.Content != autoBody {
		t.Fatalf("get automation content = %q", got.Content)
	}

	for _, kind := range []string{api.ShareKindAgent, api.ShareKindSkill, api.ShareKindWorkflow} {
		list, _ := shareList(t, e, alice.key, kind)
		for _, item := range list.Items {
			if item.Kind == api.ShareKindAutomation {
				t.Fatalf("old host query kind=%s leaked automation: %+v", kind, item)
			}
		}
	}

	if code, body := e.do(t, "DELETE", "/api/v1/shares/automation/"+alice.id+"/pr-watch", alice.key, nil, nil); code != http.StatusOK {
		t.Fatalf("delete automation: %d %s", code, body)
	}
	after, _ := shareList(t, e, alice.key, api.ShareKindAutomation)
	if len(after.Items) != 0 {
		t.Fatalf("automation list after delete = %+v, want empty", after.Items)
	}
}
