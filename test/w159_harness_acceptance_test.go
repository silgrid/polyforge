// carries: internal/common/capsule/spawnjournal*.go
// carries: packages/session/src/driver.ts, packages/session/src/runtime/spawn/claudespawn.ts, apps/station/src/engine/connect.ts, packages/session/src/adapters/claude.ts
package test

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

const w159Token = "w159-SENTINEL-token"

// The explicit harness root must be distinct from the test operator's home.
func w159HarnessRoot(t *testing.T, inst *v1Install, ws, claudeBin string, daemonArgs ...string) (*w113Daemon, string, string) {
	t.Helper()
	sock := filepath.Join(shortTmp(t, "w159sock"), "d.sock")
	cfg := w113ConfigFile(t, filepath.Join(t.TempDir(), "config.toml"), inst.url, inst.adminKey, sock,
		[]w113WS{{key: ws, projects: []string{"e2e"}}})
	fixtureProjectSettings(t, cfg, "e2e", w159Project)
	root := t.TempDir() // an explicit --harness-root: it holds no claude dir any more
	home := t.TempDir()
	ccDir := claudeFixture(t, home)
	if claudeBin == "" {
		claudeBin = filepath.Join(v1Bins(t), "fakepi")
	}
	d := w113NewDaemon(t, inst, w113DOptConfig(cfg), w113DOptSock(sock), w113DOptHome(home),
		w113DOptArgs(append([]string{"--claude-bin", claudeBin, "--harness-root", root, "--model-error-grace", "2s"}, daemonArgs...)...))
	d.start()
	t.Cleanup(d.stop)
	return d, cfg, ccDir
}

func claudeFixture(t *testing.T, home string) string {
	t.Helper()
	ccDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(ccDir, 0o755); err != nil {
		t.Fatal(err)
	}
	body := `{"env":{"ANTHROPIC_AUTH_TOKEN":"` + w159Token + `","ANTHROPIC_BASE_URL":"https://gw.w159.example"}}`
	if err := os.WriteFile(filepath.Join(ccDir, "settings.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return ccDir
}

// w159VersionShim answers a claude binary whose `--version` line is
// version and which is fakepi's claude persona for everything else.
func w159VersionShim(t *testing.T, version string) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "claude")
	body := "#!/bin/sh\nif [ \"$1\" = --version ]; then echo '" + version + " (Claude Code)'; exit 0; fi\nexec " + filepath.Join(v1Bins(t), "fakepi") + " \"$@\"\n"
	if err := os.WriteFile(bin, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin
}

// w159Journal reads one capsule-side JSONL ledger (logs/<name>).
func w159Journal(t *testing.T, capDir, name string) []map[string]any {
	t.Helper()
	f, err := os.Open(filepath.Join(capDir, "logs", name))
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		t.Fatal(err)
	}
	defer f.Close()
	var out []map[string]any
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 8<<20)
	for sc.Scan() {
		var m map[string]any
		if json.Unmarshal(sc.Bytes(), &m) == nil {
			out = append(out, m)
		}
	}
	return out
}

func w159Spawns(t *testing.T, capDir, name string) []map[string]any {
	var out []map[string]any
	for _, e := range w159Journal(t, capDir, name) {
		if e["type"] == "spawn" {
			out = append(out, e)
		}
	}
	return out
}

func w159Argv(e map[string]any) string {
	var parts []string
	if list, ok := e["argv"].([]any); ok {
		for _, a := range list {
			s, _ := a.(string)
			parts = append(parts, s)
		}
	}
	return strings.Join(parts, " ")
}

var w159Project = w079Steps(map[string]any{"fix": w079Models("claude:claude-opus-5-5", "claude:claude-sonnet-5")})

func TestMixedHarnessWorkItem(t *testing.T) {
	inst := newV1Install(t)
	// A dropped tool window would leave the default in the child environment.
	d, ccDir := boundaryStation(t, inst, w159Project, "--tool-window", "20m")
	wi := inst.newWI(t, "mixed harness", envelopeVehicle(), nil)
	capDir := boundarySubmit(t, d, wi)
	boundaryDone(t, d, wi, capDir)
	capDir = d.capsuleDir(wi) // the scan follows no link
	cl := w159Spawns(t, capDir, "fakeclaude.jsonl")
	if len(cl) != 1 || cl[0]["step"] != "fix" {
		t.Fatalf("claude spawns %v, want exactly the fix step", cl)
	}
	id, _ := cl[0]["init_uuid"].(string)
	if cl[0]["stdin_stream_json"] != true || !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(id) || id == cl[0]["session"] {
		t.Fatalf("the initial stream-json user message needs its own UUID: %v", cl[0])
	}
	checkClaudeTeardown(t, capDir, cl)
	argv := w159Argv(cl[0])
	for _, want := range []string{"-p --input-format stream-json", "--safe-mode --setting-sources user --settings ", "--output-format stream-json --verbose --include-partial-messages",
		"--session-id ", "--model claude-opus-5-5", "--tools Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Agent",
		"--allowedTools Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Agent", "--permission-mode dontAsk",
		"--permission-prompts none", "--strict-mcp-config", "--disable-slash-commands"} {
		if !strings.Contains(argv, want) {
			t.Fatalf("claude argv %q misses %q", argv, want)
		}
	}
	// token mode too runs --safe-mode, never --bare (under
	// --bare Claude Code offers Bash, Edit and Read whatever --tools names)
	for _, banned := range []string{w159Token, "--bare", "--fallback-model", "claude:claude-opus-5-5"} {
		if strings.Contains(argv, banned) {
			t.Fatalf("claude argv carries %q: %s", banned, argv)
		}
	}
	// Only settings.json may supply the sentinel; the raw process environment must not.
	for _, k := range []string{"autoupdater_off", "startup_results", "tasks_off", "nonessential_off", "settings_auth_token_set"} {
		if cl[0][k] != true {
			t.Fatalf("claude spawn %s = %v (entry %v)", k, cl[0][k], cl[0])
		}
	}
	if cl[0]["background_off"] != false {
		t.Fatalf("a claude step runs without background tasks: %v", cl[0])
	}
	if cl[0]["auth_token_set"] != false || cl[0]["env_count_auth_token"] != float64(0) {
		t.Fatalf("the adapter injected a credential: %v", cl[0])
	}
	if cl[0]["env_count_claude_config_dir"] != float64(0) {
		t.Fatalf("CLAUDE_CONFIG_DIR entries %v, want none (the step runs on $HOME/.claude)", cl[0]["env_count_claude_config_dir"])
	}
	if cl[0]["settings_base_url_set"] != true {
		t.Fatalf("the settings.json env pair was not read by the step: %v", cl[0])
	}
	if cl[0]["settings_cfg_dir_set"] != false {
		t.Fatalf("the settings env block must not set CLAUDE_CONFIG_DIR: %v", cl[0])
	}
	if cl[0]["pi_agent_dir"] != "" {
		t.Fatalf("a claude step got the pi agent dir: %v", cl[0]["pi_agent_dir"])
	}
	// the Bash tool timeouts (the settings.json above carries neither
	// key): default 10m, max = the daemon's --tool-window 20m minus 1m
	if got := cl[0]["bash_default_timeout_ms"]; got != "600000" {
		t.Fatalf("claude step BASH_DEFAULT_TIMEOUT_MS %v, want 600000", got)
	}
	if got := cl[0]["bash_max_timeout_ms"]; got != "1140000" {
		t.Errorf("claude step BASH_MAX_TIMEOUT_MS %v, want 1140000 (--tool-window 20m - 1m)", got)
	}
	// the pi steps ran on the fake pi (never the claude persona)
	pi := w159Spawns(t, capDir, "fakepi.jsonl")
	if len(pi) != 1 {
		t.Fatalf("pi spawns %d, want 1 (review)", len(pi))
	}
	for _, e := range pi {
		if strings.Contains(w159Argv(e), "--safe-mode") {
			t.Fatalf("a pi step ran claude argv: %v", e)
		}
	}
	fix, review := boundaryStarts(t, capDir, "fix"), boundaryStarts(t, capDir, "review")
	if len(fix) != 1 || len(review) != 1 || fix[0].Model != "claude:claude-opus-5-5" {
		t.Fatalf("unexpected dispatches: fix %+v review %+v", fix, review)
	}
	cs, tr := readBoundarySession(t, d, capDir, fix[0])
	ps, _ := readBoundarySession(t, d, capDir, review[0])
	if cs.Harness != "claude" || cs.ID != cl[0]["session"] || cs.Requested.Model.ID != "claude-opus-5-5" || ps.Harness != "pi" || strings.HasPrefix(ps.Requested.Model.ID, "claude-") || ps.ID != pi[0]["handle"] {
		t.Fatalf("session mismatch: %+v %+v", cs, ps)
	}
	prompt, err := os.ReadFile(filepath.Join(capDir, "logs", "fakeclaude-prompt-1.txt"))
	if err != nil || len(prompt) == 0 {
		t.Fatalf("Claude prompt: %v", err)
	}
	var users []string
	for _, row := range committedRows[struct {
		Message struct {
			Role    string
			Content []struct{ Text string }
		}
	}](t, tr) {
		if row.Message.Role == "user" {
			for _, part := range row.Message.Content {
				users = append(users, part.Text)
			}
		}
	}
	if strings.Join(users, "") != string(prompt) {
		t.Fatal("station transcript did not preserve Claude's actual prompt")
	}
	sess := cs.ID
	native := filepath.Join(ccDir, "projects", w159DashedName(t, capDir), sess+".jsonl")
	nb, err := os.ReadFile(native)
	if err != nil || len(nb) == 0 {
		t.Fatalf("native claude session %s missing (%v)", native, err)
	}
	if !strings.Contains(string(nb), sess) {
		t.Fatalf("native session %s: %q", native, nb)
	}
	var accepted []string
	for _, c := range boundaryLedger(t, capDir) {
		if c.Kind == "step.handed_off" {
			accepted = append(accepted, c.Session)
		}
	}
	if len(accepted) != 2 || accepted[0] != cs.ID || accepted[1] != ps.ID {
		t.Fatalf("accepted sessions: %v", accepted)
	}
	// the token value never lands anywhere the daemon writes: the capsule
	// tree (journals, transcripts, git objects), the data dir (state.json,
	// the event log) and the daemon's own output
	w159NoToken(t, capDir)
	w159NoToken(t, d.dataDir)
	w159NoToken(t, d.logPath)
	// The hand-off reply waits for the runtime to close; Pi's close gives its
	// process tree a bounded grace to exit after the run has reached done.
	waitUntil(t, 15*time.Second, "processes still alive after the run", func() bool {
		return len(orphanPIDs(wi)) == 0
	})
}

// w159DashedName mirrors Claude Code's per-cwd project dir naming rule:
// every character outside [A-Za-z0-9] becomes '-' (the harness package's
// ClaudeProjectDirName, mirrored here inline so the test binary holds no
// internal import).
func w159DashedName(t *testing.T, capDir string) string {
	t.Helper()
	capDir, err := filepath.EvalSymlinks(capDir)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
			return r
		}
		return '-'
	}, capDir)
}

// w159NoToken fails when any file under root carries the test token.
func w159NoToken(t *testing.T, root string) {
	t.Helper()
	n := 0
	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil || !info.Mode().IsRegular() {
			return nil
		}
		raw, rerr := os.ReadFile(path)
		if rerr != nil {
			return nil
		}
		n++
		if strings.Contains(string(raw), w159Token) {
			t.Fatalf("%s carries the auth token value", path)
		}
		return nil
	})
	if err != nil || n == 0 {
		t.Fatalf("token scan of %s: %d files (%v)", root, n, err)
	}
}

// The retired `harness` key in this host's project settings refuses the claim
// (DAEMON-414, the WI stays queued) and fails doctor's workspace yaml row;
// a prefixed chain passes doctor's claude check (the check runs because a
// resolved candidate is claude:…) without ever showing the token, and a
// missing claude binary fails it.
func TestRetiredHarnessKeyRefusedAndDoctor(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	// The persona's built-in version is below the station's verification minimum.
	claudeBin, claudeVersion := w159VersionShim(t, "2.1.326"), "2.1.326"
	d, cfg, _ := w159HarnessRoot(t, inst, ws, claudeBin)
	project := func(review map[string]any) map[string]any {
		return w079Steps(map[string]any{
			"fix":    w079Models("claude:claude-opus-5-5", "claude:claude-sonnet-5"),
			"review": review,
		})
	}
	// The daemon booted with valid project settings; a boot refusal would never exercise claim admission.
	fixtureProjectSettings(t, cfg, "e2e", project(map[string]any{"harness": "claude", "models": []string{"claude-opus-5-5"}}))
	wi := w113NewWI(t, inst, "e2e", "w159 mismatch", envelopeVehicle())
	out, code := w113Pf(t, inst, w113Env{socket: d.sock}, "submit", wi)
	t.Run("refusal", func(t *testing.T) {
		w079RefusalOutput(t, wi, out, code, "项目设置不合法",
			"Invalid project settings: settings.workflows."+vehicleLane+".step.review.harness (allowed: models, skip, by, params)", "settings.workflows."+vehicleLane+".step.review.harness")
		if strings.Contains(out, "项目设置读不出来") {
			t.Fatalf("submit refusal conflates invalid project settings with an unreadable file: %q", out)
		}
	})
	t.Run("unclaimed", func(t *testing.T) {
		w079StayQueued(t, d, inst, []w079RefusedWI{{wi: wi, capDir: w113RunDir(d, wi)}})
		d.pfWant(inst, -1, "watch", "--host")
	})
	t.Run("doctor", func(t *testing.T) {
		env := w079Env{home: d.home, config: cfg, socket: d.sock}
		doctorRow := func(t *testing.T, wantExit int) *w113DoctorCheck {
			t.Helper()
			doc := w113DoctorJSON(t, w079PfWant(t, inst, wantExit, env, "--json", "doctor"))
			for i := range doc.Checks {
				if doc.Checks[i].Name == "workspace yaml" {
					return &doc.Checks[i]
				}
			}
			t.Fatalf("doctor output has no workspace yaml row: %+v", doc.Checks)
			return nil
		}
		row := doctorRow(t, 1)
		if row.Status != "fail" || !strings.Contains(row.Detail, "settings.workflows."+vehicleLane+".step.review.harness") {
			t.Fatalf("doctor workspace yaml row does not report the retired key: %+v", row)
		}
		// the key gone, the unprefixed id refuses on its own
		fixtureProjectSettings(t, cfg, "e2e", project(map[string]any{"models": []string{"claude-opus-5-5"}}))
		row = doctorRow(t, 1)
		if row.Status != "fail" || !strings.Contains(row.Detail, "settings.workflows."+vehicleLane+".step.review.models[0]") {
			t.Fatalf("doctor workspace yaml row does not report the unprefixed candidate: %+v", row)
		}

		// fixed: doctor's claude check passes on the fake (verified version,
		// token set) and never prints the token
		fixtureProjectSettings(t, cfg, "e2e", w159Project)
		doc := w079PfWant(t, inst, -1, env, "--json", "doctor")
		if strings.Contains(doc, w159Token) {
			t.Fatal("doctor output carries the token value")
		}
	})
	d.stop()
	// Only the station with pages mounts the harness facts provider.
	for _, bin := range []string{claudeBin, "/nonexistent/claude-w159"} {
		station, _ := boundaryStation(t, inst, w159Project, "--claude-bin", bin)
		root := v1Root(t)
		station.entry = tsStationHost{argv: []string{"node", "--import", filepath.Join(root, "tools/gate/lib/station-env.mjs"), "--conditions=source", filepath.Join(root, "apps/station/src/src.ts")}}
		station.start()
		hs, err := engineHarnesses(station.sock)
		if err != nil {
			t.Fatalf("harness facts: %v", err)
		}
		c, ok := hs["claude"]
		if !ok || c.Found != (bin == claudeBin) || c.Found && (!c.Verified || c.Version != claudeVersion) {
			t.Fatalf("station claude harness facts %+v for %s", c, bin)
		}
		station.stop()
	}
}
