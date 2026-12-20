package test

import (
	"encoding/json"
	"fmt"
	"github.com/silgrid/polyforge/conformance/go/oracle/crashpoint"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func laneQuery(workspace string, extra ...string) string {
	v := url.Values{"workspace": {workspace}, "project": {""}}
	for i := 0; i+1 < len(extra); i += 2 {
		v.Set(extra[i], extra[i+1])
	}
	return v.Encode()
}
func laneCopyMd(name string) string {
	return fmt.Sprintf("---\nformat: 1\nlane: %s\nsummary: %s lane\nsteps:\n  - {id: work, run: session, brief: do.md}\n---\nbody %s\n", name, name, name)
}

// newLaneHost starts a station process serving both the UDS face and the host pages, logged in to its pages.
func newLaneHost(t *testing.T, inst *v1Install, extraEnv ...string) *butlerHost {
	t.Helper()
	entry := tsStationHost{argv: []string{"node", "--conditions=source", filepath.Join(v1Root(t), "apps", "station", "src", "src.ts")}}
	d := newSessionDaemon(t, inst, optEntry(entry))
	home := t.TempDir()
	xdg := filepath.Join(home, ".config")
	ws := fixtureWorkspace("default", v1Project)
	ws["name"] = "lane-workspace"
	d.config = fixtureConfig(t, filepath.Join(xdg, "polyforge", "config.toml"), map[string]any{"socket": d.sock},
		map[string]map[string]any{"default": fixtureHub(inst.url, inst.adminKey)}, map[string]map[string]any{d.workspace: ws})
	port := freeLoopbackPort(t)
	origin := fmt.Sprintf("http://127.0.0.1:%d", port)
	jar, _ := cookiejar.New(nil)
	h := &butlerHost{d: d, origin: origin, state: filepath.Join(d.dataDir, "station"), http: &http.Client{Jar: jar, Timeout: 30 * time.Second}}
	d.extraEnv = append(d.extraEnv, "HOME="+home, "XDG_CONFIG_HOME="+xdg, "PF_STATION_PASSWORD=lane-fixture",
		fmt.Sprintf("PF_STATION_PORT=%d", port), "PF_STATION_ORIGIN="+origin, "PF_STATION_STATE="+h.state,
		"PF_STATION_WORKSPACE="+d.workspace, "PF_STATION_CLAUDE=/nonexistent/claude-test-guard", "PF_DAEMON_SOCKET="+d.sock)
	d.extraEnv = append(d.extraEnv, extraEnv...)
	d.start()
	laneWaitLogin(t, h)
	return h
}
func laneWaitLogin(t *testing.T, h *butlerHost) {
	t.Helper()
	waitUntil(t, 60*time.Second, "the station's pages to take the login", func() bool {
		code, _ := h.call(t, "POST", "/api/web-auth", map[string]any{"password": "lane-fixture"})
		return code == 200
	})
}
func laneRestart(t *testing.T, h *butlerHost, logName string) {
	t.Helper()
	env := make([]string, 0, len(h.d.extraEnv))
	for _, kv := range h.d.extraEnv {
		if !strings.HasPrefix(kv, crashpoint.EnvVar+"=") {
			env = append(env, kv)
		}
	}
	h.d.extraEnv = env
	h.d = restartSameDaemon(t, h.d, logName)
	jar, _ := cookiejar.New(nil)
	h.http = &http.Client{Jar: jar, Timeout: 30 * time.Second}
	laneWaitLogin(t, h)
}
func lanePost(t *testing.T, h *butlerHost, path string, body any) map[string]any {
	t.Helper()
	code, out := h.call(t, "POST", path, body)
	if code != 200 {
		t.Fatalf("POST %s: HTTP %d %v", path, code, out)
	}
	return out
}
func laneWrite(t *testing.T, h *butlerHost, q, id, path, content, ifHash string) map[string]any {
	t.Helper()
	code, out := h.call(t, "PUT", "/api/lanes/copies/"+id+"?"+q, map[string]any{"ifHash": ifHash, "path": path, "content": content})
	if code != 200 {
		t.Fatalf("PUT %s: HTTP %d %v", path, code, out)
	}
	return out
}
func laneSaveUntilCrash(t *testing.T, h *butlerHost, q, id string) {
	t.Helper()
	done := make(chan struct{})
	go func() { _, _ = h.call(t, "POST", "/api/lanes/copies/"+id+"/save?"+q, map[string]any{}); close(done) }()
	h.d.waitCrashed(60 * time.Second)
	<-done
}
func laneJSON(t *testing.T, path string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}
func laneEntry(t *testing.T, local, name string) map[string]any {
	t.Helper()
	lanes, _ := laneJSON(t, filepath.Join(local, "_installed", "lanes.json"))["lanes"].(map[string]any)
	entry, _ := lanes[name].(map[string]any)
	if entry == nil {
		t.Fatalf("lanes.json has no entry %s: %v", name, lanes)
	}
	return entry
}
func laneRow(body map[string]any, name string) map[string]any {
	rows, _ := body["lanes"].([]any)
	for _, row := range rows {
		if entry, ok := row.(map[string]any); ok && entry["name"] == name {
			return entry
		}
	}
	return nil
}
func laneListed(body map[string]any, name string) bool { return laneRow(body, name) != nil }
