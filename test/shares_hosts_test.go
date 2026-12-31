package test

import (
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type shareHubEntry struct {
	profile string
	inst    *v1Install
	apiKey  string
	userID  string
}

func newShareHost(t *testing.T, hubs ...shareHubEntry) *butlerHost {
	t.Helper()
	entry := tsStationHost{argv: []string{"node", "--conditions=source", filepath.Join(v1Root(t), "apps", "station", "src", "src.ts")}}
	d := newSessionDaemon(t, hubs[0].inst, optEntry(entry))
	home := t.TempDir()
	xdg := filepath.Join(home, ".config")
	hubMap := map[string]map[string]any{}
	projects := map[string]any{}
	for i, h := range hubs {
		cfg := fixtureHub(h.inst.url, h.apiKey)
		if h.userID != "" {
			cfg["user_id"] = h.userID
		}
		if i > 0 {
			cfg["machine_id"] = fmt.Sprintf("%s-%s", d.machineID, h.profile)
		}
		hubMap[h.profile] = cfg
		projects[fmt.Sprintf("proj-%d", i)] = map[string]any{"hub": h.profile}
	}
	ws := map[string]any{"name": "share-workspace", "project": projects}
	d.config = fixtureConfig(t, filepath.Join(xdg, "polyforge", "config.toml"), map[string]any{"socket": d.sock},
		hubMap, map[string]map[string]any{d.workspace: ws})
	port := freeLoopbackPort(t)
	origin := fmt.Sprintf("http://127.0.0.1:%d", port)
	jar, _ := cookiejar.New(nil)
	h := &butlerHost{d: d, origin: origin, state: filepath.Join(d.dataDir, "station"), http: &http.Client{Jar: jar, Timeout: 30 * time.Second}}
	d.extraEnv = append(d.extraEnv, "HOME="+home, "XDG_CONFIG_HOME="+xdg, "PF_STATION_PASSWORD=lane-fixture",
		fmt.Sprintf("PF_STATION_PORT=%d", port), "PF_STATION_ORIGIN="+origin, "PF_STATION_STATE="+h.state,
		"PF_STATION_WORKSPACE="+d.workspace, "PF_STATION_CLAUDE=/nonexistent/claude-test-guard", "PF_DAEMON_SOCKET="+d.sock)
	d.start()
	laneWaitLogin(t, h)
	waitUntil(t, 60*time.Second, "the station engine and share hubs to be ready", func() bool {
		code, out := h.call(t, "GET", "/api/shares?kind=agent", nil)
		if code != 200 {
			return false
		}
		listed, _ := out["hubs"].([]any)
		if len(listed) < len(hubs) {
			return false
		}
		for _, entry := range listed {
			m, _ := entry.(map[string]any)
			if m["error"] != nil || m["old"] == true {
				return false
			}
		}
		return true
	})
	return h
}

func shareMust(t *testing.T, h *butlerHost, method, path string, body any) map[string]any {
	t.Helper()
	code, out := h.call(t, method, path, body)
	if code != 200 {
		t.Fatalf("%s %s: HTTP %d %v", method, path, code, out)
	}
	return out
}

func shareRows(t *testing.T, h *butlerHost, kind string) []map[string]any {
	t.Helper()
	res := shareMust(t, h, "GET", "/api/shares?kind="+url.QueryEscape(kind), nil)
	raw, _ := res["rows"].([]any)
	out := make([]map[string]any, 0, len(raw))
	for _, entry := range raw {
		if row, ok := entry.(map[string]any); ok {
			out = append(out, row)
		}
	}
	return out
}

func findByKey(rows []any, key, value string) map[string]any {
	for _, entry := range rows {
		if m, ok := entry.(map[string]any); ok && m[key] == value {
			return m
		}
	}
	return nil
}

func createHostAgent(t *testing.T, h *butlerHost, name, note, prompt, opening string, extra map[string]any) (string, string) {
	t.Helper()
	draft := shareMust(t, h, "POST", "/api/settings/agents", map[string]any{"action": "draft"})
	id, _ := draft["saved"].(string)
	for _, change := range []map[string]any{
		{"name": name},
		{"note": note},
		{"prompt": prompt},
		{"opening": opening},
	} {
		shareMust(t, h, "POST", "/api/settings/agents", map[string]any{"action": "draft-change", "id": id, "change": change})
	}
	for k, v := range extra {
		shareMust(t, h, "POST", "/api/settings/agents", map[string]any{"action": "draft-change", "id": id, "change": map[string]any{k: v}})
	}
	saved := shareMust(t, h, "POST", "/api/settings/agents", map[string]any{"action": "draft-save", "id": id})
	agent := findByKey(saved["agents"].([]any), "id", id)
	return id, agent["version"].(string)
}

func editHostAgent(t *testing.T, h *butlerHost, id, prompt string) string {
	t.Helper()
	shareMust(t, h, "POST", "/api/settings/agents", map[string]any{"action": "draft", "id": id})
	shareMust(t, h, "POST", "/api/settings/agents", map[string]any{"action": "draft-change", "id": id, "change": map[string]any{"prompt": prompt}})
	saved := shareMust(t, h, "POST", "/api/settings/agents", map[string]any{"action": "draft-save", "id": id})
	return findByKey(saved["agents"].([]any), "id", id)["version"].(string)
}

func createHostSkill(t *testing.T, h *butlerHost, slug, name, when, text string) string {
	t.Helper()
	draft := shareMust(t, h, "POST", "/api/settings/skills", map[string]any{"action": "draft"})
	draftID, _ := draft["saved"].(string)
	shareMust(t, h, "POST", "/api/settings/skills", map[string]any{
		"action": "draft-change", "id": draftID, "slug": slug, "name": name, "when": when, "text": text,
	})
	saved := shareMust(t, h, "POST", "/api/settings/skills", map[string]any{"action": "draft-save", "id": draftID})
	return findByKey(saved["skills"].([]any), "id", slug)["version"].(string)
}

func editHostSkill(t *testing.T, h *butlerHost, id, text string) string {
	t.Helper()
	shareMust(t, h, "POST", "/api/settings/skills", map[string]any{"action": "draft", "id": id})
	shareMust(t, h, "POST", "/api/settings/skills", map[string]any{"action": "draft-change", "id": id, "text": text})
	saved := shareMust(t, h, "POST", "/api/settings/skills", map[string]any{"action": "draft-save", "id": id})
	return findByKey(saved["skills"].([]any), "id", id)["version"].(string)
}

func createHostLane(t *testing.T, h *butlerHost, name, brief string) string {
	t.Helper()
	opened := lanePost(t, h, "/api/lanes/copies", map[string]any{"kind": "new", "name": name, "summary": name + " lane"})
	copyID := opened["id"].(string)
	wrote := laneWrite(t, h, copyID, "LANE.md", laneCopyMd(name), opened["hash"].(string))
	laneWrite(t, h, copyID, "do.md", brief, wrote["hash"].(string))
	saved := lanePost(t, h, "/api/lanes/copies/"+copyID+"/save", map[string]any{})
	return saved["versionLabel"].(string)
}

func editHostLane(t *testing.T, h *butlerHost, name, brief string) string {
	t.Helper()
	opened := lanePost(t, h, "/api/lanes/copies", map[string]any{"kind": "edit", "name": name})
	copyID := opened["id"].(string)
	laneWrite(t, h, copyID, "do.md", brief, opened["hash"].(string))
	saved := lanePost(t, h, "/api/lanes/copies/"+copyID+"/save", map[string]any{})
	return saved["versionLabel"].(string)
}

func TestSharesHostsCrossUserPublishInstallAdoptWithdraw(t *testing.T) {
	inst := newV1Install(t)
	aliceID, aliceKey := w11MintKey(t, inst, "alice")
	bobID, bobKey := w11MintKey(t, inst, "bob")

	hostA := newShareHost(t, shareHubEntry{profile: "team", inst: inst, apiKey: aliceKey, userID: aliceID})
	hostB := newShareHost(t, shareHubEntry{profile: "team", inst: inst, apiKey: bobKey, userID: bobID})

	unauth := &http.Client{Timeout: 10 * time.Second}
	resp, err := unauth.Get(hostA.origin + "/api/shares?kind=agent")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 401 {
		t.Fatalf("unauthenticated GET /api/shares: got %d, want 401", resp.StatusCode)
	}

	noOriginReq, err := http.NewRequest("POST", hostA.origin+"/api/shares",
		strings.NewReader(`{"action":"keep","kind":"agent","id":"x","hash":"h1"}`))
	if err != nil {
		t.Fatal(err)
	}
	noOriginReq.Header.Set("Content-Type", "application/json")
	noOriginResp, err := hostA.http.Do(noOriginReq)
	if err != nil {
		t.Fatal(err)
	}
	noOriginResp.Body.Close()
	if noOriginResp.StatusCode != 403 {
		t.Fatalf("POST /api/shares without Origin: got %d, want 403", noOriginResp.StatusCode)
	}

	agentID, agentV1 := createHostAgent(t, hostA, "接口审阅", "上线前审阅", "审阅第一版", "默认开场", map[string]any{
		"openings": map[string]any{"team/proj-0": "项目私有开场"},
		"picks":    map[string]any{"models": []any{map[string]any{"harness": "pi"}}, "access": "look"},
		"callable": true,
		"public":   true,
	})
	skillV1 := createHostSkill(t, hostA, "api-check", "接口自查", "发版前自查", "第一版技能正文")
	laneV1 := createHostLane(t, hostA, "release-flow", "brief v1\n")

	shareMust(t, hostA, "POST", "/api/shares", map[string]any{
		"action": "publish", "kind": "agent", "hub": "team", "id": agentID, "version": agentV1,
	})
	shareMust(t, hostA, "POST", "/api/settings/agents", map[string]any{"action": "draft", "id": agentID})
	shareMust(t, hostA, "POST", "/api/settings/agents", map[string]any{
		"action": "draft-change", "id": agentID, "change": map[string]any{"prompt": "尝试覆盖已公开版本"},
	})
	if code, body := hostA.call(t, "POST", "/api/settings/agents", map[string]any{
		"action": "draft-save", "id": agentID, "overwrite": true,
	}); code != 409 {
		t.Fatalf("overwrite published agent version: HTTP %d %v, want 409", code, body)
	}
	shareMust(t, hostA, "POST", "/api/settings/agents", map[string]any{"action": "draft-drop", "id": agentID})
	shareMust(t, hostA, "POST", "/api/shares", map[string]any{
		"action": "publish", "kind": "skill", "hub": "team", "id": "api-check", "version": skillV1,
	})
	shareMust(t, hostA, "POST", "/api/shares", map[string]any{
		"action": "publish", "kind": "workflow", "hub": "team", "id": "release-flow", "version": laneV1,
	})

	agentRows := shareRows(t, hostB, "agent")
	if len(agentRows) != 1 || agentRows[0]["item"] != agentID || agentRows[0]["user_id"] != aliceID {
		t.Fatalf("hostB agent shares = %v", agentRows)
	}
	agentContentRes := shareMust(t, hostB, "GET",
		fmt.Sprintf("/api/shares/content?kind=agent&hub=team&user=%s&item=%s", url.QueryEscape(aliceID), url.QueryEscape(agentID)), nil)
	agentContent := agentContentRes["content"].(map[string]any)
	if agentContent["prompt"] != "审阅第一版" || agentContent["opening"] != "默认开场" || agentContent["note"] != "上线前审阅" {
		t.Fatalf("unexpected shared agent content: %v", agentContent)
	}
	for _, forbidden := range []string{"models", "access", "openings", "callable", "public"} {
		if _, exists := agentContent[forbidden]; exists {
			t.Fatalf("shared agent content leaked %s: %v", forbidden, agentContent)
		}
	}

	instAgent := shareMust(t, hostB, "POST", "/api/shares", map[string]any{
		"action": "install", "kind": "agent", "hub": "team", "user": aliceID, "item": agentID,
	})
	installedAgentID := instAgent["id"].(string)
	instSkill := shareMust(t, hostB, "POST", "/api/shares", map[string]any{
		"action": "install", "kind": "skill", "hub": "team", "user": aliceID, "item": "api-check",
	})
	if instSkill["id"] != "api-check" {
		t.Fatalf("installed skill id = %v", instSkill)
	}
	instLane := shareMust(t, hostB, "POST", "/api/shares", map[string]any{
		"action": "install", "kind": "workflow", "hub": "team", "user": aliceID, "item": "release-flow",
	})
	if instLane["id"] != "release-flow" {
		t.Fatalf("installed lane id = %v", instLane)
	}
	if code, clash := hostB.call(t, "POST", "/api/shares", map[string]any{
		"action": "install", "kind": "workflow", "hub": "team", "user": aliceID, "item": "release-flow",
	}); code != 409 || clash["reason"] != "taken" {
		t.Fatalf("duplicate workflow install: HTTP %d %v, want 409 taken", code, clash)
	}
	if code, missing := hostA.call(t, "POST", "/api/shares", map[string]any{
		"action": "publish", "kind": "workflow", "hub": "team", "id": "no-such-lane", "version": "20261231.1",
	}); code != 404 || missing["code"] != "lane-not-found" {
		t.Fatalf("missing workflow publish: HTTP %d %v, want 404 lane-not-found", code, missing)
	}

	editHostAgent(t, hostB, installedAgentID, "乙本地修改版")
	editHostSkill(t, hostB, "api-check", "乙本地技能版")
	editHostLane(t, hostB, "release-flow", "bob local brief\n")

	agentV2 := editHostAgent(t, hostA, agentID, "审阅第二版")
	skillV2 := editHostSkill(t, hostA, "api-check", "第二版技能正文")
	laneV2 := editHostLane(t, hostA, "release-flow", "brief v2\n")

	pubAgent2 := shareMust(t, hostA, "POST", "/api/shares", map[string]any{
		"action": "publish", "kind": "agent", "hub": "team", "id": agentID, "version": agentV2,
	})
	pubSkill2 := shareMust(t, hostA, "POST", "/api/shares", map[string]any{
		"action": "publish", "kind": "skill", "hub": "team", "id": "api-check", "version": skillV2,
	})
	pubLane2 := shareMust(t, hostA, "POST", "/api/shares", map[string]any{
		"action": "publish", "kind": "workflow", "hub": "team", "id": "release-flow", "version": laneV2,
	})

	agentHash2 := pubAgent2["row"].(map[string]any)["hash"].(string)
	skillHash2 := pubSkill2["row"].(map[string]any)["hash"].(string)
	laneHash2 := pubLane2["row"].(map[string]any)["hash"].(string)

	bAgentBefore := findByKey(shareMust(t, hostB, "GET", "/api/settings/agents", nil)["agents"].([]any), "id", installedAgentID)
	if bAgentBefore["origin"].(map[string]any)["hash"] == agentHash2 {
		t.Fatalf("hostB agent should still have v1 origin hash before adopt")
	}

	compareAgent := shareMust(t, hostB, "GET",
		fmt.Sprintf("/api/shares/content?kind=agent&hub=team&user=%s&item=%s&as=%s",
			url.QueryEscape(aliceID), url.QueryEscape(agentID), url.QueryEscape(installedAgentID)), nil)
	if _, ok := compareAgent["compare"].(map[string]any)["news"]; !ok {
		t.Fatalf("expected agent compare diff: %v", compareAgent)
	}

	shareMust(t, hostB, "POST", "/api/shares", map[string]any{"action": "adopt", "kind": "agent", "id": installedAgentID})
	shareMust(t, hostB, "POST", "/api/shares", map[string]any{"action": "adopt", "kind": "skill", "id": "api-check"})
	shareMust(t, hostB, "POST", "/api/shares", map[string]any{"action": "adopt", "kind": "workflow", "id": "release-flow"})

	bAgentAfter := findByKey(shareMust(t, hostB, "GET", "/api/settings/agents", nil)["agents"].([]any), "id", installedAgentID)
	if bAgentAfter["prompt"] != "审阅第二版" || bAgentAfter["origin"].(map[string]any)["hash"] != agentHash2 {
		t.Fatalf("hostB agent after adopt = %v", bAgentAfter)
	}
	bSkillAfter := findByKey(shareMust(t, hostB, "GET", "/api/settings/skills", nil)["skills"].([]any), "id", "api-check")
	if bSkillAfter["text"] != "第二版技能正文" || bSkillAfter["origin"].(map[string]any)["hash"] != skillHash2 {
		t.Fatalf("hostB skill after adopt = %v", bSkillAfter)
	}
	bLaneRead := shareMust(t, hostB, "GET", "/api/lanes/read?name=release-flow", nil)
	if bLaneRead["files"].(map[string]any)["do.md"] != "brief v2\n" {
		t.Fatalf("hostB lane after adopt = %v", bLaneRead)
	}
	bLaneRow := laneRow(shareMust(t, hostB, "GET", "/api/lanes", nil), "release-flow")
	if bLaneRow["origin"].(map[string]any)["hash"] != laneHash2 {
		t.Fatalf("hostB lane origin after adopt = %v", bLaneRow)
	}

	shareMust(t, hostA, "POST", "/api/shares", map[string]any{
		"action": "withdraw", "kind": "agent", "hub": "team", "user": aliceID, "item": agentID,
	})
	shareMust(t, hostA, "POST", "/api/shares", map[string]any{
		"action": "withdraw", "kind": "skill", "hub": "team", "user": aliceID, "item": "api-check",
	})
	shareMust(t, hostA, "POST", "/api/shares", map[string]any{
		"action": "withdraw", "kind": "workflow", "hub": "team", "user": aliceID, "item": "release-flow",
	})

	if len(shareRows(t, hostB, "agent")) != 0 || len(shareRows(t, hostB, "skill")) != 0 || len(shareRows(t, hostB, "workflow")) != 0 {
		t.Fatalf("expected all shares withdrawn")
	}
	if findByKey(shareMust(t, hostB, "GET", "/api/settings/agents", nil)["agents"].([]any), "id", installedAgentID)["prompt"] != "审阅第二版" {
		t.Fatalf("withdrawing should not disturb installed agent on hostB")
	}
	if findByKey(shareMust(t, hostB, "GET", "/api/settings/skills", nil)["skills"].([]any), "id", "api-check")["text"] != "第二版技能正文" {
		t.Fatalf("withdrawing should not disturb installed skill on hostB")
	}
	if shareMust(t, hostB, "GET", "/api/lanes/read?name=release-flow", nil)["files"].(map[string]any)["do.md"] != "brief v2\n" {
		t.Fatalf("withdrawing should not disturb installed workflow on hostB")
	}
}

func TestSharesHostsSameAccountReplacesSingleRowWithoutSelfNews(t *testing.T) {
	inst := newV1Install(t)
	aliceID, aliceKey := w11MintKey(t, inst, "alice-two-hosts")

	host1 := newShareHost(t, shareHubEntry{profile: "team", inst: inst, apiKey: aliceKey, userID: aliceID})
	host2 := newShareHost(t, shareHubEntry{profile: "team", inst: inst, apiKey: aliceKey, userID: aliceID})

	agentID, v1 := createHostAgent(t, host1, "双机助手", "说明", "主机一初版", "", nil)
	shareMust(t, host1, "POST", "/api/shares", map[string]any{
		"action": "publish", "kind": "agent", "hub": "team", "id": agentID, "version": v1,
	})

	rows := shareRows(t, host2, "agent")
	if len(rows) != 1 || rows[0]["mine"] != true {
		t.Fatalf("host2 should see own share with mine=true: %v", rows)
	}
	installed := shareMust(t, host2, "POST", "/api/shares", map[string]any{
		"action": "install", "kind": "agent", "hub": "team", "user": aliceID, "item": agentID,
	})
	if installed["id"] != agentID {
		t.Fatalf("host2 should reuse agent id %s, got %v", agentID, installed)
	}

	v2 := editHostAgent(t, host2, agentID, "主机二修改版")
	published := shareMust(t, host2, "POST", "/api/shares", map[string]any{
		"action": "publish", "kind": "agent", "hub": "team", "id": agentID, "version": v2,
	})
	newHash := published["row"].(map[string]any)["hash"].(string)

	afterRows := shareRows(t, host2, "agent")
	if len(afterRows) != 1 || afterRows[0]["hash"] != newHash {
		t.Fatalf("expected single replaced row on AIHub, got %v", afterRows)
	}

	host2Agent := findByKey(shareMust(t, host2, "GET", "/api/settings/agents", nil)["agents"].([]any), "id", agentID)
	marks, _ := host2Agent["shared"].([]any)
	foundSelfMark := false
	for _, m := range marks {
		if entry, ok := m.(map[string]any); ok && entry["hub"] == "team" && entry["hash"] == newHash {
			foundSelfMark = true
		}
	}
	if !foundSelfMark {
		t.Fatalf("host2 agent should carry its own shared mark %s so hasNews stays false: %v", newHash, host2Agent)
	}
}

func TestSharesHostsTwoHubsIndependentVersions(t *testing.T) {
	instA := newV1Install(t)
	instB := newV1Install(t)
	userA, keyA := w11MintKey(t, instA, "multi-a")
	userB, keyB := w11MintKey(t, instB, "multi-b")

	host := newShareHost(t,
		shareHubEntry{profile: "hub-a", inst: instA, apiKey: keyA, userID: userA},
		shareHubEntry{profile: "hub-b", inst: instB, apiKey: keyB, userID: userB},
	)

	v1 := createHostSkill(t, host, "dual-skill", "双库技能", "通用", "版本一正文")
	v2 := editHostSkill(t, host, "dual-skill", "版本二正文")

	pubA := shareMust(t, host, "POST", "/api/shares", map[string]any{
		"action": "publish", "kind": "skill", "hub": "hub-a", "id": "dual-skill", "version": v1,
	})
	pubB := shareMust(t, host, "POST", "/api/shares", map[string]any{
		"action": "publish", "kind": "skill", "hub": "hub-b", "id": "dual-skill", "version": v2,
	})
	hashA := pubA["row"].(map[string]any)["hash"].(string)
	hashB := pubB["row"].(map[string]any)["hash"].(string)
	if hashA == hashB {
		t.Fatalf("expected distinct hashes across versions, got %s", hashA)
	}

	rows := shareRows(t, host, "skill")
	if len(rows) != 2 {
		t.Fatalf("expected 2 rows across two hubs, got %v", rows)
	}
	byHub := map[string]map[string]any{}
	for _, row := range rows {
		byHub[row["hub"].(string)] = row
	}
	if byHub["hub-a"]["version"] != v1 || byHub["hub-a"]["hash"] != hashA {
		t.Fatalf("hub-a row = %v", byHub["hub-a"])
	}
	if byHub["hub-b"]["version"] != v2 || byHub["hub-b"]["hash"] != hashB {
		t.Fatalf("hub-b row = %v", byHub["hub-b"])
	}

	shareMust(t, host, "POST", "/api/shares", map[string]any{
		"action": "withdraw", "kind": "skill", "hub": "hub-a", "user": userA, "item": "dual-skill",
	})
	afterWithdraw := shareRows(t, host, "skill")
	if len(afterWithdraw) != 1 || afterWithdraw[0]["hub"] != "hub-b" || afterWithdraw[0]["hash"] != hashB {
		t.Fatalf("withdrawing from hub-a should leave hub-b intact: %v", afterWithdraw)
	}
}
