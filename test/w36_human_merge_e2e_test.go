// carries: apps/station/src/settings/settings-service.ts, packages/workspace/src/service/workspace-settings.ts, packages/settings/src/model/config-file.ts, packages/settings/src/store/config-file.ts
package test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestHumanMergeConfigurationAcceptsMergeButNotReview(t *testing.T) {
	checkMergePolicy(t, "by")
}

// Step ids are user-defined. A review with the opposite policy must refuse
// the same patch that a merge without that policy accepts.
func checkMergePolicy(t *testing.T, key string) {
	t.Helper()
	inst, _ := newV1InstallTaskRepo(t)
	entry := tsStationHost{argv: []string{"node", "--conditions=source", filepath.Join(v1Root(t), "apps/station/src/src.ts")}}
	d := newSessionDaemon(t, inst, optEntry(entry))
	port := freeLoopbackPort(t)
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	h := &butlerHost{d: d, origin: fmt.Sprintf("http://127.0.0.1:%d", port), http: &http.Client{Jar: jar, Timeout: 30 * time.Second}}
	d.extraEnv = append(d.extraEnv, "PF_STATION_PASSWORD=policy-fixture", fmt.Sprintf("PF_STATION_PORT=%d", port), "PF_STATION_ORIGIN="+h.origin,
		"PF_STATION_CLAUDE=/nonexistent/claude-test-guard", "PF_DAEMON_SOCKET="+d.sock)
	d.start()
	if code, _ := h.call(t, "POST", "/api/web-auth", map[string]any{"password": "policy-fixture"}); code != 200 {
		t.Fatalf("settings login HTTP %d", code)
	}
	read := func() (map[string]any, string) {
		t.Helper()
		code, page := h.call(t, "GET", "/api/projects/default/"+v1Project+"/settings", nil)
		if code != 200 {
			t.Fatalf("read project settings: HTTP %d %v", code, page)
		}
		settings, _ := page["settings"].(map[string]any)
		rev, _ := page["settings_rev"].(string)
		return settings, rev
	}
	write := func(rev string, steps map[string]any, want int, diagnostic string) {
		t.Helper()
		code, body := h.call(t, "PUT", "/api/projects/default/"+v1Project+"/settings", map[string]any{
			"settings": map[string]any{"workflows": map[string]any{vehicleLane: map[string]any{"step": steps}}}, "expected_rev": rev,
		})
		raw, err := json.Marshal(body)
		if err != nil || code != want || !strings.Contains(string(raw), diagnostic) {
			t.Fatalf("project %s write: HTTP %d, want %d with %q (body %s)", key, code, want, diagnostic, raw)
		}
	}
	by, skip := map[string]any{"by": "human"}, map[string]any{"skip": true}
	policy, review, wrong := by, skip, "robot"
	if key == "skip" {
		policy, review, wrong = skip, by, "true"
	}
	_, initial := read()
	write(initial, map[string]any{"review": review}, 200, "")
	_, current := read()
	write(current, map[string]any{"review": map[string]any{"skip": true, "by": "human"}}, 400, "settings.workflows."+vehicleLane+".step.review")
	write(current, map[string]any{"review": map[string]any{key: wrong}}, 400, "settings.workflows."+vehicleLane+".step.review."+key)
	steps := map[string]any{"review": review, "merge": policy}
	write(initial, steps, 409, "配置已更改，请刷新后重试。")
	write(current, steps, 200, "")
	saved, final := read()
	workflows, _ := saved["workflows"].(map[string]any)
	vehicle, _ := workflows[vehicleLane].(map[string]any)
	if current == final || !reflect.DeepEqual(vehicle["step"], steps) {
		t.Fatalf("wrong persisted policies: %v", saved["workflows"])
	}
	if raw := w22Read(t, fixtureProjectFile(d.configPath(), v1Project)); !strings.Contains(string(raw), `"by": "human"`) {
		t.Fatalf("the page's save is not in this host's file: %s", raw)
	}
}
