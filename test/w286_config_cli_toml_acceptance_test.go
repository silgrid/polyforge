// carries: packages/settings/src/store/config-*.ts, packages/settings/src/model/config-file.ts, packages/workspace/src/workspaces.ts, packages/host/src/verbs/doctor/workspace.ts
package test

import (
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLegacyYamlRefused(t *testing.T) {
	ws := t.TempDir()
	cfg := w22Config(t, ws, 5)
	yaml := fixtureRawConfig(t, filepath.Join(ws, ".polyforge.yaml"), "memory_policy:\n  default:\n    record: [legacy]\nsummarize:\n  language: Japanese\nsteps:\n  e2e:\n    fix: { models: [pi:old] }\n")
	original := w3SHA(t, yaml)
	before := w3Text(t, cfg)
	doctor := func() *w113DoctorDoc {
		t.Helper()
		out, _ := w113Pf(t, nil, w113Env{config: cfg, noConn: true, json: true}, "doctor")
		return w113DoctorJSON(t, out)
	}
	// The active reader must fail on malformed input, not import the old policy.
	fixtureRawConfig(t, cfg, before+"\nmemory_policy = [\n")
	broken := doctor()
	if broken.OK {
		t.Fatal("doctor accepted broken policy")
	}
	failure := w113FailingCheck(broken, "line")
	if failure == nil || !strings.Contains(failure.Detail, cfg) {
		t.Fatalf("missing file and line on a failing check: %+v", broken.Checks)
	}
	fixtureRawConfig(t, cfg, before)
	if w3SHA(t, yaml) != original || strings.Contains(w3Text(t, cfg), "legacy") {
		t.Fatal("legacy workspace file was changed or imported")
	}
}

func TestInitLeavesProjectPolicyUnwritten(t *testing.T) {
	inst := newV1Install(t)
	entry := tsStationHost{argv: []string{"node", "--conditions=source", filepath.Join(v1Root(t), "apps/station/src/src.ts")}}
	d := newSessionDaemon(t, inst, optEntry(entry))
	port := freeLoopbackPort(t)
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	h := &butlerHost{d: d, origin: fmt.Sprintf("http://127.0.0.1:%d", port), http: &http.Client{Jar: jar, Timeout: 30 * time.Second}}
	d.extraEnv = append(d.extraEnv, "PF_STATION_PASSWORD=policy-init", fmt.Sprintf("PF_STATION_PORT=%d", port), "PF_STATION_ORIGIN="+h.origin, "PF_STATION_CLAUDE=/nonexistent/claude-test-guard", "PF_DAEMON_SOCKET="+d.sock)
	cfg := d.configPath()
	unmapped := t.TempDir()
	w3Update(t, cfg, map[string]string{"workspace": unmapped}, map[string]any{"name": "unmapped"})
	yaml := fixtureRawConfig(t, filepath.Join(d.workspace, ".polyforge.yaml"), "steps:\n  e2e:\n    fix:\n      models: [pi:step-model]\n")
	untouched := w3SHA(t, yaml)
	before := w3SHA(t, cfg)
	d.start()
	if code, _ := h.call(t, "POST", "/api/web-auth", map[string]any{"password": "policy-init"}); code != 200 {
		t.Fatalf("station login HTTP %d", code)
	}
	initialize := func(ws string, profile any, want string) {
		t.Helper()
		code, body := h.call(t, "POST", "/api/workspaces/init", map[string]any{"path": ws, "profile": profile})
		init, _ := body["init"].(map[string]any)
		if code != 200 || init["ok"] != true || init["memoryPolicy"] != want {
			t.Fatalf("init %s: HTTP %d %+v", ws, code, body)
		}
	}
	initialize(d.workspace, "default", "unchanged")
	initialize(d.workspace, "default", "unchanged")
	initialize(unmapped, nil, "unmapped")
	if w3SHA(t, cfg) != before || w3SHA(t, yaml) != untouched {
		t.Fatal("init changed config.toml or workspace YAML")
	}
	if _, err := os.Stat(fixtureProjectFile(cfg, v1Project)); !os.IsNotExist(err) {
		t.Fatalf("init wrote project settings: %v", err)
	}
}
