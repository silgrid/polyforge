// carries: apps/station/src/settings/settings-service.ts, packages/workspace/src/service/workspace-settings.ts, packages/settings/src/model/config-file.ts, packages/settings/src/store/config-file.ts
package test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"os"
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
	cfg := d.configPath()
	section := map[string]string{"workspace": d.workspace}
	read := func() (map[string]any, string) {
		t.Helper()
		code, page := h.call(t, "GET", "/api/settings", nil)
		if code != 200 || page["canWriteCells"] != true {
			t.Fatalf("settings not writable: HTTP %d", code)
		}
		config, _ := page["config"].(map[string]any)
		spaces, _ := config["workspace"].(map[string]any)
		snapshot, _ := spaces[d.workspace].(map[string]any)
		disk, cas := fixtureSection(t, cfg, section)
		if cas == "" || snapshot["cas"] != cas || !reflect.DeepEqual(snapshot["value"], disk) {
			t.Fatal("settings page and persisted workspace disagree")
		}
		projects := disk["project"].(map[string]any)
		return projects[v1Project].(map[string]any), cas
	}
	write := func(cas string, steps map[string]any, want int, diagnostic string) {
		t.Helper()
		before := w22Read(t, cfg)
		code, body := h.call(t, "POST", "/api/settings/config", map[string]any{
			"kind": "project", "path": d.workspace, "name": v1Project, "cas": cas, "patch": w079Steps(steps),
		})
		if want != 200 && !bytes.Equal(before, w22Read(t, cfg)) {
			t.Fatal("refused write changed config.toml")
		}
		raw, err := json.Marshal(body)
		if err != nil || code != want || !strings.Contains(string(raw), diagnostic) || want == 200 && body["kind"] != "project" {
			t.Fatalf("project %s write: HTTP %d, want %d with %q", key, code, want, diagnostic)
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
	write(current, map[string]any{"review": map[string]any{"skip": true, "by": "human"}}, 400, "project.e2e.step.review")
	write(current, map[string]any{"review": map[string]any{key: wrong}}, 400, "project.e2e.step.review."+key)
	steps := map[string]any{"review": review, "merge": policy}
	write(initial, steps, 409, "")
	write(current, steps, 200, "")
	saved, final := read()
	if current == final || !reflect.DeepEqual(saved["step"], steps) {
		t.Fatalf("wrong persisted policies: %v", saved["step"])
	}
	if info, err := os.Stat(cfg); err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("config.toml permissions: %v (%v)", info, err)
	}
}
