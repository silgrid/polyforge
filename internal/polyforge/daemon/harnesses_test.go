package daemon

// harnesses_test.go: the /status harness view (polyforge#159) plus the
// polyforge#171 claude facts — the operator's ~/.claude/settings.json env
// block (polyforge#292) read in-memory as set/unset ONLY (never a value —
// the credential must not survive the JSON), the harness dirs' existence,
// the heuristics' warnings, and the JSON never carrying a credential
// value.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/polyforge/cli"
	"github.com/silgrid/polyforge/internal/polyforge/liveconfig"
)

// TestHarnessStatusesNeverCarryValues: the /status harness view reports
// the claude binary, its version (cached per path+mtime) and set/unset
// only — never a credential value.
func TestHarnessStatusesNeverCarryValues(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "claude")
	count := filepath.Join(dir, "count")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\necho x >> "+count+"\necho '2.1.296 (Claude Code)'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANTHROPIC_API_KEY", "")
	os.Unsetenv("ANTHROPIC_API_KEY")
	t.Setenv("ANTHROPIC_AUTH_TOKEN", "env-SENTINEL")
	d := &Daemon{cfg: Config{ClaudeBin: bin, PiBin: "/nonexistent/pi"}, live: liveconfig.New(nil, bin, 0, 0)}
	hs := d.harnessStatuses()
	cl := hs["claude"]
	if !cl.Found || cl.Version != "2.1.296" || !cl.Verified || cl.AuthTokenEnv != "set" || cl.APIKeyEnv != "unset" {
		t.Fatalf("claude status %+v", cl)
	}
	if hs["pi"].Found {
		t.Fatal("a missing pi binary reported found")
	}
	if len(cl.SettingsEnv) != 0 {
		t.Fatalf("no settings.json: the entry should be shapeless: settings=%v", cl.SettingsEnv)
	}
	blob, _ := json.Marshal(hs)
	if strings.Contains(string(blob), "SENTINEL") {
		t.Fatalf("status carries a credential value: %s", blob)
	}
	d.harnessStatuses() // cached: --version runs once per binary path+mtime
	if raw, _ := os.ReadFile(count); strings.Count(string(raw), "x") != 1 {
		t.Fatalf("--version ran %d times", strings.Count(string(raw), "x"))
	}
	d2 := &Daemon{cfg: Config{ClaudeBin: "/nonexistent/claude"}, live: liveconfig.New(nil, "/nonexistent/claude", 0, 0)}
	if d2.harnessStatuses()["claude"].Found {
		t.Fatal("a missing claude binary reported found")
	}
}

// factsProbe runs claudeConfigFacts with one harness root and the
// operator claude dir ccDir.
func factsProbe(harnessRoot, ccDir string) (map[string]string, map[string]harnessDirStatus, string) {
	d := &Daemon{cfg: Config{HarnessRoot: harnessRoot}}
	var cl harnessStatus
	d.claudeConfigFacts(ccDir, &cl)
	return cl.SettingsEnv, cl.HarnessDirs, cl.SettingsWarning
}

// TestClaudeConfigFacts: the operator's ~/.claude/settings.json — the
// config claude steps run on (polyforge#292) — is the doctor's credential
// view (polyforge#171, ruling 8): env block facts as set/unset only (the
// Bash timeouts included), the harness dirs' existence beside ~/.claude,
// the heuristics (oat01+gateway URL rejected; CLAUDE_CONFIG_DIR; an
// adapter switch overridden; sandbox on), the permission rule counts, and
// never a value.
func TestClaudeConfigFacts(t *testing.T) {
	root := t.TempDir()
	ccDir := filepath.Join(t.TempDir(), ".claude")
	if err := os.MkdirAll(ccDir, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANTHROPIC_AUTH_TOKEN", "")
	os.Unsetenv("ANTHROPIC_AUTH_TOKEN")
	write := func(body string) {
		if err := os.WriteFile(filepath.Join(ccDir, "settings.json"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// absent settings.json: all-unset shape, no warning
	facts, dirs, warn := factsProbe(root, ccDir)
	if facts != nil || warn != "" {
		t.Fatalf("absent settings.json: facts=%v warn=%q", facts, warn)
	}
	for _, name := range []string{"step_agent", "step_agent_sessions"} {
		if dirs[name].Exists {
			t.Fatalf("%s exists, want missing", name)
		}
	}
	if dirs["claude_config"].Path != ccDir || !dirs["claude_config"].Exists {
		t.Fatalf("claude dir %+v, want the operator's %q, present", dirs["claude_config"], ccDir)
	}
	if dirs["step_agent"].Path != filepath.Join(root, "step-agent") || dirs["step_agent_sessions"].Path != filepath.Join(root, "step-agent-sessions") {
		t.Fatalf("the pi dirs are not under the harness root: %v", dirs)
	}

	// the gateway pair: facts set, warning raised, no value in any fact
	const token = "sk-ant-oat01-SENTINEL-171"
	write(fmt.Sprintf(`{"env":{"ANTHROPIC_AUTH_TOKEN":%q,"ANTHROPIC_BASE_URL":"https://gw.example"}}`, token))
	facts, _, warn = factsProbe(root, ccDir)
	if facts["ANTHROPIC_AUTH_TOKEN"] != "set" || facts["ANTHROPIC_BASE_URL"] != "set" || facts["CLAUDE_CONFIG_DIR"] != "unset" || facts["ANTHROPIC_API_KEY"] != "unset" ||
		facts["BASH_DEFAULT_TIMEOUT_MS"] != "unset" || facts["BASH_MAX_TIMEOUT_MS"] != "unset" {
		t.Fatalf("gateway facts %v", facts)
	}
	if warn == "" || !strings.Contains(warn, settingsTokenPrefix) || !strings.Contains(warn, "rejected") {
		t.Fatalf("gateway warning %q", warn)
	}
	if strings.Contains(warn, "SENTINEL") || strings.Contains(warn, "eyJ") {
		t.Errorf("the warning carries the token value")
	}
	blob, _ := json.Marshal(facts)
	if strings.Contains(string(blob), token) {
		t.Errorf("the facts JSON carries the value")
	}

	// the official pair (an oat token, no BASE_URL): no pairing warning
	write(fmt.Sprintf(`{"env":{"ANTHROPIC_AUTH_TOKEN":%q}}`, token))
	if _, _, warn := factsProbe(root, ccDir); warn != "" {
		t.Fatalf("official pair warns %q", warn)
	}

	// a CLAUDE_CONFIG_DIR in the env block would move the steps' sessions
	write(`{"env":{"ANTHROPIC_AUTH_TOKEN":"tok-SENTINEL","CLAUDE_CONFIG_DIR":"/cfg"}}`)
	_, _, warn = factsProbe(root, ccDir)
	if warn == "" || !strings.Contains(warn, "CLAUDE_CONFIG_DIR") || !strings.Contains(warn, "remove it") || !strings.Contains(warn, ccDir) {
		t.Fatalf("CLAUDE_CONFIG_DIR warning %q", warn)
	}

	// both heuristics at once: both warnings, joined
	write(fmt.Sprintf(`{"env":{"ANTHROPIC_AUTH_TOKEN":%q,"ANTHROPIC_BASE_URL":"https://gw","CLAUDE_CONFIG_DIR":"/cfg"}}`, token))
	_, _, warn = factsProbe(root, ccDir)
	for _, frag := range []string{"rejected", "CLAUDE_CONFIG_DIR", "remove it"} {
		if !strings.Contains(warn, frag) {
			t.Fatalf("double warning %q misses %q", warn, frag)
		}
	}

	// the adapter's own switches: the same value is harmless, another one
	// overrides the step's (the env block wins over the process env —
	// the live probe TestClaudeStepOperatorSettingsProbe shows it), so
	// each is named; values never
	write(`{"env":{"ANTHROPIC_AUTH_TOKEN":"tok-SENTINEL","CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":"1","DISABLE_AUTOUPDATER":"1"}}`)
	if _, _, warn := factsProbe(root, ccDir); warn != "" {
		t.Fatalf("the adapter's own values warn %q", warn)
	}
	write(`{"env":{"ANTHROPIC_AUTH_TOKEN":"tok-SENTINEL","CLAUDE_CODE_ENABLE_TASKS":"true","CLAUDE_CODE_HARBOR_KITE":"1","CLAUDE_CODE_DISABLE_BACKGROUND_TASKS":"0","CLAUDE_CODE_STARTUP_FAILURE_RESULTS":"0"}}`)
	_, _, warn = factsProbe(root, ccDir)
	for _, frag := range []string{"CLAUDE_CODE_ENABLE_TASKS", "CLAUDE_CODE_HARBOR_KITE", "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "CLAUDE_CODE_STARTUP_FAILURE_RESULTS", "another value than the claude adapter's"} {
		if !strings.Contains(warn, frag) {
			t.Fatalf("override warning %q misses %q", warn, frag)
		}
	}
	if strings.Contains(warn, "true") || strings.Contains(warn, "SENTINEL") {
		t.Fatalf("the override warning carries a value: %q", warn)
	}

	// the Bash timeouts are facts (the operator's value wins, D2), never a
	// warning; the permission rules are counted; sandbox on warns
	d := &Daemon{cfg: Config{HarnessRoot: root}}
	write(`{"env":{"BASH_DEFAULT_TIMEOUT_MS":"900000"},"permissions":{"allow":["Bash"],"deny":["Read(**/.env)","WebFetch"],"ask":["Bash(git push:*)"]},"sandbox":{"enabled":true}}`)
	var cl harnessStatus
	d.claudeConfigFacts(ccDir, &cl)
	if cl.SettingsEnv["BASH_DEFAULT_TIMEOUT_MS"] != "set" || cl.SettingsEnv["BASH_MAX_TIMEOUT_MS"] != "unset" {
		t.Fatalf("Bash timeout facts %v", cl.SettingsEnv)
	}
	if cl.SettingsPermissions["deny"] != 2 || cl.SettingsPermissions["ask"] != 1 {
		t.Fatalf("permission rule counts %v, want deny 2 ask 1", cl.SettingsPermissions)
	}
	if !strings.Contains(cl.SettingsWarning, "sandbox.enabled") || strings.Contains(cl.SettingsWarning, "BASH_") {
		t.Fatalf("sandbox warning %q", cl.SettingsWarning)
	}
	// a permissions key of another shape counts as none, never an error
	write(`{"env":{},"permissions":{"deny":"Read"},"sandbox":true}`)
	cl = harnessStatus{}
	d.claudeConfigFacts(ccDir, &cl)
	if cl.SettingsPermissions["deny"] != 0 || cl.SettingsWarning != "" {
		t.Fatalf("odd shapes: %v %q", cl.SettingsPermissions, cl.SettingsWarning)
	}

	// torn JSON: no facts, a decode warning (never a value)
	write("{not json")
	facts, _, warn = factsProbe(root, ccDir)
	if len(facts) != 0 || warn == "" || !strings.Contains(warn, "does not parse") || !strings.Contains(warn, "refused") {
		t.Fatalf("torn facts %v %q", facts, warn)
	}
	// no `env` key: an empty block (polyforge#292 — the operator's own
	// settings often carry none), every fact unset, no warning
	write(`{"model":"x"}`)
	facts, _, warn = factsProbe(root, ccDir)
	if facts["ANTHROPIC_AUTH_TOKEN"] != "unset" || warn != "" {
		t.Fatalf("env-less facts %v %q", facts, warn)
	}

	// a set credential still never lands in any rendered fact
	write(`{"env":{"ANTHROPIC_AUTH_TOKEN":"eyJ-SENTINEL-NOT-oat01"}}`)
	facts, _, warn = factsProbe(root, ccDir)
	if facts["ANTHROPIC_AUTH_TOKEN"] != "set" {
		t.Fatalf("plain token facts %v", facts)
	}
	if warn != "" {
		t.Fatalf("plain token warns %q", warn)
	}

	// the dirs' existence flips when they are created (daemon-held layout)
	if err := os.MkdirAll(filepath.Join(root, "step-agent"), 0o755); err == nil {
		if _, dirs, _ := factsProbe(root, ccDir); !dirs["step_agent"].Exists {
			t.Fatal("the created step-agent dir is reported missing")
		}
	} else {
		t.Errorf("mkdir step-agent failed: %v", err)
	}
	_ = dirs
}

// TestClaudeVersionAtLeast: the claude version check is a minimum, not an
// allowlist (decision 2026-10-16 G15) — the verified version and anything
// newer pass; older or unparsable versions do not (a doctor warning).
func TestClaudeVersionAtLeast(t *testing.T) {
	for v, want := range map[string]bool{
		"2.1.296": true, "2.1.297": true, "2.2.0": true, "3.0.0": true, "2.1.296.1": true, "10.0.0": true,
		"2.1.295": false, "2.0.999": false, "1.9.999": false, "2.1": false,
		"": false, "abc": false, "2.1.x": false, "v2.1.296": false, "2..1": false,
	} {
		if got := claudeVersionAtLeast(v, minClaudeVersion); got != want {
			t.Errorf("claudeVersionAtLeast(%q) = %v, want %v", v, got, want)
		}
	}
}

// env hygiene: the names pi's models.json interpolates (`$NAME` /
// `${NAME}` in apiKey and header values) — never a literal, a command
// or any other field.
func TestPiModelsEnvRefs(t *testing.T) {
	root := t.TempDir()
	d := &Daemon{cfg: Config{HarnessRoot: root}}
	if got := d.piModelsEnvRefs(); len(got) != 0 {
		t.Fatalf("no models.json: %v", got)
	}
	if err := os.MkdirAll(filepath.Join(root, "step-agent"), 0o755); err != nil {
		t.Fatal(err)
	}
	body := `{"providers":{
		"a":{"apiKey":"$OPENROUTER_API_KEY","baseUrl":"$NOT_A_KEY_FIELD","headers":{"Authorization":"Bearer ${GW_TOKEN}","X":"literal-SENTINEL"}},
		"b":{"apiKey":"!pass show x $CMD_VAR"},
		"c":{"apiKey":"sk-literal-SENTINEL"},
		"d":{"apiKey":"${OPENROUTER_API_KEY}"}}}`
	if err := os.WriteFile(filepath.Join(root, "step-agent", "models.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := d.piModelsEnvRefs(); strings.Join(got, " ") != "GW_TOKEN OPENROUTER_API_KEY" {
		t.Fatalf("refs = %v", got)
	}
}

// TestW85HarnessCellFacts (polyforge#142, 85a2 AC2): the per-Cell harness
// facts the doctor relays — pi's step-agent auth.json as set/unset (the
// file stat'ed, never read), the config roots, the model-credential
// source and its kind (operator / shared-default / directory / none),
// and claude's OAuth login marked present/absent — the operator's own
// ~/.claude for every Cell since polyforge#292 — with a credential value
// never surviving the JSON. Expected kinds come from the
// ticket's Q1/Q2 rulings and docs/reference/config.md's [model] source
// semantics, never from the implementation.
func TestW85HarnessCellFacts(t *testing.T) {
	root := t.TempDir()
	home := t.TempDir()
	t.Setenv("HOME", home)
	ccDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(filepath.Join(root, "step-agent"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(ccDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "step-agent", "auth.json"), []byte(`{"sub2api":{"key":"sk-SENTINEL-W85"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	d := &Daemon{cfg: Config{
		ClaudeBin: "/nonexistent/claude", PiBin: "/nonexistent/pi",
		HarnessRoot: root, OperatorAgentDir: "/opt/w85/operator-agent",
	}}
	hs := d.harnessStatuses()
	pi := hs["pi"]
	if pi.ConfigRoot != filepath.Join(root, "step-agent") || pi.Credential != "set" {
		t.Fatalf("pi facts: %+v", pi)
	}
	if pi.Source != "/opt/w85/operator-agent" || pi.SourceKind != "operator" {
		t.Fatalf("the default Cell's source facts: %+v", pi)
	}
	cl := hs["claude"]
	if cl.ConfigRoot != ccDir || cl.CredentialsFile != "absent" || cl.Source != ccDir {
		t.Fatalf("claude facts: %+v", cl)
	}
	if cl.SourceKind != "operator" {
		t.Fatalf("claude's source kind: %+v", cl)
	}

	// auth.json absent: the credential fact is unset, never an error
	if err := os.Remove(filepath.Join(root, "step-agent", "auth.json")); err != nil {
		t.Fatal(err)
	}
	if got := d.harnessStatuses()["pi"].Credential; got != "unset" {
		t.Fatalf("a missing auth.json answers %q", got)
	}

	// the operator's OAuth login in ~/.claude: present, its value never read
	if err := os.WriteFile(filepath.Join(ccDir, ".credentials.json"),
		[]byte(`{"claudeAiOauth":{"accessToken":"sk-SENTINEL-W85-cred"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	hs = d.harnessStatuses()
	if got := hs["claude"].CredentialsFile; got != "present" {
		t.Fatalf("the operator's .credentials.json answers %q", got)
	}
	blob, _ := json.Marshal(hs)
	if strings.Contains(string(blob), "SENTINEL") {
		t.Fatalf("the harness facts carry a credential value: %s", blob)
	}

	// a named Cell's source kind follows its [model] source declaration
	for _, tc := range []struct {
		modelSource, wantSource, wantKind string
	}{
		{cli.ModelSourceShared, "/opt/w85/operator-agent", "shared-default"},
		{"/srv/w85/own-agent", "/srv/w85/own-agent", "directory"},
		{"", "", "none"},
	} {
		cfg := Config{
			ClaudeBin: "/nonexistent/claude", PiBin: "/nonexistent/pi",
			HarnessRoot: root, Profile: "beta",
			OperatorAgentDir: tc.wantSource,
		}
		if tc.wantKind == "none" {
			cfg.OperatorAgentDir = filepath.Join(root, "no-model-source")
		}
		cfg.StartupFile = cli.Config{ModelSource: tc.modelSource}
		hs := (&Daemon{cfg: cfg}).harnessStatuses()
		got := hs["pi"]
		if got.SourceKind != tc.wantKind {
			t.Fatalf("[model] source %q answered kind %q, want %q", tc.modelSource, got.SourceKind, tc.wantKind)
		}
		if got.Source != cfg.OperatorAgentDir {
			t.Fatalf("[model] source %q answered source %q, want %q", tc.modelSource, got.Source, cfg.OperatorAgentDir)
		}
		// claude is the operator's whatever the Cell declares (polyforge#292)
		if cl := hs["claude"]; cl.ConfigRoot != ccDir || cl.Source != ccDir || cl.SourceKind != "operator" || cl.CredentialsFile != "present" {
			t.Fatalf("[model] source %q: claude facts %+v, want the operator's %s", tc.modelSource, cl, ccDir)
		}
	}
}
