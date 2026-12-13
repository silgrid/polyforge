// carries: packages/settings/src/store/config-*.ts, packages/settings/src/model/config-file.ts, packages/workspace/src/workspaces.ts, packages/host/src/verbs/doctor/workspace.ts
package test

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func w286Project(t *testing.T, cfg, ws, name string) map[string]any {
	t.Helper()
	section, _ := fixtureSection(t, cfg, map[string]string{"workspace": ws})
	return section["project"].(map[string]any)[name].(map[string]any)
}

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

func TestMemoryPolicyPathFamily(t *testing.T) {
	wsA, wsB := t.TempDir(), t.TempDir()
	cfg := fixtureConfig(t, "", nil, map[string]map[string]any{"default": fixtureHub("http://127.0.0.1:1", "")}, map[string]map[string]any{
		wsA: fixtureWorkspace("default", "alpha", "sibling"), wsB: fixtureWorkspace("default", "beta"),
	})
	const note = "Process logs, step outputs, full spec/plan, diffs"
	cases := []struct {
		ws, name     string
		record, skip []any
	}{
		{wsA, "sibling", []any{"alpha default note", note}, []any{"alpha secret"}},
		{wsA, "alpha", []any{"alpha project note"}, []any{}},
		{wsB, "beta", []any{"beta default note"}, []any{"beta secret"}},
	}
	for _, c := range cases {
		w079Project(t, cfg, c.ws, c.name, map[string]any{"memory_policy": map[string]any{"record": c.record, "skip": c.skip}})
	}
	for _, c := range cases {
		project := w286Project(t, cfg, c.ws, c.name)
		policy := project["memory_policy"].(map[string]any)
		if !reflect.DeepEqual(policy["record"], c.record) || !reflect.DeepEqual(policy["skip"], c.skip) || project["hub"] != "default" {
			t.Fatalf("wrong policy for %s/%s: %v", c.ws, c.name, project)
		}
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
[workspace.%q.project.alpha.memory_policy]
record = [
  "Process logs, step outputs, full spec/plan, diffs",
  "Owner decisions",
]
skip = [
  "Secrets",
]
`, ws, ws, ws)
	cfg := fixtureRawConfig(t, "", body)
	host, _ := fixtureSection(t, cfg, "host")
	if !reflect.DeepEqual(host["default_models"], []any{"pi:model-a", "claude:model-b"}) {
		t.Fatalf("multiline models: %v", host)
	}
	policy := w286Project(t, cfg, ws, "alpha")["memory_policy"].(map[string]any)
	if !reflect.DeepEqual(policy["record"], []any{"Process logs, step outputs, full spec/plan, diffs", "Owner decisions"}) || !reflect.DeepEqual(policy["skip"], []any{"Secrets"}) {
		t.Fatalf("multiline lists: %v", policy)
	}
	fixtureRawConfig(t, cfg, body+"unexpected = \"x\"\n")
	_, err := fixtureCall(t, cfg, map[string]any{})
	if err == nil {
		t.Fatal("unknown memory policy key was accepted")
	}
	for _, key := range []string{fmt.Sprintf("line %d", strings.Count(body, "\n")+1), "unexpected", "record", "skip"} {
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
	policyStatus := func(want string) {
		t.Helper()
		for _, c := range doctor().Checks {
			if c.Name == "workspace memory policy" {
				if c.Status != want {
					t.Fatalf("memory policy: %+v, want %s", c, want)
				}
				return
			}
		}
		t.Fatal("missing workspace memory policy check")
	}
	policyStatus("warn")
	w079Project(t, cfg, ws, "e2e", map[string]any{"memory_policy": map[string]any{"record": []string{"policy note"}, "skip": []string{}}})
	policyStatus("pass")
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
	const note = "alpha note, with comma"
	w079Project(t, cfg, ws, "e2e", map[string]any{"memory_policy": map[string]any{"record": []string{note}}})
	text := w3Text(t, cfg)
	for _, needle := range []string{ws, "memory_policy", note, "# keep this comment", "pi:model-a"} {
		if !strings.Contains(text, needle) {
			t.Fatalf("after policy write: missing %q", needle)
		}
	}
	w22Reject(t, cfg, "host", map[string]any{"memory_policy": map[string]any{"skip": []string{"secret"}}}, "memory_policy")
	w079Project(t, cfg, ws, "e2e", map[string]any{})
	text = w3Text(t, cfg)
	if strings.Contains(text, note) || strings.Contains(text, "memory_policy") || !strings.Contains(text, "# keep this comment") || !strings.Contains(text, "pi:model-a") || w286Project(t, cfg, ws, "e2e")["hub"] != "default" {
		t.Fatal("unset left policy data or disturbed unrelated settings")
	}
}

func TestInitWritesCliPolicy(t *testing.T) {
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
	d.start()
	if code, _ := h.call(t, "POST", "/api/web-auth", map[string]any{"password": "policy-init"}); code != 200 {
		t.Fatalf("station login HTTP %d", code)
	}
	initialize := func(ws, want string) {
		t.Helper()
		code, body := h.call(t, "POST", "/api/workspaces/init", map[string]any{"path": ws, "profile": nil})
		init, _ := body["init"].(map[string]any)
		if code != 200 || init["ok"] != true || init["memoryPolicy"] != want {
			t.Fatalf("init %s: HTTP %d %+v", ws, code, body)
		}
	}
	initialize(d.workspace, "inserted")
	policy := w286Project(t, cfg, d.workspace, v1Project)["memory_policy"].(map[string]any)
	for _, key := range []string{"record", "skip"} {
		if items, ok := policy[key].([]any); !ok || len(items) == 0 {
			t.Fatalf("missing default %s list", key)
		}
	}
	once := w3SHA(t, cfg)
	initialize(d.workspace, "unchanged")
	if w3SHA(t, cfg) != once {
		t.Fatal("second init rewrote config.toml")
	}
	initialize(unmapped, "unmapped")
	if w3SHA(t, cfg) != once || w3SHA(t, yaml) != untouched {
		t.Fatal("unmapped init changed config or init wrote workspace YAML")
	}
}
