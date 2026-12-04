// carries: internal/common/capsule/spawnjournal*.go
package test

// w159_harness_acceptance_test.go: polyforge#159 — per-step harness
// selection (pi or Claude Code) through the real pf / aihub binaries and
// the fake harness binary (test/fakepi), which is BOTH the fake `pi` and
// the fake `claude` (argv[1] == "-p", test/fakepi/claude.go). No real
// `claude` or `pi` ever runs, no model is called: the daemon is pointed
// at the fake with --pi-bin / --claude-bin, HOME is a scratch dir, and
// the credentials live where the operator's own Claude config keeps them
// (polyforge#292) — the env block of the daemon HOME's
// .claude/settings.json, written by the test (the token sentinel is
// asserted never to reach the daemon, the capsule tree or the CLI).

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const w159Token = "w159-SENTINEL-token"

// w159HarnessRoot starts a daemon over one workspace (project e2e) at an
// EXPLICIT harness root, with a HOME whose .claude/settings.json the test
// writes (the env credential pair; the claude steps run on that operator
// config dir, polyforge#292); claudeBin "" = the fake. It answers the
// daemon, the config path and that .claude dir. Note the cli.toml carries
// no credential key ever again: a residual anthropic_auth_token refuses
// the boot (TestConfigResidualAuthTokenRefused).
func w159HarnessRoot(t *testing.T, inst *v1Install, ws, claudeBin string, daemonArgs ...string) (*w113Daemon, string, string) {
	t.Helper()
	sock := filepath.Join(shortTmp(t, "w159sock"), "d.sock")
	cfg := w113ConfigFile(t, filepath.Join(t.TempDir(), "cli.toml"), inst.url, inst.adminKey, sock,
		[]w113WS{{key: ws, projects: []string{"e2e"}}})
	root := t.TempDir() // an explicit --harness-root: it holds no claude dir any more
	home := t.TempDir()
	ccDir := filepath.Join(home, ".claude")
	if err := os.MkdirAll(ccDir, 0o755); err != nil {
		t.Fatal(err)
	}
	body := `{"env":{"ANTHROPIC_AUTH_TOKEN":"` + w159Token + `","ANTHROPIC_BASE_URL":"https://gw.w159.example"}}`
	if err := os.WriteFile(filepath.Join(ccDir, "settings.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if claudeBin == "" {
		claudeBin = filepath.Join(v1Bins(t), "fakepi")
	}
	// a 2s rule-1 grace, as the other rule-1 e2e scenarios use: an
	// interactive claude process idles alive after an error turn or an
	// ok turn without an envelope (never exits), so those dispatches end
	// by the supervisor's verdict after the grace
	d := w113NewDaemon(t, inst, w113DOptConfig(cfg), w113DOptSock(sock), w113DOptHome(home),
		w113DOptArgs(append([]string{"--claude-bin", claudeBin, "--harness-root", root, "--model-error-grace", "2s"}, daemonArgs...)...))
	d.start()
	t.Cleanup(d.stop)
	return d, cfg, ccDir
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

// w159Plan writes the fake's plan file verbatim (bad_models etc.).
func w159Plan(t *testing.T, inst *v1Install, wi string, body map[string]any) {
	t.Helper()
	blob, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(inst.planDir, wi+".json"), blob, 0o644); err != nil {
		t.Fatal(err)
	}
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

// spawnJournalEntries reads the capsule spawn journal loosely.
func w159SpawnJournal(t *testing.T, capDir string) []map[string]any {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(capDir, "runtime-state", "spawn-journal.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var out []map[string]any
	for _, line := range strings.Split(string(raw), "\n") {
		var m map[string]any
		if json.Unmarshal([]byte(line), &m) == nil {
			out = append(out, m)
		}
	}
	return out
}

// polyforge#175: the harness is each candidate's prefix (no `harness`
// key); the fix step's chain is claude-only here, the cross-harness
// chains live in w175_mixed_chain_acceptance_test.go.
const w159Yaml = "steps:\n  e2e:\n    fix: { models: [claude:claude-opus-5-5, claude:claude-sonnet-5] }\n"

// ① One work item, two harnesses: review on pi, fix on Claude Code. The
// result contract, the clean claude argv/env (only the bare model rides
// --model, never the prefix) and the transcript copy.
func TestW159MixedHarnessWorkItem(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	w079Yaml(t, ws, w159Yaml)
	// a non-default tool window, so the Bash timeouts below prove the
	// daemon threads its own Y into the claude step (a dropped value would
	// read as the 30m default)
	d, _, ccDir := w159HarnessRoot(t, inst, ws, "", "--tool-window", "20m")
	wi := w113NewWI(t, inst, "e2e", "w159 mixed harness", envelopeMicro())
	capDir := w079Run(t, d, inst, ws, wi)

	if got := w079Model(t, capDir, "fix"); got != "claude-opus-5-5" {
		t.Fatalf("fix model %q, want the head of the claude chain", got)
	}
	if got := w079Model(t, capDir, "review"); strings.HasPrefix(got, "claude-") {
		t.Fatalf("review (pi) model %q", got)
	}
	cl := w159Spawns(t, capDir, "fakeclaude.jsonl")
	if len(cl) != 1 || cl[0]["step"] != "fix" {
		t.Fatalf("claude spawns %v, want exactly the fix step", cl)
	}
	argv := w159Argv(cl[0])
	for _, want := range []string{"-p --safe-mode --setting-sources user --settings ", "--output-format stream-json --verbose --include-partial-messages",
		"--input-format stream-json", "--session-id ", "--model claude-opus-5-5", "--tools Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Agent",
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
	// polyforge#171/#292 acceptance evidence: the step env and the
	// operator's settings. The fakes pin the RAW environment — the adapter
	// never injects a credential (zero-credential injection, ruling 1:
	// exactly 0 auth-token entries) and sets no CLAUDE_CONFIG_DIR (the
	// step runs on the daemon HOME's .claude), and switches nonessential
	// traffic off; the settings.json env block (written by this test) is
	// read by the step persona from $HOME/.claude — what real claude
	// applies — and its VALUES stay out of every journal line while a
	// resume dispatch reads the same file again.
	for _, k := range []string{"background_off", "autoupdater_off", "startup_results", "tasks_off", "nonessential_off", "settings_auth_token_set"} {
		if cl[0][k] != true {
			t.Fatalf("claude spawn %s = %v (entry %v)", k, cl[0][k], cl[0])
		}
	}
	if cl[0]["auth_token_set"] != false || cl[0]["env_count_auth_token"] != float64(0) {
		t.Fatalf("the adapter injected a credential: %v", cl[0])
	}
	if n, _ := cl[0]["env_count_claude_config_dir"].(float64); n != 0 {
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
		t.Fatalf("claude step BASH_MAX_TIMEOUT_MS %v, want 1140000 (--tool-window 20m - 1m)", got)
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
	// the spawn journal names each dispatch's harness; the claude one
	// carries its session uuid, and its native session was copied onto
	// its own capsule transcript
	var claudeLine map[string]any
	for _, e := range w159SpawnJournal(t, capDir) {
		switch e["step_id"] {
		case "fix":
			claudeLine = e
		default:
			if e["harness"] != "pi" {
				t.Fatalf("pi dispatch journal line %v", e)
			}
		}
	}
	if claudeLine == nil || claudeLine["harness"] != "claude" || claudeLine["harness_session"] != cl[0]["session"] {
		t.Fatalf("claude journal line %v (spawn %v)", claudeLine, cl[0])
	}
	tr, _ := claudeLine["transcript"].(string)
	raw, err := os.ReadFile(tr)
	if err != nil || !strings.Contains(string(raw), `"sessionId"`) {
		t.Fatalf("claude transcript copy %s: %q (%v)", tr, raw, err)
	}
	// polyforge#171/#292: the native session file is exactly the path the
	// ruling 7 pin names, under the operator's config dir: ~/.claude/
	// projects/<dashed capsule path>/<session-id>.jsonl — the seal-copy
	// SOURCE (the locator must find it BEFORE the capsule copy by the same
	// shape, no mtime hunt), direct concatenation.
	sess, _ := claudeLine["harness_session"].(string)
	native := filepath.Join(ccDir, "projects", w159DashedName(t, capDir), sess+".jsonl")
	nb, err := os.ReadFile(native)
	if err != nil || len(nb) == 0 {
		t.Fatalf("native claude session %s missing (%v)", native, err)
	}
	if !strings.Contains(string(nb), sess) {
		t.Fatalf("native session %s: %q", native, nb)
	}
	// the fix step's V-gates ran on the claude result exactly as on pi
	x := readExecution(t, capDir)
	if x.Steps["fix"].Status != "done" || x.Steps["review"].Status != "done" {
		t.Fatalf("steps %s", execDigest(x))
	}
	// the token value never lands anywhere the daemon writes: the capsule
	// tree (journals, transcripts, git objects), the data dir (state.json,
	// the event log) and the daemon's own output
	w159NoToken(t, capDir)
	w159NoToken(t, d.dataDir)
	w159NoToken(t, d.logPath)
}

// w159DashedName mirrors Claude Code's per-cwd project dir naming rule:
// every character outside [A-Za-z0-9] becomes '-' (the harness package's
// ClaudeProjectDirName, mirrored here inline so the test binary holds no
// internal import).
func w159DashedName(t *testing.T, capDir string) string {
	t.Helper()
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

// ② D7 on claude output: a 429 retries the SAME model, a 401 switches to
// the next candidate, a 5xx retries the same model; ③
// ended_without_result after an ok result with no envelope.
func TestW159ClaudeD7(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	w079Yaml(t, ws, w159Yaml)
	d, _, _ := w159HarnessRoot(t, inst, ws, "")
	wi := w113NewWI(t, inst, "e2e", "w159 claude d7", nil)
	w159Plan(t, inst, wi, map[string]any{"actions": []map[string]any{
		{"do": "envelope", "id": "fix", "claude_error": "rate_limit", "claude_status": 429, "claude_retries": 2},
		{"do": "envelope", "id": "fix", "claude_error": "authentication_failed", "claude_status": 401},
		{"do": "envelope", "id": "fix", "claude_error": "server_error", "claude_status": 500, "claude_message": "Server error mid-response"},
		{"do": "envelope", "id": "fix", "end_turn": true},
		{"do": "envelope", "id": "fix", "outcome": "completed"},
		{"do": "envelope", "id": "review", "outcome": "completed"},
	}})
	capDir := w079Run(t, d, inst, ws, wi)
	var models []string
	for _, e := range w159Spawns(t, capDir, "fakeclaude.jsonl") {
		m, _ := e["model"].(string)
		models = append(models, m)
	}
	want := []string{"claude-opus-5-5", "claude-opus-5-5", "claude-sonnet-5", "claude-sonnet-5", "claude-sonnet-5"}
	if strings.Join(models, ",") != strings.Join(want, ",") {
		t.Fatalf("claude dispatch models %v, want %v", models, want)
	}
	var causes []string
	for _, a := range readExecution(t, capDir).Steps["fix"].Attempts {
		if c, _ := a["failure_cause"].(string); c != "" { // the accepted attempt carries none
			causes = append(causes, c)
		}
	}
	wantCauses := []string{"rate_limited", "exit_model_class", "upstream_transient", "ended_without_result"}
	if strings.Join(causes, ",") != strings.Join(wantCauses, ",") {
		t.Fatalf("fix attempt causes %v, want %v", causes, wantCauses)
	}
	// v2 PR 6a: an interactive process idles alive after each of those
	// turns (the error turns and the ok turn without an envelope), so
	// every one of the four dispatches was ended by the daemon (rule 1 /
	// 1b verdicts), and the accepted fifth too; the rule-1b retry resumed
	// the same session
	cl := w159Spawns(t, capDir, "fakeclaude.jsonl")
	exits := w159Exits(t, capDir)
	if len(cl) != 5 || len(exits) != 5 {
		t.Fatalf("%d claude spawns, %d exit lines, want 5 and 5 (the daemon ends every idle process)", len(cl), len(exits))
	}
	for i, e := range exits {
		if e["pid"] != cl[i]["pid"] {
			t.Fatalf("exit line %d is for pid %v, want dispatch %d's %v", i, e["pid"], i+1, cl[i]["pid"])
		}
		if r := e["reason"]; r != "stdin_eof" && r != "sigterm" {
			t.Fatalf("dispatch %d exited for %q, want the daemon's teardown", i+1, r)
		}
	}
	if cl[4]["resume"] != true {
		t.Fatalf("the ended_without_result retry did not resume its session: %v", cl[4])
	}
}

// Candidates exhausted on claude: an unknown model on every candidate of
// a claude-only chain blocks the work item.
func TestW159ClaudeCandidatesExhaustedBlocks(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	w079Yaml(t, ws, w159Yaml)
	d, _, _ := w159HarnessRoot(t, inst, ws, "")
	wi := w113NewWI(t, inst, "e2e", "w159 exhausted", nil)
	w159Plan(t, inst, wi, map[string]any{
		"bad_models": []string{"claude-opus-5-5", "claude-sonnet-5"},
		"actions": []map[string]any{
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
			{"do": "envelope", "id": "fix", "outcome": "completed"},
		}})
	d.pfWant(inst, -1, "submit", wi)
	capDir := w079Capsule(t, inst, ws, wi)
	w113WaitCapsule(t, capDir, 90*time.Second)
	waitExecution(t, capDir, 180*time.Second, "the WI never blocked on exhausted claude candidates",
		func(x *executionView) bool { return x.WorkflowStatus == "blocked" })
	for _, e := range w159Spawns(t, capDir, "fakeclaude.jsonl") {
		if m, _ := e["model"].(string); !strings.HasPrefix(m, "claude-") {
			t.Fatalf("claude dispatched a non-claude id %q", m)
		}
	}
	if len(w159Journal(t, capDir, "fakeclaude.jsonl")) == 0 {
		t.Fatal("no claude dispatch happened")
	}
}

// ⑥ polyforge#175: the retired `harness` key refuses the claim
// (DAEMON-414, the WI stays queued) and doctor fails it; a prefixed
// chain passes doctor's claude check (the check runs because a resolved
// candidate is claude:…) without ever showing the token, and a missing
// claude binary fails it.
func TestW159RetiredHarnessKeyRefusedAndDoctor(t *testing.T) {
	inst := newV1Install(t)
	ws := t.TempDir()
	w079Yaml(t, ws, "steps:\n  e2e:\n    fix: { models: [claude-opus-5-5], harness: claude }\n")
	// The minimum Claude version the engine verifies against: the Go
	// daemon's 2.1.296 (fakepi's claude persona answers it), the TS
	// station's 2.1.326 — cut-list M4 keeps the workstation's one minimum
	// (allowed difference A-F3-1), so against the TS station the fake
	// answers 2.1.326 through a --version shim.
	claudeBin, claudeVersion := "", "2.1.296"
	if underTest.kind() == engineTS {
		claudeBin, claudeVersion = w159VersionShim(t, "2.1.326"), "2.1.326"
	}
	d, cfg, _ := w159HarnessRoot(t, inst, ws, claudeBin)
	wi := w113NewWI(t, inst, "e2e", "w159 mismatch", envelopeMicro())
	out, code := w113Pf(t, inst, w113Env{socket: d.sock}, "submit", wi)
	w079Refused(t, d, inst, ws, wi, out, code, "steps.e2e.fix.harness: the `harness` key was removed")

	doc := w079PfWant(t, inst, 1, w079Env{config: cfg}, "--json", "doctor")
	if !strings.Contains(doc, "the `harness` key was removed") {
		t.Fatalf("doctor does not report the retired key: %s", doc)
	}
	// the key gone, the unprefixed id refuses on its own
	w079Yaml(t, ws, "steps:\n  e2e:\n    fix: { models: [claude-opus-5-5] }\n")
	doc = w079PfWant(t, inst, 1, w079Env{config: cfg}, "--json", "doctor")
	if !strings.Contains(doc, `steps.e2e.fix.models[0]: \"claude-opus-5-5\" needs a harness prefix (pi:… or claude:…)`) {
		t.Fatalf("doctor does not report the unprefixed candidate: %s", doc)
	}

	// fixed: doctor's claude check passes on the fake (verified version,
	// token set) and never prints the token
	w079Yaml(t, ws, w159Yaml)
	doc = w079PfWant(t, inst, -1, w079Env{config: cfg}, "--json", "doctor")
	if strings.Contains(doc, w159Token) {
		t.Fatal("doctor output carries the token value")
	}
	if pfUnderTestKind() == engineTS {
		// polyforge#286 dev.29: the doctor's `harness claude` row is gone —
		// the claude harness facts are the station's harness list (owner
		// ruling 12-04; allowed difference C8-2), read here as
		// GET /status?harnesses=1 (the TS dev entry injects none: listed
		// apart, awaiting the release entry)
		hs, err := engineHarnesses(d.sock)
		skipAwaitsReleaseEntry(t, err)
		if err != nil {
			t.Fatalf("harness facts: %v", err)
		}
		if c := hs["claude"]; !c.Found || !c.Verified || c.Version != claudeVersion {
			t.Fatalf("the station's claude harness facts %+v, want the fake found and verified at %s", c, claudeVersion)
		}
		d.stop()
		d2, _, _ := w159HarnessRoot(t, inst, ws, "/nonexistent/claude-w159")
		hs, err = engineHarnesses(d2.sock)
		if err != nil {
			t.Fatalf("harness facts: %v", err)
		}
		if c := hs["claude"]; c.Found {
			t.Fatalf("a claude binary that does not resolve is reported found: %+v", c)
		}
		return
	}
	parsed := w113DoctorJSON(t, doc)
	var claudeCheck *w113DoctorCheck
	for i := range parsed.Checks {
		if parsed.Checks[i].Name == "harness claude" {
			claudeCheck = &parsed.Checks[i]
		}
	}
	if claudeCheck == nil || claudeCheck.Status != "pass" || !strings.Contains(claudeCheck.Detail, "e2e/micro/fix: [claude:claude-opus-5-5, claude:claude-sonnet-5] (steps.e2e.fix.models)") || !strings.Contains(claudeCheck.Detail, "2.1.296") {
		t.Fatalf("harness claude check %+v", claudeCheck)
	}

	// a daemon whose claude binary does not resolve: doctor fails it
	d.stop()
	d2, cfg2, _ := w159HarnessRoot(t, inst, ws, "/nonexistent/claude-w159")
	_ = d2
	doc = w079PfWant(t, inst, 1, w079Env{config: cfg2}, "--json", "doctor")
	if !strings.Contains(doc, "does not resolve on the daemon's PATH") {
		t.Fatalf("doctor misses the missing claude binary: %s", doc)
	}
}
