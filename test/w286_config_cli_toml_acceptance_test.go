// carries: packages/settings/src/store/config-*.ts, packages/settings/src/model/config-file.ts, packages/workspace/src/workspaces.ts, packages/host/src/verbs/doctor/workspace.ts
package test

import (
	"bytes"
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

func w286NoSummarize(t *testing.T, body string) {
	t.Helper()
	ws := t.TempDir()
	cfg := w22Config(t, ws, 5)
	before := w3SHA(t, cfg)
	fixtureRawConfig(t, filepath.Join(filepath.Dir(cfg), "cli.toml"), body)
	raw, err := fixtureCall(t, cfg, map[string]any{})
	if err != nil || bytes.Contains(raw, []byte("summarize")) || w3SHA(t, cfg) != before {
		t.Fatalf("unexpected retired settings on the public read: %v", err)
	}
	// A stale sibling file is ignored. A table in the active file must be refused.
	prefix := w3Text(t, cfg) + "\n"
	fixtureRawConfig(t, cfg, prefix+body)
	bad := w3SHA(t, cfg)
	location := fmt.Sprintf("at line %d in %s", strings.Count(prefix, "\n")+1, cfg)
	if _, err := fixtureCall(t, cfg, map[string]any{}); err == nil || !strings.Contains(err.Error(), location) || w3SHA(t, cfg) != bad {
		t.Fatalf("retired table: %v", err)
	}
}

func TestSummarizeTableIsOnlySource(t *testing.T) {
	w286NoSummarize(t, `[summarize]
models = ["pi:model-a", "claude:model-b"]
language = "Chinese"
interval_sec = 120
`)
}

func TestSummarizeOptionalDefaults(t *testing.T) {
	w286NoSummarize(t, `[summarize]
language = "English"
interval_sec = 0
unexpected = "x"
`)
}

func TestLegacyProjectSettingsRefused(t *testing.T) {
	ws := t.TempDir()
	legacy := fmt.Sprintf(`[hub.default]
server = "http://127.0.0.1:1"
[workspace.%q]
name = "legacy"
[workspace.%q.project.alpha]
hub = "default"
models = ["pi:a"]
memory_policy = { record = ["alpha note"] }
`, ws, ws)
	cfg := fixtureRawConfig(t, "", legacy)
	_, err := fixtureCall(t, cfg, map[string]any{})
	if err == nil || !strings.Contains(err.Error(), "设置 › AIHub › 项目") || !strings.Contains(err.Error(), "project.alpha") {
		t.Fatalf("legacy project settings acceptance: %v", err)
	}
	if w3Text(t, cfg) != legacy {
		t.Fatal("legacy project settings refusal rewrote the file")
	}
}

func TestParserMultilineAndStrict(t *testing.T) {
	ws := t.TempDir()
	body := fmt.Sprintf(`[host]
default_models = [
  "pi:model-a",
  "claude:model-b"
]
[hub.default]
server = "http://127.0.0.1:1"
[workspace.%q]
name = "alpha"
[workspace.%q.project.alpha]
hub = "default"
`, ws, ws)
	cfg := fixtureRawConfig(t, "", body)
	host, _ := fixtureSection(t, cfg, "host")
	if !reflect.DeepEqual(host["default_models"], []any{"pi:model-a", "claude:model-b"}) {
		t.Fatalf("multiline models: %v", host)
	}
	legacy := body + fmt.Sprintf("[workspace.%q.project.alpha.memory_policy]\nrecord = [\n  \"Owner decisions\",\n]\nskip = [\"Secrets\"]\n", ws)
	fixtureRawConfig(t, cfg, legacy)
	_, err := fixtureCall(t, cfg, map[string]any{})
	if err == nil {
		t.Fatal("legacy memory policy table was accepted")
	}
	for _, key := range []string{fmt.Sprintf("line %d", strings.Count(body, "\n")+1), "memory_policy", "项目设置已迁到「设置 › AIHub › 项目」"} {
		if !strings.Contains(err.Error(), key) {
			t.Errorf("missing %q in refusal: %v", key, err)
		}
	}
}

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

func TestConfigSetWritesFamilies(t *testing.T) {
	ws := t.TempDir()
	cfg := w22Config(t, ws, 5)
	w3Update(t, cfg, "host", map[string]any{"default_models": []string{"pi:model-a"}})
	fixtureRawConfig(t, cfg, "# keep this comment\n"+w3Text(t, cfg))
	section := map[string]string{"workspace": ws}
	w22Reject(t, cfg, section, map[string]any{"summarize.language": "Japanese"}, "summarize.language")
	w22Reject(t, cfg, section, map[string]any{"project": map[string]any{"e2e": map[string]any{
		"hub": "default", "memory_policy": map[string]any{"record": []string{"note"}},
	}}}, "项目设置已迁到「设置 › AIHub › 项目」")
	text := w3Text(t, cfg)
	for _, needle := range []string{ws, "# keep this comment", "pi:model-a", `hub = "default"`} {
		if !strings.Contains(text, needle) {
			t.Fatalf("after config writes: missing %q", needle)
		}
	}
	if strings.Contains(text, "memory_policy") || strings.Contains(text, "summarize") {
		t.Fatal("refused legacy project settings landed in config.toml")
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
	raw, err := inst.client.GetProject(v1Project)
	if err != nil {
		t.Fatal(err)
	}
	var project struct {
		Settings    map[string]any `json:"settings"`
		SettingsRev int            `json:"settings_rev"`
	}
	if err := json.Unmarshal(raw, &project); err != nil {
		t.Fatal(err)
	}
	if project.SettingsRev != 0 || len(project.Settings) != 0 {
		t.Fatalf("init wrote project settings: rev %d settings %v", project.SettingsRev, project.Settings)
	}
}
